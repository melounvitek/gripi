package config

import (
	"bufio"
	"errors"
	"fmt"
	"math"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Address                   string
	Environment               string
	Production                bool
	Home                      string
	EnvPath                   string
	PiAgentDir                string
	SessionsRoot              string
	AttachmentsRoot           string
	WebPushVAPIDPath          string
	PushSubscriptionsPath     string
	SessionCwdsPath           string
	ReadStatePath             string
	PinnedSessionsPath        string
	SessionTagsPath           string
	EnvironmentPath           string
	ScratchModelPath          string
	ScratchRoot               string
	BrowserAccessPath         string
	WorkspaceSecretPath       string
	WorkspaceAccessPath       string
	WorkspaceOwnershipPath    string
	WorkersPath               string
	WorkerPlacementsPath      string
	RestartPath               string
	SocketPath                string
	AdminPassword             string
	BrowserAuthDisabled       bool
	MultiUserMode             bool
	AutoApproveProjects       bool
	AllowInsecureRemoteHTTP   bool
	TrustProxyHeaders         bool
	PermittedHosts            []string
	ResourceMonitoringEnabled bool
	RPCDiagnosticsEnabled     bool
	SkillEnabled              bool
	InstanceName              string
	RPCIdleTimeout            time.Duration
	RPCIdleSweep              time.Duration
	PiCommand                 []string
	// HermesPath runs Hermes Agent, or one of its profiles, next to Pi. Hermes is off when it is empty.
	HermesPath string
	// HermesCWD is the folder that Hermes conversations start in, on the machine that Hermes runs on. It is the home
	// folder unless Hermes runs on another machine.
	HermesCWD string
	// HermesDashboardURL reaches Hermes's dashboard for voice conversations, which are off when it is empty.
	HermesDashboardURL      string
	HermesDashboardUsername string
	HermesDashboardPassword string
}

func Load(environ []string) (Config, error) {
	process := environmentMap(environ)
	home := process["HOME"]
	if home == "" {
		return Config{}, errors.New("HOME is required")
	}

	envPath := valueOr(process, "GRIPI_ENV_PATH", filepath.Join(home, ".config", "gripi", "env"))
	fromFile, err := readEnvFile(envPath)
	if err != nil {
		return Config{}, fmt.Errorf("read %s: %w", envPath, err)
	}
	values := fromFile
	for key, value := range process {
		values[key] = value
	}

	host := firstNonempty(process["GRIPI_BIND_HOST"], process["GRIPI_HOST"], "127.0.0.1")
	port, err := integerInRange(firstNonempty(process["GRIPI_PORT"], "4567"), 1, 65535)
	if err != nil {
		return Config{}, fmt.Errorf("GRIPI_PORT: %w", err)
	}

	idleTimeout, err := nonnegativeInteger(values, "GRIPI_RPC_IDLE_TIMEOUT_SECONDS", 300)
	if err != nil {
		return Config{}, err
	}
	idleSweep, err := positiveDurationSeconds(values, "GRIPI_RPC_IDLE_SWEEP_SECONDS", 30)
	if err != nil {
		return Config{}, err
	}
	maximumDuration := time.Duration(1<<63 - 1)
	if idleTimeout > int64(maximumDuration/time.Second) {
		return Config{}, errors.New("GRIPI_RPC_IDLE_TIMEOUT_SECONDS is too large")
	}

	nodePath := strings.TrimSpace(values["GRIPI_NODE"])
	piPath := strings.TrimSpace(values["GRIPI_PI"])
	if (nodePath == "") != (piPath == "") {
		return Config{}, errors.New("GRIPI_NODE and GRIPI_PI must be set together")
	}
	piCommand := []string{"pi"}
	if nodePath != "" {
		piCommand = []string{nodePath, piPath}
	}
	autoApprove, err := boolean(values, "GRIPI_AUTO_APPROVE_PROJECTS", true)
	if err != nil {
		return Config{}, err
	}
	browserAuthDisabled, err := boolean(values, "GRIPI_BROWSER_AUTH_DISABLED", false)
	if err != nil {
		return Config{}, err
	}
	multiUserMode, err := boolean(values, "GRIPI_MULTI_USER_MODE", false)
	if err != nil {
		return Config{}, err
	}
	allowInsecureRemoteHTTP, err := boolean(values, "GRIPI_ALLOW_INSECURE_REMOTE_HTTP", false)
	if err != nil {
		return Config{}, err
	}
	trustProxyHeaders, err := boolean(values, "GRIPI_TRUST_PROXY_HEADERS", false)
	if err != nil {
		return Config{}, err
	}
	resourceMonitoringEnabled, err := boolean(values, "GRIPI_RESOURCE_MONITORING", false)
	if err != nil {
		return Config{}, err
	}
	rpcDiagnosticsEnabled, err := boolean(values, "GRIPI_RPC_DIAGNOSTICS", false)
	if err != nil {
		return Config{}, err
	}
	skillEnabled, err := boolean(values, "GRIPI_SKILL", true)
	if err != nil {
		return Config{}, err
	}
	if autoApprove {
		piCommand = append(piCommand, "--approve")
	}
	hermesPath := strings.TrimSpace(values["GRIPI_HERMES"])
	// Every user would share the one Hermes, with its memory, skills and messaging accounts.
	if hermesPath != "" && multiUserMode {
		return Config{}, errors.New("GRIPI_HERMES is not supported in multi-user mode")
	}
	hermesCWD := strings.TrimSpace(values["GRIPI_HERMES_CWD"])
	if hermesCWD != "" {
		if hermesPath == "" {
			return Config{}, errors.New("GRIPI_HERMES_CWD needs GRIPI_HERMES")
		}
		if !filepath.IsAbs(hermesCWD) {
			return Config{}, errors.New("GRIPI_HERMES_CWD must be an absolute path")
		}
	}
	dashboardURL := strings.TrimSpace(values["GRIPI_HERMES_DASHBOARD_URL"])
	dashboardUsername := values["GRIPI_HERMES_DASHBOARD_USERNAME"]
	dashboardPassword := values["GRIPI_HERMES_DASHBOARD_PASSWORD"]
	if dashboardURL != "" {
		if hermesPath == "" {
			return Config{}, errors.New("GRIPI_HERMES_DASHBOARD_URL needs GRIPI_HERMES")
		}
		if parsed, err := url.Parse(dashboardURL); err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			return Config{}, errors.New("GRIPI_HERMES_DASHBOARD_URL must be an absolute http or https URL")
		}
		if dashboardUsername == "" || dashboardPassword == "" {
			return Config{}, errors.New("GRIPI_HERMES_DASHBOARD_URL needs GRIPI_HERMES_DASHBOARD_USERNAME and GRIPI_HERMES_DASHBOARD_PASSWORD")
		}
	}

	adminPassword := values["GRIPI_ADMIN_PASSWORD"]
	if adminPassword == "" && !browserAuthDisabled {
		return Config{}, fmt.Errorf("GRIPI_ADMIN_PASSWORD is required; set it in %s or in the gateway process environment", envPath)
	}

	socketPath, err := SocketPath(environ)
	if err != nil {
		return Config{}, err
	}

	environment := firstNonempty(process["APP_ENV"], "production")
	cfg := Config{
		Address:                   net.JoinHostPort(strings.TrimSuffix(strings.TrimPrefix(host, "["), "]"), strconv.Itoa(port)),
		Environment:               environment,
		Production:                environment != "development" && environment != "test",
		Home:                      home,
		EnvPath:                   envPath,
		PiAgentDir:                piAgentDir(home, process["PI_CODING_AGENT_DIR"]),
		SessionsRoot:              valueOr(values, "GRIPI_SESSIONS_ROOT", filepath.Join(home, ".pi", "agent", "sessions")),
		AttachmentsRoot:           valueOr(values, "GRIPI_ATTACHMENTS_ROOT", filepath.Join(home, ".pi", "gripi", "attachments")),
		WebPushVAPIDPath:          valueOr(values, "GRIPI_WEB_PUSH_VAPID_PATH", filepath.Join(home, ".pi", "gripi", "web-push-vapid.json")),
		PushSubscriptionsPath:     valueOr(values, "GRIPI_PUSH_SUBSCRIPTIONS_PATH", filepath.Join(home, ".pi", "gripi", "push-subscriptions.json")),
		SessionCwdsPath:           valueOr(values, "GRIPI_SESSION_CWDS_PATH", filepath.Join(home, ".config", "gripi", "pinned-dirs")),
		ReadStatePath:             valueOr(values, "GRIPI_READ_STATE_PATH", filepath.Join(home, ".pi", "gripi", "read-state.json")),
		PinnedSessionsPath:        valueOr(values, "GRIPI_PINNED_SESSIONS_PATH", filepath.Join(home, ".pi", "gripi", "pinned-sessions.json")),
		SessionTagsPath:           valueOr(values, "GRIPI_SESSION_TAGS_PATH", filepath.Join(home, ".pi", "gripi", "session-tags.json")),
		EnvironmentPath:           valueOr(values, "GRIPI_ENVIRONMENT_PATH", filepath.Join(home, ".pi", "gripi", "environment.json")),
		ScratchModelPath:          valueOr(values, "GRIPI_SCRATCH_MODEL_PATH", filepath.Join(home, ".pi", "gripi", "scratch-model.json")),
		ScratchRoot:               valueOr(values, "GRIPI_SCRATCH_ROOT", filepath.Join(home, ".pi", "gripi", "scratch")),
		BrowserAccessPath:         valueOr(values, "GRIPI_BROWSER_ACCESS_PATH", filepath.Join(home, ".pi", "gripi", "browser-access.json")),
		WorkspaceSecretPath:       valueOr(values, "GRIPI_WORKSPACE_SECRET_PATH", filepath.Join(home, ".pi", "gripi", "workspace-secret")),
		WorkspaceAccessPath:       valueOr(values, "GRIPI_WORKSPACE_ACCESS_PATH", filepath.Join(home, ".pi", "gripi", "workspace-access.json")),
		WorkspaceOwnershipPath:    valueOr(values, "GRIPI_WORKSPACE_OWNERSHIP_PATH", filepath.Join(home, ".pi", "gripi", "session-owners.json")),
		WorkersPath:               valueOr(values, "GRIPI_WORKERS_PATH", filepath.Join(home, ".pi", "gripi", "workers.json")),
		WorkerPlacementsPath:      valueOr(values, "GRIPI_WORKER_PLACEMENTS_PATH", filepath.Join(home, ".pi", "gripi", "worker-placements.json")),
		RestartPath:               valueOr(process, "GRIPI_RESTART_PATH", filepath.Join(home, ".pi", "gripi", "restart-request")),
		SocketPath:                socketPath,
		AdminPassword:             adminPassword,
		BrowserAuthDisabled:       browserAuthDisabled,
		MultiUserMode:             multiUserMode,
		AutoApproveProjects:       autoApprove,
		AllowInsecureRemoteHTTP:   allowInsecureRemoteHTTP,
		TrustProxyHeaders:         trustProxyHeaders,
		PermittedHosts:            splitCommaSeparated(values["GRIPI_PERMITTED_HOSTS"]),
		ResourceMonitoringEnabled: resourceMonitoringEnabled,
		RPCDiagnosticsEnabled:     rpcDiagnosticsEnabled,
		SkillEnabled:              skillEnabled,
		InstanceName:              firstNonempty(strings.TrimSpace(values["GRIPI_INSTANCE_NAME"]), Hostname()),
		RPCIdleTimeout:            time.Duration(idleTimeout) * time.Second,
		RPCIdleSweep:              idleSweep,
		PiCommand:                 piCommand,
		HermesPath:                hermesPath,
		HermesCWD:                 firstNonempty(hermesCWD, home),
		HermesDashboardURL:        dashboardURL,
		HermesDashboardUsername:   dashboardUsername,
		HermesDashboardPassword:   dashboardPassword,
	}
	return cfg, nil
}

// Hostname is the machine's name without its domain, which names the instance unless GRIPI_INSTANCE_NAME does.
func Hostname() string {
	hostname, _ := os.Hostname()
	name, _, _ := strings.Cut(hostname, ".")
	return firstNonempty(name, "Gripi")
}

// SocketPath is where gripi commands reach the gateway. It ignores the env file,
// so commands and the gateway agree without the commands loading its configuration.
func SocketPath(environ []string) (string, error) {
	process := environmentMap(environ)
	path := process["GRIPI_SOCKET_PATH"]
	if path == "" {
		if process["HOME"] == "" {
			return "", errors.New("HOME is required")
		}
		path = filepath.Join(process["HOME"], ".pi", "gripi", "gripi.sock")
	}
	// A relative path would name different files for the gateway and a command
	// run elsewhere, and Go binds "@name" as an abstract socket without permissions.
	if !filepath.IsAbs(path) {
		return "", errors.New("GRIPI_SOCKET_PATH must be an absolute path")
	}
	return path, nil
}

func piAgentDir(home, configured string) string {
	if configured == "" {
		return filepath.Join(home, ".pi", "agent")
	}
	if configured == "~" {
		return home
	}
	if strings.HasPrefix(configured, "~/") || strings.HasPrefix(configured, `~\`) {
		return filepath.Join(home, configured[2:])
	}
	return configured
}

func readEnvFile(path string) (map[string]string, error) {
	values := make(map[string]string)
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return values, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()

	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if len(value) >= 2 && ((value[0] == '\'' && value[len(value)-1] == '\'') || (value[0] == '"' && value[len(value)-1] == '"')) {
			value = value[1 : len(value)-1]
		}
		if _, exists := values[key]; key != "" && !exists {
			values[key] = value
		}
	}
	return values, scanner.Err()
}

func environmentMap(environ []string) map[string]string {
	values := make(map[string]string, len(environ))
	for _, entry := range environ {
		key, value, found := strings.Cut(entry, "=")
		if found {
			values[key] = value
		}
	}
	return values
}

func boolean(values map[string]string, key string, fallback bool) (bool, error) {
	value, found := values[key]
	if !found {
		return fallback, nil
	}
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true, nil
	case "", "0", "false", "no", "off":
		return false, nil
	default:
		return false, fmt.Errorf("%s must be a boolean (1/0, true/false, yes/no, or on/off)", key)
	}
}

func nonnegativeInteger(values map[string]string, key string, fallback int64) (int64, error) {
	value := valueOr(values, key, strconv.FormatInt(fallback, 10))
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed < 0 {
		return 0, fmt.Errorf("%s must be a non-negative integer", key)
	}
	return parsed, nil
}

func positiveDurationSeconds(values map[string]string, key string, fallback float64) (time.Duration, error) {
	value := valueOr(values, key, strconv.FormatFloat(fallback, 'f', -1, 64))
	seconds, err := strconv.ParseFloat(value, 64)
	nanoseconds := seconds * float64(time.Second)
	if err != nil || seconds <= 0 || math.IsInf(seconds, 0) || math.IsNaN(seconds) || nanoseconds < 1 || nanoseconds >= float64(1<<63) {
		return 0, fmt.Errorf("%s must be a positive duration representable in nanoseconds", key)
	}
	return time.Duration(nanoseconds), nil
}

func integerInRange(value string, minimum, maximum int) (int, error) {
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < minimum || parsed > maximum {
		return 0, fmt.Errorf("must be an integer between %d and %d", minimum, maximum)
	}
	return parsed, nil
}

func valueOr(values map[string]string, key, fallback string) string {
	if value, found := values[key]; found {
		return value
	}
	return fallback
}

func firstNonempty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func splitCommaSeparated(value string) []string {
	var values []string
	for _, item := range strings.Split(value, ",") {
		if item = strings.TrimSpace(item); item != "" {
			values = append(values, item)
		}
	}
	return values
}
