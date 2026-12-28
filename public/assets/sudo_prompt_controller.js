// How long the prompt says that its request is gone before it closes.
const GONE_NOTICE_MS = 3000;
// The old password-only preference didn't authorize automatic commands.
const REMEMBER_PASSWORD_KEY = "gripi:sudo-auto-run";

// Owns Gripi's own prompt for the password of a 'gripi sudo' request, which takes the editor's place while the session
// has a pending request. The password lives only in the prompt's field, which every way out of the prompt clears.
export class SudoPromptController {
  constructor(window, { canFocus }) {
    this.window = window;
    this.canFocus = canFocus;
    this.elements = null;
    this.requests = [];
    // Requests that this page answered, cancelled or saw expire, which a poll from before then may still list.
    this.finished = new Set();
    this.request = null;
    this.sending = false;
    this.ticker = null;
    this.closing = null;
    // Whether the prompt went away without an answer from this page, such as when its command gave up, while the user
    // may still be typing the password. Until they press somewhere, the editor doesn't take the focus by itself.
    this.dismissed = false;
    window.addEventListener("pointerdown", () => { this.dismissed = false; }, true);
    // The browser keeps a page for Back and Forward with what its fields hold.
    window.addEventListener("pagehide", () => this.clearPassword());
    window.addEventListener("pageshow", () => this.clearPassword());
  }

  bind(prompt, form) {
    this.elements = prompt && form ? {
      prompt,
      form,
      expiry: prompt.querySelector("[data-sudo-expiry]"),
      command: prompt.querySelector("[data-sudo-command]"),
      cwd: prompt.querySelector("[data-sudo-cwd]"),
      workerTerm: prompt.querySelector("[data-sudo-worker-term]"),
      worker: prompt.querySelector("[data-sudo-worker]"),
      passwordField: prompt.querySelector("[data-sudo-password-field]"),
      password: prompt.querySelector("[data-sudo-password]"),
      rememberField: prompt.querySelector("[data-sudo-remember-field]"),
      remember: prompt.querySelector("[data-sudo-remember]"),
      remembered: prompt.querySelector("[data-sudo-remembered]"),
      error: prompt.querySelector("[data-sudo-error]"),
      run: prompt.querySelector("[data-sudo-run]"),
      cancel: prompt.querySelector("[data-sudo-cancel]"),
      hint: prompt.querySelector("[data-sudo-hint]")
    } : null;
    if (!this.elements) return;
    prompt.addEventListener("keydown", (event) => this.keydown(event));
    const { remember } = this.elements;
    remember.addEventListener("change", () => {
      try {
        if (remember.checked) this.window.localStorage.setItem(REMEMBER_PASSWORD_KEY, "true");
        else this.window.localStorage.removeItem(REMEMBER_PASSWORD_KEY);
      } catch (_error) {}
    });
    this.elements.run.addEventListener("click", () => this.answer());
    this.elements.cancel.addEventListener("click", () => this.cancel());
  }

  get shown() {
    return !!this.request;
  }

  // Takes the session's pending requests, from its page or its live events, and shows the oldest.
  update(requests) {
    this.requests = Array.isArray(requests) ? requests : [];
    // Countdown times come from the gateway. A later, slower poll must not add time.
    const first = this.requests[0];
    const offset = first?.server_now ? Date.parse(first.server_now) - Date.now() : 0;
    this.gatewayOffset = first?.server_now && first.id === this.request?.id ? Math.max(this.gatewayOffset, offset) : offset;
    this.render();
  }

  // Forgets the session before its view is replaced.
  reset() {
    this.clearPassword();
    clearInterval(this.ticker);
    clearTimeout(this.closing);
    this.ticker = this.closing = this.request = null;
    this.requests = [];
    this.finished.clear();
    this.sending = false;
  }

  clearPassword() {
    if (this.elements) this.elements.password.value = "";
  }

  render(answered = false) {
    if (!this.elements || this.closing) return;
    const now = Date.now() + this.gatewayOffset;
    const request = this.requests.find((each) => !this.finished.has(each.id) && Date.parse(each.expires_at) > now) || null;
    if (request?.id === this.request?.id) {
      // Gripi may forget the password while its request shows.
      if (request) this.showRemembered(!!request.remembered, request.run_at);
      return;
    }
    const { prompt, form, command, cwd, workerTerm, worker, password, remember, run, error } = this.elements;
    // Decided before the editor goes, so that a message being typed doesn't go on in the password field.
    const focus = request && !this.request && this.canFocus();
    this.clearPassword();
    // sudo asks again after it rejected the password.
    error.textContent = request?.again ? "Wrong password. Try again." : "";
    error.hidden = !request?.again;
    clearInterval(this.ticker);
    this.ticker = null;
    this.request = request;
    this.sending = false;
    form.toggleAttribute("data-sudo", !!request);
    prompt.hidden = !request;
    // Nothing takes the focus when the prompt goes: what is typed next could be the rest of the password.
    if (!request) {
      this.dismissed = !answered;
      return;
    }
    command.textContent = request.display;
    cwd.textContent = request.cwd;
    // sudo on a worker asks for the password of the worker's user.
    workerTerm.hidden = worker.hidden = !request.worker;
    worker.textContent = request.worker ? `worker ${request.worker}, as root with ${request.user || "its user"}'s password` : "";
    // The box keeps the choice that the user last made in this browser.
    remember.checked = false;
    try { remember.checked = this.window.localStorage.getItem(REMEMBER_PASSWORD_KEY) === "true"; } catch (_error) {}
    this.ticker = setInterval(() => this.tick(), 1000);
    this.showRemembered(!!request.remembered, request.run_at);
    // The first tick may already find it expired and show the next one.
    if (focus && this.request === request) (request.remembered ? run : password).focus({ preventScroll: true });
  }

  showRemembered(remembered, runAt) {
    const { prompt, passwordField, rememberField, remembered: note, run, cancel, hint } = this.elements;
    if (remembered) this.clearPassword();
    passwordField.hidden = rememberField.hidden = remembered;
    note.hidden = !remembered;
    this.runAt = remembered && Date.parse(runAt);
    prompt.toggleAttribute("data-countdown", !!this.runAt);
    cancel.textContent = this.runAt ? "deny" : "cancel";
    run.textContent = this.runAt ? "run now" : "run as root";
    hint.textContent = this.runAt ? "esc deny" : "enter run · esc cancel";
    this.tick();
  }

  tick() {
    const now = Date.now() + this.gatewayOffset;
    const left = Math.ceil((Date.parse(this.request.expires_at) - now) / 1000);
    if (left <= 0) {
      this.finished.add(this.request.id);
      this.render();
      return;
    }
    if (this.runAt) {
      const seconds = Math.ceil((this.runAt - now) / 1000);
      this.elements.expiry.textContent = seconds > 0 ? `runs as root in ${seconds}s` : "deadline reached";
      return;
    }
    this.elements.expiry.textContent = `expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  }

  keydown(event) {
    if (event.isComposing || (this.runAt && this.closing)) return;
    if (event.key === "Escape") {
      // Also keeps Escape from stopping the agent.
      event.preventDefault();
      this.cancel();
    } else if (this.runAt && event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const { run, cancel } = this.elements;
      event.preventDefault();
      (event.target === run ? cancel : run).focus();
    } else if (event.key === "Enter" && (event.target === this.elements.password || event.target === this.elements.remember)) {
      event.preventDefault();
      this.answer();
    }
  }

  answer() {
    const password = this.elements.password.value;
    this.clearPassword();
    return this.send("/sudo/answer", password && this.elements.remember.checked ? { password, auto_run: "1" } : { password });
  }

  cancel() {
    this.clearPassword();
    return this.send("/sudo/cancel", {});
  }

  async send(url, fields) {
    const request = this.request;
    if (!request || this.sending || this.finished.has(request.id)) return;
    this.sending = true;
    this.elements.error.hidden = true;
    let response = null;
    let message = "";
    try {
      // A form body has a known length, unlike a stream, which the gateway refuses for the password.
      response = await this.window.fetch(url, { method: "POST", body: new URLSearchParams({ id: request.id, ...fields }), headers: { Accept: "application/json" } });
      if (!response.ok) message = (await response.json().catch(() => ({}))).error || "";
    } catch (_error) {
    }
    if (this.request !== request) return;
    this.sending = false;
    if (response?.ok) {
      this.finished.add(request.id);
      this.render(true);
      return;
    }
    const { error } = this.elements;
    error.textContent = message || "Could not answer. Try again.";
    error.hidden = false;
    // Without a password, as when Gripi has just forgotten it.
    if (response?.status === 400) this.showRemembered(false);
    // Answered elsewhere, cancelled by its command, or expired: the prompt says so before it closes.
    if (response?.status === 409) {
      this.finished.add(request.id);
      this.closing = setTimeout(() => {
        this.closing = null;
        this.render();
      }, GONE_NOTICE_MS);
    }
  }
}
