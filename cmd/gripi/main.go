package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	gripi "github.com/melounvitek/gripi"
	"github.com/melounvitek/gripi/internal/agent"
	"github.com/melounvitek/gripi/internal/agent/hermes"
	"github.com/melounvitek/gripi/internal/agent/pi"
	"github.com/melounvitek/gripi/internal/config"
	"github.com/melounvitek/gripi/internal/hermesdashboard"
	gateway "github.com/melounvitek/gripi/internal/server"
	remote "github.com/melounvitek/gripi/internal/worker"
	"github.com/melounvitek/gripi/internal/worker/view"
)

func main() {
	// gripi worker enter and serve start gripi again to enter the private view on a worker.
	view.Init()
	// The gateway runs gripi as sudo's askpass program, which gets only sudo's prompt.
	if os.Getenv("GRIPI_SUDO_TOKEN") != "" {
		os.Exit(answerSudoPrompt(os.Args[1:], os.Stdout, os.Stderr))
	}
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func serve() error {
	cfg, err := config.Load(os.Environ())
	if err != nil {
		return err
	}
	handler, workers, err := newGateway(cfg, remote.Options{})
	if err != nil {
		return err
	}

	server := newHTTPServer(handler)
	listener, err := net.Listen("tcp", cfg.Address)
	if err != nil {
		return err
	}
	var localServer *http.Server
	if local, ok := handler.(interface{ Local() http.Handler }); ok && local.Local() != nil {
		if localServer, err = startLocalServer(local.Local(), cfg.SocketPath); err != nil {
			log.Printf("gripi commands are unavailable: %v", err)
		}
	}
	_, missingPi := exec.LookPath(cfg.PiCommand[0])
	if missingPi == nil && len(cfg.PiCommand) > 1 && !strings.HasPrefix(cfg.PiCommand[1], "-") {
		// With GRIPI_NODE and GRIPI_PI, Pi's script follows the Node executable.
		_, missingPi = os.Stat(cfg.PiCommand[1])
	}
	if missingPi != nil {
		log.Printf("Warning: Pi was not found (%v). Sessions cannot start until Pi is installed (https://pi.dev/).", missingPi)
	}
	if cfg.HermesPath != "" {
		if _, err := exec.LookPath(cfg.HermesPath); err != nil {
			log.Printf("Warning: Hermes was not found (%v). Hermes sessions are unavailable until GRIPI_HERMES names it.", err)
		}
	}

	shutdownSignal, stopSignals := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stopSignals()
	serveErrors := make(chan error, 1)
	go func() {
		log.Printf("Gripi listening on %s", startupAddress(cfg.Address))
		serveErrors <- server.Serve(listener)
	}()

	exitCode := 0
	select {
	case err := <-serveErrors:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("gateway server: %v", err)
			exitCode = 1
		}
	case <-shutdownSignal.Done():
		if err := listener.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			log.Printf("close gateway listener: %v", err)
		}
		// The desktop app's poll and the gripi pc requests that wait for it would hold the drains.
		if pc, ok := handler.(interface{ EndPCLink() }); ok {
			pc.EndPCLink()
		}
		// A search that Pi runs for the sidebar would hold the drain too.
		if searches, ok := handler.(interface{ EndPiSearches() }); ok {
			searches.EndPiSearches()
		}
		// So would a page that waits for a new quick session's Pi.
		if starts, ok := handler.(interface{ EndQuickSessionStarts() }); ok {
			starts.EndQuickSessionStarts()
		}
		// Both listeners stop before either drains: a request accepted
		// during a drain would lose its Pi process moments later.
		if localServer != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := localServer.Shutdown(ctx); err != nil {
				log.Printf("gripi command socket shutdown: %v", err)
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			log.Printf("gateway shutdown: %v", err)
		}
		if err := <-serveErrors; err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			log.Printf("gateway server: %v", err)
		}
	}
	if closer, ok := handler.(interface{ Close(context.Context) error }); ok {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := closer.Close(ctx); err != nil {
			log.Printf("close RPC clients: %v", err)
			exitCode = 1
		}
	}
	// The workers stop their sessions' processes once the connections close.
	if workers != nil {
		workers.Close()
	}
	if exitCode != 0 {
		os.Exit(exitCode)
	}
	return nil
}

// newGateway returns the gateway's handler, and the workers that run the sessions placed on them, connecting to them
// with the options of connection; or no workers while the previous version of Gripi has repositories on them.
func newGateway(cfg config.Config, connection remote.Options) (http.Handler, *remote.Manager, error) {
	var workers *remote.Manager
	piAdapter, err := newPiAdapter(cfg, func(process agent.Process) (*exec.Cmd, func(), error) {
		if workers == nil {
			return nil, nil, nil
		}
		return workers.Launch(process)
	})
	if err != nil {
		return nil, nil, err
	}
	handler, err := gateway.NewHandler(cfg, gripi.WebFiles, newAdapter(cfg, piAdapter))
	if err != nil {
		return nil, nil, err
	}
	if workers, err = newWorkers(cfg, piAdapter, handler, connection); errors.Is(err, remote.ErrPreviousPlacements) {
		log.Printf("Workers are unavailable: %v", err)
		return handler, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	handler.(interface{ SetWorkers(gateway.Workers) }).SetWorkers(gatewayWorkers{workers, cfg.WorkersPath})
	return handler, workers, nil
}

// newAdapter returns Pi's adapter alone, unless GRIPI_HERMES adds Hermes next to it.
func newAdapter(cfg config.Config, piAdapter *pi.Adapter) agent.Adapter {
	if cfg.HermesPath == "" {
		return piAdapter
	}
	options := hermes.Options{Path: cfg.HermesPath, Home: cfg.HermesCWD, IdleTimeout: cfg.RPCIdleTimeout, StateDir: stateDir(cfg)}
	// The files that Hermes shares are on its machine, which its dashboard reads also when it isn't the gateway's.
	if cfg.HermesDashboardURL != "" {
		options.ReadFile = hermesdashboard.New(cfg.HermesDashboardURL, cfg.HermesDashboardUsername, cfg.HermesDashboardPassword).ReadFile
	}
	return agent.NewRouter(
		agent.RoutedAgent{Name: "pi", Adapter: piAdapter},
		agent.RoutedAgent{Name: "hermes", Adapter: hermes.New(options)},
	)
}

// newPiAdapter returns Pi's adapter, which starts each session's Pi with launcher when it is set.
func newPiAdapter(cfg config.Config, launcher agent.Launcher) (*pi.Adapter, error) {
	extension, err := fs.ReadFile(gripi.WebFiles, "pi_extensions/gripi-tree.ts")
	if err != nil {
		return nil, fmt.Errorf("read embedded Pi extension: %w", err)
	}
	workerExtension, err := fs.ReadFile(gripi.WebFiles, "pi_extensions/gripi-worker.ts")
	if err != nil {
		return nil, fmt.Errorf("read embedded Pi extension: %w", err)
	}
	var skill []byte
	if cfg.SkillEnabled {
		if skill, err = fs.ReadFile(gripi.WebFiles, "pi_skills/gripi/SKILL.md"); err != nil {
			return nil, fmt.Errorf("read embedded Pi skill: %w", err)
		}
	}
	return pi.New(pi.Options{
		Command: cfg.PiCommand, AgentDir: cfg.PiAgentDir, AutoApproveProjects: cfg.AutoApproveProjects, Extension: extension,
		WorkerExtension: workerExtension, Skill: skill, SessionsRoot: cfg.SessionsRoot, Home: cfg.Home, StateDir: stateDir(cfg), Launcher: launcher,
	}), nil
}

// stateDir is where the adapters keep their state, which lives with the gateway's.
func stateDir(cfg config.Config) string {
	if cfg.ReadStatePath == "" {
		return ""
	}
	return filepath.Dir(cfg.ReadStatePath)
}

// startupAddress is the URL to open where localhost reaches the gateway. Other
// binds keep host:port, because the gateway refuses remote plain HTTP and hosts
// that are not permitted.
func startupAddress(address string) string {
	host, port, _ := net.SplitHostPort(address)
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return "http://localhost:" + port
	}
	return address
}

const (
	// Ten minutes keeps the 64 MiB upload contract usable down to roughly 110 KiB/s on VPN links.
	serverReadTimeout = 10 * time.Minute
	serverIdleTimeout = 2 * time.Minute
)

func newHTTPServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       serverReadTimeout,
		IdleTimeout:       serverIdleTimeout,
	}
}

// startLocalServer serves gripi commands on a socket that only the gateway's
// user can open, which stands in for browser authentication.
func startLocalServer(handler http.Handler, path string) (*http.Server, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		connection, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			connection.Close()
			return nil, fmt.Errorf("another gateway is listening on %s", path)
		}
		// Only a refused connection proves that no gateway is listening.
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	previous := syscall.Umask(0177)
	listener, err := net.Listen("unix", path)
	syscall.Umask(previous)
	if err != nil {
		return nil, err
	}
	server := newHTTPServer(handler)
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("gripi command socket: %v", err)
		}
	}()
	return server, nil
}

func ensurePassword() error {
	path, err := settingsPath()
	if err != nil {
		return err
	}
	value := make([]byte, 12)
	if _, err := rand.Read(value); err != nil {
		return err
	}
	password, added, err := addSetting(path, "GRIPI_ADMIN_PASSWORD", hex.EncodeToString(value))
	if err != nil {
		return err
	}
	if !added {
		if password == "" {
			return fmt.Errorf("GRIPI_ADMIN_PASSWORD is empty in %s; remove the line or set a password", path)
		}
		return nil
	}
	fmt.Printf("Generated GRIPI_ADMIN_PASSWORD in %s\nAdmin password: %s\nYou should change it by editing %s\n", path, password, path)
	return nil
}

// askInstanceName asks on the terminal, because the installer runs setup with itself as the input, and Mise may hold
// back output until a line ends.
func askInstanceName() error {
	var terminal io.ReadWriter
	if tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0); err == nil {
		defer tty.Close()
		terminal = tty
	}
	return ensureInstanceName(terminal, os.Stdout)
}

func ensureInstanceName(terminal io.ReadWriter, stdout io.Writer) error {
	path, err := settingsPath()
	if err != nil {
		return err
	}
	contents, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if _, found := setting(contents, "GRIPI_INSTANCE_NAME"); found {
		return nil
	}
	hostname := config.Hostname()
	answer := ""
	if terminal != nil {
		fmt.Fprintf(terminal, "Name of this Gripi instance, shown on apps installed from a browser [%s]: ", hostname)
		answer, _ = bufio.NewReader(terminal).ReadString('\n')
	}
	name := strings.TrimSpace(answer)
	if name == "" {
		name = hostname
	}
	if _, added, err := addSetting(path, "GRIPI_INSTANCE_NAME", name); err != nil || !added {
		return err
	}
	fmt.Fprintf(stdout, "Saved GRIPI_INSTANCE_NAME=%s in %s\n", name, path)
	return nil
}

// settingsPath is the gateway's env file.
func settingsPath() (string, error) {
	home := os.Getenv("HOME")
	if home == "" {
		return "", errors.New("HOME is required")
	}
	configDirectory := os.Getenv("GRIPI_CONFIG_DIR")
	if configDirectory == "" {
		configDirectory = filepath.Join(home, ".config", "gripi")
	}
	path := os.Getenv("GRIPI_ENV_PATH")
	if path == "" {
		path = filepath.Join(configDirectory, "env")
	}
	return path, nil
}

// addSetting adds name=value to the env file unless the file sets name already, and returns the value the file sets.
func addSetting(path, name, value string) (string, bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return "", false, err
	}
	// Writing through a link keeps an env file that is linked in, such as from dotfiles.
	if target, err := filepath.EvalSymlinks(path); err == nil {
		path = target
	}
	unlock, err := lockPasswordFile(path)
	if err != nil {
		return "", false, err
	}
	defer unlock()

	contents, err := os.ReadFile(path)
	missing := errors.Is(err, fs.ErrNotExist)
	if err != nil && !missing {
		return "", false, err
	}
	if !missing {
		if err := os.Chmod(path, 0600); err != nil {
			return "", false, err
		}
	}
	if current, found := setting(contents, name); found {
		return current, false, nil
	}

	addition := ""
	if len(contents) > 0 && contents[len(contents)-1] != '\n' {
		addition = "\n"
	}
	addition += name + "=" + value + "\n"
	if err := writePasswordFile(path, contents, addition); err != nil {
		return "", false, err
	}
	if err := os.Chmod(path, 0600); err != nil {
		return "", false, err
	}
	return value, true, nil
}

func setting(contents []byte, name string) (string, bool) {
	for _, line := range strings.Split(string(contents), "\n") {
		key, value, found := strings.Cut(strings.TrimSpace(line), "=")
		if !found || strings.TrimSpace(key) != name {
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) >= 2 && ((value[0] == '\'' && value[len(value)-1] == '\'') || (value[0] == '"' && value[len(value)-1] == '"')) {
			value = value[1 : len(value)-1]
		}
		return value, true
	}
	return "", false
}

func writePasswordFile(path string, contents []byte, addition string) error {
	temporary, err := os.CreateTemp(filepath.Dir(path), ".gripi-env-*")
	if err != nil {
		return err
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if err := temporary.Chmod(0600); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.Write(contents); err != nil {
		temporary.Close()
		return err
	}
	if _, err := temporary.WriteString(addition); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return replacePasswordFile(temporaryPath, path)
}
