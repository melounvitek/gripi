package server

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/state"
)

// scratchSessions are the scratch sessions of the gateway's users. Saved ones are Pi's sessions in a folder of the
// scratch root, which only the scratch window lists. Incognito ones, one for each user at most, are sessions that Pi
// keeps only in memory, which run in a temporary folder and are never listed.
type scratchSessions struct {
	// changing lets one scratch session start or end at a time.
	changing sync.Mutex
	folders  *scratchFolders
	// root holds the folders of the saved scratch sessions, as Pi records them, without links.
	root string
	mu   sync.Mutex
	// byOwner holds each user's incognito session by the workspace that started it, "" in single-user mode.
	byOwner map[string]*scratchSession
	// shown holds the saved scratch session that each user's window showed last, which it shows again while the user has
	// no incognito one.
	shown map[string]string
	// ended holds the keys of the incognito sessions that ended or are ending. They stay scratch keys, so that a request
	// that was already under way can't start a saved session under one.
	ended map[string]bool
	// starts hold the starts of the Pis of new saved scratch sessions by key, while they run or after they failed.
	starts map[string]*scratchStart
	models scratchModels
}

// scratchStart is the start of the Pi of a new saved scratch session, which reserves its key until Pi is up. err tells
// why it failed, once done closes.
type scratchStart struct {
	done chan struct{}
	err  error
}

func (start *scratchStart) ended() bool {
	select {
	case <-start.done:
		return true
	default:
		return false
	}
}

// start returns the start of the scratch session key, which /scratch/open reserved, while its Pi starts or after it
// failed to, and nil otherwise.
func (scratch *scratchSessions) start(key string) *scratchStart {
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	return scratch.starts[key]
}

// reservedScratch tells whether key is such a reserved session that Pi hasn't saved yet.
func (app *application) reservedScratch(key string) bool {
	_, pending := app.pendingSessions.CWD(key)
	return app.scratch.start(key) != nil && pending && !app.sessionStore.Exists(key)
}

// scratchModels keep the model and thinking level last chosen in each user's scratch session, by the user as in
// environmentUser, for the next one to start with. Gripi chooses them through Pi's RPC, which leaves Pi's default model as it is.
type scratchModels struct {
	mu   sync.Mutex
	file *state.File
}

type scratchModel struct {
	Provider      string `json:"provider"`
	ModelID       string `json:"modelId"`
	ThinkingLevel string `json:"thinkingLevel"`
}

func (models *scratchModels) read() (map[string]scratchModel, error) {
	var saved struct {
		Users map[string]scratchModel `json:"users"`
	}
	contents, ok, err := models.file.Read()
	if ok && err == nil {
		err = json.Unmarshal(contents, &saved)
	}
	return saved.Users, err
}

func (models *scratchModels) get(owner string) (scratchModel, error) {
	models.mu.Lock()
	defer models.mu.Unlock()
	users, err := models.read()
	return users[owner], err
}

func (models *scratchModels) set(owner string, model scratchModel) error {
	models.mu.Lock()
	defer models.mu.Unlock()
	users, err := models.read()
	if err != nil {
		return err
	}
	if users == nil {
		users = make(map[string]scratchModel)
	}
	users[owner] = model
	return models.write(users)
}

// forget forgets the owner's model while it is still model.
func (models *scratchModels) forget(owner string, model scratchModel) error {
	models.mu.Lock()
	defer models.mu.Unlock()
	users, err := models.read()
	if err != nil || users[owner] != model {
		return err
	}
	delete(users, owner)
	return models.write(users)
}

func (models *scratchModels) write(users map[string]scratchModel) error {
	contents, err := json.Marshal(map[string]any{"users": users})
	if err != nil {
		return err
	}
	return models.file.Write(contents)
}

// rememberScratchModel keeps the model and thinking level just chosen in the session at path for the user's next
// scratch session, when path is a scratch session.
func (app *application) rememberScratchModel(request *http.Request, path string, model scratchModel) {
	if model.Provider == "" || model.ModelID == "" || !app.isScratch(path) {
		return
	}
	if err := app.scratch.models.set(app.environmentUser(request), model); err != nil {
		logInternalError("remember the scratch session's model", err)
	}
}

type scratchSession struct {
	key string
	dir string
	// images are copies of the latest prompts' images, oldest first, which a page fetches to put a prompt back in the
	// editor when Pi refuses it after it left. The oldest go once they take more than scratchHandBackBytes.
	images []scratchImage
}

type scratchImage struct {
	token    string
	data     []byte
	mimeType string
}

const (
	scratchHandBackBytes = 64 << 20
	// Pi repeats a prompt as one line of its output, which Gripi reads up to 65 MiB, and a Pi lost to a longer one
	// would take the session with it. 44 MiB leaves room for the rest of the line.
	scratchPromptBytes = 44 << 20
)

// scratchPromptTooLarge tells whether a prompt's text and images take more than scratchPromptBytes in Pi's output.
func scratchPromptTooLarge(message string, images []*multipart.FileHeader) bool {
	text, _ := json.Marshal(message)
	size := len(text)
	for _, image := range images {
		size += base64.StdEncoding.EncodedLen(int(image.Size))
	}
	return size > scratchPromptBytes
}

var errScratchGone = &agent.RequestError{Message: "This quick session has ended."}

// scratchRefusedRoutes need a saved session or keep something about it. Discard ends a scratch session instead of
// delete. Pi itself would offer more of them for a session that it keeps only in memory.
var scratchRefusedRoutes = map[string]bool{
	"POST /sessions/new": true, "POST /sessions/rename": true, "POST /sessions/delete": true, "GET /sessions/fork_messages": true,
	"GET /sessions/tree_entries": true, "POST /sessions/tree": true, "POST /sessions/tree/label": true, "POST /sessions/fork": true,
	"POST /sessions/clone": true, "POST /sessions/export": true, "POST /sessions/takeover": true, "POST /sessions/pin": true,
	"POST /sessions/mark_read": true, "POST /workers/move": true,
	"POST /workers/return": true, "POST /workers/forward": true, "POST /workers/unforward": true,
}

// scratchRefusedCommands are the slash commands of the refused routes.
var scratchRefusedCommands = []string{"name", "export", "fork", "tree", "clone", "new"}

func (app *application) refuseScratchRoutes(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if _, pattern := mux.Handler(request); scratchRefusedRoutes[pattern] {
			if !parseForm(response, request) {
				return
			}
			if request.MultipartForm != nil {
				defer request.MultipartForm.RemoveAll()
			}
			if app.scratch.contains(request.FormValue("session")) {
				http.Error(response, "A quick session doesn’t offer this.", http.StatusConflict)
				return
			}
		}
		mux.ServeHTTP(response, request)
	})
}

// inRoot tells whether cwd is the folder of saved scratch sessions.
func (scratch *scratchSessions) inRoot(cwd string) bool {
	return scratch.root != "" && (cwd == scratch.root || strings.HasPrefix(cwd, scratch.root+string(filepath.Separator)))
}

// isScratch tells whether the session at path is a scratch session, incognito or saved.
func (app *application) isScratch(path string) bool {
	// Only Pi runs scratch sessions. Looking up a Hermes session asks Hermes, which would stall the completion
	// notifier as Hermes's reader calls it.
	return app.scratch.contains(path) || app.agentOf(path) != "hermes" && app.scratch.inRoot(app.currentSessionCWD(path))
}

// scratchFolder is the folder of the user's saved scratch sessions: the scratch root, or in multi-user mode a folder in
// it named after the workspace. The workspace's ID lets its user in, so the folder is named by its hash.
func (app *application) scratchFolder(request *http.Request) (string, error) {
	if app.scratch.root == "" {
		return "", errors.New("saved scratch sessions have no folder")
	}
	if !app.config.MultiUserMode {
		return app.scratch.root, nil
	}
	sum := sha256.Sum256([]byte(currentWorkspaceID(request)))
	return filepath.Join(app.scratch.root, hex.EncodeToString(sum[:8])), nil
}

// savedScratchSession tells whether path is a saved scratch session of the user, which Pi has saved or still keeps.
func (app *application) savedScratchSession(request *http.Request, path string) bool {
	folder, err := app.scratchFolder(request)
	return err == nil && path != "" && !app.scratch.contains(path) && app.validOwnedSessionPath(request, path) &&
		app.knownOrPendingSession(request, path) && app.currentSessionCWD(path) == folder
}

func (scratch *scratchSessions) session(owner string) *scratchSession {
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	return scratch.byOwner[owner]
}

// key returns the key of the owner's scratch session, or "" when it has none or it is ending.
func (scratch *scratchSessions) key(owner string) string {
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	if session := scratch.byOwner[owner]; session != nil && !scratch.ended[session.key] {
		return session.key
	}
	return ""
}

func (scratch *scratchSessions) contains(key string) bool {
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	if scratch.ended[key] {
		return true
	}
	for _, session := range scratch.byOwner {
		if session.key == key {
			return true
		}
	}
	return false
}

// scratchGone tells whether the Pi of a scratch session has ended, such as after it crashed, which lost the session.
func (app *application) scratchGone(key string) bool {
	client := app.rpcClients.Client(key)
	exiter, ok := client.(agent.Exiter)
	return client == nil || ok && exiter.Exited()
}

// currentScratchSession returns the user's scratch session that openScratchSession would show: the incognito one, or
// else the saved one that the window showed last.
func (app *application) currentScratchSession(request *http.Request) string {
	if key := app.scratch.key(currentWorkspaceID(request)); key != "" && !app.scratchGone(key) {
		return key
	}
	return app.shownScratchSession(request)
}

// shownScratchSession returns the saved scratch session that the user's window showed last, while it is one.
func (app *application) shownScratchSession(request *http.Request) string {
	app.scratch.mu.Lock()
	path := app.scratch.shown[currentWorkspaceID(request)]
	app.scratch.mu.Unlock()
	if !app.savedScratchSession(request, path) {
		return ""
	}
	return path
}

// scratchHistory reads from the scratch session's Pi, which keeps the session only in memory. It doesn't wait for
// what Pi is doing, because Pi answers Gripi's extension at once.
func (app *application) scratchHistory(ctx context.Context, key string, read func(agent.MemoryHistory) error) error {
	called := false
	err := app.rpcClients.WithActiveClient(ctx, key, false, func(client agent.Client) error {
		history, ok := client.(agent.MemoryHistory)
		if !ok {
			return agent.ErrInvalidResponse
		}
		called = true
		return read(history)
	})
	if err == nil && !called {
		return errScratchGone
	}
	return err
}

func (app *application) scratchWindow(ctx context.Context, key string, cursor, after *int) (window agent.Window, err error) {
	err = app.scratchHistory(ctx, key, func(history agent.MemoryHistory) error {
		window, err = history.MemoryWindow(ctx, cursor, after)
		return err
	})
	return window, err
}

// keepImage keeps a copy of an image of a prompt to the scratch session key, and returns where a page gets it.
func (scratch *scratchSessions) keepImage(key string, data []byte, mimeType string) (string, error) {
	token, err := randomBrowserToken()
	if err != nil {
		return "", err
	}
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	for _, session := range scratch.byOwner {
		if session.key != key {
			continue
		}
		session.images = append(session.images, scratchImage{token: token, data: data, mimeType: mimeType})
		total := 0
		for index := len(session.images) - 1; index >= 0; index-- {
			if total += len(session.images[index].data); total > scratchHandBackBytes {
				session.images = slices.Clone(session.images[index+1:])
				break
			}
		}
		return "/scratch/images/" + token, nil
	}
	return "", errScratchGone
}

func (scratch *scratchSessions) image(owner, token string) (scratchImage, bool) {
	scratch.mu.Lock()
	defer scratch.mu.Unlock()
	session := scratch.byOwner[owner]
	if session == nil || scratch.ended[session.key] {
		return scratchImage{}, false
	}
	index := slices.IndexFunc(session.images, func(image scratchImage) bool { return image.token == token })
	if index < 0 {
		return scratchImage{}, false
	}
	return session.images[index], true
}

func (app *application) registerScratchRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /scratch/open", app.openScratchSession)
	mux.HandleFunc("POST /scratch/continue", app.continueScratchSession)
	mux.HandleFunc("POST /scratch/ready", app.scratchPiReady)
	mux.HandleFunc("GET /scratch/images/{token}", app.scratchPromptImage)
}

// scratchPromptImages reads the images of a prompt to a scratch session into memory, and keeps copies that a page can
// put back in the editor.
func (app *application) scratchPromptImages(key string, files []*multipart.FileHeader) ([]agent.PromptImage, error) {
	images := make([]agent.PromptImage, 0, len(files))
	for _, header := range files {
		file, err := header.Open()
		if err != nil {
			return nil, err
		}
		data, err := io.ReadAll(file)
		file.Close()
		if err != nil {
			return nil, err
		}
		mimeType := header.Header.Get("Content-Type")
		source, err := app.scratch.keepImage(key, data, mimeType)
		if err != nil {
			return nil, err
		}
		images = append(images, agent.PromptImage{Data: data, MIMEType: mimeType, Size: int64(len(data)), Src: source})
	}
	return images, nil
}

func (app *application) scratchPromptImage(response http.ResponseWriter, request *http.Request) {
	image, ok := app.scratch.image(currentWorkspaceID(request), request.PathValue("token"))
	if !ok {
		http.NotFound(response, request)
		return
	}
	response.Header().Set("Content-Type", image.mimeType)
	_, _ = response.Write(image.data)
}

// ownsScratch tells whether path is the scratch session of the browser that asks. gripi commands and workers never
// reach a scratch session.
func (app *application) ownsScratch(request *http.Request, path string) bool {
	_, fromWorker := workerOf(request)
	return path != "" && !commandRequest(request) && !fromWorker && app.scratch.key(currentWorkspaceID(request)) == path
}

// openScratchSession answers with the session for the user's scratch window: with session, that saved scratch session;
// with incognito, a new incognito one; with new, a new saved one; and otherwise the one that the window showed last, or
// a new saved one when that one is gone. The window shows one session, so any other ends the incognito one.
func (app *application) openScratchSession(response http.ResponseWriter, request *http.Request) {
	if !parseForm(response, request) {
		return
	}
	app.scratch.changing.Lock()
	defer app.scratch.changing.Unlock()
	owner := currentWorkspaceID(request)
	path, fresh, incognito := request.FormValue("session"), request.FormValue("new") != "", request.FormValue("incognito") != ""
	if path != "" && !app.savedScratchSession(request, path) {
		http.NotFound(response, request)
		return
	}
	if current := app.scratch.session(owner); current != nil {
		// A second incognito one, such as from another tab, shows the one there is.
		if path == "" && !fresh && !app.scratchGone(current.key) && app.scratch.key(owner) == current.key {
			app.showScratchSession(response, request, current.key)
			return
		}
		if err := app.endScratchSession(owner, current); err != nil {
			writeInternalError(response, "end scratch session", err)
			return
		}
	}
	if incognito {
		if app.scratch.folders == nil {
			http.Error(response, "Incognito sessions are unavailable on this gateway.", http.StatusServiceUnavailable)
			return
		}
		key, err := app.startIncognitoSession(request, owner)
		if err != nil {
			app.writeActionRPCError(response, err)
			return
		}
		app.showScratchSession(response, request, key)
		return
	}
	if path == "" && !fresh {
		path = app.shownScratchSession(request)
	}
	if path == "" {
		var err error
		if path, err = app.newSavedScratchSession(request); err != nil {
			app.writeActionRPCError(response, err)
			return
		}
	}
	app.scratch.mu.Lock()
	app.scratch.shown[owner] = path
	app.scratch.mu.Unlock()
	app.showScratchSession(response, request, path)
}

// newSavedScratchSession returns the user's saved scratch session that is still empty, and starts one when there is none.
func (app *application) newSavedScratchSession(request *http.Request) (string, error) {
	folder, err := app.scratchFolder(request)
	if err != nil {
		return "", err
	}
	for _, pending := range app.pendingSessions.Entries() {
		// Read before the registration, as a start ends only once its client is registered.
		start := app.scratch.start(pending.Path)
		if pending.CWD == folder && (start != nil || app.rpcClients.Registered(pending.Path)) && !app.sessionStore.Exists(pending.Path) &&
			!app.sessionWorking(pending.Path) && (app.ownsSession == nil || app.ownsSession(request, pending.Path)) {
			if start == nil {
				app.chooseScratchModel(request, pending.Path)
			} else if start.ended() {
				app.startScratchPi(pending.Path, start)
			}
			return pending.Path, nil
		}
	}
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return "", err
	}
	raw := app.sessionStore.NewKey(folder)
	// Pi makes the session's folder only as it saves it, and a new gateway may have no sessions folder yet.
	if err := os.MkdirAll(filepath.Dir(raw), 0o777); err != nil {
		return "", err
	}
	key, ok := app.sessionStore.Canonical(raw)
	if !ok {
		return "", errors.New("the new scratch session's key is outside Pi's sessions folder")
	}
	if app.claimSession != nil {
		if _, err := app.claimSession(request, key); err != nil {
			return "", err
		}
	}
	app.pendingSessions.Remember(key, folder, "")
	app.startScratchPi(key, nil)
	return key, nil
}

// startScratchPi starts the Pi of the scratch session key in the background: for /scratch/open's new key with failed
// nil, or again while failed is still the key's start. Otherwise it returns the key's current start, nil once Pi is up,
// so nothing reserves a key again after its Pi started.
func (app *application) startScratchPi(key string, failed *scratchStart) *scratchStart {
	app.scratch.mu.Lock()
	defer app.scratch.mu.Unlock()
	if current := app.scratch.starts[key]; current != failed {
		return current
	}
	start := &scratchStart{done: make(chan struct{})}
	app.scratch.starts[key] = start
	go func() {
		// Deletion can't start while a prompt's lease is held, so the session stays as checked while its client is
		// created.
		release, err := app.promptAdmissions.tryPrompt(key)
		if err == nil {
			// One saved or deleted meanwhile, such as by another client, isn't a new quick session any more. Another
			// client's request can create the Pi first, through the same factory path, and the start follows that one.
			// A stopping gateway starts no Pi.
			for app.reservedScratch(key) {
				if err = app.stopping.Err(); err != nil {
					break
				}
				if _, err = app.rpcClients.EnsureClient(key); !errors.Is(err, agent.ErrClientStarting) {
					break
				}
				select {
				case <-app.stopping.Done():
				case <-time.After(50 * time.Millisecond):
				}
			}
			release()
		}
		if err != nil {
			logInternalError("start a new scratch session's Pi", err)
		}
		app.scratch.mu.Lock()
		// The session is an ordinary unsaved one once its Pi is up.
		if start.err = err; err == nil {
			delete(app.scratch.starts, key)
		}
		app.scratch.mu.Unlock()
		close(start.done)
	}()
	return start
}

// EndQuickSessionStarts ends the starts of new quick sessions' Pis, and answers the pages that wait for them, so that
// they don't hold the gateway's shutdown.
func (handler *Handler) EndQuickSessionStarts() {
	handler.app.stop()
}

// bootScratchPi waits until the Pi of a new scratch session is up, and gives it the model and thinking level last
// chosen in a scratch session. A stopping gateway ends the Pi, since a request that Pi got waits for its answer. Pi's
// request timeout bounds each step.
func (app *application) bootScratchPi(client agent.Client, user string) error {
	defer context.AfterFunc(app.stopping, func() { _ = client.Close() })()
	if _, err := client.State(app.stopping); err != nil {
		return err
	}
	// Read only now, as another scratch session may have chosen one while Pi started.
	model, _ := app.scratch.models.get(user)
	selector, ok := client.(agent.ModelSelector)
	if !ok || model.Provider == "" {
		return nil
	}
	_, err := selector.SetModel(app.stopping, model.Provider, model.ModelID, model.ThinkingLevel)
	if err == nil {
		return nil
	}
	logInternalError("start a new scratch session on the model last chosen in one", err)
	// Pi keeps its default model, such as when the chosen one is gone.
	if refusal(err) != nil {
		return nil
	}
	// A choice that ended Pi would end the next one's too, unless another was chosen since. A timeout doesn't tell, nor
	// does a Pi that the stopping gateway ended.
	if errors.Is(err, agent.ErrProcessExited) && app.stopping.Err() == nil {
		if err := app.scratch.models.forget(user, model); err != nil {
			logInternalError("forget the model last chosen in a scratch session", err)
		}
	}
	return err
}

// scratchPiReady answers once the Pi of a new scratch session is up, or with why it couldn't start, and asking again
// after a failure starts Pi again.
func (app *application) scratchPiReady(response http.ResponseWriter, request *http.Request) {
	if !parseForm(response, request) {
		return
	}
	key, ok := app.requireOwnedSession(response, request, request.FormValue("session"))
	if !ok {
		return
	}
	start := app.scratch.start(key)
	if start != nil && start.ended() {
		start = app.startScratchPi(key, start)
	}
	if start == nil {
		writeJSON(response, map[string]bool{"ready": true})
		return
	}
	select {
	case <-start.done:
	case <-app.stopping.Done():
		// At once, whatever the start still waits for, so that nothing holds the gateway's HTTP drain.
		writeJSONStatus(response, http.StatusBadGateway, map[string]any{"error": "Pi could not start: the gateway is stopping"})
		return
	case <-request.Context().Done():
		return
	}
	if start.err != nil {
		writeJSONStatus(response, http.StatusBadGateway, map[string]any{"error": "Pi could not start: " + start.err.Error()})
		return
	}
	writeJSON(response, map[string]bool{"ready": true})
}

// startIncognitoSession starts an incognito session for the owner, in a temporary folder.
func (app *application) startIncognitoSession(request *http.Request, owner string) (string, error) {
	variables, err := app.piEnvironment(app.environmentUser(request))
	if err != nil {
		return "", err
	}
	dir, err := app.scratch.folders.create()
	if err != nil {
		return "", err
	}
	// Pi writes long tool output to the OS's temporary folder, which the scratch session's folder holds instead.
	variables = append(variables, "TMPDIR="+filepath.Join(dir, "tmp"))
	start := func(cwd string) (agent.Client, error) {
		return app.adapter.StartInCWD(cwd, "", agent.StartOptions{Scratch: true, Env: variables, Diagnostics: app.rpcDiagnostics})
	}
	key, err := agent.StartNewSession(request.Context(), filepath.Join(dir, "work"), start, app.sessionStore, app.rpcClients, app.pendingSessions, func(key string) (func() error, error) {
		// The key is a scratch key before its client is registered, so that nothing starts a saved session under it.
		app.scratch.mu.Lock()
		app.scratch.byOwner[owner] = &scratchSession{key: key, dir: dir}
		app.scratch.mu.Unlock()
		return func() error {
			app.scratch.mu.Lock()
			delete(app.scratch.byOwner, owner)
			app.scratch.ended[key] = true
			app.scratch.mu.Unlock()
			return nil
		}, nil
	})
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	app.chooseScratchModel(request, key)
	return key, nil
}

// chooseScratchModel gives the scratch session key the model and thinking level last chosen in one.
func (app *application) chooseScratchModel(request *http.Request, key string) {
	user := app.environmentUser(request)
	model, err := app.scratch.models.get(user)
	if err == nil && model.Provider != "" {
		err = app.withSynchronizedClient(request, key, func(client agent.Client) error {
			return agent.ChooseForNewSession(request.Context(), client, agent.LiveStatus{Provider: model.Provider, ModelID: model.ModelID, ThinkingLevel: model.ThinkingLevel}, "")
		})
	}
	if err != nil {
		// The session keeps Pi's default model, such as when the one chosen is gone.
		logInternalError("start the scratch session on the model last chosen in one", err)
	}
	// A choice that cost the session its Pi would cost the next one its Pi too.
	if err != nil && app.scratchGone(key) {
		if err := app.scratch.models.set(user, scratchModel{}); err != nil {
			logInternalError("forget the model last chosen in a scratch session", err)
		}
	}
}

// continueScratchSession continues the user's scratch session fork_from in a folder, as Pi's fork of it there, which Pi
// saves, and ends the scratch session. A saved one moves there as any session does. Pi CLI can't save a session that
// it keeps only in memory.
func (app *application) continueScratchSession(response http.ResponseWriter, request *http.Request) {
	if !parseForm(response, request) {
		return
	}
	cwd, message, valid := validatedCWD(request.FormValue("cwd"), app.config.Home)
	// There, it would be a scratch session again, or one that no list shows.
	if valid && app.scratch.inRoot(cwd) {
		message, valid = "Pick a folder outside the quick sessions' folder.", false
	}
	if !valid {
		writeJSONStatus(response, http.StatusUnprocessableEntity, map[string]any{"valid": false, "error": message})
		return
	}
	if app.savedScratchSession(request, request.FormValue("fork_from")) {
		app.newSessionAtCWD(response, request)
		return
	}
	app.scratch.changing.Lock()
	defer app.scratch.changing.Unlock()
	owner := currentWorkspaceID(request)
	session := app.scratch.session(owner)
	// A page of a scratch session that has ended, such as in another tab, doesn't continue the next one.
	if session == nil || session.key != request.FormValue("fork_from") || !app.ownsScratch(request, session.key) {
		app.writeRequestError(response, request, http.StatusNotFound, errScratchGone.Message)
		return
	}
	// No prompt starts while Pi copies the session, which would leave the prompt out of the copy.
	_, release, err := app.promptAdmissions.navigate(func() (string, error) { return session.key, nil })
	if app.writeRPCError(response, err) {
		return
	}
	defer release()
	if app.sessionWorking(session.key) {
		writeJSONStatus(response, http.StatusConflict, map[string]any{"error": "Session is busy"})
		return
	}
	// The scratch session's folder, which only its user reads, goes with it.
	saved := filepath.Join(session.dir, "session.jsonl")
	defer os.Remove(saved)
	err = app.scratchHistory(request.Context(), session.key, func(history agent.MemoryHistory) error {
		return history.SaveMemorySession(request.Context(), saved)
	})
	if refused := refusal(err); refused != nil {
		writeJSONStatus(response, http.StatusConflict, map[string]any{"error": refused.Message})
		return
	}
	if app.writeActionRPCError(response, err) {
		return
	}
	// The page goes to the new session, which a sidebar filtered by another project wouldn't show.
	request.Form.Del("project")
	path, err := app.startNewSession(request, cwd, saved, "")
	if app.writeActionRPCError(response, err) {
		return
	}
	if err := app.endScratchSession(owner, session); err != nil {
		logInternalError("end the scratch session that continued in a folder", err)
	}
	app.redirectToNewSession(response, request, path, "")
}

// endScratchSession stops the session's Pi, even while it works, and removes its folder. The caller holds
// scratch.changing. When it fails, the session stays ending, and ending it again can finish.
func (app *application) endScratchSession(owner string, session *scratchSession) error {
	app.scratch.mu.Lock()
	app.scratch.ended[session.key] = true
	app.scratch.mu.Unlock()
	if _, err := app.rpcClients.CloseClient(session.key); err != nil {
		return err
	}
	if err := os.RemoveAll(session.dir); err != nil {
		return err
	}
	app.pendingSessions.Forget(session.key)
	app.scratch.mu.Lock()
	if app.scratch.byOwner[owner] == session {
		delete(app.scratch.byOwner, owner)
	}
	app.scratch.mu.Unlock()
	return nil
}

// endScratchSessions ends every scratch session, as the gateway stops.
func (app *application) endScratchSessions() error {
	app.scratch.changing.Lock()
	defer app.scratch.changing.Unlock()
	app.scratch.mu.Lock()
	sessions := make(map[string]*scratchSession, len(app.scratch.byOwner))
	for owner, session := range app.scratch.byOwner {
		sessions[owner] = session
	}
	app.scratch.mu.Unlock()
	var err error
	for owner, session := range sessions {
		err = errors.Join(err, app.endScratchSession(owner, session))
	}
	if app.scratch.folders != nil {
		err = errors.Join(err, app.scratch.folders.Close())
	}
	return err
}

// showScratchSession sends the browser to the scratch session's page, which the scratch overlay shows.
func (app *application) showScratchSession(response http.ResponseWriter, request *http.Request, key string) {
	target := "/?" + url.Values{"scratch": {"1"}, "session": {key}, "session_only": {"1"}}.Encode()
	if wantsJSON(request) {
		writeJSON(response, map[string]string{"session": key, "redirect": target})
		return
	}
	http.Redirect(response, request, target, http.StatusSeeOther)
}
