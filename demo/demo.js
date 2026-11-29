(function (global) {
  "use strict";

  const FOCUSED_ACTIVITY_ITEM_LIMIT = 10;
  const TOUCH_TAP_TOLERANCE = 10;
  const initialSessions = [
    {
      id: "welcome", name: "Welcome to Gripi", project: "gripi", color: "#ff9b73", age: "now", pinned: true,
      messages: [
        { role: "user", text: "What is Gripi?" },
        { role: "thinking", text: "I’ll summarize what Gripi adds while keeping Pi’s role clear." },
        { role: "assistant", text: "Gripi is a desktop and web portal for Pi, powered by a self-hosted gateway. Run the gateway on your development machine or home server, then use your existing Pi projects and sessions from the desktop app or a browser.\n\nPi stays Pi: Gripi doesn’t patch it or touch your sessions and settings. It only adds a small extension, so the browser can show Pi’s session tree, and a short skill, so the model knows it can work with your other sessions. This static demo lets you explore session navigation, settings, streamed responses, and tool activity. Prompts stay in this browser, and all Pi or gateway behavior is simulated." }
      ]
    },
    {
      id: "install", name: "Install Gripi", project: "gripi", color: "#ff9b73", age: "1m", pinned: false,
      messages: [
        { role: "user", text: "How do I install Gripi and the desktop app?" },
        { role: "thinking", text: "I’ll separate gateway and desktop installation so each can be set up independently." },
        { role: "assistant", text: "Install and prepare the gateway with one command. It installs Mise if needed, checks out Gripi at `~/.local/share/gripi`, builds the Go gateway, and ensures an admin password exists. Pi CLI must already be installed and configured. Then start Gripi with `~/.local/share/gripi/bin/start` and open http://localhost:4567.", code: "bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- gateway'", link: { href: "https://github.com/melounvitek/gripi", label: "View installation details →" } },
        { role: "assistant", text: "Install the desktop app independently with one command. It installs Mise and Gripi’s pinned Node.js version if needed, builds the app from a temporary checkout, and removes that checkout afterward. Connect the app to your running gateway.", code: "bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/melounvitek/gripi/master/bin/install | bash -s -- desktop'", link: { href: "https://github.com/melounvitek/gripi", label: "View desktop installation details →" } }
      ]
    },
    {
      id: "new-to-pi", name: "New to Pi? Start here", project: "gripi", color: "#ff9b73", age: "2m", pinned: false,
      messages: [
        { role: "user", text: "I found Gripi before Pi. Is this a good place to start?" },
        { role: "thinking", text: "I’ll distinguish Pi itself from the Gripi interface and point to the best starting place." },
        { role: "assistant", text: "Start with Pi itself. Pi is the coding-agent harness that reads files, runs tools, edits code, and owns the projects and sessions shown here. Gripi runs that same Pi environment on a gateway machine and gives you desktop and browser access to it.\n\nTry Pi CLI first and become comfortable with its tools, sessions, models, extensions, and filesystem access. Gripi becomes useful when you want to reach an existing Pi setup from other devices.", link: { href: "https://pi.dev/", label: "Learn about Pi →" } }
      ]
    },
    {
      id: "pi-stays-pi", name: "Does Gripi change Pi?", project: "gripi", color: "#ff9b73", age: "5m", pinned: false,
      messages: [
        { role: "user", text: "Does Gripi change how Pi behaves?" },
        { role: "thinking", text: "I’ll check the boundary between Gripi and the Pi runtime." },
        { role: "assistant", text: "Barely. Gripi doesn’t patch Pi, rewrite sessions, or change Pi-owned configuration. It starts Pi through a gateway, and Pi still runs the agent, its tools, models and sessions.\n\nGripi adds just two small things. An extension lets the browser show Pi’s session tree, and a short `gripi` skill tells the model that it runs in Gripi, so it can start sub-sessions when you ask, or run a command as root once you agree. If you’d rather go without the skill, set `GRIPI_SKILL=0`." }
      ]
    },
    {
      id: "unsupported", name: "Extension support in Gripi", project: "gripi", color: "#ff9b73", age: "9m", pinned: false,
      messages: [
        { role: "user", text: "Which Pi extension features work in Gripi?" },
        { role: "thinking", text: "I’ll separate browser-compatible extension features from terminal-only UI behavior." },
        { role: "assistant", text: "Gripi supports standard tools, compatible custom tools, subagents, RPC extension commands, session data, images, compaction, tree navigation, and common extension prompts such as select, confirm, input, editor, notify, title, and editor prefill. The footer shows only the model, thinking level, and context usage; extension status text is not displayed.\n\nGripi preserves the underlying Pi workflow, but it does not reproduce arbitrary terminal interfaces in the browser. Use Pi CLI for extensions that depend on custom TUI components, overlays, terminal-rendered widgets, terminal-only editors, terminal keybindings, custom TUI rendering, or `ctx.mode === \"tui\"`." }
      ]
    },
    {
      id: "always-on", name: "Run Gripi on an always-on computer", project: "gripi", color: "#ff9b73", age: "14m", pinned: false,
      messages: [
        { role: "user", text: "I have an office PC or spare computer that stays on. Can it be my gateway?" },
        { role: "thinking", text: "I’ll outline a reliable private-network setup." },
        { role: "assistant", text: "Yes. Install Pi and Gripi there and connect it through Tailscale. On Linux, you can optionally run Gripi as a user systemd service and enable user lingering if it must start before login. Configure the computer not to sleep unexpectedly.", code: "systemctl --user enable --now gripi.service\nsudo loginctl enable-linger \"$USER\"\nsystemctl --user status gripi.service --no-pager", link: { href: "https://github.com/melounvitek/gripi/blob/master/docs/examples.md", label: "Read the always-on setup guide →" } }
      ]
    },
    {
      id: "tailscale", name: "Access Gripi remotely with Tailscale", project: "gripi", color: "#ff9b73", age: "22m", pinned: false,
      messages: [
        { role: "user", text: "What is the recommended way to connect from another device?" },
        { role: "thinking", text: "I’ll recommend a private-network setup that avoids exposing the gateway publicly." },
        { role: "assistant", text: "Use a private VPN such as Tailscale. Either bind Gripi to the gateway’s Tailscale address, or keep it on 127.0.0.1 and use Tailscale Serve for private HTTPS. Keep browser approval enabled.\n\nDo not expose port 4567 directly to the public internet.", code: "GRIPI_HOST=127.0.0.1 mise run start\ntailscale serve --bg --yes 4567\ntailscale serve status", link: { href: "https://github.com/melounvitek/gripi/blob/master/docs/examples.md", label: "See the remote-access options →" } }
      ]
    },
    {
      id: "mobile", name: "Use Gripi from a phone or tablet", project: "gripi", color: "#ff9b73", age: "31m", pinned: false,
      messages: [
        { role: "user", text: "Can I use Gripi from my phone?" },
        { role: "thinking", text: "I’ll cover the private connection and the mobile web-app experience." },
        { role: "assistant", text: "Yes. Join the phone to the same Tailscale network, open the gateway’s private URL, and approve that browser. On iPhone, Safari’s Add to Home Screen flow can open Gripi as a web app.\n\nThere is no native mobile app, but the web interface includes a responsive session sidebar and composer.", link: { href: "https://github.com/melounvitek/gripi/blob/master/docs/examples.md", label: "Review the private-network setup →" } }
      ]
    },
    {
      id: "vps", name: "Should I run Gripi on a VPS?", project: "gripi", color: "#ff9b73", age: "45m", pinned: false,
      messages: [
        { role: "user", text: "Could I deploy Gripi on an internet-hosted VPS?" },
        { role: "thinking", text: "This needs a strong warning because the gateway can execute Pi tools with the server user’s access." },
        { role: "assistant", text: "Running Gripi on a VPS is advanced and potentially dangerous. Do not do it unless you understand server hardening, network isolation, credential management, and remote-code-execution risk. Never expose Gripi through a public IP or public reverse proxy. Browser approval is not a substitute for network isolation." },
        { role: "tool", title: "Safer deployment checklist", text: "Private VPN only\nDedicated non-root OS user\nMinimal repositories and credentials\nFirewall and security updates\nEncrypted storage, backups, and monitoring\nBrowser approval kept enabled" },
        { role: "assistant", text: "Prefer an always-on trusted computer or private home server. If you still choose a VPS, expose it only inside a private VPN such as Tailscale and treat every credential available to that OS user as reachable through Pi.", link: { href: "https://github.com/melounvitek/gripi/blob/master/docs/configuration.md", label: "Review Gripi security configuration →" } }
      ]
    },
    {
      id: "demo-fidelity", name: "Does this look 1:1 realistic as the real product?", project: "gripi", color: "#ff9b73", age: "1h", pinned: false,
      messages: [
        { role: "user", text: "Does this static demo look exactly like the real product?" },
        { role: "thinking", text: "I’ll be explicit about what this simulation simplifies." },
        { role: "assistant", text: "Not exactly. The demo uses the same overall interface, but some interactions and details are simplified, and a few parts are not as polished here as they are in the real app. A connected Gripi gateway has the full live session behavior, real tool output, and production rendering polish." }
      ]
    },
    { id: "release-notes", name: "Draft release notes", project: "website", color: "#9fc5ff", age: "2h", pinned: false, messages: [
      { role: "user", text: "Draft concise release notes from the changes in this branch.", time: "Monday" },
      { role: "thinking", text: "I’ll inspect the branch diff, then turn the user-facing parts into short release notes.", time: "Monday" },
      { role: "tool", title: "bash git status --short && git diff --stat origin/main...HEAD", text: " M app/components/sidebar/search.tsx\n M app/components/composer/index.tsx\n M app/lib/drafts.ts\n\n app/components/sidebar/search.tsx | 42 ++++++++++++++++++++++----\n app/components/composer/index.tsx | 18 +++++++----\n app/lib/drafts.ts                 | 27 +++++++++++++++--\n 3 files changed, 73 insertions(+), 14 deletions(-)", time: "Monday" },
      { role: "tool", title: "read app/components/sidebar/search.tsx", text: "export function SessionSearch({ sessions }) {\n  const [query, setQuery] = useState(\"\");\n  const visibleSessions = filterSessions(sessions, query);\n  return <SearchList sessions={visibleSessions} />;\n}", time: "Monday" },
      { role: "tool", title: "write content/app/releases.md", text: "Wrote release note draft with three bullets and a short upgrade note.", time: "Monday" },
      { role: "assistant", text: "Drafted concise release notes in `content/app/releases.md`.\n\nWhat’s new\n\n• Find sessions faster with sidebar search.\n• Enjoy a cleaner composer on mobile screens.\n• Keep unsent drafts when reconnecting.", time: "Monday" }
    ] },
    { id: "billing-spec", name: "Investigate flaky checkout spec", project: "storefront", color: "#b5e3b0", age: "1d", pinned: false, messages: [
      { role: "user", text: "The checkout browser spec fails about one run in twenty. Can you investigate without weakening its assertions?", time: "Last week" },
      { role: "thinking", text: "I’ll reproduce it repeatedly and compare browser state on failed runs before changing the spec.", time: "Last week" },
      { role: "tool", title: "bash ./scripts/test-browser checkout --seed 18422", text: "Run seed: 18422\n\nFailure: checkout completes after payment\nExpected to find text \"Order confirmed\" in \"Redirecting…\"", time: "Last week" },
      { role: "tool", title: "read tests/browser/checkout-flow.test", text: "click \"Pay now\"\nexpect text \"Order confirmed\"\nexpect order number", time: "Last week" },
      { role: "tool", title: "edit tests/browser/checkout-flow.test", text: "- expect text \"Order confirmed\"\n+ wait for order page, timeout: 5s\n+ expect text \"Order confirmed\"", time: "Last week" },
      { role: "tool", title: "bash ./scripts/test-browser checkout", text: "20 runs, 86 assertions, 0 failures, 0 errors, 0 skips", time: "Last week" },
      { role: "assistant", text: "The assertion sometimes ran before the payment redirect completed. I kept the same user-visible assertions and added an explicit wait for the order page navigation.\n\nFiles changed\n\n• `tests/browser/checkout-flow.test`", time: "Last week" }
    ] },
    { id: "docs-navigation", name: "Simplify documentation navigation", project: "website", color: "#9fc5ff", age: "31d", pinned: false, messages: [
      { role: "user", text: "Can you reorganize the setup and configuration guides?", time: "Last month" },
      { role: "thinking", text: "I’ll map the current docs first so the new navigation follows existing content instead of inventing new sections.", time: "Last month" },
      { role: "tool", title: "bash find docs -maxdepth 2 -type f | sort", text: "docs/configuration.md\ndocs/deployment.md\ndocs/getting-started.md\ndocs/troubleshooting.md", time: "Last month" },
      { role: "tool", title: "read docs/getting-started.md", text: "# Getting started\n\nInstall dependencies, copy the example environment file, then start the local server.", time: "Last month" },
      { role: "tool", title: "write docs/setup.md", text: "Created a setup guide with sections for installation, local development, and common first-run problems.", time: "Last month" },
      { role: "tool", title: "edit docs/configuration.md", text: "- See deployment.md for hosting details.\n+ See setup.md for local setup and deployment.md for hosting details.", time: "Last month" },
      { role: "assistant", text: "Reorganized the guides around installation, local use, and remote access. I kept the existing content, moved setup steps into `docs/setup.md`, and added cross-links from configuration and deployment.", time: "Last month" }
    ] },
    { id: "checkout-copy", name: "Polish checkout confirmation copy", project: "storefront", color: "#b5e3b0", age: "31d", pinned: false, messages: [
      { role: "user", text: "Make the confirmation screen clearer without adding more steps.", time: "Last month" },
      { role: "thinking", text: "I’ll keep the checkout flow unchanged and only adjust the confirmation page copy/layout.", time: "Last month" },
      { role: "tool", title: "read templates/checkout-confirmation.html", text: "<h1>Thank you for completing checkout</h1>\n<p>Your order is being prepared.</p>\n<p>Order {{ order_number }}</p>", time: "Last month" },
      { role: "tool", title: "edit templates/checkout-confirmation.html", text: "- <h1>Thank you for completing checkout</h1>\n+ <h1>Your order is confirmed</h1>\n  <p>Your order is being prepared.</p>\n- <p>Order {{ order_number }}</p>\n+ <p>Order {{ order_number }} · Arrives {{ delivery_window }}</p>", time: "Last month" },
      { role: "tool", title: "bash ./scripts/test-browser checkout", text: "20 runs, 89 assertions, 0 failures, 0 errors, 0 skips", time: "Last month" },
      { role: "assistant", text: "Shortened the heading and surfaced the delivery estimate next to the order number. No checkout steps changed.\n\nFiles changed\n\n• `templates/checkout-confirmation.html`", time: "Last month" }
    ] },
    { id: "ci-cache", name: "Speed up CI dependency caching", project: "storefront", color: "#b5e3b0", age: "62d", pinned: false, messages: [
      { role: "user", text: "The test workflow spends too long installing unchanged dependencies.", time: "2 months ago" },
      { role: "thinking", text: "I’ll check which dependency managers are used and keep the cache key tied to lockfiles, not unrelated source changes.", time: "2 months ago" },
      { role: "tool", title: "read .github/workflows/test.yml", text: "- uses: actions/cache@v4\n  with:\n    path: .cache/dependencies\n    key: dependencies-${{ github.sha }}", time: "2 months ago" },
      { role: "tool", title: "read dependencies.lock", text: "lockfile-version: 3\nresolved-packages: 147", time: "2 months ago" },
      { role: "tool", title: "edit .github/workflows/test.yml", text: "- key: dependencies-${{ github.sha }}\n+ key: dependencies-${{ runner.os }}-${{ hashFiles('dependencies.lock') }}\n+ restore-keys: |\n+   dependencies-${{ runner.os }}-", time: "2 months ago" },
      { role: "tool", title: "bash git diff --check", text: "No whitespace errors detected", time: "2 months ago" },
      { role: "assistant", text: "Updated the cache key to include the OS and `dependencies.lock`, with a restore prefix for older compatible caches. This avoids reinstalling dependencies on source-only changes.", time: "2 months ago" }
    ] }
  ];

  const trustedGuideLinks = new Set([
    "https://github.com/melounvitek/gripi",
    "https://github.com/melounvitek/gripi/blob/master/docs/configuration.md",
    "https://github.com/melounvitek/gripi/blob/master/docs/examples.md",
    "https://pi.dev/",
    "https://tailscale.com/"
  ]);

  function safeGuideLink(link) {
    if (!link || !trustedGuideLinks.has(link.href)) return null;
    return { href: link.href, label: String(link.label || link.href) };
  }

  function safeIdentityColor(value, fallback) {
    return /^#[0-9a-f]{6}$/i.test(String(value || "")) ? value : fallback;
  }

  function sessionHasActivity(messages) {
    return messages.some(({ role }) => ["thinking", "tool", "error"].includes(role));
  }

  function ensureSessionActivity(messages) {
    if (sessionHasActivity(messages)) return messages;
    const activity = { role: "thinking", text: "I’ll review the available session context before responding.", title: "", time: "", code: "", link: null };
    const insertAt = messages.findIndex(({ role }) => role === "assistant");
    if (insertAt < 0) return [...messages, activity];
    return [...messages.slice(0, insertAt), activity, ...messages.slice(insertAt)];
  }

  function normalizeSession(session) {
    if (!session || typeof session !== "object" || !String(session.id || "")) return null;
    const allowedRoles = new Set(["user", "assistant", "thinking", "tool", "compaction", "error"]);
    const messages = Array.isArray(session.messages) ? session.messages.filter((message) => allowedRoles.has(message?.role)).map((message) => ({
      role: message.role,
      text: String(message.text || ""),
      title: String(message.title || ""),
      time: String(message.time || ""),
      code: String(message.code || ""),
      link: safeGuideLink(message.link)
    })) : [];

    return {
      id: String(session.id),
      name: String(session.name || "Demo session"),
      project: String(session.project || "project"),
      color: safeIdentityColor(session.color, "#ff9b73"),
      age: String(session.age || "now"),
      pinned: !!session.pinned,
      messages: ensureSessionActivity(messages)
    };
  }

  function responseScript(prompt) {
    // The prompt is quoted inside a sentence, so its line breaks must not split the reply into paragraphs.
    const safePrompt = String(prompt || "your question").replace(/\s+/g, " ").trim() || "your question";
    const answer = `This is a prerecorded response to “${safePrompt}”. In a real Gripi session, the Pi coding-agent harness would now continue with full access to the selected project and its tools.\n\nThe static demo still mirrors the experience: messages appear live, tool activity is visible, and you can stop a response while it is streaming.`;
    // Like Gripi, the reply lands one finished paragraph at a time, once its words would have streamed.
    const paragraphs = answer.split("\n\n").map((text) => ({ type: "paragraph", text, delay: text.split(/\s+/).reduce((delay) => delay + 42 + Math.floor(Math.random() * 45), 0) }));
    return [
      { type: "status", text: "Pi is thinking…", delay: 180 },
      { type: "thinking", text: "I’ll inspect the request and prepare a concise response.", delay: 500 },
      { type: "tool_start", title: "read demo/project-context.md", delay: 350 },
      { type: "tool_end", text: "Loaded representative project context for the interactive demo.", delay: 650 },
      ...paragraphs,
      { type: "done", delay: 120 }
    ];
  }

  function inlineCodeParts(text) {
    const parts = [];
    String(text || "").split(/(`[^`\n]+`)/).forEach((part) => {
      if (!part) return;
      if (part.startsWith("`") && part.endsWith("`")) parts.push({ type: "code", text: part.slice(1, -1) });
      else parts.push({ type: "text", text: part });
    });
    return parts;
  }

  async function playScript(script, options) {
    const settings = options || {};
    const wait = settings.wait || ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    const onEvent = settings.onEvent || (() => {});
    const signal = settings.signal;
    for (const event of script) {
      if (signal && signal.aborted) return false;
      await wait(event.delay || 0);
      if (signal && signal.aborted) return false;
      onEvent(event);
    }
    return true;
  }

  // What lets Pi act as the user on GitHub: each comment with the lines it explains.
  const GITHUB_GROUPS = [
    ["# gh: pull requests, issues, API", "GH_TOKEN="],
    ["# your name and email on commits", "GIT_AUTHOR_NAME=", "GIT_AUTHOR_EMAIL=", "GIT_COMMITTER_NAME=", "GIT_COMMITTER_EMAIL="],
    ["# git push over HTTPS with your token, also for SSH remotes; leave as is", "GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=url.https://github.com/.insteadOf", "GIT_CONFIG_VALUE_0=git@github.com:", "GIT_CONFIG_KEY_1=credential.https://github.com.helper", "GIT_CONFIG_VALUE_1=!gh auth git-credential"]
  ];

  // The GitHub lines whose names are not saved yet, under the comment of each group that still has one.
  function githubBlock(saved) {
    return GITHUB_GROUPS.flatMap(([comment, ...lines]) => {
      const missing = lines.filter((line) => !saved.includes(line.slice(0, line.indexOf("="))));
      return missing.length ? [comment, ...missing] : [];
    }).join("\n");
  }

  // A NAME=value line split at its first "=". As on the gateway, the value loses one pair of quotes around it.
  function environmentPair(line) {
    const cut = line.indexOf("=");
    return [line.slice(0, cut).trim(), line.slice(cut + 1).trim().replace(/^(["'])(.*)\1$/, "$2")];
  }

  // The gateway's rules for one variable, in its own words (internal/environment/store.go) and without its size limits.
  function environmentError(name, value) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `“${name}” is not a valid name. Use letters, digits and _.`;
    if (name === "HOME" || name.startsWith("GRIPI_") || name.startsWith("PI_CODING_AGENT_")) return `“${name}” is reserved for Gripi and Pi.`;
    return value ? "" : `${name} has no value.`;
  }

  // The variables of a block as the gateway reads it: all of them, or the first line it rejects.
  function parseEnvironmentBlock(text) {
    const variables = [];
    for (const [index, source] of text.split("\n").entries()) {
      const line = source.trim();
      if (!line || line.startsWith("#")) continue;
      const [name, value] = environmentPair(line);
      const error = !line.includes("=") ? "expected NAME=value." : variables.some(([seen]) => seen === name) ? `${name} is set twice.` : environmentError(name, value);
      if (error) return { error: `Line ${index + 1}: ${error}` };
      variables.push([name, value]);
    }
    return { variables };
  }

  const defaultSessionId = "welcome";
  const sessionCatalog = initialSessions.map(({ id, name, project, age, pinned, messages }) => ({ id, name, project, age, pinned, hasActivity: sessionHasActivity(messages) }));
  global.GripiDemo = { playScript, responseScript, normalizeSession, safeIdentityColor, safeGuideLink, inlineCodeParts, toolSummaryParts, githubBlock, parseEnvironmentBlock, formatDemoTimestamp: timeLabel, defaultSessionId, sessionCatalog, demoSessionCount: initialSessions.length, hasUnreadSessions: false };
  if (typeof document === "undefined") return;

  const storageKey = "gripi:static-demo:v14";
  const introSeenKey = "gripi:static-demo:intro-seen";
  const desktopSidebarHiddenKey = "gripi:desktop-sidebar-hidden";
  let sessions = initialSessions;
  let currentId = defaultSessionId;
  let previousId = null;
  const demoStartedAt = timeLabel();
  let streamController = null;
  let streamingEntry = null;
  let activeToolEntry = null;
  let switching = false;
  let switchGeneration = 0;
  let previousModalFocus = null;
  let findMatches = [];
  let findIndex = -1;
  let lastScrollTop = 0;
  let programmaticScroll = false;
  let programmaticScrollTimer = null;
  let autoScrollEnabled = true;
  let focusedView = false;
  let activityRunning = false;
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let spinnerFrame = 0;
  let spinnerTimer = null;
  const focusedActivityMessageIds = new WeakMap();
  let focusedActivityMessageSequence = 0;
  let focusedActivitySignature = null;
  let focusedActivityTouchActive = false;

  try {
    const stored = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(stored?.sessions) && stored.sessions.length) {
      const normalized = stored.sessions.map(normalizeSession).filter(Boolean);
      if (normalized.length) sessions = normalized;
    }
    if (sessions.some((session) => session.id === stored?.currentId)) currentId = stored.currentId;
  } catch (_error) {}

  const element = {
    history: document.getElementById("history-output"), live: document.getElementById("live-output"), scroll: document.getElementById("conversation-scroll"), sidebarScroll: document.querySelector(".session-sidebar-content"),
    pinned: document.getElementById("pinned-sessions-list"), sessions: document.getElementById("sessions-list"), empty: document.getElementById("sidebar-empty"),
    project: document.getElementById("project-filter"), projectTrigger: document.getElementById("project-select-trigger"), projectList: document.getElementById("project-select-listbox"),
    searchForm: document.getElementById("sidebar-session-search"), search: document.querySelector('#sidebar-session-search input[type="search"]'), clearFilters: document.querySelector("[data-sidebar-filters-clear]"), filterCount: document.querySelector("[data-sidebar-filter-count]"), searchToggle: document.querySelector("[data-sidebar-search-toggle]"),
    headerName: document.querySelector(".session-header-name"), headerProject: document.querySelector(".session-header-project"), form: document.getElementById("prompt-form"), prompt: document.querySelector(".prompt-form textarea"),
    panel: document.querySelector(".conversation-panel"), viewToggle: document.querySelector("[data-conversation-view-toggle]"),
    state: document.querySelector(".composer-state"), stop: document.getElementById("stop-button"), commands: document.getElementById("command-list"), attachmentTray: document.querySelector(".attachment-tray"),
    treeTarget: document.querySelector("[data-demo-tree-target]"), treeTargetTitle: document.querySelector("[data-demo-tree-target-title]"), treeCurrentTitle: document.querySelector("[data-demo-tree-current-title]"),
    sidebarVisibilityToggles: document.querySelectorAll("[data-sidebar-visibility-toggle]")
  };

  function currentSession() { return sessions.find((session) => session.id === currentId) || sessions[0]; }
  function introSeen() {
    try { return localStorage.getItem(introSeenKey) === "true"; } catch (_error) { return false; }
  }
  function markIntroSeen() {
    try { localStorage.setItem(introSeenKey, "true"); } catch (_error) {}
  }
  function persist() {
    try { localStorage.setItem(storageKey, JSON.stringify({ sessions, currentId })); } catch (_error) {}
  }
  function setDesktopSidebarHidden(hidden, persistPreference = false) {
    document.body.classList.toggle("desktop-sidebar-hidden", hidden);
    const label = hidden ? "Show sessions" : "Hide sessions";
    element.sidebarVisibilityToggles.forEach((toggle) => {
      toggle.setAttribute("aria-label", label);
      toggle.setAttribute("title", label);
      toggle.setAttribute("aria-expanded", hidden ? "false" : "true");
    });
    if (!persistPreference) return;

    try {
      if (hidden) localStorage.setItem(desktopSidebarHiddenKey, "true");
      else localStorage.removeItem(desktopSidebarHiddenKey);
    } catch (_error) {}
  }
  function draftKey(id = currentId) { return `${storageKey}:draft:${id}`; }
  function persistDraft(id = currentId) {
    try {
      if (element.prompt.value) localStorage.setItem(draftKey(id), element.prompt.value);
      else localStorage.removeItem(draftKey(id));
    } catch (_error) {}
  }
  function loadDraft() {
    try { element.prompt.value = localStorage.getItem(draftKey()) || ""; } catch (_error) { element.prompt.value = ""; }
    element.commands.classList.toggle("is-visible", element.prompt.value.startsWith("/"));
  }
  function focusedConversationMessage(message) {
    if (message.classList.contains("message--compaction")) return true;
    if (["message--thinking", "message--tool", "message--tool-call", "message--tool-transcript", "message--error", "message--tool-error"].some((name) => message.classList.contains(name))) return false;
    return !["system", "status", "tool", "toolResult", "error"].includes(message.dataset.role);
  }
  function focusedActivitySummary(messages) {
    const reasoningCount = messages.filter((message) => message.classList.contains("message--thinking")).length;
    const toolCount = messages.filter((message) => ["message--tool", "message--tool-call", "message--tool-transcript"].some((name) => message.classList.contains(name))).length;
    const errorCount = messages.filter((message) => message.classList.contains("message--error") || message.classList.contains("message--tool-error")).length;
    const otherCount = messages.filter((message) => !message.classList.contains("message--thinking") && !["message--tool", "message--tool-call", "message--tool-transcript", "message--error"].some((name) => message.classList.contains(name)) && !message.classList.contains("message--tool-error")).length;
    const parts = [];
    if (reasoningCount > 0) parts.push(`${reasoningCount} reasoning ${reasoningCount === 1 ? "step" : "steps"}`);
    if (toolCount > 0) parts.push(`${toolCount} tool ${toolCount === 1 ? "update" : "updates"}`);
    if (otherCount > 0) parts.push(`${otherCount} other ${otherCount === 1 ? "update" : "updates"}`);
    return { text: parts.join(" · "), errorCount };
  }
  function focusedActivityItems(messages) {
    const items = []; const toolCallIndexes = new Map();
    messages.forEach((message) => {
      const toolCall = message.classList.contains("message--tool-call");
      const error = message.classList.contains("message--error") || message.classList.contains("message--tool-error");
      if (!toolCall && !error) return;
      const source = message.querySelector(".compact-summary") || message.querySelector(".message-body");
      const text = source?.textContent?.replace(/\s+/g, " ").trim();
      if (!text && !error) return;
      const toolCallId = message.dataset.toolCallId;
      const existingIndex = toolCallId ? toolCallIndexes.get(toolCallId) : undefined;
      if (existingIndex !== undefined) { if (toolCall && text) items[existingIndex].text = text; if (error) items[existingIndex].type = "error"; return; }
      if (toolCallId) toolCallIndexes.set(toolCallId, items.length);
      items.push({ type: error ? "error" : "tool", text: text || "Error" });
    });
    return items;
  }
  function refreshFocusedActivity() {
    if (focusedActivityTouchActive) {
      focusedActivitySignature = null;
      return;
    }
    const messages = [...element.scroll.querySelectorAll(".message")];
    const signature = `${activityRunning}|${messages.map((message) => {
      if (!focusedActivityMessageIds.has(message)) focusedActivityMessageIds.set(message, ++focusedActivityMessageSequence);
      return [focusedActivityMessageIds.get(message), focusedConversationMessage(message), message.classList.contains("message--thinking"), ["message--tool", "message--tool-call", "message--tool-transcript"].some((name) => message.classList.contains(name)), message.classList.contains("message--error") || message.classList.contains("message--tool-error")].join(":");
    }).join("|")}`;
    if (signature === focusedActivitySignature) return;
    focusedActivitySignature = signature;
    const summaries = [...element.scroll.querySelectorAll("[data-focus-activity-summary]")];
    const activeToggle = document.activeElement?.closest?.("[data-focus-activity-toggle]");
    const activeGroupId = activeToggle?.closest("[data-focus-activity-summary]")?.dataset.focusActivitySummary;
    const focusAnchor = activeGroupId && messages.find((message) => message.dataset.focusActivityGroup === activeGroupId);
    const expandedMessages = new Set();
    summaries.forEach((summary) => {
      if (summary.querySelector("[data-focus-activity-toggle]")?.getAttribute("aria-expanded") === "true") messages.filter((message) => message.dataset.focusActivityGroup === summary.dataset.focusActivitySummary).forEach((message) => expandedMessages.add(message));
      summary.remove();
    });
    messages.forEach((message) => { delete message.dataset.focusActivityGroup; });
    let replacementFocus = null;
    let groups = []; let group = [];
    messages.forEach((message) => {
      if (focusedConversationMessage(message)) { if (group.length) groups.push(group); group = []; }
      else group.push(message);
    });
    if (group.length) groups.push(group);
    const latestMessage = messages.at(-1);
    groups.forEach((messages, index) => {
      const groupId = `demo-${index}`;
      const expanded = messages.some((message) => expandedMessages.has(message));
      messages.forEach((message) => { message.dataset.focusActivityGroup = groupId; });
      const summaryData = focusedActivitySummary(messages);
      const items = focusedActivityItems(messages);
      const running = activityRunning && index === groups.length - 1 && messages.at(-1) === latestMessage;
      const summary = document.createElement("section");
      summary.className = `focus-activity-summary${summaryData.errorCount ? " has-errors" : ""}${expanded ? " is-expanded" : ""}${running ? " is-running" : ""}`;
      summary.dataset.focusActivitySummary = groupId;
      const header = document.createElement(items.length ? "button" : "div"); header.className = "focus-activity-header";
      if (items.length) { header.type = "button"; header.dataset.focusActivityToggle = "true"; header.setAttribute("aria-expanded", String(expanded)); }
      if (summaryData.text) { const text = document.createElement("span"); text.className = "focus-activity-summary-text"; text.textContent = summaryData.text; header.append(text); }
      if (summaryData.errorCount) { const error = document.createElement("span"); error.className = "focus-activity-error-count"; error.textContent = `${summaryData.errorCount} ${summaryData.errorCount === 1 ? "error" : "errors"}`; header.append(error); }
      summary.append(header);
      if (items.length) {
        const details = document.createElement("div"); details.className = "focus-activity-details"; details.hidden = !expanded;
        const hiddenItemCount = Math.max(0, items.length - FOCUSED_ACTIVITY_ITEM_LIMIT);
        if (hiddenItemCount > 0) {
          const notice = document.createElement("p"); notice.className = "focus-activity-hidden-count"; notice.textContent = `… (${hiddenItemCount} previous ${hiddenItemCount === 1 ? "item" : "items"} hidden)`;
          details.append(notice);
        }
        const list = document.createElement("ul"); list.className = "focus-activity-list";
        items.slice(-FOCUSED_ACTIVITY_ITEM_LIMIT).forEach((item) => {
          const row = document.createElement("li"); row.className = `focus-activity-item focus-activity-item--${item.type}`;
          const marker = document.createElement("span"); marker.className = "focus-activity-item-marker"; marker.textContent = item.type === "error" ? "!" : "›"; marker.setAttribute("aria-hidden", "true");
          const text = document.createElement("span"); text.className = "focus-activity-item-text"; text.textContent = item.text;
          row.append(marker, text); list.append(row);
        });
        details.append(list); summary.append(details);
      }
      messages[0].before(summary);
      if (focusAnchor && messages.includes(focusAnchor)) replacementFocus = header;
    });
    if (activeToggle && !replacementFocus) replacementFocus = element.viewToggle.querySelector('[aria-pressed="true"]');
    replacementFocus?.focus({ preventScroll: true });
  }
  // Same format as messageTimeLabel in public/assets/formatting.js.
  function timeLabel(date = new Date(), now = new Date()) {
    const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    const day = `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()]} ${date.getDate()}`;
    if (date.getFullYear() !== now.getFullYear()) return `${day} ${date.getFullYear()} ${time}`;
    return date.getMonth() !== now.getMonth() || date.getDate() !== now.getDate() ? `${day} ${time}` : time;
  }
  function applyIdentity(target, session) {
    target.style.setProperty("--project-identity-fg", safeIdentityColor(session.color, "#ff9b73"));
  }

  function makeCopyButton() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy-button";
    button.dataset.copyTarget = "message";
    button.textContent = "Copy";
    return button;
  }

  function appendInlineCode(target, text) {
    inlineCodeParts(text).forEach((part) => {
      if (part.type === "code") {
        const code = document.createElement("code");
        code.textContent = part.text;
        target.append(code);
      } else {
        target.append(document.createTextNode(part.text));
      }
    });
  }

  function toolSummaryParts(title) {
    const text = String(title || "Tool activity").trim();
    const match = text.match(/^(bash|read|edit|write)\b(?:\s+(.+))?$/);
    if (!match) return [{ type: "text", text }];
    const command = match[1];
    const argument = (match[2] || "").trim();
    if (command === "bash") return [{ type: "text", text: argument ? `$ ${argument}` : "bash" }];
    return [{ type: "command", text: command }, ...(argument ? [{ type: "path", text: argument }] : [])];
  }

  function appendToolSummary(target, title) {
    toolSummaryParts(title).forEach((part, index) => {
      if (index > 0) target.append(document.createTextNode(" "));
      if (part.type === "text") {
        target.append(document.createTextNode(part.text));
        return;
      }
      const span = document.createElement("span");
      span.className = part.type === "command" ? "tool-command" : "tool-path";
      span.textContent = part.text;
      target.append(span);
    });
  }

  function messageArticle(message, live) {
    const article = document.createElement("article");
    const role = message.role;
    const roleKey = role === "thinking" || role === "tool" ? "assistant" : role === "compaction" ? "status" : role;
    article.className = `message message--${roleKey}${role === "thinking" ? " message--thinking" : ""}${role === "tool" ? " message--compact message--tool-call" : ""}${role === "compaction" ? " message--compact message--compaction" : ""}${live ? " message--live" : ""}`;
    article.dataset.role = roleKey;
    if (role === "assistant" && !live && message.completed !== false) article.dataset.finalAssistantResponse = "true";
    const header = document.createElement("header");
    header.className = "message-header";
    const label = document.createElement("div");
    label.className = "role";
    label.textContent = role === "assistant" || role === "thinking" ? "pi" : role === "compaction" ? "status" : role;
    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = message.time || demoStartedAt;
    header.append(label, meta);
    if (role === "assistant") header.append(makeCopyButton());
    article.append(header);

    if (role === "tool") {
      const details = document.createElement("div");
      details.className = "message-details message-details--always-open";
      const summary = document.createElement("div");
      summary.className = "message-details-summary";
      const compact = document.createElement("span");
      compact.className = "compact-summary";
      appendToolSummary(compact, message.title || "Tool activity");
      summary.append(compact);
      details.append(summary);
      article.append(details);
    } else if (role === "compaction") {
      const details = document.createElement("details");
      details.className = "message-details message-details--compaction";
      const summary = document.createElement("summary");
      summary.className = "message-details-summary compaction-details-summary";
      const text = document.createElement("span");
      text.className = "compact-summary";
      text.textContent = message.title || "Conversation compacted";
      const action = document.createElement("span");
      action.className = "compaction-details-action";
      summary.append(text, action);
      const body = document.createElement("pre");
      body.className = "message-body";
      body.textContent = message.text;
      details.append(summary, body);
      article.append(details);
    } else {
      const body = document.createElement(role === "assistant" || role === "thinking" ? "div" : "pre");
      body.className = `message-body${role === "assistant" || role === "thinking" ? " message-body--markdown" : ""}${role === "thinking" ? " message-body--thinking" : ""}`;
      if (role === "assistant" || role === "thinking") {
        String(message.text || "").split(/\n\n+/).forEach((paragraph) => { const p = document.createElement("p"); appendInlineCode(p, paragraph); body.append(p); });
        if (message.code) { const pre = document.createElement("pre"); const code = document.createElement("code"); code.textContent = message.code; pre.append(code); body.append(pre); }
        if (message.link) { const p = document.createElement("p"); const link = document.createElement("a"); link.href = message.link.href; link.textContent = message.link.label; p.append(link); body.append(p); }
      } else body.textContent = message.text || "";
      article.append(body);
      article.messageBody = body;
    }
    return article;
  }

  function sessionRow(session) {
    const wrapper = document.createElement("div");
    wrapper.className = `session-row${session.pinned ? " is-pinned" : ""}`;
    const link = document.createElement("a");
    link.href = `#${session.id}`;
    link.className = `session recent-session${session.id === currentId ? " selected" : ""}`;
    link.dataset.sessionId = session.id;
    const content = document.createElement("div");
    content.className = "session-content";
    const title = document.createElement("div"); title.className = "session-title"; title.textContent = session.name;
    const project = document.createElement("div"); project.className = "session-project"; applyIdentity(project, session);
    const icon = document.createElement("span"); icon.className = "project-monogram"; icon.setAttribute("aria-hidden", "true"); icon.textContent = session.project.slice(0, 2).toLowerCase();
    const projectLabel = document.createElement("span"); projectLabel.className = "session-project-label"; projectLabel.textContent = session.project;
    project.append(icon, projectLabel);
    const meta = document.createElement("div"); meta.className = "session-meta"; meta.textContent = session.age;
    content.append(title);
    const details = document.createElement("div"); details.className = "session-details";
    details.append(project);
    const indicators = document.createElement("div"); indicators.className = "session-indicators";
    link.append(content, indicators);
    const pin = document.createElement("button");
    pin.type = "button"; pin.className = `session-pin-toggle demo-pin-toggle${session.pinned ? " is-pinned" : ""}`; pin.dataset.pinId = session.id; pin.setAttribute("aria-pressed", String(!!session.pinned)); pin.setAttribute("aria-label", session.pinned ? `Unpin session ${session.name}` : `Pin session ${session.name}`); pin.title = session.pinned ? "Unpin session" : "Pin session";
    pin.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l-1 5 3 3v2h-4l-1 8-1-8H7v-2l3-3-1-5Z"/></svg>';
    wrapper.append(link, details, meta, pin);
    return wrapper;
  }

  function filteredSessions() {
    const query = element.search.value.trim().toLowerCase();
    return sessions.filter((session) => (!element.project.value || session.project === element.project.value) && (!query || `${session.name} ${session.project}`.toLowerCase().includes(query)));
  }

  function touchSessionActivity(session) {
    session.age = "now";
    if (session.pinned) return;
    sessions = [session, ...sessions.filter((item) => item !== session)];
  }

  function renderSidebar() {
    const scrollTop = element.sidebarScroll?.scrollTop || 0;
    element.pinned.replaceChildren(); element.sessions.replaceChildren();
    const visible = filteredSessions();
    visible.filter((session) => session.pinned).forEach((session) => element.pinned.append(sessionRow(session)));
    document.querySelector(".sidebar-open-pinned-button").hidden = element.pinned.children.length < 2;
    let day = "";
    visible.filter((session) => !session.pinned).forEach((session) => {
      const sessionDay = /^(now|\d+[mh])$/.test(session.age) ? "Today" : session.age === "1d" ? "Yesterday" : "Earlier";
      if (sessionDay !== day) {
        day = sessionDay;
        const heading = document.createElement("h3"); heading.className = "sessions-day"; heading.textContent = day;
        element.sessions.append(heading);
      }
      element.sessions.append(sessionRow(session));
    });
    element.empty.hidden = visible.length > 0;
    const query = element.search.value.trim();
    element.clearFilters.hidden = element.filterCount.hidden = !element.project.value && !query;
    element.filterCount.textContent = `${visible.filter((session) => !session.pinned).length} of ${sessions.filter((session) => !session.pinned).length}`;
    element.searchToggle.classList.toggle("is-active", !!query || !!element.project.value);
    if (element.sidebarScroll) element.sidebarScroll.scrollTop = scrollTop;
  }

  function renderConversation() {
    element.history.replaceChildren(); element.live.replaceChildren();
    currentSession().messages.forEach((message) => element.history.append(messageArticle(message, false)));
    refreshFocusedActivity();
    requestAnimationFrame(() => {
      element.scroll.scrollTop = 0;
      lastScrollTop = 0;
      autoScrollEnabled = true;
    });
  }

  function renderHeader() {
    const session = currentSession();
    element.headerName.textContent = session.name;
    applyIdentity(element.headerProject, session);
    element.headerProject.querySelector(".project-monogram").textContent = session.project.slice(0, 2).toLowerCase();
    element.headerProject.querySelector(".session-header-project-label").textContent = session.project;
    const relatedSession = sessions.find(({ id }) => id === (session.id === defaultSessionId ? "new-to-pi" : defaultSessionId));
    element.treeTarget.dataset.demoTreeTarget = relatedSession.id;
    element.treeTargetTitle.textContent = relatedSession.name;
    element.treeCurrentTitle.textContent = session.name;
    document.title = `${session.name} · Gripi demo`;
  }

  function setRunning(running, text) {
    activityRunning = running;
    focusedActivitySignature = null;
    refreshFocusedActivity();
    element.state.dataset.state = running ? "running" : "idle";
    element.state.textContent = text || "";
    clearInterval(spinnerTimer);
    spinnerTimer = null;
    if (running) {
      element.state.dataset.spinner = spinnerFrames[spinnerFrame];
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        spinnerTimer = setInterval(() => {
          spinnerFrame = (spinnerFrame + 1) % spinnerFrames.length;
          element.state.dataset.spinner = spinnerFrames[spinnerFrame];
        }, 80);
      }
    } else {
      delete element.state.dataset.spinner;
    }
    element.stop.hidden = !running;
    element.stop.disabled = !running;
    element.stop.classList.toggle("is-visible", running);
  }

  function finishProgrammaticScrollSoon() {
    clearTimeout(programmaticScrollTimer);
    programmaticScrollTimer = setTimeout(() => { programmaticScroll = false; lastScrollTop = element.scroll.scrollTop; }, 140);
  }
  function cancelProgrammaticScroll() {
    clearTimeout(programmaticScrollTimer);
    programmaticScroll = false;
    autoScrollEnabled = false;
    lastScrollTop = element.scroll.scrollTop;
  }
  function programmaticScrollTo(options) {
    programmaticScroll = true;
    element.scroll.scrollTo(options);
    finishProgrammaticScrollSoon();
  }
  function programmaticScrollIntoView(target) {
    programmaticScroll = true;
    target.scrollIntoView({ block: "center" });
    finishProgrammaticScrollSoon();
  }
  function scrollLatest(force = false) {
    if (!autoScrollEnabled && !force) return;
    if (force) autoScrollEnabled = true;
    programmaticScrollTo({ top: element.scroll.scrollHeight, behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }

  // Like revealGrowth in public/assets/dom.js. Demo paragraphs land further apart than a wipe lasts, so none needs continuing.
  function revealGrowth(body, previousHeight) {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const from = previousHeight + 32;
    const height = body.offsetHeight;
    body.classList.add("message-body--revealing");
    const animation = body.animate([{ "--reveal-edge": `${from}px` }, { "--reveal-edge": `${height + 32}px` }], { duration: Math.min(700, Math.max(280, (height - from) * 1.1)), easing: "cubic-bezier(0.25, 0.6, 0.35, 1)", fill: "forwards" });
    animation.finished.then(() => {
      body.classList.remove("message-body--revealing");
      animation.cancel();
    }, () => {});
  }

  function cancelStream() {
    if (!streamController) return;
    streamController.abort(); streamController = null;
    streamingEntry?.article.classList.remove("message--streaming");
    if (activeToolEntry) {
      activeToolEntry.article.classList.remove("message--live");
      if (activeToolEntry.message.text === "Running…") activeToolEntry.message.text = "Stopped before the simulated tool completed.";
    }
    streamingEntry = null; activeToolEntry = null;
    setRunning(false);
    persist();
    refreshFocusedActivity();
  }

  function appendStreamEvent(event, session) {
    if (event.type === "status") setRunning(true, event.text);
    if (event.type === "thinking") {
      const message = { role: "thinking", text: event.text, time: timeLabel() }; session.messages.push(message);
      const article = messageArticle(message, true); element.live.append(article); revealGrowth(article.messageBody, 0);
    }
    if (event.type === "tool_start") {
      const message = { role: "tool", title: event.title, text: "Running…", time: timeLabel() }; session.messages.push(message);
      const article = messageArticle(message, true); article.classList.add("message--live"); element.live.append(article); activeToolEntry = { article, message }; setRunning(true, "Using tools…");
    }
    if (event.type === "tool_end" && activeToolEntry) { activeToolEntry.message.text = event.text; activeToolEntry.article.classList.remove("message--live"); setRunning(true, "Pi is responding…"); }
    if (event.type === "paragraph") {
      const previousHeight = streamingEntry ? streamingEntry.body.offsetHeight : 0;
      if (streamingEntry) {
        streamingEntry.message.text += `\n\n${event.text}`;
        const paragraph = document.createElement("p"); appendInlineCode(paragraph, event.text); streamingEntry.body.append(paragraph);
      } else {
        const message = { role: "assistant", text: event.text, time: timeLabel(), completed: false }; session.messages.push(message);
        const article = messageArticle(message, true); article.classList.add("message--streaming"); element.live.append(article);
        streamingEntry = { article, body: article.messageBody, message, session };
      }
      revealGrowth(streamingEntry.body, previousHeight);
    }
    if (event.type === "done") {
      if (streamingEntry) {
        streamingEntry.message.completed = true;
        streamingEntry.article.dataset.finalAssistantResponse = "true";
      }
      streamingEntry?.article.classList.remove("message--streaming"); streamController = null; streamingEntry = null; activeToolEntry = null; setRunning(false); persist();
    }
    if (["thinking", "tool_start", "paragraph", "done"].includes(event.type)) refreshFocusedActivity();
    refreshOpenFind();
    scrollLatest();
  }

  async function submitPrompt() {
    const prompt = element.prompt.value.trim();
    if (!prompt || streamController || switching) return;
    if (prompt.startsWith("/")) { handleSlash(prompt.split(/\s/)[0].slice(1)); element.prompt.value = ""; persistDraft(); element.commands.classList.remove("is-visible"); return; }
    const streamSession = currentSession();
    const message = { role: "user", text: prompt, time: timeLabel() };
    streamSession.messages.push(message); touchSessionActivity(streamSession); renderSidebar(); element.live.append(messageArticle(message, true)); element.prompt.value = ""; persistDraft(); refreshFocusedActivity(); refreshOpenFind();
    element.attachmentTray.replaceChildren(); element.attachmentTray.classList.remove("has-attachments");
    setRunning(true, "Sending…"); persist(); scrollLatest(true);
    streamController = new AbortController();
    await playScript(responseScript(prompt), { signal: streamController.signal, onEvent: (event) => appendStreamEvent(event, streamSession) });
  }

  function modalIsOpen() { return !!document.querySelector("[data-modal]:not([hidden])"); }
  function openModal(name, returnFocus = document.activeElement) {
    const modal = document.querySelector(`[data-modal="${name}"]`); if (!modal) return;
    previousModalFocus = returnFocus; modal.hidden = false; document.querySelector(".app-shell").inert = true;
    (modal.querySelector("[data-modal-default-focus]") || modal.querySelector("button, input, select"))?.focus();
    if (name === "new-session-modal") showNewSessionRows(false);
    if (name === "command-palette-modal") { paletteInput.value = ""; renderPalette(); }
    if (name === "environment-modal") { environmentCursor = 0; showEnvironmentList(); }
  }
  function closeModal(modal) { if (!modal) return; if (modal === environmentModal) closeEnvironmentForm(); modal.hidden = true; document.querySelector(".app-shell").inert = false; if (modal.dataset.modal === "demo-intro-modal") markIntroSeen(); previousModalFocus?.focus(); previousModalFocus = null; }
  function handleSlash(command) {
    const modals = { new: "new-session-modal", fork: "fork-session-modal", tree: "tree-session-modal", model: "model-settings-modal" };
    if (modals[command]) openModal(modals[command]);
    else if (command === "compact") { const session = currentSession(); const message = { role: "compaction", title: "Conversation compacted", text: "Static demo compaction summary. In production this is generated by Pi.", time: timeLabel() }; session.messages.push(message); touchSessionActivity(session); renderSidebar(); element.live.append(messageArticle(message, true)); persist(); refreshFocusedActivity(); refreshOpenFind(); scrollLatest(true); }
  }

  function switchSession(id) {
    if (!sessions.some((session) => session.id === id)) return;
    const generation = ++switchGeneration;
    switching = true;
    element.prompt.disabled = true;
    persistDraft(); cancelStream(); resetFind(true); document.body.classList.add("session-switching");
    setTimeout(() => {
      if (generation !== switchGeneration) return;
      if (id !== currentId) previousId = currentId;
      currentId = id;
      const session = currentSession();
      renderHeader(); renderConversation(); renderSidebar(); loadDraft(); persist();
      switching = false;
      element.prompt.disabled = false;
      document.body.classList.remove("session-switching");
      document.getElementById("mobile-session-toggle").checked = false;
    }, 220);
  }

  function clearFindMatches() {
    document.querySelectorAll(".current-session-find-match").forEach((match) => { const parent = match.parentNode; match.replaceWith(document.createTextNode(match.textContent)); parent.normalize(); });
  }

  function resetFind(hide = false) {
    clearFindMatches(); findMatches = []; findIndex = -1;
    const container = document.querySelector("[data-current-session-find]");
    container.querySelector("input").value = "";
    container.querySelector("output").textContent = "0 / 0";
    if (hide) container.hidden = true;
  }

  function refreshOpenFind() {
    if (!document.querySelector("[data-current-session-find]").hidden) updateFind();
  }

  function updateFind() {
    clearFindMatches();
    const query = document.querySelector("[data-current-session-find-input]").value.trim();
    const conversationOnly = document.querySelector("[data-current-session-find-conversation-only]").checked;
    findMatches = [];
    if (query) {
      const selector = conversationOnly ? ".message-body" : ".message";
      element.scroll.querySelectorAll(selector).forEach((root) => {
        const message = root.closest(".message");
        if (focusedView && !focusedConversationMessage(message)) return;
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) if (!walker.currentNode.parentElement.closest("button, summary")) nodes.push(walker.currentNode);
        nodes.forEach((node) => {
          const lower = node.data.toLowerCase();
          const needle = query.toLowerCase();
          let start = 0;
          if (!lower.includes(needle)) return;
          const fragment = document.createDocumentFragment();
          while (start < node.data.length) {
            const index = lower.indexOf(needle, start);
            if (index < 0) { fragment.append(node.data.slice(start)); break; }
            fragment.append(node.data.slice(start, index));
            const match = document.createElement("mark"); match.className = "current-session-find-match"; match.textContent = node.data.slice(index, index + query.length); fragment.append(match); findMatches.push(match);
            start = index + query.length;
          }
          node.replaceWith(fragment);
        });
      });
    }
    findIndex = findMatches.length ? Math.min(Math.max(findIndex, 0), findMatches.length - 1) : -1;
    findMatches.forEach((match, index) => match.classList.toggle("is-active", index === findIndex));
    document.querySelector("[data-current-session-find-count]").textContent = findMatches.length ? `${findIndex + 1} / ${findMatches.length}` : "0 / 0";
    if (findMatches[findIndex]) programmaticScrollIntoView(findMatches[findIndex]);
  }
  function moveFind(direction) { if (!findMatches.length) return; findIndex = (findIndex + direction + findMatches.length) % findMatches.length; updateFind(); }

  document.addEventListener("click", (event) => {
    const sidebarVisibilityToggle = event.target.closest("[data-sidebar-visibility-toggle]");
    if (sidebarVisibilityToggle) {
      event.preventDefault();
      const hidden = !document.body.classList.contains("desktop-sidebar-hidden");
      setDesktopSidebarHidden(hidden, true);
      document.querySelector(hidden ? ".desktop-sessions-open-button" : ".desktop-sessions-close-button")?.focus();
      return;
    }

    const sessionLink = event.target.closest("[data-session-id]"); if (sessionLink) { event.preventDefault(); switchSession(sessionLink.dataset.sessionId); return; }
    const pin = event.target.closest("[data-pin-id]"); if (pin) { const session = sessions.find((item) => item.id === pin.dataset.pinId); session.pinned = !session.pinned; persist(); renderSidebar(); [...document.querySelectorAll("[data-pin-id]")].find((button) => button.dataset.pinId === session.id)?.focus({ preventScroll: true }); return; }
    const open = event.target.closest("[data-modal-open]"); if (open) { openModal(open.dataset.modalOpen); return; }
    const close = event.target.closest("[data-modal-close]"); if (close) { closeModal(close.closest("[data-modal]")); return; }
    const command = event.target.closest("[data-command-name]"); if (command) { handleSlash(command.dataset.commandName); element.prompt.value = ""; persistDraft(); element.commands.classList.remove("is-visible"); return; }
    const activityToggle = event.target.closest("[data-focus-activity-toggle]"); if (activityToggle) {
      const summary = activityToggle.closest("[data-focus-activity-summary]");
      const expanded = activityToggle.getAttribute("aria-expanded") !== "true";
      activityToggle.setAttribute("aria-expanded", String(expanded)); summary.classList.toggle("is-expanded", expanded);
      const details = summary.querySelector(".focus-activity-details"); if (details) details.hidden = !expanded;
      return;
    }
    const copy = event.target.closest("[data-copy-target]"); if (copy) {
      const text = copy.closest(".message").querySelector(".message-body")?.textContent || "";
      const fallback = () => { const textarea = document.createElement("textarea"); textarea.value = text; textarea.className = "visually-hidden"; document.body.append(textarea); textarea.select(); const copied = document.execCommand("copy"); textarea.remove(); return copied; };
      Promise.resolve(navigator.clipboard?.writeText ? navigator.clipboard.writeText(text).then(() => true).catch(fallback) : fallback()).then((copied) => { copy.textContent = copied ? "Copied" : "Copy failed"; setTimeout(() => { copy.textContent = "Copy"; }, 1200); }); return;
    }
    if (!event.target.closest("[data-project-select]") && !element.projectList.hidden) { element.projectList.hidden = true; element.projectTrigger.setAttribute("aria-expanded", "false"); }
    if (event.target.closest("[data-demo-disabled]")) event.preventDefault();
  });

  element.scroll.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch" && event.target.closest("[data-focus-activity-toggle]")) focusedActivityTouchActive = true;
  });
  ["pointerup", "pointercancel"].forEach((type) => element.scroll.addEventListener(type, () => {
    if (!focusedActivityTouchActive) return;
    focusedActivityTouchActive = false;
    focusedActivitySignature = null;
    requestAnimationFrame(refreshFocusedActivity);
  }));

  element.scroll.addEventListener("scroll", () => {
    const current = element.scroll.scrollTop;
    if (programmaticScroll) { lastScrollTop = current; finishProgrammaticScrollSoon(); return; }
    const maximum = Math.max(0, element.scroll.scrollHeight - element.scroll.clientHeight);
    autoScrollEnabled = maximum - current < 120;
    lastScrollTop = current;
  }, { passive: true });
  ["wheel", "touchstart", "pointerdown", "keydown"].forEach((type) => element.scroll.addEventListener(type, cancelProgrammaticScroll, { passive: true }));
  // The header and composer sit outside the scroller, so they need its scrollbar gutter to line up with the column.
  const syncScrollbarGutter = () => document.documentElement.style.setProperty("--conversation-gutter", `${element.scroll.offsetWidth - element.scroll.clientWidth}px`);
  syncScrollbarGutter();
  window.addEventListener("resize", syncScrollbarGutter);

  element.searchToggle.addEventListener("click", (event) => { const open = !element.searchForm.classList.contains("is-open") || element.searchToggle.classList.contains("is-active"); element.searchForm.classList.toggle("is-open", open); event.currentTarget.setAttribute("aria-expanded", String(open)); if (open) element.search.focus(); });
  element.search.addEventListener("input", renderSidebar);
  function openSelectOnFirstTouch(trigger, closed, open) {
    let touchStart = null;
    const trackTouch = (event) => {
      if (!touchStart) return;
      const touch = [...event.touches].find((candidate) => candidate.identifier === touchStart.identifier);
      if (!touch || Math.hypot(touch.clientX - touchStart.x, touch.clientY - touchStart.y) > TOUCH_TAP_TOLERANCE) touchStart = null;
    };
    document.addEventListener("touchstart", (event) => {
      if (event.touches.length > 1) touchStart = null;
    }, true);
    trigger.addEventListener("touchstart", (event) => {
      const touch = event.touches.length === 1 ? event.touches[0] : null;
      touchStart = touch ? { identifier: touch.identifier, x: touch.clientX, y: touch.clientY } : null;
    });
    trigger.addEventListener("touchmove", trackTouch);
    trigger.addEventListener("touchcancel", () => { touchStart = null; });
    trigger.addEventListener("touchend", (event) => {
      const start = touchStart;
      touchStart = null;
      if (!start || !closed()) return;
      const touch = [...event.changedTouches].find((candidate) => candidate.identifier === start.identifier);
      if (!touch || Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TOUCH_TAP_TOLERANCE) return;
      event.preventDefault();
      open();
    }, { passive: false });
  }
  function selectProject(value) {
    const option = element.projectList.querySelector(`[data-project-value="${value}"]`) || element.projectList.querySelector('[data-project-value=""]');
    element.project.value = option.dataset.projectValue;
    element.projectTrigger.querySelector(":scope > :first-child").replaceWith(option.querySelector(".project-monogram").cloneNode(true));
    element.projectTrigger.querySelector(".project-select-trigger-label").textContent = option.querySelector(".project-select-option-label").textContent;
    element.projectList.querySelectorAll("[role=option]").forEach((item) => { item.classList.toggle("is-active", item === option); item.setAttribute("aria-selected", String(item === option)); });
    element.projectList.hidden = true; element.projectTrigger.setAttribute("aria-expanded", "false"); renderSidebar();
  }
  element.clearFilters.addEventListener("click", (event) => { event.preventDefault(); element.search.value = ""; selectProject(""); });
  function openProjectList() {
    element.projectList.hidden = false;
    element.projectTrigger.setAttribute("aria-expanded", "true");
    const rect = element.projectTrigger.getBoundingClientRect();
    Object.assign(element.projectList.style, { left: `${rect.left}px`, top: `${rect.bottom + 4}px`, width: `${Math.max(rect.width, 240)}px` });
  }
  openSelectOnFirstTouch(element.projectTrigger, () => element.projectList.hidden, openProjectList);
  element.projectTrigger.addEventListener("click", () => {
    if (element.projectList.hidden) openProjectList();
    else { element.projectList.hidden = true; element.projectTrigger.setAttribute("aria-expanded", "false"); }
  });
  element.projectList.addEventListener("click", (event) => { const option = event.target.closest("[data-project-value]"); if (option) selectProject(option.dataset.projectValue); });
  document.querySelector("[data-notification-toggle]").addEventListener("click", (event) => { const enabled = event.currentTarget.classList.toggle("is-enabled"); const title = enabled ? "Demo notifications on — click to disable" : "Demo notifications off — click to enable"; event.currentTarget.title = title; event.currentTarget.setAttribute("aria-label", title); });
  element.viewToggle.addEventListener("click", (event) => {
    const option = event.target.closest("[data-conversation-view]");
    const nextFocusedView = option?.dataset.conversationView === "brief";
    if (!option || nextFocusedView === focusedView) return;
    const scrollRect = element.scroll.getBoundingClientRect();
    const anchor = [...element.scroll.querySelectorAll(".message")]
      .filter((message) => focusedConversationMessage(message))
      .find((message) => message.getBoundingClientRect().bottom > scrollRect.top);
    const scrollTop = element.scroll.scrollTop;
    const nearBottom = element.scroll.scrollHeight - scrollTop - element.scroll.clientHeight < 120;
    const anchorOffset = anchor ? anchor.getBoundingClientRect().top - scrollRect.top : null;
    focusedView = nextFocusedView;
    element.panel.classList.toggle("is-conversation-focused", focusedView);
    element.viewToggle.querySelectorAll("[data-conversation-view]").forEach((view) => view.setAttribute("aria-pressed", String(view.dataset.conversationView === (focusedView ? "brief" : "full"))));
    if (nearBottom) element.scroll.scrollTop = element.scroll.scrollHeight;
    else if (anchor) element.scroll.scrollTop += anchor.getBoundingClientRect().top - scrollRect.top - anchorOffset;
    else element.scroll.scrollTop = Math.min(scrollTop, Math.max(0, element.scroll.scrollHeight - element.scroll.clientHeight));
    autoScrollEnabled = nearBottom;
    lastScrollTop = element.scroll.scrollTop;
    refreshOpenFind();
  });
  element.form.addEventListener("submit", (event) => { event.preventDefault(); submitPrompt(); });
  element.prompt.addEventListener("input", () => { const slash = element.prompt.value.startsWith("/"); element.commands.classList.toggle("is-visible", slash); if (slash) element.commands.open = true; persistDraft(); });
  element.prompt.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); submitPrompt(); } });
  element.stop.addEventListener("click", cancelStream);

  document.querySelector("[data-current-session-find-input]").addEventListener("input", updateFind);
  document.querySelector("[data-current-session-find-conversation-only]").addEventListener("change", updateFind);
  document.querySelector("[data-current-session-find-previous]").addEventListener("click", () => moveFind(-1));
  document.querySelector("[data-current-session-find-next]").addEventListener("click", () => moveFind(1));
  document.querySelector("[data-current-session-find-close]").addEventListener("click", () => resetFind(true));
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "f" && !modalIsOpen()) { event.preventDefault(); element.searchForm.classList.add("is-open"); element.searchToggle.setAttribute("aria-expanded", "true"); if (matchMedia("(min-width: 761px)").matches) setDesktopSidebarHidden(false); else document.getElementById("mobile-session-toggle").checked = true; element.search.focus(); }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "f" && !modalIsOpen()) { event.preventDefault(); showFind(); }
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "k" && (!palette.hidden || !modalIsOpen())) { event.preventDefault(); if (palette.hidden) openModal("command-palette-modal"); else closeModal(palette); }
    if (event.key === "Escape" && !event.defaultPrevented) { const modal = document.querySelector("[data-modal]:not([hidden])"); if (modal) closeModal(modal); else if (!element.projectList.hidden) { element.projectList.hidden = true; element.projectTrigger.setAttribute("aria-expanded", "false"); element.projectTrigger.focus(); } }
    if (event.key === "Tab") { const modal = document.querySelector("[data-modal]:not([hidden])"); if (!modal) return; const focusable = [...modal.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])")].filter((control) => control.tabIndex >= 0 && !control.closest("[hidden]")); if (!focusable.length) return; const first = focusable[0], last = focusable[focusable.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); } }
  });

  function showFind() { const find = document.querySelector("[data-current-session-find]"); find.hidden = false; find.querySelector("input").focus(); }

  // The real palette in miniature: the other sessions, then the commands this demo can run.
  const palette = document.querySelector('[data-modal="command-palette-modal"]');
  const paletteInput = palette.querySelector("[data-command-palette-input]");
  const paletteList = palette.querySelector("[data-command-palette-list]");
  const paletteRows = () => [...paletteList.querySelectorAll('[role="option"]')];
  const selectPaletteRow = (selected) => paletteRows().forEach((row) => row.setAttribute("aria-selected", String(row === selected)));
  let paletteRuns = new Map();

  function paletteRow(mark, name, meta, run) {
    const row = document.createElement("button"); row.type = "button"; row.className = "picker-row command-palette-row"; row.tabIndex = -1; row.setAttribute("role", "option");
    for (const [className, text, decorative] of [["picker-cursor", "→", true], ["project-monogram", mark, true], ["command-palette-name", name], ["command-palette-meta", meta], ["command-palette-key", "", true]]) {
      const part = document.createElement("span"); part.className = className; part.textContent = text; if (decorative) part.setAttribute("aria-hidden", "true"); row.append(part);
    }
    paletteRuns.set(row, run);
    return row;
  }

  function paletteGroup(title, rows) {
    if (!rows.length) return;
    const group = document.createElement("div"); group.setAttribute("role", "group"); group.setAttribute("aria-label", title);
    const heading = document.createElement("p"); heading.className = "command-palette-section"; heading.setAttribute("aria-hidden", "true"); heading.textContent = title;
    group.append(heading, ...rows); paletteList.append(group);
  }

  function renderPalette() {
    const words = paletteInput.value.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (text) => words.every((word) => text.toLowerCase().includes(word));
    const session = currentSession();
    const otherView = element.viewToggle.querySelector('[aria-pressed="false"]');
    const sidebarHidden = document.body.classList.contains("desktop-sidebar-hidden");
    const notificationToggle = document.querySelector("[data-notification-toggle]");
    paletteList.replaceChildren(); paletteRuns = new Map();
    // With nothing typed, the session open before this one leads, so Ctrl+K then Enter flips between two.
    const matching = sessions.filter((other) => other.id !== currentId && matches(`${other.name}\n${other.project}`));
    if (!words.length) matching.sort((left, right) => (right.id === previousId) - (left.id === previousId));
    const shown = matching.slice(0, words.length ? 8 : 5);
    paletteGroup(words.length ? "Sessions" : "Recent sessions", shown.map((other) => {
      const row = paletteRow(other.project.slice(0, 2).toLowerCase(), other.name, other.age, () => switchSession(other.id));
      applyIdentity(row.querySelector(".project-monogram"), other);
      return row;
    }));
    for (const [title, commands] of [
      ["This session", [
        ["Choose model and thinking", "/model", "", () => handleSlash("model")],
        ["Session tree", "/tree", "", () => handleSlash("tree")],
        ["Fork from a message", "/fork", "", () => handleSlash("fork")],
        ["Compact context", "/compact", "", () => handleSlash("compact")],
        [session.pinned ? "Unpin" : "Pin", "", "", () => { session.pinned = !session.pinned; persist(); renderSidebar(); }],
        ["Find in session", "", "ctrl+f", showFind],
        [`${otherView.dataset.conversationView === "brief" ? "Brief" : "Full"} activity`, "", "", () => otherView.click()]
      ]],
      ["Gripi", [
        ["New session…", "", "ctrl+n", () => handleSlash("new")],
        ["Environment…", "", "", () => openModal("environment-modal")],
        // On narrow screens the sidebar is a drawer instead.
        ...(matchMedia("(min-width: 761px)").matches ? [[sidebarHidden ? "Show sidebar" : "Hide sidebar", "", "", () => setDesktopSidebarHidden(!sidebarHidden, true)]] : []),
        [notificationToggle.classList.contains("is-enabled") ? "Turn off notifications" : "Turn on notifications", "", "", () => notificationToggle.click()]
      ]]
    ]) {
      paletteGroup(title, commands.filter(([label, slash]) => matches(`${label} ${slash}`)).map(([label, slash, keys, run]) => {
        const row = paletteRow("", label, keys, run);
        if (slash) { const detail = document.createElement("span"); detail.className = "command-palette-detail"; detail.textContent = slash; row.querySelector(".command-palette-name").append(" ", detail); }
        return row;
      }));
    }
    paletteRows().forEach((row, index) => { row.querySelector(".command-palette-key").textContent = index < 9 ? index + 1 : ""; });
    selectPaletteRow(paletteRows()[0]);
    const more = matching.length - shown.length;
    const status = palette.querySelector("[data-command-palette-status]");
    status.textContent = !paletteRows().length ? "No matches." : more ? `${more} more session${more === 1 ? "" : "s"} · ${words.length ? "keep typing" : "type"} to find them` : "";
    status.hidden = !status.textContent;
  }

  function activatePaletteRow(row) { const run = paletteRuns.get(row); if (!run) return; closeModal(palette); run(); }

  paletteInput.addEventListener("input", renderPalette);
  // There is no close button, so a click beside the card closes.
  palette.addEventListener("click", (event) => { if (event.target === palette) closeModal(palette); else activatePaletteRow(event.target.closest('[role="option"]')); });
  paletteInput.addEventListener("keydown", (event) => {
    const rows = paletteRows();
    const cursor = rows.findIndex((row) => row.getAttribute("aria-selected") === "true");
    const digit = event.ctrlKey && (/^[1-9]$/.test(event.key) ? event.key : event.code.match(/^(?:Digit|Numpad)([1-9])$/)?.[1]);
    if (digit) activatePaletteRow(rows[digit - 1]);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") { if (rows.length) { const next = rows[(cursor + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]; selectPaletteRow(next); next.scrollIntoView({ block: "nearest" }); } }
    else if (event.key === "Enter" && !event.isComposing) activatePaletteRow(rows[cursor]);
    // As in the real palette, the input is the only focus stop.
    else if (event.key !== "Tab") return;
    event.preventDefault();
  });

  // The real Environment dialog, with this page in the gateway's place. A visitor may paste a real token here, so values live in this map only: never in storage, and in a field only while typed in.
  let environmentVariables = new Map();
  const environmentModal = document.querySelector('[data-modal="environment-modal"]');
  // The dialog's parts, each under the name its data-environment-… attribute ends with.
  const environment = Object.fromEntries(["description", "list", "form", "name", "value", "remove", "block", "text", "warning", "status", "keys"].map((part) => [part, environmentModal.querySelector(`[data-environment-${part}]`)]));
  let environmentCursor = 0;
  let environmentPreviousName = "";

  function setEnvironmentStatus(text, state = "") { environment.status.textContent = text; environment.status.hidden = !text; environment.status.dataset.state = state; }

  // What the gateway shows of a value: the last two characters of a long one.
  function environmentMask(name) {
    const characters = [...environmentVariables.get(name)];
    return characters.length >= 8 ? `••••••${characters.slice(-2).join("")}` : "••••••••";
  }

  // A row with a mask is a saved variable's; one without adds variables.
  function environmentRow(label, run, mask) {
    const row = document.createElement("button"); row.type = "button"; row.className = `picker-row picker-option environment-row${mask ? "" : " environment-add"}`; row.setAttribute("role", "option");
    for (const [className, text, decorative] of [["picker-cursor", "→", true], ["environment-name", label], ...(mask ? [["environment-value", mask, true]] : [])]) {
      const part = document.createElement("span"); part.className = className; part.textContent = text; if (decorative) part.setAttribute("aria-hidden", "true"); row.append(part);
    }
    row.addEventListener("click", () => { environmentCursor = [...environment.list.children].indexOf(row); run(); });
    environment.list.append(row);
    return row;
  }

  function moveEnvironmentCursor() {
    [...environment.list.children].forEach((row, index) => { row.setAttribute("aria-selected", String(index === environmentCursor)); row.tabIndex = index === environmentCursor ? 0 : -1; });
    environment.list.children[environmentCursor].focus();
  }

  // Closes the form and the block, lists the saved names and puts the cursor back.
  function showEnvironmentList(message = "", state = "") {
    closeEnvironmentForm();
    const names = [...environmentVariables.keys()];
    const github = githubBlock(names);
    environment.list.replaceChildren();
    for (const name of names) environmentRow(name, () => editEnvironmentVariable(name), environmentMask(name));
    environmentRow("+ add variable", () => editEnvironmentVariable(""));
    if (github) {
      const none = github === githubBlock([]);
      const row = environmentRow(none ? "+ add GitHub variables" : "+ add the rest for GitHub", () => openEnvironmentBlock(github, true));
      if (none) { const detail = document.createElement("span"); detail.className = "environment-add-detail"; detail.textContent = "gh, commits and push as you"; row.lastChild.append(" ", detail); }
    }
    environment.description.hidden = environment.list.hidden = environment.keys.hidden = false;
    environment.warning.hidden = !github || !environmentVariables.has("GH_TOKEN");
    setEnvironmentStatus(message || (names.length ? "Changes apply from your next message in each session." : "Nothing set yet."), state);
    moveEnvironmentCursor();
  }

  // Also runs when the dialog closes, so no typed value outlives its form.
  function closeEnvironmentForm() { environment.form.hidden = environment.block.hidden = true; environment.form.reset(); environment.block.reset(); }

  // The form opens under the list; the block takes the list's place.
  function showEnvironmentEditor(editor, field) {
    editor.hidden = false;
    environment.description.hidden = environment.list.hidden = editor === environment.block;
    environment.keys.hidden = environment.warning.hidden = true;
    setEnvironmentStatus("");
    // On touch screens focusing the field would raise the keyboard over what just opened.
    if (matchMedia("(pointer: fine)").matches) field.focus();
  }

  function editEnvironmentVariable(name) {
    // Another row's form may still be open.
    showEnvironmentList();
    environmentPreviousName = name;
    environment.name.value = name;
    // As on the gateway, the form never gets the saved value, which an empty field keeps.
    environment.value.placeholder = name ? `${environmentMask(name)} · leave empty to keep` : "";
    environment.remove.hidden = environment.remove.nextElementSibling.hidden = !name;
    showEnvironmentEditor(environment.form, name ? environment.value : environment.name);
  }

  // The block grows with its lines instead of scrolling inside the dialog.
  function resizeEnvironmentText() { environment.text.style.height = "auto"; environment.text.style.height = `${environment.text.scrollHeight + environment.text.offsetHeight - environment.text.clientHeight}px`; }

  function openEnvironmentBlock(text, github = false) {
    closeEnvironmentForm();
    environment.block.querySelectorAll("[data-environment-github]").forEach((part) => { part.hidden = !github; });
    environment.block.querySelector("[data-environment-pasted]").hidden = github;
    environment.text.value = text;
    showEnvironmentEditor(environment.block, environment.text);
    resizeEnvironmentText();
    // The caret waits at the first value to fill in.
    const empty = text.search(/=$/m) + 1;
    if (empty) environment.text.setSelectionRange(empty, empty);
  }

  function saveEnvironment(form) {
    let saved = 1;
    if (form === environment.block) {
      const result = parseEnvironmentBlock(environment.text.value);
      if (result.error) return setEnvironmentStatus(result.error, "error");
      for (const [name, value] of result.variables) environmentVariables.set(name, value);
      saved = result.variables.length;
      // A block leaves the cursor on "+ add variable"; a single variable keeps it on its row.
      environmentCursor = environmentVariables.size;
    } else {
      const name = environment.name.value.trim(), value = environment.value.value.trim() || environmentVariables.get(environmentPreviousName) || "";
      const renamed = environmentPreviousName && environmentPreviousName !== name;
      const error = renamed && environmentVariables.has(name) ? `${name} is already set.` : environmentError(name, value);
      if (error) return setEnvironmentStatus(error, "error");
      // A renamed variable keeps its place in the list.
      if (renamed) environmentVariables = new Map([...environmentVariables].map((entry) => entry[0] === environmentPreviousName ? [name, value] : entry));
      else environmentVariables.set(name, value);
    }
    showEnvironmentList(saved === 1 ? "Saved · used from your next message." : `Saved ${saved} variables · used from your next message.`, "done");
  }

  environmentModal.addEventListener("submit", (event) => { event.preventDefault(); saveEnvironment(event.target); });
  environmentModal.querySelectorAll("[data-environment-cancel]").forEach((button) => button.addEventListener("click", () => showEnvironmentList()));
  environment.remove.addEventListener("click", () => { environmentVariables.delete(environmentPreviousName); showEnvironmentList("Removed · applies from your next message.", "done"); });
  environment.text.addEventListener("input", resizeEnvironmentText);
  environment.name.addEventListener("paste", (event) => {
    const text = event.clipboardData.getData("text");
    if (text.split("\n").filter((line) => line.trim()).length > 1) { event.preventDefault(); openEnvironmentBlock(text.trim()); }
    else if (text.includes("=")) { event.preventDefault(); [environment.name.value, environment.value.value] = environmentPair(text.trim()); environment.value.focus(); }
  });
  // On the document, so the keys still work after a click on the dialog's text took the focus off its controls.
  document.addEventListener("keydown", (event) => {
    if (environmentModal.hidden) return;
    const editing = !environment.form.hidden || !environment.block.hidden;
    // Handled here, the page does not go on to close the whole dialog.
    if (event.key === "Escape" && editing) { event.preventDefault(); showEnvironmentList(); }
    else if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !environment.block.hidden) { event.preventDefault(); environment.block.requestSubmit(); }
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !editing) {
      event.preventDefault();
      const count = environment.list.children.length;
      environmentCursor = (environmentCursor + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
      moveEnvironmentCursor();
    }
  }, true);
  const newSessionForm = document.querySelector(".new-session-cwd-form");
  const newSessionInput = newSessionForm.querySelector("[data-new-session-input]");
  const newSessionRows = [...newSessionForm.querySelectorAll('[role="option"]')];
  const visibleNewSessionRows = () => newSessionRows.filter((row) => !row.hidden);
  const selectNewSessionRow = (selected) => newSessionRows.forEach((row) => row.setAttribute("aria-selected", String(row === selected)));
  // The static demo has no file system, so "Other folder…" lists one fixed folder: the one its projects sit in.
  let newSessionBrowsing = false;

  function renderNewSession() {
    const query = newSessionInput.value.trim().toLowerCase();
    let digit = 0;
    newSessionRows.forEach((row) => {
      const action = row.dataset.newSessionAction;
      const text = row.querySelector(action === "folder" ? ".new-session-name" : ".new-session-path")?.textContent.toLowerCase();
      row.hidden = (!action || action === "path") === newSessionBrowsing || (text !== undefined && !text.includes(query));
      if (!action && !row.hidden) row.querySelector(".new-session-key").textContent = ++digit;
    });
    newSessionForm.querySelector("[data-new-session-label]").innerHTML = newSessionBrowsing ? 'Folders in <span class="new-session-where">~/Work</span>:' : "Project or path:";
    newSessionForm.querySelector("[data-new-session-hint]").textContent = newSessionBrowsing ? "↑↓ navigate · enter start · esc cancel" : "↑↓ navigate · enter start · ctrl+1…9 start directly · esc cancel";
    // Like the real picker, only a folder is preselected: Enter never starts in the listed folder itself by accident.
    const first = visibleNewSessionRows()[0];
    selectNewSessionRow(!newSessionBrowsing || first.dataset.newSessionAction === "folder" ? first : null);
  }

  function showNewSessionRows(browsing) {
    newSessionBrowsing = browsing;
    newSessionInput.value = "";
    // On touch screens focusing the input would open the keyboard over the list.
    if (matchMedia("(pointer: fine)").matches) newSessionInput.focus();
    renderNewSession();
  }

  function activateNewSessionRow(row) {
    const action = row.dataset.newSessionAction;
    if (action === "path" || action === "back") return showNewSessionRows(action === "path");
    const project = (row.dataset.newSessionProject || row.dataset.newSessionPath).split("/").pop();
    const color = { gripi: "#ff9b73", website: "#9fc5ff", storefront: "#b5e3b0" }[project] || "#f0c674";
    const id = `local-${Date.now()}`;
    sessions.unshift(normalizeSession({ id, name: "New local demo session", project, color, age: "now", pinned: false, messages: [{ role: "assistant", text: "This representative session was created locally. Enter a prompt to try streaming.", time: timeLabel() }] }));
    closeModal(newSessionForm.closest("[data-modal]")); switchSession(id);
  }

  newSessionInput.addEventListener("input", renderNewSession);
  newSessionForm.addEventListener("click", (event) => { const row = event.target.closest('[role="option"]'); if (row) activateNewSessionRow(row); });
  newSessionInput.addEventListener("keydown", (event) => {
    const rows = visibleNewSessionRows();
    const cursor = rows.findIndex((row) => row.getAttribute("aria-selected") === "true");
    // Like the real picker, the key code covers layouts whose digit row types other characters.
    const digit = event.ctrlKey && (/^[1-9]$/.test(event.key) ? event.key : event.code.match(/^(?:Digit|Numpad)([1-9])$/)?.[1]);
    const shortcut = digit && rows.filter((row) => row.dataset.newSessionProject)[digit - 1];
    if (shortcut) activateNewSessionRow(shortcut);
    else if (event.key === "ArrowDown") selectNewSessionRow(rows[(cursor + 1) % rows.length]);
    else if (event.key === "ArrowUp") selectNewSessionRow(rows[(Math.max(cursor, 0) - 1 + rows.length) % rows.length]);
    else if (event.key === "Enter" && !event.isComposing) { if (rows[cursor]) activateNewSessionRow(rows[cursor]); }
    // As in the real picker, the input is the only focus stop.
    else if (event.key !== "Tab") return;
    event.preventDefault();
  });
  document.querySelectorAll("[data-demo-fork]").forEach((button) => button.addEventListener("click", () => { const source = currentSession(); const id = `fork-${Date.now()}`; sessions.unshift(normalizeSession({ ...source, id, name: `${source.name} (fork)`, age: "now", pinned: false, messages: source.messages.slice(0, 4).map((message) => ({ ...message })) })); closeModal(button.closest("[data-modal]")); switchSession(id); }));
  document.querySelectorAll("[data-demo-tree]").forEach((button) => button.addEventListener("click", () => { closeModal(button.closest("[data-modal]")); if (button.dataset.demoTreeTarget) switchSession(button.dataset.demoTreeTarget); }));
  // Like the real picker, a model or thinking level applies on the first click.
  const applyDemoModelSettings = (modal) => { document.querySelector('[data-status-key="model"] .session-status-value').textContent = `${modal.querySelector('[aria-current="true"]').dataset.demoModel} (${modal.querySelector('[aria-pressed="true"]').dataset.demoThinking})`; closeModal(modal); };
  document.querySelectorAll("[data-demo-model]").forEach((row) => row.addEventListener("click", () => { const modal = row.closest("[data-modal]"); modal.querySelectorAll("[data-demo-model]").forEach((other) => { other.setAttribute("aria-current", String(other === row)); other.setAttribute("aria-selected", String(other === row)); }); applyDemoModelSettings(modal); }));
  document.querySelectorAll("[data-demo-thinking]").forEach((button) => button.addEventListener("click", () => { const modal = button.closest("[data-modal]"); modal.querySelectorAll("[data-demo-thinking]").forEach((other) => other.setAttribute("aria-pressed", String(other === button))); applyDemoModelSettings(modal); }));
  document.querySelector("[data-model-search]").addEventListener("input", (event) => { const query = event.target.value.toLowerCase(); document.querySelectorAll("[data-demo-model]").forEach((option) => { option.hidden = !option.textContent.toLowerCase().includes(query); }); });

  let desktopSidebarHidden = false;
  try { desktopSidebarHidden = localStorage.getItem(desktopSidebarHiddenKey) === "true"; } catch (_error) {}
  setDesktopSidebarHidden(desktopSidebarHidden);
  renderHeader(); renderConversation(); renderSidebar(); loadDraft();
  if (!introSeen()) openModal("demo-intro-modal", null);
})(globalThis);
