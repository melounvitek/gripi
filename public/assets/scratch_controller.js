import { pointPickerCursor } from "./dom.js";

// The scratch overlay shows the page of the user's scratch session, saved or incognito, in a frame over the page, which
// stays as it is. On that page, the controller passes on to the overlay what the page's buttons, keys and links to
// sessions ask for. The page also shows in a window of its own, without the overlay, where it moves the session to a
// project itself, and its links to sessions open as in any session's window.
export class ScratchController {
  // continueInProject opens, over the overlay, the picker of the folder that the session, by its key, continues in, and
  // takeBackHeldMessage puts a message that the page still holds for the session's Pi back in the editor.
  constructor(documentObject, windowObject, focusConversation, openSessionLink, continueInProject, takeBackHeldMessage) {
    this.document = documentObject;
    this.window = windowObject;
    this.focusConversation = focusConversation;
    this.openSessionLink = openSessionLink;
    this.continueInProject = continueInProject;
    this.takeBackHeldMessage = takeBackHeldMessage;
    this.page = documentObject.body.classList.contains("scratch-page");
    this.framed = this.page && windowObject.parent !== windowObject;
    this.overlay = null;
    this.frame = null;
    this.returnFocus = null;
    this.working = false;
    this.sidebarSession = null;
    this.seenInWindow = false;
    this.channel = null;
    this.draft = "";
  }

  initialize() {
    if (this.page) this.initializePage();
    else this.initializeOverlay();
    if (this.framed || (!this.page && !this.overlay) || !this.window.BroadcastChannel) return;
    this.channel = new this.window.BroadcastChannel("gripi-scratch");
    if (this.page) {
      for (const event of ["pageshow", "focus", "visibilitychange"]) {
        this.window.addEventListener(event, () => this.reportSeen());
      }
    } else {
      this.channel.addEventListener("message", ({ data }) => {
        const session = this.frame.contentDocument?.body?.dataset.scratchSession || this.sidebarSession;
        if (!session || data?.session !== session) return;
        // The window can show the reply before the sidebar catches up, or start another turn between refreshes.
        this.seenInWindow = !data.working && this.document.body.classList.contains("scratch-working");
        if (!data.working) this.document.body.classList.remove("scratch-done");
      });
    }
  }

  initializeOverlay() {
    this.overlay = this.document.querySelector("[data-scratch-overlay]");
    if (!this.overlay) return;
    this.frame = this.overlay.querySelector("iframe");
    this.frame.addEventListener("load", () => {
      const source = this.frame.getAttribute("src");
      if (!source || source === "about:blank") return;
      // The new session's composer takes the text that the last one held, which stays only in memory, and grows to fit
      // it, as if typed.
      const composer = this.draft && this.frame.contentDocument?.querySelector(".prompt-form textarea[name='message']");
      if (composer) {
        composer.value = this.draft;
        composer.dispatchEvent(new this.frame.contentWindow.Event("input", { bubbles: true }));
        this.draft = "";
      }
      this.overlay.classList.remove("is-loading");
      if (this.shown()) this.focusFrame();
    });
    // The sidebar, with its button, is rendered again as it refreshes.
    this.document.addEventListener("click", (event) => {
      if (event.target.closest("[data-scratch-toggle]")) this.toggle();
      else if (event.target === this.overlay) this.hide();
    });
    this.document.addEventListener("gripi:sidebar-replaced", () => this.markWorkingFromSidebar());
    this.markWorkingFromSidebar();
    this.window.addEventListener("message", (event) => {
      if (event.origin !== this.window.location.origin || event.source !== this.frame.contentWindow) return;
      if (event.data === "gripi:scratch-hide") this.hide();
      if (event.data === "gripi:scratch-new-session") this.requestNewSession();
      if (event.data?.scratchOpen) {
        this.draft = event.data.draft || "";
        this.startOver(event.data.scratchOpen).catch(() => this.hide());
      }
      // The frame's page, rather than its src, names the session, which may have started over in it.
      if (event.data === "gripi:scratch-continue") this.continueInProject(new URL(this.frame.contentWindow.location.href).searchParams.get("session"));
      if (event.data === "gripi:scratch-working") this.markWorking(true);
      if (event.data === "gripi:scratch-idle") this.markWorking(false);
      if (event.data === "gripi:scratch-gone") this.clearActivity();
      if (event.data === "gripi:scratch-pop-out") this.handOff();
      // The session opens in the page, and the scratch session waits behind it, as for its next question.
      if (event.data?.openSession) {
        this.hide();
        this.openSessionLink(event.data.openSession);
      }
    });
  }

  shown() {
    return !!this.overlay && !this.overlay.hidden;
  }

  toggle() {
    if (this.page) this.tellOverlay("gripi:scratch-hide");
    else if (this.shown()) this.hide();
    else this.show().catch(() => this.hide());
  }

  async show() {
    if (!this.overlay) return;
    this.returnFocus = this.document.activeElement;
    this.overlay.hidden = false;
    this.document.body.classList.remove("scratch-done");
    this.setPageInert(true);
    const drawer = this.document.getElementById("mobile-session-toggle");
    if (drawer) drawer.checked = false;
    await this.load();
  }

  // The gateway answers with the session that the window showed last, or starts a new one, such as after the last one's
  // Pi ended. params ask for another: a new one, a new incognito one, or a saved one.
  async load(params = {}) {
    // The overlay says that the session starts, unless it shows one already.
    if ((this.frame.getAttribute("src") || "about:blank") === "about:blank") this.overlay.classList.add("is-loading");
    const response = await this.window.fetch("/scratch/open", { method: "POST", headers: { Accept: "application/json" }, body: new URLSearchParams(params) });
    if (!response.ok) throw new Error(`Scratch session failed with HTTP ${response.status}`);
    const { redirect } = await response.json();
    if (this.frame.getAttribute("src") === redirect) {
      this.focusFrame();
      return;
    }
    this.overlay.classList.add("is-loading");
    this.clearActivity();
    this.frame.src = redirect;
  }

  // Hiding leaves the session as it is, and the cursor where it was before the overlay.
  hide() {
    if (!this.shown()) return;
    this.overlay.hidden = true;
    this.setPageInert(false);
    if (this.returnFocus?.isConnected && this.returnFocus !== this.document.body) this.returnFocus.focus({ preventScroll: true });
    else this.focusConversation();
    this.returnFocus = null;
  }

  // The frame leaves the session first, as an incognito one ends, so that its page doesn't say that it has ended.
  async startOver(params = { new: "1" }) {
    this.frame.src = "about:blank";
    this.clearActivity();
    this.overlay.classList.add("is-loading");
    await this.load(params);
  }

  // The session goes on in a project, which the page opens, or in a window of its own, so the overlay stops showing it.
  handOff() {
    this.frame.src = "about:blank";
    this.clearActivity();
    this.hide();
  }

  // The button shows that Pi works, and then that it finished out of sight.
  // The body keeps this, as the sidebar, with its button, is rendered again as it refreshes.
  markWorking(working) {
    const body = this.document.body;
    if (!working && body.classList.contains("scratch-working") && !this.shown() && !this.seenInWindow) body.classList.add("scratch-done");
    if (!working) this.seenInWindow = false;
    body.classList.toggle("scratch-working", working);
  }

  // Until the overlay loads the session, such as when it started on another device, the sidebar tells whether Pi works
  // in it. Then the session's page tells at once.
  markWorkingFromSidebar() {
    const button = this.document.querySelector("[data-scratch-toggle]");
    if (!button || (this.frame.getAttribute("src") || "about:blank") !== "about:blank") return;
    // A session that the overlay no longer shows, such as after it started over on another device, didn't finish.
    if (button.dataset.scratchSession !== this.sidebarSession) this.clearActivity();
    this.sidebarSession = button.dataset.scratchSession;
    this.markWorking(button.hasAttribute("data-scratch-working"));
  }

  clearActivity() {
    this.seenInWindow = false;
    this.document.body.classList.remove("scratch-working", "scratch-done");
  }

  setPageInert(inert) {
    this.document.body.classList.toggle("scratch-overlay-open", inert);
    for (const element of this.document.querySelectorAll(".app-shell")) element.inert = inert;
  }

  focusFrame() {
    this.frame.contentWindow?.postMessage("gripi:scratch-focus", this.window.location.origin);
  }

  initializePage() {
    this.document.body.classList.toggle("scratch-framed", this.framed);
    this.document.addEventListener("click", (event) => {
      if (event.target.closest("[data-scratch-hide]")) this.tellOverlay("gripi:scratch-hide");
      if (event.target.closest("[data-scratch-new]")) this.tellOverlay("gripi:scratch-new-session");
      if (event.target.closest("[data-scratch-pop-out]")) this.tellOverlay("gripi:scratch-pop-out");
      if (event.target.closest("[data-scratch-continue]")) {
        if (this.framed) this.tellOverlay("gripi:scratch-continue");
        else this.continueInProject(new URL(this.window.location.href).searchParams.get("session"));
      }
      const recent = event.target.closest("[data-scratch-open]");
      if (recent) this.openRecent(recent);
      // Turning incognito on or off starts another session, which takes what the composer holds, also a message that
      // never left for Pi.
      const incognito = event.target.closest("[data-scratch-incognito-toggle]");
      if (incognito) this.takeBackHeldMessage();
      if (incognito) this.tellOverlay({ scratchOpen: incognito.dataset.scratchIncognitoToggle === "leave" ? { new: "1" } : { incognito: "1" }, draft: this.document.querySelector(".prompt-form textarea[name='message']")?.value });
    });
    this.window.addEventListener("message", (event) => {
      if (event.origin !== this.window.location.origin || event.source !== this.window.parent) return;
      if (event.data === "gripi:scratch-focus") this.focusConversation();
    });
  }

  // Pi took a message, so the session is no longer empty, and its first message names it, as Pi does once it saves it.
  // A slash command that Gripi answers, such as /model, sends Pi none.
  userMessageShown() {
    const body = this.document.body;
    if (!this.page || !body.classList.contains("scratch-fresh")) return;
    body.classList.remove("scratch-fresh");
    const name = this.document.querySelector("[data-scratch-name]");
    const first = this.document.querySelector('#conversation-scroll article[data-role="user"] .message-body');
    if (name && !name.textContent && first) name.textContent = first.textContent.trim().split("\n")[0];
  }

  openRecent(row) {
    this.tellOverlay({ scratchOpen: { session: row.dataset.scratchOpen } });
  }

  // With the composer empty, the arrow keys move the cursor in the list of recent scratch sessions, and Enter opens the
  // one it is on, as in the composer's list of slash commands. The latest session sits at the bottom, so either arrow
  // key jumps to it first.
  handleComposerKey(event) {
    const list = this.page && this.document.querySelector("[data-scratch-recent]");
    // Images with no text make a message too.
    const attached = this.document.querySelector(".attachment-tray")?.childElementCount;
    if (!list || event.target.value !== "" || attached || event.altKey || event.ctrlKey || event.metaKey) return false;
    const rows = [...list.querySelectorAll("[data-scratch-open]")];
    const current = rows.findIndex((row) => row.getAttribute("aria-selected") === "true");
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const last = rows.length - 1;
      const step = event.key === "ArrowDown" ? 1 : -1;
      pointPickerCursor(event.target, rows, current < 0 ? last : Math.max(0, Math.min(current + step, last)));
    } else if (event.key === "Enter" && !event.shiftKey && current >= 0) {
      this.openRecent(rows[current]);
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  }

  // While the overlay shows, the page around it keeps its palette and session search closed, and its page has none.
  blocksPageShortcuts() {
    return this.page || this.shown();
  }

  // Ctrl+N starts the scratch session over while its overlay shows, but not while the overlay loads one.
  requestNewSession() {
    if (this.page) this.tellOverlay("gripi:scratch-new-session");
    else if (!this.shown()) return false;
    else if (!this.overlay.classList.contains("is-loading")) this.startOver().catch(() => this.hide());
    return true;
  }

  // A desktop app's menu event, for the scratch session while its overlay shows.
  passToFrame(event) {
    if (!this.shown()) return false;
    const frameWindow = this.frame.contentWindow;
    frameWindow?.dispatchEvent(new frameWindow.CustomEvent(event.type, { detail: event.detail }));
    return true;
  }

  // The page tells the overlay when Pi starts and stops working.
  reportWorking(working) {
    if (!this.page || working === this.working) return;
    this.working = working;
    this.tellOverlay(working ? "gripi:scratch-working" : "gripi:scratch-idle");
    if (working) this.channel?.postMessage({ session: this.document.body.dataset.scratchSession, working });
    else this.reportSeen();
  }

  reportSeen() {
    if (this.working || this.document.hidden || !this.document.hasFocus()) return;
    this.channel?.postMessage({ session: this.document.body.dataset.scratchSession, working: false });
  }

  // The session ended, such as with its Pi or in another tab.
  gone() {
    if (!this.page) return;
    this.document.body.classList.add("scratch-gone");
    this.tellOverlay("gripi:scratch-gone");
    const notice = this.document.querySelector("[data-scratch-gone]");
    if (notice) notice.hidden = false;
  }

  tellOverlay(message) {
    if (this.framed) this.window.parent.postMessage(message, this.window.location.origin);
  }
}
