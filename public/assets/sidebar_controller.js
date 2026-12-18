import { notificationReplyPreview } from "./formatting.js";
import { newSessionModalUrl, sessionUrl, withReadState } from "./urls.js";

const DESKTOP_SIDEBAR_HIDDEN_KEY = "gripi:desktop-sidebar-hidden";
const DESKTOP_SIDEBAR_MEDIA = "(min-width: 761px)";
const WORKER_FOLD_CONTROL = "[data-worker-fold-toggle], [data-worker-fold-more], [data-worker-fold-hide]";

export class SidebarController {
  constructor(document, window, projectSelectController, gatewayUpdateController, notify) {
    this.document = document;
    this.window = window;
    this.projectSelectController = projectSelectController;
    this.gatewayUpdateController = gatewayUpdateController;
    this.notify = notify;
    this.element = null;
    this.refreshTimer = null;
    this.searchTimer = null;
    this.asyncEpoch = 0;
    this.refreshRequestVersion = 0;
    this.lastInteractionAt = 0;
    this.temporarySessionsLimit = null;
    this.filterOperationActive = false;
    this.notifiedFinalReplyKeys = new Set();
    this.notifiedSudoRequests = new Set();
    // Keep each open group on its first ten or all sub-sessions across sidebar redraws.
    this.openWorkerFolds = new Map();
    this.listenersBound = false;
    // Pi's search for the sessions about the search's text, and what it said about the last one.
    this.piSearch = null;
    this.piSearchNotice = null;
  }

  initialize() {
    this.bindPageListeners();
    this.applyDesktopVisibilityPreference();
    this.bind();
    this.notifySudoRequests(false);
  }

  bind(element = this.document.querySelector(".session-sidebar")) {
    this.invalidate();
    this.element = element;
    if (!this.element) return null;

    this.projectSelectController.initialize(this.element);
    this.element.querySelectorAll("[data-worker-fold-toggle]").forEach((toggle) => {
      const id = toggle.getAttribute("aria-controls");
      if (!this.openWorkerFolds.has(id)) return;
      const fold = this.document.getElementById(id);
      toggle.setAttribute("aria-expanded", "true");
      fold.hidden = false;
      fold.classList.toggle("is-expanded", this.openWorkerFolds.get(id) === "all");
    });
    if (this.document.body.classList.contains("session-pin-operation-active")) {
      this.element.querySelectorAll("[data-session-pin-toggle]").forEach((control) => { control.disabled = true; });
    }
    this.bindInteractionTracking();
    this.syncUnreadBadges();
    this.gatewayUpdateController.apply();
    this.syncPiSearch();
    return this.element;
  }

  applyDesktopVisibilityPreference() {
    let hidden = false;
    try { hidden = this.window.localStorage?.getItem(DESKTOP_SIDEBAR_HIDDEN_KEY) === "true"; } catch (_error) {}
    this.setDesktopVisibility(hidden);
  }

  setDesktopVisibility(hidden, persist = false) {
    this.document.body.classList.toggle("desktop-sidebar-hidden", hidden);
    this.syncVisibilityToggle();
    if (!persist) return;

    try {
      if (hidden) this.window.localStorage.setItem(DESKTOP_SIDEBAR_HIDDEN_KEY, "true");
      else this.window.localStorage.removeItem(DESKTOP_SIDEBAR_HIDDEN_KEY);
    } catch (_error) {}
  }

  syncVisibilityToggle() {
    const hidden = this.document.body.classList.contains("desktop-sidebar-hidden");
    const label = hidden ? "Show sessions" : "Hide sessions";
    this.document.querySelectorAll("[data-sidebar-visibility-toggle]").forEach((toggle) => {
      toggle.setAttribute("aria-label", label);
      toggle.setAttribute("title", label);
      toggle.setAttribute("aria-expanded", hidden ? "false" : "true");
    });
  }

  invalidate({ clearSessionsLimit = false } = {}) {
    this.asyncEpoch += 1;
    if (this.filterOperationActive) this.setFiltering(false);
    this.filterOperationActive = false;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (clearSessionsLimit) this.temporarySessionsLimit = null;
  }

  pause() {
    this.invalidate();
  }

  bindPageListeners() {
    if (this.listenersBound) return;
    this.listenersBound = true;

    this.document.addEventListener("change", (event) => {
      const select = event.target.closest?.("[data-sidebar-project-filter]");
      if (!select) return;
      this.projectSelectController.sync(select);
      this.changeProjectFilter(select).catch(() => select.form?.submit());
    });
    this.document.addEventListener("submit", (event) => {
      const form = event.target.closest?.(".sidebar-session-search");
      if (!form) return;
      event.preventDefault();
      // Enter asks Pi when the search's text matches no session.
      const query = this.searchQuery(form);
      if (query && query === this.activeSearch() && !this.piSearch && this.element?.querySelector("[data-sidebar-no-match]")) {
        this.startPiSearch();
        return;
      }
      this.changeSearchFilter(form).catch(() => form.submit());
    });
    this.document.addEventListener("input", (event) => {
      if (!event.target.matches?.('.sidebar-session-search input[name="session_search"]')) return;
      this.syncPiSearch();
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => this.changeSearchFilter(this.element?.querySelector(".sidebar-session-search"))?.catch(() => {}), 200);
    });
    this.document.addEventListener("click", (event) => {
      const visibilityToggle = event.target.closest?.("[data-sidebar-visibility-toggle]");
      if (visibilityToggle) {
        event.preventDefault();
        const hidden = !this.document.body.classList.contains("desktop-sidebar-hidden");
        this.setDesktopVisibility(hidden, true);
        this.document.querySelector(hidden ? ".desktop-sessions-open-button" : ".desktop-sessions-close-button")?.focus();
        return;
      }

      const foldControl = event.target.closest?.(WORKER_FOLD_CONTROL);
      if (foldControl) {
        event.preventDefault();
        const focused = foldControl === this.document.activeElement;
        if (foldControl.matches("[data-worker-fold-more]")) {
          const fold = foldControl.parentElement;
          this.openWorkerFolds.set(fold.id, "all");
          fold.classList.add("is-expanded");
          if (focused) foldControl.nextElementSibling.querySelector("a.session").focus();
          return;
        }
        const toggle = foldControl.matches("[data-worker-fold-toggle]") ? foldControl : this.element.querySelector(`[aria-controls="${foldControl.parentElement.id}"]`);
        const fold = this.document.getElementById(toggle.getAttribute("aria-controls"));
        fold.hidden = !fold.hidden;
        toggle.setAttribute("aria-expanded", String(!fold.hidden));
        if (fold.hidden) {
          this.openWorkerFolds.delete(fold.id);
          fold.classList.remove("is-expanded");
        } else {
          this.openWorkerFolds.set(fold.id, "first");
        }
        // Keyboard users can move straight through the children. A tap on the parent shouldn't scroll it away.
        if (focused && fold.hidden) toggle.focus();
        if (focused && !fold.hidden && event.detail === 0) fold.querySelector("a.session").focus();
        return;
      }

      const clearFiltersLink = event.target.closest?.("[data-sidebar-filters-clear]");
      if (clearFiltersLink && this.normalLeftClick(event)) {
        event.preventDefault();
        const targetUrl = new URL(clearFiltersLink.href, this.window.location.href);
        this.applyFilters(targetUrl).catch(() => { this.window.location.href = targetUrl.href; });
        return;
      }

      if (event.target.closest?.("[data-pi-search-start]")) {
        this.startPiSearch();
        return;
      }
      if (event.target.closest?.("[data-pi-search-stop]")) {
        this.stopPiSearch();
        return;
      }
      if (event.target.closest?.("[data-pi-search-clear]")) {
        const targetUrl = new URL(this.window.location.href);
        targetUrl.searchParams.delete("session_found");
        this.applyFilters(targetUrl, { searchOnly: true }).catch(() => { this.window.location.href = targetUrl.href; });
        return;
      }

      const searchButton = event.target.closest?.("[data-sidebar-search-toggle]");
      if (searchButton) this.toggleSearch(searchButton);

      const loadMoreButton = event.target.closest?.("[data-sidebar-load-more]");
      if (!loadMoreButton || !this.normalLeftClick(event)) return;
      event.preventDefault();
      this.loadMore(loadMoreButton);
    });
  }

  bindInteractionTracking() {
    const scrollContainer = this.scrollContainer();
    if (!scrollContainer) return;
    const track = () => { this.lastInteractionAt = Date.now(); };
    scrollContainer.onscroll = track;
    scrollContainer.onwheel = track;
    scrollContainer.ontouchstart = track;
    scrollContainer.onpointerdown = track;
  }

  recentlyInteracted() {
    return Date.now() - this.lastInteractionAt < 1000;
  }

  scrollContainer() {
    return this.element?.querySelector(".session-sidebar-content") || this.element;
  }

  fragmentUrl(url = this.window.location.href) {
    const target = new URL(url, this.window.location.href);
    if (url === this.window.location.href && this.temporarySessionsLimit && !target.searchParams.has("sidebar_sessions_limit")) {
      target.searchParams.set("sidebar_sessions_limit", this.temporarySessionsLimit);
    }
    const sidebarUrl = new URL("/sidebar", this.window.location.origin);
    target.searchParams.forEach((value, key) => sidebarUrl.searchParams.append(key, value));
    if (!sidebarUrl.searchParams.has("session")) {
      const selectedSession = this.element?.querySelector("a.session.selected[data-session-path]")?.dataset.sessionPath;
      if (selectedSession) sidebarUrl.searchParams.set("session", selectedSession);
    }
    return withReadState(sidebarUrl, this.document);
  }

  scheduleRefresh(delay = this.refreshDelay()) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (!this.element || this.document.hidden || this.modalIsOpen()) return;
    this.refreshTimer = setTimeout(() => this.refresh().catch(() => {}), delay);
  }

  refreshDelay() {
    const active = this.element?.dataset.hermesWaiting || this.element?.querySelector(".is-waiting, .session-running-indicator, .session-compacting-indicator, [data-scratch-working]");
    const metadataDeferred = this.element?.dataset.sidebarMetadataDeferred !== undefined;
    return active || metadataDeferred ? 2500 : 10000;
  }

  requestRefresh(delay = 0) {
    if (!this.filterOperationActive) this.invalidate();
    this.refreshRequestVersion += 1;
    this.scheduleRefresh(delay);
  }

  async refresh({ force = false } = {}) {
    if (!this.element || (!force && this.modalIsOpen())) return;
    if (force && this.filterOperationActive) {
      this.refreshRequestVersion += 1;
      return;
    }
    if (!force && (this.filterOperationActive || this.controlsActive() || this.recentlyInteracted())) {
      this.scheduleRefresh(1000);
      return;
    }

    const epoch = ++this.asyncEpoch;
    const boundElement = this.element;
    try {
      const response = await fetch(this.fragmentUrl());
      if (!this.current(epoch, boundElement)) return;
      if (!response.ok) {
        this.scheduleRefresh();
        return;
      }
      const html = await response.text();
      if (!this.current(epoch, boundElement)) return;
      if (!force && this.controlsActive()) {
        this.scheduleRefresh(1000);
        return;
      }

      this.replace(html, { scrollTop: this.scrollContainer()?.scrollTop || 0 });
      this.scheduleRefresh();
    } catch (error) {
      if (this.current(epoch, boundElement)) this.scheduleRefresh();
      throw error;
    }
  }

  replace(html, { scrollTop = this.scrollContainer()?.scrollTop || 0, notify = true, preserveSearch = true } = {}) {
    if (!html || !this.element) return null;

    const oldElement = this.element;
    const previousReplyIds = this.completedReplyIds(oldElement);
    const notificationToggle = oldElement.querySelector("[data-notification-toggle]");
    const resourceUsage = oldElement.querySelector("[data-resource-usage]");
    const blockedWindows = oldElement.querySelector("[data-blocked-windows]");
    const previousSearchForm = preserveSearch ? oldElement.querySelector(".sidebar-session-search") : null;
    const previousSearchInput = previousSearchForm?.querySelector('input[name="session_search"]');
    const previousSearchQuery = previousSearchInput?.value;
    const previousSearchOpen = previousSearchForm?.classList.contains("is-open");
    const focusedControl = oldElement.contains(this.document.activeElement) ? this.document.activeElement : null;
    const focusedControlSelector = ["a.session", "[data-worker-fold-toggle]", "[data-session-pin-toggle]", "[data-session-actions-toggle]"].find((selector) => focusedControl?.matches(selector));
    const focusedFoldControl = ["[data-worker-fold-more]", "[data-worker-fold-hide]"].find((selector) => focusedControl?.matches(selector));
    const focusedFold = focusedFoldControl && focusedControl.parentElement.id;
    const focusedSessionPath = focusedControl?.closest(".session-row")?.dataset.sessionPath;
    const focusedVisibilityToggle = this.document.activeElement?.closest?.("[data-sidebar-visibility-toggle]");
    const visibilityToggleFocused = !!focusedVisibilityToggle && oldElement.contains(focusedVisibilityToggle);
    this.projectSelectController.destroy(oldElement);
    if (previousSearchInput !== this.document.activeElement || !this.replaceAround(previousSearchInput, html)) oldElement.outerHTML = html;
    this.bind(this.document.querySelector(".session-sidebar"));
    if (!this.element) return null;

    const replacementSearchForm = this.element.querySelector(".sidebar-session-search");
    const replacementSearchInput = replacementSearchForm?.querySelector('input[name="session_search"]');
    const replacementSearchButton = this.element.querySelector("[data-sidebar-search-toggle]");
    if (replacementSearchInput && previousSearchQuery !== undefined) replacementSearchInput.value = previousSearchQuery;
    if (previousSearchOpen !== undefined) this.setSearchOpen(replacementSearchForm, replacementSearchButton, previousSearchOpen);
    if (notificationToggle) this.element.querySelector("[data-notification-toggle]")?.replaceWith(notificationToggle);
    if (resourceUsage) this.element.querySelector("[data-resource-usage]")?.replaceWith(resourceUsage);
    if (blockedWindows) this.element.querySelector("[data-blocked-windows]")?.replaceWith(blockedWindows);
    if (focusedFold) {
      const fold = this.document.getElementById(focusedFold);
      // The more line goes once ten or fewer sub-sessions are left.
      (fold?.querySelector(`:scope > ${focusedFoldControl}`) || fold?.querySelector(":scope > [data-worker-fold-hide]"))?.focus({ preventScroll: true });
    } else if (focusedControlSelector) {
      const focusedRow = [...this.element.querySelectorAll(".session-row")].find((row) => row.dataset.sessionPath === focusedSessionPath);
      const control = focusedRow?.querySelector(focusedControlSelector) || focusedRow?.querySelector("[data-session-actions-toggle]") || this.element.querySelector("[data-sidebar-search-toggle]");
      // A sub-session that moved past the first ten hides behind the more line.
      (control?.getClientRects().length ? control : focusedRow?.parentElement.querySelector(":scope > [data-worker-fold-more]"))?.focus({ preventScroll: true });
    } else if (visibilityToggleFocused) {
      this.element.querySelector("[data-sidebar-visibility-toggle]")?.focus({ preventScroll: true });
    }
    if (notify) {
      this.notifyBackgroundFinalReplies(previousReplyIds);
      this.notifySudoRequests();
    }
    const refreshedScrollContainer = this.scrollContainer();
    if (refreshedScrollContainer) refreshedScrollContainer.scrollTop = scrollTop;

    const title = this.element.querySelector("a.session.selected .session-title")?.textContent.trim();
    if (title) this.document.dispatchEvent(new this.window.CustomEvent("gripi:sidebar-selected-title", { detail: { title } }));
    this.document.dispatchEvent(new this.window.CustomEvent("gripi:sidebar-replaced"));
    return title || null;
  }

  // Re-creating a focused search field would end typing and close the phone keyboard, so it and its ancestors stay while everything around them is replaced.
  replaceAround(kept, html) {
    const template = this.document.createElement("template");
    template.innerHTML = html;
    let fresh = template.content.querySelector('.sidebar-session-search input[name="session_search"]');
    if (!fresh) return false;

    for (; fresh.parentElement; kept = kept.parentElement, fresh = fresh.parentElement) {
      const parent = kept.parentElement;
      const freshNodes = [...fresh.parentElement.childNodes];
      [...parent.childNodes].forEach((node) => { if (node !== kept) node.remove(); });
      kept.before(...freshNodes.slice(0, freshNodes.indexOf(fresh)));
      kept.after(...freshNodes.slice(freshNodes.indexOf(fresh) + 1));
      [...parent.attributes].forEach(({ name }) => { if (!fresh.parentElement.hasAttribute(name)) parent.removeAttribute(name); });
      [...fresh.parentElement.attributes].forEach(({ name, value }) => parent.setAttribute(name, value));
    }
    return true;
  }

  updateSessionName(path, name) {
    this.invalidate();
    this.element?.querySelectorAll(".session-row").forEach((row) => {
      if (row.dataset.sessionPath !== path) return;

      row.dataset.sessionName = name;
      const title = row.querySelector(".session-title");
      title.textContent = name;
      title.title = name;
      const toggle = row.querySelector("[data-worker-fold-toggle]");
      if (toggle) toggle.setAttribute("aria-label", `${row.querySelector(".worker-tally").title} · ${name}`);
      row.querySelector("[data-session-actions-toggle]")?.setAttribute("aria-label", `Session actions for ${name}`);
      row.querySelector("[data-session-pin-toggle]")?.setAttribute("aria-label", `${row.dataset.pinned === "true" ? "Unpin" : "Pin"} session ${name}`);
      if (row.dataset.current === "true") {
        this.document.dispatchEvent(new this.window.CustomEvent("gripi:sidebar-selected-title", { detail: { title: name } }));
      }
    });
  }

  completedReplyIds(root = this.element) {
    const ids = new Map();
    root?.querySelectorAll("a.session[data-session-path][data-completed-reply-id]").forEach((link) => {
      ids.set(link.dataset.sessionPath, link.dataset.completedReplyId);
    });
    return ids;
  }

  notifyBackgroundFinalReplies(previousReplyIds) {
    this.element?.querySelectorAll("a.session[data-session-path][data-completed-reply-id]").forEach((link) => {
      if (link.dataset.sessionSyncMode === "external_follow") return;

      const sessionPath = link.dataset.sessionPath;
      const previousId = previousReplyIds.get(sessionPath);
      const currentId = link.dataset.completedReplyId;
      if (previousId == null || !currentId || currentId === previousId) return;
      // The open page notifies of its own replies, except in a sub-session, where only the gateway knows who started the turn.
      if (sessionPath === this.currentSessionPath() && this.document.querySelector("#live-output")?.dataset.subSession !== "true") return;

      const key = `${sessionPath}:${currentId}`;
      if (this.notifiedFinalReplyKeys.has(key)) return;
      this.notifiedFinalReplyKeys.add(key);
      const name = link.querySelector(".session-title")?.textContent.trim() || "a background session";
      this.notify(name, notificationReplyPreview(link.dataset.completedReplyPreview), sessionUrl(sessionPath), `gripi-final-reply:${sessionPath}`, sessionPath);
    });
  }

  // Web Push tells of a sudo request at once. Without it, such as in the desktop app, the sidebar's refreshes do, for
  // all the user's sessions, also those that it doesn't list, but not for the requests that the page loaded with.
  notifySudoRequests(notify = true) {
    for (const { tag, session, title, body } of JSON.parse(this.element?.dataset.sudoNotifications || "[]")) {
      if (this.notifiedSudoRequests.has(tag)) continue;
      this.notifiedSudoRequests.add(tag);
      if (notify) this.notify(title, body, sessionUrl(session), tag, session);
    }
  }

  changeProjectFilter(select) {
    if (!select) return null;

    const targetUrl = new URL(this.window.location.href);
    if (select.value) targetUrl.searchParams.set("project", select.value);
    else targetUrl.searchParams.delete("project");
    return this.applyFilters(targetUrl);
  }

  changeSearchFilter(form) {
    clearTimeout(this.searchTimer);
    if (!form) return null;

    const targetUrl = new URL(this.window.location.href);
    const query = form.querySelector('input[name="session_search"]')?.value.trim() || "";
    // What Pi found was for another text.
    if (query !== this.activeSearch()) targetUrl.searchParams.delete("session_found");
    if (query) targetUrl.searchParams.set("session_search", query);
    else targetUrl.searchParams.delete("session_search");
    return this.applyFilters(targetUrl, { searchOnly: true });
  }

  searchQuery(form) {
    return form.querySelector('input[name="session_search"]')?.value.trim() || "";
  }

  // What Pi searches: the search's text within the sidebar's filters.
  piSearchScope(form) {
    const project = this.element.querySelector("[data-sidebar-project-filter]")?.value || "";
    return { query: this.searchQuery(form), project };
  }

  // Asks a hidden Pi for the sessions about the search's text, which the sidebar then lists with those that match it.
  async startPiSearch() {
    const form = this.element?.querySelector(".sidebar-session-search");
    const scope = form && this.piSearchScope(form);
    // While the filters change, the sidebar shows the new ones, but Pi's answer would go to the old ones.
    if (!scope?.query || this.filterOperationActive) return;
    this.piSearch?.controller.abort();
    const search = { scope, controller: new AbortController() };
    this.piSearch = search;
    this.piSearchNotice = null;
    this.syncPiSearch();
    const body = new URLSearchParams({ q: scope.query });
    if (scope.project) body.set("project", scope.project);
    let notice;
    try {
      const response = await fetch("/sessions/find_with_pi", { method: "POST", body, headers: { Accept: "application/json" }, signal: search.controller.signal });
      const payload = await response.json().catch(() => ({}));
      if (this.piSearch !== search) return;
      if (response.ok && payload.sessions?.length) {
        this.piSearch = null;
        const targetUrl = new URL(this.window.location.href);
        targetUrl.searchParams.set("session_search", scope.query);
        targetUrl.searchParams.set("session_found", payload.sessions.join(","));
        await this.applyFilters(targetUrl, { searchOnly: true }).catch(() => { this.window.location.href = targetUrl.href; });
        return;
      }
      notice = response.ok ? "Pi found no other sessions." : `Pi couldn’t search: ${payload.error || `error ${response.status}`}`;
    } catch (error) {
      if (this.piSearch !== search) return;
      notice = `Pi couldn’t search: ${error.message}`;
    }
    this.piSearch = null;
    this.piSearchNotice = { scope, text: notice };
    this.syncPiSearch();
  }

  // Pi's answer would take the sidebar back to the search and filters it was for.
  stopPiSearchOutside(url) {
    const params = new URL(url, this.window.location.href).searchParams;
    const scope = { query: params.get("session_search")?.trim() || "", project: params.get("project") || "" };
    if (JSON.stringify(scope) !== JSON.stringify(this.piSearch?.scope)) this.stopPiSearch();
  }

  stopPiSearch() {
    if (!this.piSearch) return;
    this.piSearch.controller.abort();
    this.piSearch = null;
    this.syncPiSearch();
  }

  // Shows Pi's search in the sidebar, which every redraw does again, and stops it once the search or a filter changes.
  syncPiSearch() {
    const form = this.element?.querySelector(".sidebar-session-search");
    const scope = form && JSON.stringify(this.piSearchScope(form));
    if (this.piSearch && JSON.stringify(this.piSearch.scope) !== scope) {
      this.stopPiSearch();
      return;
    }
    if (!form) return;
    const working = !!this.piSearch;
    form.querySelectorAll("[data-pi-search-start], [data-pi-search-clear]").forEach((control) => { control.hidden = working; });
    const stop = form.querySelector("[data-pi-search-stop]");
    if (stop) stop.hidden = !working;
    const notice = JSON.stringify(this.piSearchNotice?.scope) === scope ? this.piSearchNotice.text : "";
    const text = working ? "Pi is searching conversations…" : notice;
    const status = this.element.querySelector("[data-pi-search-status]");
    if (status) {
      status.textContent = text;
      status.hidden = !text;
    }
    const noMatch = this.element.querySelector("[data-sidebar-no-match]");
    if (noMatch) noMatch.hidden = !!text;
  }

  // A search-only change keeps the field being typed in and the scroll position, and skips the New session dialog, which follows only the project filter.
  async applyFilters(targetUrl, { searchOnly = false } = {}) {
    this.stopPiSearchOutside(targetUrl);
    const refreshRequestVersion = this.refreshRequestVersion;
    this.setFiltering(true);
    this.filterOperationActive = true;
    targetUrl.searchParams.delete("sidebar_sessions_limit");
    this.temporarySessionsLimit = null;

    const epoch = ++this.asyncEpoch;
    const boundElement = this.element;
    try {
      const urls = [this.fragmentUrl(targetUrl.href)];
      if (!searchOnly) urls.push(newSessionModalUrl(targetUrl.href));
      const responses = await Promise.all(urls.map((url) => fetch(url)));
      if (!this.current(epoch, boundElement)) return null;
      if (responses.some((response) => !response.ok)) throw new Error("Sidebar filter refresh failed");
      const [html, modalHtml] = await Promise.all(responses.map((response) => response.text()));
      if (!this.current(epoch, boundElement)) return null;

      this.filterOperationActive = false;
      this.replace(html, { scrollTop: searchOnly ? undefined : 0, notify: false, preserveSearch: searchOnly });
      if (!searchOnly) this.document.dispatchEvent(new this.window.CustomEvent("gripi:sidebar-filtered", { detail: { modalHtml } }));
      this.window.history.replaceState(this.window.history.state, "", targetUrl.href);
      this.scheduleRefresh(refreshRequestVersion !== this.refreshRequestVersion ? 0 : undefined);
      return html;
    } catch (error) {
      if (!this.current(epoch, boundElement)) return null;
      this.filterOperationActive = false;
      this.setFiltering(false);
      throw error;
    }
  }

  async loadMore(button) {
    if (!button || button.classList.contains("is-loading")) return;

    const epoch = ++this.asyncEpoch;
    const boundElement = this.element;
    const previousScrollTop = this.scrollContainer()?.scrollTop || 0;
    const originalLabel = button.querySelector(".sidebar-load-more-label")?.textContent || "Load more";
    button.classList.add("is-loading");
    button.setAttribute("aria-busy", "true");
    const label = button.querySelector(".sidebar-load-more-label");
    if (label) label.textContent = "Loading…";

    try {
      const targetUrl = new URL(button.href, this.window.location.href);
      this.temporarySessionsLimit = targetUrl.searchParams.get("sidebar_sessions_limit") || this.temporarySessionsLimit;
      const response = await fetch(this.fragmentUrl(targetUrl.href));
      if (!response.ok || !this.current(epoch, boundElement)) return;
      const html = await response.text();
      if (!this.current(epoch, boundElement)) return;
      this.replace(html, { scrollTop: previousScrollTop });
      this.scheduleRefresh();
    } catch (_error) {
    } finally {
      if (this.current(epoch, boundElement)) this.scheduleRefresh();
      if (button.isConnected) {
        button.classList.remove("is-loading");
        button.removeAttribute("aria-busy");
        const currentLabel = button.querySelector(".sidebar-load-more-label");
        if (currentLabel) currentLabel.textContent = originalLabel;
      }
    }
  }

  markSessionCompacting(sessionPath) {
    if (!sessionPath || !this.element) return;
    const link = this.element.querySelector(`a.session[data-session-path="${CSS.escape(sessionPath)}"]`);
    if (!link) return;
    link.classList.add("compacting");
    this.scheduleRefresh(2500);
    const meta = link.closest(".session-row:not(.is-waiting)")?.querySelector(".session-meta");
    if (!meta || meta.querySelector(".session-compacting-indicator")) return;
    const indicator = this.document.createElement("span");
    indicator.className = "session-compacting-indicator";
    indicator.setAttribute("role", "img");
    indicator.title = "Compacting context";
    indicator.setAttribute("aria-label", "Compacting context");
    meta.replaceChildren(indicator);
  }

  syncUnreadBadges() {
    const count = Number(this.element?.dataset.unreadSessionCount || 0);
    const label = `${count} unread ${count === 1 ? "session" : "sessions"}`;
    const text = count > 99 ? "99+" : String(count);
    this.document.querySelectorAll(".mobile-sessions-button, .desktop-sessions-button").forEach((button) => {
      let badge = button.querySelector(".mobile-sessions-unread-badge");
      if (count <= 0) {
        badge?.remove();
        return;
      }
      if (!badge) {
        badge = this.document.createElement("span");
        badge.className = "mobile-sessions-unread-badge";
        button.append(badge);
      }
      badge.textContent = text;
      badge.setAttribute("aria-label", label);
      badge.setAttribute("title", label);
    });
  }

  setSearchOpen(form, button, open) {
    const input = form?.querySelector('input[name="session_search"]');
    if (!form || !input || !button) return false;
    // The filters stay open while one is on, so its count and clear link stay in sight.
    const filtered = !!(input.value.trim() || this.element?.querySelector("[data-sidebar-project-filter]")?.value);
    form.classList.toggle("is-open", open || filtered);
    button.classList.toggle("is-active", filtered);
    button.setAttribute("aria-expanded", open || filtered ? "true" : "false");
    return true;
  }

  openSearch() {
    const form = this.element?.querySelector(".sidebar-session-search");
    const input = form?.querySelector('input[name="session_search"]');
    const button = this.element?.querySelector("[data-sidebar-search-toggle]");
    if (!this.setSearchOpen(form, button, true)) return false;
    this.reveal();
    input.focus({ preventScroll: true });
    input.select();
    return true;
  }

  // With the focus on its control, as if it had been opened from the keyboard.
  openProjectFilter() {
    const wrapper = this.element?.querySelector("[data-sidebar-project-filter]")?.closest("[data-project-select]");
    const trigger = wrapper?._projectSelectState?.trigger;
    if (!trigger) return false;
    this.setSearchOpen(this.element.querySelector(".sidebar-session-search"), this.element.querySelector("[data-sidebar-search-toggle]"), true);
    this.reveal();
    trigger.focus({ preventScroll: true });
    this.projectSelectController.open(wrapper);
    return true;
  }

  // For the moment only: a hidden sidebar stays hidden after a reload.
  reveal() {
    const mobileToggle = this.document.getElementById("mobile-session-toggle");
    if (mobileToggle) mobileToggle.checked = true;
    if (this.window.matchMedia?.(DESKTOP_SIDEBAR_MEDIA).matches) this.setDesktopVisibility(false);
  }

  closeSearch(event) {
    if (event.key !== "Escape") return false;
    const form = this.document.activeElement?.closest?.(".sidebar-session-search") || event.target?.closest?.(".sidebar-session-search");
    if (!form?.classList.contains("is-open")) return false;
    const button = form.closest(".session-sidebar")?.querySelector("[data-sidebar-search-toggle]");
    if (!this.setSearchOpen(form, button, false)) return false;
    // A filter that is on keeps the field in sight, but Escape still leaves it.
    if (form.contains(this.document.activeElement)) this.document.activeElement.blur();
    this.closeMobile();
    event.preventDefault();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    return true;
  }

  toggleSearch(button) {
    const container = button.closest(".recent-sessions");
    const form = container?.querySelector(".sidebar-session-search");
    const input = form?.querySelector('input[name="session_search"]');
    if (!form || !input) return;
    if (this.setSearchOpen(form, button, !form.classList.contains("is-open")) && form.classList.contains("is-open")) input.focus();
  }

  closeMobile() {
    const toggle = this.document.getElementById("mobile-session-toggle");
    if (toggle) toggle.checked = false;
  }

  setFiltering(filtering) {
    this.element?.classList.toggle("is-filtering", filtering);
    const trigger = this.element?.querySelector("[data-sidebar-project-filter]")?.closest("[data-project-select]")?._projectSelectState?.trigger;
    if (!trigger) return;
    trigger.disabled = filtering;
    trigger.setAttribute("aria-busy", filtering ? "true" : "false");
  }

  controlsActive() {
    return this.projectSelectController.isActive(this.element) || this.document.body.classList.contains("session-shortcuts-visible") || this.document.body.classList.contains("session-pin-operation-active");
  }

  currentSessionPath() {
    return this.element?.querySelector("a.session.selected[data-session-path]")?.dataset.sessionPath || new URLSearchParams(this.window.location.search).get("session") || "";
  }

  activeSearch() {
    return new URLSearchParams(this.window.location.search).get("session_search") || "";
  }

  modalIsOpen() {
    return !!this.document.querySelector('[data-modal]:not([hidden], [data-modal="extension-ui-modal"])');
  }

  current(epoch, element) {
    return epoch === this.asyncEpoch && element === this.element && !!this.element;
  }

  normalLeftClick(event) {
    return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  }
}
