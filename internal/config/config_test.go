package config_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/melounvitek/gripi/internal/config"
)

func TestLoadReadsGatewayEnvWithoutOverridingProcessEnvironment(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD='from-file'\nGRIPI_SESSIONS_ROOT=/from/file\nGRIPI_MULTI_USER_MODE=yes\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + envPath,
		"GRIPI_ADMIN_PASSWORD=from-process",
		"GRIPI_SESSIONS_ROOT=/from/process",
		"GRIPI_PINNED_SESSIONS_PATH=/isolated/pinned.json",
		"GRIPI_SESSION_TAGS_PATH=/isolated/tags.json",
		"GRIPI_ENVIRONMENT_PATH=/isolated/environment.json",
		"GRIPI_SCRATCH_MODEL_PATH=/isolated/scratch-model.json",
		"GRIPI_SCRATCH_ROOT=/isolated/scratch",
		"GRIPI_WORKERS_PATH=/isolated/workers.json",
		"GRIPI_WORKER_PLACEMENTS_PATH=/isolated/worker-placements.json",
		"GRIPI_HOST=localhost",
		"GRIPI_PORT=7654",
	})
	if err != nil {
		t.Fatal(err)
	}

	if cfg.AdminPassword != "from-process" {
		t.Fatalf("AdminPassword = %q", cfg.AdminPassword)
	}
	if cfg.SessionsRoot != "/from/process" {
		t.Fatalf("SessionsRoot = %q", cfg.SessionsRoot)
	}
	if cfg.PinnedSessionsPath != "/isolated/pinned.json" {
		t.Fatalf("PinnedSessionsPath = %q", cfg.PinnedSessionsPath)
	}
	if cfg.SessionTagsPath != "/isolated/tags.json" {
		t.Fatalf("SessionTagsPath = %q", cfg.SessionTagsPath)
	}
	if cfg.EnvironmentPath != "/isolated/environment.json" {
		t.Fatalf("EnvironmentPath = %q", cfg.EnvironmentPath)
	}
	if cfg.ScratchModelPath != "/isolated/scratch-model.json" {
		t.Fatalf("ScratchModelPath = %q", cfg.ScratchModelPath)
	}
	if cfg.ScratchRoot != "/isolated/scratch" {
		t.Fatalf("ScratchRoot = %q", cfg.ScratchRoot)
	}
	if cfg.WorkersPath != "/isolated/workers.json" {
		t.Fatalf("WorkersPath = %q", cfg.WorkersPath)
	}
	if cfg.WorkerPlacementsPath != "/isolated/worker-placements.json" {
		t.Fatalf("WorkerPlacementsPath = %q", cfg.WorkerPlacementsPath)
	}
	if !cfg.MultiUserMode {
		t.Fatal("MultiUserMode = false")
	}
	if cfg.Address != "localhost:7654" {
		t.Fatalf("Address = %q", cfg.Address)
	}
}

func TestLoadKeepsTheFirstDuplicateValueFromTheGatewayEnv(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD=first\nGRIPI_ADMIN_PASSWORD=second\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AdminPassword != "first" {
		t.Fatalf("AdminPassword = %q", cfg.AdminPassword)
	}
}

func TestLoadDefaults(t *testing.T) {
	home := t.TempDir()
	cfg, err := config.Load([]string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	})
	if err != nil {
		t.Fatal(err)
	}

	if cfg.Address != "127.0.0.1:4567" {
		t.Fatalf("Address = %q", cfg.Address)
	}
	if cfg.SessionsRoot != filepath.Join(home, ".pi", "agent", "sessions") {
		t.Fatalf("SessionsRoot = %q", cfg.SessionsRoot)
	}
	if cfg.SessionTagsPath != filepath.Join(home, ".pi", "gripi", "session-tags.json") {
		t.Fatalf("SessionTagsPath = %q", cfg.SessionTagsPath)
	}
	if cfg.EnvironmentPath != filepath.Join(home, ".pi", "gripi", "environment.json") {
		t.Fatalf("EnvironmentPath = %q", cfg.EnvironmentPath)
	}
	if cfg.ScratchModelPath != filepath.Join(home, ".pi", "gripi", "scratch-model.json") {
		t.Fatalf("ScratchModelPath = %q", cfg.ScratchModelPath)
	}
	if cfg.ScratchRoot != filepath.Join(home, ".pi", "gripi", "scratch") {
		t.Fatalf("ScratchRoot = %q", cfg.ScratchRoot)
	}
	if cfg.WorkersPath != filepath.Join(home, ".pi", "gripi", "workers.json") {
		t.Fatalf("WorkersPath = %q", cfg.WorkersPath)
	}
	if cfg.WorkerPlacementsPath != filepath.Join(home, ".pi", "gripi", "worker-placements.json") {
		t.Fatalf("WorkerPlacementsPath = %q", cfg.WorkerPlacementsPath)
	}
	if cfg.PiAgentDir != filepath.Join(home, ".pi", "agent") {
		t.Fatalf("PiAgentDir = %q", cfg.PiAgentDir)
	}
	if cfg.AttachmentsRoot != filepath.Join(home, ".pi", "gripi", "attachments") {
		t.Fatalf("AttachmentsRoot = %q", cfg.AttachmentsRoot)
	}
	if cfg.WebPushVAPIDPath != filepath.Join(home, ".pi", "gripi", "web-push-vapid.json") {
		t.Fatalf("WebPushVAPIDPath = %q", cfg.WebPushVAPIDPath)
	}
	if cfg.PushSubscriptionsPath != filepath.Join(home, ".pi", "gripi", "push-subscriptions.json") {
		t.Fatalf("PushSubscriptionsPath = %q", cfg.PushSubscriptionsPath)
	}
	if cfg.RPCIdleTimeout != 5*time.Minute || cfg.RPCIdleSweep != 30*time.Second {
		t.Fatalf("RPC intervals = %s, %s", cfg.RPCIdleTimeout, cfg.RPCIdleSweep)
	}
	if len(cfg.PiCommand) != 2 || cfg.PiCommand[0] != "pi" || cfg.PiCommand[1] != "--approve" {
		t.Fatalf("PiCommand = %#v", cfg.PiCommand)
	}
	if cfg.HermesPath != "" {
		t.Fatalf("HermesPath = %q", cfg.HermesPath)
	}
	if !cfg.Production {
		t.Fatal("Production = false")
	}
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	if shortHostname, _, _ := strings.Cut(hostname, "."); cfg.InstanceName != shortHostname {
		t.Fatalf("InstanceName = %q, hostname %q", cfg.InstanceName, hostname)
	}
}

func TestLoadReadsTheInstanceNameFromTheGatewayEnv(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_INSTANCE_NAME= office \n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath, "GRIPI_ADMIN_PASSWORD=secret"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.InstanceName != "office" {
		t.Fatalf("InstanceName = %q", cfg.InstanceName)
	}
}

func TestLoadEnablesHermesWithItsPathFromTheGatewayEnv(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD=secret\nGRIPI_HERMES= /home/me/.local/bin/work \n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HermesPath != "/home/me/.local/bin/work" {
		t.Fatalf("HermesPath = %q", cfg.HermesPath)
	}
	if cfg.HermesCWD != home {
		t.Fatalf("HermesCWD = %q, not the home folder", cfg.HermesCWD)
	}
}

func TestLoadReadsTheFolderOfHermesConversationsOnAnotherMachine(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD=secret\nGRIPI_HERMES=/home/me/bin/hermes-remote\nGRIPI_HERMES_CWD= /home/hermes \n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HermesCWD != "/home/hermes" {
		t.Fatalf("HermesCWD = %q", cfg.HermesCWD)
	}
}

func TestLoadReadsTheHermesDashboardForVoiceFromTheGatewayEnv(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	settings := "GRIPI_ADMIN_PASSWORD=secret\nGRIPI_HERMES=/opt/hermes\nGRIPI_HERMES_DASHBOARD_URL=http://127.0.0.1:8787\nGRIPI_HERMES_DASHBOARD_USERNAME=me\nGRIPI_HERMES_DASHBOARD_PASSWORD=hunter2\n"
	if err := os.WriteFile(envPath, []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.HermesDashboardURL != "http://127.0.0.1:8787" || cfg.HermesDashboardUsername != "me" || cfg.HermesDashboardPassword != "hunter2" {
		t.Fatalf("dashboard = %q, %q, %q", cfg.HermesDashboardURL, cfg.HermesDashboardUsername, cfg.HermesDashboardPassword)
	}
}

func TestLoadUsesConfiguredWebPushStatePaths(t *testing.T) {
	home := t.TempDir()
	cfg, err := config.Load([]string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
		"GRIPI_WEB_PUSH_VAPID_PATH=/state/vapid.json",
		"GRIPI_PUSH_SUBSCRIPTIONS_PATH=/state/subscriptions.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.WebPushVAPIDPath != "/state/vapid.json" || cfg.PushSubscriptionsPath != "/state/subscriptions.json" {
		t.Fatalf("Web Push paths = %q, %q", cfg.WebPushVAPIDPath, cfg.PushSubscriptionsPath)
	}
}

func TestLoadUsesThePiAgentDirectoryFromTheProcessEnvironment(t *testing.T) {
	home := t.TempDir()
	custom := filepath.Join(home, "custom-agent")
	cfg, err := config.Load([]string{
		"HOME=" + home,
		"PI_CODING_AGENT_DIR=" + custom,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PiAgentDir != custom {
		t.Fatalf("PiAgentDir = %q", cfg.PiAgentDir)
	}
}

func TestLoadAllowsMissingPasswordOnlyWhenBrowserAuthenticationIsDisabled(t *testing.T) {
	home := t.TempDir()
	base := []string{"HOME=" + home, "GRIPI_ENV_PATH=" + filepath.Join(home, "missing")}

	if _, err := config.Load(base); err == nil {
		t.Fatal("Load succeeded without an admin password")
	}
	cfg, err := config.Load(append(base, "GRIPI_BROWSER_AUTH_DISABLED=1"))
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.BrowserAuthDisabled {
		t.Fatal("BrowserAuthDisabled = false")
	}
}

func TestLoadAcceptsDocumentedBooleanValues(t *testing.T) {
	home := t.TempDir()
	base := []string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	}
	for _, test := range []struct {
		value    string
		expected bool
	}{
		{"1", true}, {"true", true}, {"yes", true}, {"on", true}, {" YeS ", true},
		{"", false}, {"0", false}, {"false", false}, {"no", false}, {"off", false}, {" OFF ", false},
	} {
		t.Run(test.value, func(t *testing.T) {
			cfg, err := config.Load(append(base, "GRIPI_MULTI_USER_MODE="+test.value))
			if err != nil {
				t.Fatal(err)
			}
			if cfg.MultiUserMode != test.expected {
				t.Fatalf("MultiUserMode = %v", cfg.MultiUserMode)
			}
		})
	}
	cfg, err := config.Load(append(base, "GRIPI_AUTO_APPROVE_PROJECTS="))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AutoApproveProjects || len(cfg.PiCommand) != 1 {
		t.Fatalf("blank auto approve = %v, command = %#v", cfg.AutoApproveProjects, cfg.PiCommand)
	}
}

func TestLoadAppliesEveryBooleanSettingAndDefault(t *testing.T) {
	home := t.TempDir()
	base := []string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	}
	tests := []struct {
		key      string
		fallback bool
		value    func(config.Config) bool
	}{
		{"GRIPI_AUTO_APPROVE_PROJECTS", true, func(cfg config.Config) bool { return cfg.AutoApproveProjects }},
		{"GRIPI_BROWSER_AUTH_DISABLED", false, func(cfg config.Config) bool { return cfg.BrowserAuthDisabled }},
		{"GRIPI_MULTI_USER_MODE", false, func(cfg config.Config) bool { return cfg.MultiUserMode }},
		{"GRIPI_ALLOW_INSECURE_REMOTE_HTTP", false, func(cfg config.Config) bool { return cfg.AllowInsecureRemoteHTTP }},
		{"GRIPI_TRUST_PROXY_HEADERS", false, func(cfg config.Config) bool { return cfg.TrustProxyHeaders }},
		{"GRIPI_RESOURCE_MONITORING", false, func(cfg config.Config) bool { return cfg.ResourceMonitoringEnabled }},
		{"GRIPI_RPC_DIAGNOSTICS", false, func(cfg config.Config) bool { return cfg.RPCDiagnosticsEnabled }},
		{"GRIPI_SKILL", true, func(cfg config.Config) bool { return cfg.SkillEnabled }},
	}
	for _, test := range tests {
		t.Run(test.key, func(t *testing.T) {
			defaults, err := config.Load(base)
			if err != nil {
				t.Fatal(err)
			}
			if actual := test.value(defaults); actual != test.fallback {
				t.Fatalf("default = %v", actual)
			}
			enabled, err := config.Load(append(base, test.key+"=1"))
			if err != nil {
				t.Fatal(err)
			}
			if !test.value(enabled) {
				t.Fatal("true value was not applied")
			}
			disabled, err := config.Load(append(base, test.key+"=0"))
			if err != nil {
				t.Fatal(err)
			}
			if test.value(disabled) {
				t.Fatal("false value was not applied")
			}
		})
	}
}

func TestLoadRejectsMalformedBooleanValues(t *testing.T) {
	home := t.TempDir()
	base := []string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	}
	for _, key := range []string{
		"GRIPI_AUTO_APPROVE_PROJECTS",
		"GRIPI_BROWSER_AUTH_DISABLED",
		"GRIPI_MULTI_USER_MODE",
		"GRIPI_ALLOW_INSECURE_REMOTE_HTTP",
		"GRIPI_TRUST_PROXY_HEADERS",
		"GRIPI_RESOURCE_MONITORING",
		"GRIPI_RPC_DIAGNOSTICS",
		"GRIPI_SKILL",
	} {
		t.Run(key, func(t *testing.T) {
			if _, err := config.Load(append(base, key+"=sometimes")); err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("Load error = %v", err)
			}
		})
	}
}

func TestLoadValidatesRuntimeConfiguration(t *testing.T) {
	home := t.TempDir()
	base := []string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
	}
	tests := []struct {
		name string
		env  []string
	}{
		{"partial Pi runtime", []string{"GRIPI_NODE=/opt/node"}},
		{"negative idle timeout", []string{"GRIPI_RPC_IDLE_TIMEOUT_SECONDS=-1"}},
		{"overflowing idle timeout", []string{"GRIPI_RPC_IDLE_TIMEOUT_SECONDS=9223372036854775807"}},
		{"zero sweep", []string{"GRIPI_RPC_IDLE_SWEEP_SECONDS=0"}},
		{"infinite sweep", []string{"GRIPI_RPC_IDLE_SWEEP_SECONDS=Inf"}},
		{"sub-nanosecond sweep", []string{"GRIPI_RPC_IDLE_SWEEP_SECONDS=1e-100"}},
		{"rounded overflowing sweep", []string{"GRIPI_RPC_IDLE_SWEEP_SECONDS=9223372036.854776"}},
		{"overflowing sweep", []string{"GRIPI_RPC_IDLE_SWEEP_SECONDS=1e20"}},
		{"invalid port", []string{"GRIPI_PORT=70000"}},
		{"Hermes in multi-user mode", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_MULTI_USER_MODE=1"}},
		{"Hermes folder without Hermes", []string{"GRIPI_HERMES_CWD=/home/hermes"}},
		{"relative Hermes folder", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_HERMES_CWD=hermes"}},
		{"Hermes dashboard without Hermes", []string{"GRIPI_HERMES_DASHBOARD_URL=http://127.0.0.1:8787", "GRIPI_HERMES_DASHBOARD_USERNAME=me", "GRIPI_HERMES_DASHBOARD_PASSWORD=secret"}},
		{"Hermes dashboard without a password", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_HERMES_DASHBOARD_URL=http://127.0.0.1:8787", "GRIPI_HERMES_DASHBOARD_USERNAME=me"}},
		{"Hermes dashboard without a username", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_HERMES_DASHBOARD_URL=http://127.0.0.1:8787", "GRIPI_HERMES_DASHBOARD_PASSWORD=secret"}},
		{"relative Hermes dashboard URL", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_HERMES_DASHBOARD_URL=127.0.0.1:8787", "GRIPI_HERMES_DASHBOARD_USERNAME=me", "GRIPI_HERMES_DASHBOARD_PASSWORD=secret"}},
		{"Hermes dashboard URL of another scheme", []string{"GRIPI_HERMES=/opt/hermes", "GRIPI_HERMES_DASHBOARD_URL=ftp://127.0.0.1:8787", "GRIPI_HERMES_DASHBOARD_USERNAME=me", "GRIPI_HERMES_DASHBOARD_PASSWORD=secret"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if _, err := config.Load(append(base, tt.env...)); err == nil {
				t.Fatal("Load succeeded")
			}
		})
	}
}

func TestGatewayEnvCannotChangeTheRuntimeEnvironment(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD=secret\nGRIPI_ENV=development\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath})
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.Production {
		t.Fatal("Production = false")
	}
}

func TestLoadPinsTheConfiguredPiRuntime(t *testing.T) {
	home := t.TempDir()
	cfg, err := config.Load([]string{
		"HOME=" + home,
		"GRIPI_ENV_PATH=" + filepath.Join(home, "missing"),
		"GRIPI_ADMIN_PASSWORD=secret",
		"GRIPI_NODE=/opt/node",
		"GRIPI_PI=/opt/pi",
		"GRIPI_AUTO_APPROVE_PROJECTS=0",
		"APP_ENV=development",
	})
	if err != nil {
		t.Fatal(err)
	}

	if len(cfg.PiCommand) != 2 || cfg.PiCommand[0] != "/opt/node" || cfg.PiCommand[1] != "/opt/pi" {
		t.Fatalf("PiCommand = %#v", cfg.PiCommand)
	}
	if cfg.Production {
		t.Fatal("Production = true")
	}
}

func TestSocketPathComesFromTheProcessEnvironmentOnly(t *testing.T) {
	home := t.TempDir()
	envPath := filepath.Join(home, "gateway.env")
	if err := os.WriteFile(envPath, []byte("GRIPI_ADMIN_PASSWORD=secret\nGRIPI_SOCKET_PATH=/from/file.sock\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for configured, expected := range map[string]string{"": filepath.Join(home, ".pi", "gripi", "gripi.sock"), "/run/user/gripi.sock": "/run/user/gripi.sock"} {
		environ := []string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath, "GRIPI_SOCKET_PATH=" + configured}
		cfg, err := config.Load(environ)
		if err != nil {
			t.Fatal(err)
		}
		// Commands resolve the path without loading the gateway configuration.
		path, err := config.SocketPath(environ)
		if err != nil || path != expected || cfg.SocketPath != expected {
			t.Fatalf("GRIPI_SOCKET_PATH=%q: command path %q (%v), gateway path %q", configured, path, err, cfg.SocketPath)
		}
	}
	// Go would bind these as abstract sockets, which have no permissions.
	for _, unsafe := range []string{"relative.sock", "@gripi"} {
		if _, err := config.Load([]string{"HOME=" + home, "GRIPI_ENV_PATH=" + envPath, "GRIPI_SOCKET_PATH=" + unsafe}); err == nil || !strings.Contains(err.Error(), "GRIPI_SOCKET_PATH") {
			t.Fatalf("GRIPI_SOCKET_PATH=%q error = %v", unsafe, err)
		}
	}
}
