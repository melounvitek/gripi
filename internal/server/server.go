package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"embed"
	"errors"
	"flag"
	"fmt"
	"html/template"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/melounvitek/gripi/internal/access"
	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/config"
	"github.com/melounvitek/gripi/internal/environment"
	"github.com/melounvitek/gripi/internal/hermesdashboard"
	"github.com/melounvitek/gripi/internal/keyedlock"
	"github.com/melounvitek/gripi/internal/push"
	"github.com/melounvitek/gripi/internal/rendering"
	"github.com/melounvitek/gripi/internal/resource"
	"github.com/melounvitek/gripi/internal/sessions"
	"github.com/melounvitek/gripi/internal/state"
	"github.com/melounvitek/gripi/internal/update"
)

//go:embed templates/*.html
var templateFiles embed.FS

type application struct {
	config                  config.Config
	adapter                 agent.Adapter
	templates               *template.Template
	browserStore            *access.BrowserStore
	workspaceStore          *access.WorkspaceStore
	ownershipStore          *access.WorkspaceOwnershipStore
	environment             *environment.Store
	workspaceSecret         string
	pushIdentity            *push.VAPIDIdentity
	pushSubscriptions       *push.SubscriptionStore
	pushNotifier            pushNotifier
	notificationPresence    *notificationPresence
	accessLimiter           *access.RateLimiter
	adminLimiter            *access.RateLimiter
	newBrowserToken         func() (string, error)
	instanceID              string
	sessionStore            agent.Store
	gatewayState            *sessions.GatewayState
	markdown                *rendering.Markdown
	heavyRequests           chan struct{}
	imageRequests           chan struct{}
	promptUploads           chan struct{}
	fdRequests              chan struct{}
	unknownBodySpools       chan struct{}
	sessionHashesMu         sync.Mutex
	knownSessionHashes      map[string]bool
	sessionHashesAt         time.Time
	rpcClients              *agent.Registry
	newRPCClient            func(cwd, userID, forkFrom, agentName string) (agent.Client, error)
	rpcDiagnostics          *agent.Diagnostics
	pendingSessions         *agent.PendingSessionRegistry
	pendingRemapMu          sync.Mutex
	imagePromptLocks        keyedlock.Mutexes
	promptAdmissions        sessionAdmissions
	sessionMutationLocks    keyedlock.Mutexes
	guard                   agent.Guard
	rpcMaintenance          *agent.Maintenance
	completionNotifications *completionNotifier
	subSessionReports       subSessionReports
	resourceMonitor         resourceMonitor
	updateCoordinator       updateCoordinator
	desktopAppOutdated      func(context.Context, string) bool
	ownsSession             func(*http.Request, string) bool
	claimSession            func(*http.Request, string) (bool, error)
	releaseSession          func(*http.Request, string) error
	sudoRequests            sudoRequests
	pcLinks                 pcLinks
	// workers move sessions to workers and back, which gripi commands can't ask for when it is nil.
	workers Workers
	// workerWaits name the sessions on this machine that the moves and returns of sessions wait for, by the moving
	// session, and failedRestarts start the new sessions again that a move or return couldn't, with what was chosen
	// in them.
	workerWaitsMu  sync.Mutex
	workerWaits    map[string]string
	failedRestarts map[string]func(context.Context) error
	// voice reaches Hermes's dashboard for voice conversations, which are off when it is nil.
	voice   *hermesdashboard.Client
	hermes  hermesConversation
	scratch scratchSessions
	// stopping is done once stop cancels it, as the gateway starts to stop, which ends the starts of new scratch
	// sessions' Pis.
	stopping context.Context
	stop     context.CancelFunc
	// piSearches are the hidden Pis that the sidebar's search asks for sessions.
	piSearches piSearches
	// commandRoutes serve gripi commands, as Local does, and the reports to parent sessions.
	commandRoutes http.Handler
}

var errSessionFolderMissing = &agent.SyncBlockedError{Mode: agent.SyncFolderMissing, Message: "This session’s folder no longer exists. Move it to another folder to keep working."}

func (app *application) sessionFolderMissing(path string) bool {
	session, found := app.sessionStore.Session(path)
	return found && session.FolderMissing
}

func logInternalError(operation string, err error) {
	log.Printf("%s: %v", operation, err)
}

func writeInternalError(response http.ResponseWriter, operation string, err error) {
	logInternalError(operation, err)
	writeText(response, http.StatusInternalServerError, "Internal Server Error")
}

type Handler struct {
	next            http.Handler
	local           http.Handler
	app             *application
	closeMu         sync.Mutex
	closed          bool
	maintenanceDone chan struct{}
}

func (handler *Handler) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	handler.next.ServeHTTP(response, request)
}

// Local serves gripi commands. It skips browser authentication, so it must only
// be exposed on a socket that the gateway's own user can open. In multi-user
// mode it acts for the user whose token a request carries.
func (handler *Handler) Local() http.Handler {
	return handler.local
}

func (handler *Handler) Close(ctx context.Context) error {
	handler.closeMu.Lock()
	defer handler.closeMu.Unlock()
	if handler.closed {
		return nil
	}
	// Before anything that may run out of time, so that nothing waits for a new quick session's Pi.
	handler.app.stop()
	if handler.app.sessionStore != nil {
		if err := handler.app.sessionStore.SaveCache(); err != nil {
			logInternalError("save session metadata cache", err)
		}
	}
	if handler.app.updateCoordinator != nil {
		if err := handler.app.updateCoordinator.Close(ctx); err != nil {
			return err
		}
	}
	if handler.app.rpcMaintenance != nil && handler.maintenanceDone == nil {
		handler.maintenanceDone = make(chan struct{})
		go func() {
			handler.app.rpcMaintenance.Stop()
			close(handler.maintenanceDone)
		}()
	}
	// Their Pis run in scratch session folders.
	handler.app.piSearches.stop()
	if err := handler.app.piSearches.wait(ctx); err != nil {
		return err
	}
	if err := handler.app.rpcClients.Shutdown(ctx); err != nil {
		return err
	}
	if err := handler.app.endScratchSessions(); err != nil {
		logInternalError("end scratch sessions", err)
	}
	if handler.app.completionNotifications != nil {
		if err := handler.app.completionNotifications.Close(ctx); err != nil {
			return err
		}
	}
	if handler.maintenanceDone != nil {
		select {
		case <-handler.maintenanceDone:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	// The adapter saves what its guard knows about sessions, which must wait until their clients have stopped.
	if handler.app.adapter != nil {
		if err := handler.app.adapter.Close(); err != nil {
			return err
		}
	}
	handler.closed = true
	return nil
}

func NewHandler(cfg config.Config, files fs.FS, adapter agent.Adapter) (http.Handler, error) {
	return newHandler(cfg, files, adapter, randomBrowserToken)
}

func newHandler(cfg config.Config, files fs.FS, adapter agent.Adapter, newBrowserToken func() (string, error)) (http.Handler, error) {
	public, err := fs.Sub(files, "public")
	if err != nil {
		return nil, fmt.Errorf("open embedded public files: %w", err)
	}
	markdown := rendering.NewMarkdown()
	templates, err := template.New("").Funcs(templateFunctions(markdown)).ParseFS(templateFiles, "templates/*.html")
	if err != nil {
		return nil, fmt.Errorf("parse templates: %w", err)
	}
	instanceID, err := randomBrowserToken()
	if err != nil {
		return nil, fmt.Errorf("generate gateway instance ID: %w", err)
	}
	workspaceSecret := ""
	if cfg.MultiUserMode {
		workspaceSecret, err = access.NewWorkspaceSecretStore(cfg.WorkspaceSecretPath).Secret()
		if err != nil {
			return nil, fmt.Errorf("load workspace secret: %w", err)
		}
	}

	pushIdentity := push.NewVAPIDIdentity(cfg.WebPushVAPIDPath)
	pushSubscriptions := push.NewSubscriptionStore(cfg.PushSubscriptionsPath)
	pushDelivery := push.NewWebPushDelivery(pushIdentity, "https://github.com/melounvitek/gripi", &http.Client{Timeout: 15 * time.Second})
	store := adapter.Store()

	app := &application{
		config:               cfg,
		adapter:              adapter,
		templates:            templates,
		browserStore:         access.NewBrowserStore(cfg.BrowserAccessPath),
		workspaceStore:       access.NewWorkspaceStore(cfg.WorkspaceAccessPath),
		ownershipStore:       access.NewWorkspaceOwnershipStore(cfg.WorkspaceOwnershipPath, store),
		environment:          environment.NewStore(cfg.EnvironmentPath),
		workspaceSecret:      workspaceSecret,
		pushIdentity:         pushIdentity,
		pushSubscriptions:    pushSubscriptions,
		pushNotifier:         push.NewNotifier(pushSubscriptions, pushDelivery),
		notificationPresence: newNotificationPresence(time.Now),
		accessLimiter:        access.NewRateLimiter(30, time.Minute),
		adminLimiter:         access.NewRateLimiter(10, 5*time.Minute),
		newBrowserToken:      newBrowserToken,
		instanceID:           instanceID,
		sessionStore:         store,
		gatewayState:         sessions.NewGatewayState(cfg.ReadStatePath, cfg.PinnedSessionsPath, store),
		markdown:             markdown,
		heavyRequests:        make(chan struct{}, 2),
		imageRequests:        make(chan struct{}, 2),
		promptUploads:        make(chan struct{}, 2),
		fdRequests:           make(chan struct{}, 4),
		unknownBodySpools:    make(chan struct{}, unknownBodySpoolLimit),
		knownSessionHashes:   make(map[string]bool),
		pendingSessions:      agent.NewPendingSessionRegistry(nil),
		scratch:              scratchSessions{root: scratchRoot(cfg.ScratchRoot), byOwner: make(map[string]*scratchSession), shown: make(map[string]string), ended: make(map[string]bool), starts: make(map[string]*scratchStart), models: scratchModels{file: state.NewFile(cfg.ScratchModelPath)}},
	}
	app.stopping, app.stop = context.WithCancel(context.Background())
	if app.scratch.folders, err = openScratchFolders(os.TempDir()); err != nil {
		logInternalError("open scratch session folders", err)
	}
	// Leftovers of the removed session tags, in Gripi's state folder.
	if cfg.ReadStatePath != "" {
		for _, name := range []string{"session-tags.json", "tag-colors.json"} {
			if err := os.Remove(filepath.Join(filepath.Dir(cfg.ReadStatePath), name)); err != nil && !errors.Is(err, fs.ErrNotExist) {
				logInternalError("remove "+name, err)
			}
		}
	}
	if cfg.HermesDashboardURL != "" {
		app.voice = hermesdashboard.New(cfg.HermesDashboardURL, cfg.HermesDashboardUsername, cfg.HermesDashboardPassword)
	}
	if cfg.ReadStatePath != "" {
		existing, err := app.pageStore().Sessions()
		if err != nil {
			return nil, fmt.Errorf("list existing projects: %w", err)
		}
		if err := store.SaveCache(); err != nil {
			logInternalError("save session metadata cache", err)
		}
		if _, err := app.gatewayState.ProjectCWDs(existing); err != nil {
			return nil, err
		}
	}
	diagnostics := &agent.Diagnostics{Enabled: cfg.RPCDiagnosticsEnabled, Writer: os.Stderr}
	app.rpcDiagnostics = diagnostics
	app.completionNotifications = newCompletionNotifier(app)
	app.sudoRequests.notify = app.notifySudo
	app.subSessionReports.app = app
	observe := func(client agent.Client, lifecycle agent.Lifecycle) {
		// The notifier asks whether a settled run owes a report before the reports take it.
		app.completionNotifications.Observe(client, lifecycle)
		app.subSessionReports.Observe(client, lifecycle)
	}
	app.rpcClients = agent.NewRegistry(func(sessionPath string) (agent.Client, error) {
		// Pi would save a scratch session that it started again.
		if app.scratch.contains(sessionPath) {
			return nil, errScratchGone
		}
		// Pi exits at once when a session's folder is gone, so such a session stays read-only.
		if app.sessionFolderMissing(sessionPath) {
			return nil, errSessionFolderMissing
		}
		owner := ""
		if cfg.MultiUserMode {
			var err error
			if owner, err = app.ownershipStore.Owner(sessionPath); err != nil {
				return nil, err
			}
		}
		variables, err := app.piEnvironment(owner)
		if err != nil {
			return nil, err
		}
		cwd, _ := app.pendingSessions.CWD(sessionPath)
		client, err := adapter.Start(sessionPath, agent.StartOptions{CWD: cwd, Env: variables, Diagnostics: diagnostics, Observe: observe})
		// A new scratch session's Pi starts on the model last chosen in one, before anyone reaches it.
		if err != nil || !app.reservedScratch(sessionPath) {
			return client, err
		}
		if err := app.bootScratchPi(client, owner); err != nil {
			_ = client.Close()
			return nil, err
		}
		return client, nil
	}, nil)
	app.rpcClients.SetDiagnostics(diagnostics)
	app.newRPCClient = func(cwd, userID, forkFrom, agentName string) (agent.Client, error) {
		variables, err := app.piEnvironment(userID)
		if err != nil {
			return nil, err
		}
		return adapter.StartInCWD(cwd, forkFrom, agent.StartOptions{Agent: agentName, Env: variables, Diagnostics: diagnostics, Observe: observe})
	}
	if app.guard, err = adapter.Guard(app.rpcClients); err != nil {
		return nil, err
	}
	if cfg.MultiUserMode {
		app.ownsSession = func(request *http.Request, path string) bool {
			if app.scratch.contains(path) {
				return app.ownsScratch(request, path)
			}
			owned, err := app.ownershipStore.OwnedBy(path, currentWorkspaceID(request))
			return err == nil && owned
		}
		app.claimSession = func(request *http.Request, path string) (bool, error) {
			return app.ownershipStore.Claim(path, currentWorkspaceID(request))
		}
		app.releaseSession = func(request *http.Request, path string) error {
			return app.ownershipStore.Release(path, currentWorkspaceID(request))
		}
	}
	app.resourceMonitor = resource.NewMonitor()
	directory, err := os.Getwd()
	if err != nil {
		return nil, fmt.Errorf("find gateway working directory: %w", err)
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("find gateway executable: %w", err)
	}
	checkout, err := update.DiscoverCheckout(executable, directory, !cfg.Production || flag.Lookup("test.v") != nil)
	if err != nil {
		return nil, fmt.Errorf("find gateway checkout: %w", err)
	}
	updater := update.NewUpdater(checkout)
	updater.AdmitCutover = app.rpcClients.DrainIfIdle
	updater.ResumeCutover = func() { app.rpcClients.ResumeAfterFailedShutdown() }
	app.desktopAppOutdated = updater.DesktopAppOutdated
	app.updateCoordinator = update.NewCoordinator(updater, app.requestGatewayRestart, app.rpcClients.BusySessionCount, app.rpcClients.DrainIfIdle)
	if cfg.RPCIdleTimeout > 0 && cfg.RPCIdleSweep > 0 {
		app.rpcMaintenance, _ = agent.NewMaintenance(cfg.RPCIdleSweep, app.cleanupIdleRPCClients, agent.LogMaintenanceError(os.Stderr))
		app.rpcMaintenance.Start(context.Background())
	}
	mux := http.NewServeMux()
	assets := filesOnly(public, gzipText(public, http.StripPrefix("/", http.FileServerFS(public))))
	mux.Handle("GET /assets/", noStore(assets))
	mux.Handle("GET /apple-touch-icon.png", noStore(assets))
	app.registerBrowserAccessRoutes(mux)
	app.registerWorkspaceRoutes(mux)
	app.registerPWARoutes(mux)
	app.registerPushRoutes(mux)
	app.registerOperationalRoutes(mux)
	app.registerSessionRoutes(mux)
	app.registerActionRoutes(mux)
	app.registerEnvironmentRoutes(mux)
	app.registerWorkerRoutes(mux)
	app.registerScratchRoutes(mux)
	app.registerPiSearchRoutes(mux)
	app.registerPCRoutes(mux)
	if cfg.HermesPath != "" {
		app.registerHermesRoutes(mux)
	}
	if app.voice != nil {
		app.registerVoiceRoutes(mux)
	}

	handler := app.refuseScratchRoutes(mux)
	handler = app.enforceWorkspaceAccess(handler)
	handler = app.enforceBrowserAccess(handler)
	handler = app.protectUnsafeRequestOrigin(handler)
	handler = app.enforceSecureRemoteTransport(handler)
	handler = app.securityHeaders(handler)
	handler = app.authorizeHost(handler)
	handler = app.limitRequestBody(handler)
	gateway := &Handler{next: handler, app: app}
	local := http.NewServeMux()
	app.registerLocalRoutes(local)
	commands := commandRequests(local)
	if cfg.MultiUserMode {
		commands = app.commandUser(commands)
	}
	socket := http.NewServeMux()
	// sudo's askpass program has only the token that the route checks, and no user token.
	socket.HandleFunc("POST /sudo/askpass", app.sudoAskpass)
	socket.Handle("/", commands)
	gateway.local = app.limitRequestBody(socket)
	app.commandRoutes = commands
	return gateway, nil
}

type restartRegistry interface {
	Shutdown(context.Context) error
	ResumeAfterFailedShutdown() bool
}

func (app *application) requestGatewayRestart(ctx context.Context) error {
	return requestGatewayRestart(ctx, app.config.RestartPath, app.rpcClients, func() error {
		process, err := os.FindProcess(os.Getpid())
		if err != nil {
			return err
		}
		return process.Signal(os.Interrupt)
	})
}

func requestGatewayRestart(ctx context.Context, path string, registry restartRegistry, shutdown func() error) error {
	shutdownSent := false
	err := update.RequestRestart(ctx, path, registry, func() error {
		if err := shutdown(); err != nil {
			return err
		}
		shutdownSent = true
		return nil
	})
	if err != nil && !shutdownSent && ctx.Err() == nil {
		registry.ResumeAfterFailedShutdown()
	}
	return err
}

func filesOnly(root fs.FS, next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		file, err := fs.Stat(root, strings.TrimPrefix(request.URL.Path, "/"))
		if err != nil || file.IsDir() {
			http.NotFound(response, request)
			return
		}
		next.ServeHTTP(response, request)
	})
}

// Packed, scripts and styles are about a quarter of the size. They are chosen by extension, not by MIME type, because the type of .js depends on the host's mime.types.
// A request with Range is left to the file server, so its offsets still count bytes of the unpacked file.
func gzipText(root fs.FS, next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		extension := filepath.Ext(request.URL.Path)
		if (extension != ".js" && extension != ".mjs" && extension != ".css") || request.Header.Get("Range") != "" || !strings.Contains(request.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(response, request)
			return
		}
		contents, err := fs.ReadFile(root, strings.TrimPrefix(request.URL.Path, "/"))
		if err != nil {
			next.ServeHTTP(response, request)
			return
		}
		var packed bytes.Buffer
		writer := gzip.NewWriter(&packed)
		_, _ = writer.Write(contents)
		_ = writer.Close()
		response.Header().Set("Content-Type", mime.TypeByExtension(extension))
		response.Header().Set("Content-Encoding", "gzip")
		response.Header().Set("Vary", "Accept-Encoding")
		response.Header().Set("Content-Length", strconv.Itoa(packed.Len()))
		_, _ = response.Write(packed.Bytes())
	})
}

// Imported modules have unversioned URLs, and a browser restoring a page from history reuses cached copies without
// revalidating them, so after a gateway update it would run old modules unless they are never stored.
func noStore(next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Cache-Control", "no-store")
		next.ServeHTTP(response, request)
	})
}
