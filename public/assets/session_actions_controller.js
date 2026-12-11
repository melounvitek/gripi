const sessionCount = (count) => `${count} ${count === 1 ? "session" : "sessions"}`;

export class SessionActionsController {
  constructor(document, window, callbacks = {}) {
    this.document = document;
    this.window = window;
    this.callbacks = callbacks;
    this.target = null;
    this.pinOperationActive = false;
    this.blockedSessionPaths = [];
    this.blockedSessionGroup = [];
    this.markedPaths = new Set();
    this.markAnchor = null;
    this.initialized = false;
  }

  initialize() {
    if (this.initialized) return;
    this.initialized = true;
    this.document.addEventListener("click", (event) => this.handleClick(event));
    this.document.addEventListener("contextmenu", (event) => this.handleContextMenu(event));
    this.document.addEventListener("keydown", (event) => this.handleKeydown(event), true);
    this.document.addEventListener("submit", (event) => this.handleSubmit(event));
    this.document.addEventListener("gripi:sidebar-replaced", () => this.applyMarks());
  }

  handleClick(event) {
    const link = event.target.closest?.(".session-sidebar a.session");
    if (link && event.button === 0 && !event.altKey) {
      if (event.ctrlKey || event.metaKey || event.shiftKey) {
        event.preventDefault();
        this.closeMenu();
        // Escape clears the marks from a session, and Safari leaves a clicked link unfocused.
        link.focus({ preventScroll: true });
        this.mark(link.closest(".session-row"), event.shiftKey);
        return;
      }
      this.clearMarks();
    }

    const pinToggle = event.target.closest?.("[data-session-pin-toggle]");
    if (pinToggle) {
      const row = pinToggle.closest(".session-row");
      if (!row) return;
      event.preventDefault();
      event.stopPropagation?.();
      this.closeMenu();
      this.target = this.targetFor(row);
      this.togglePin(this.target, { restoreFocus: event.detail === 0 }).catch(() => {});
      return;
    }

    const toggle = event.target.closest?.("[data-session-actions-toggle]");
    if (toggle) {
      event.preventDefault();
      event.stopPropagation?.();
      const rect = toggle.getBoundingClientRect();
      this.openMenu(toggle.closest(".session-row"), { x: rect.left, y: rect.bottom });
      return;
    }

    if (event.target.closest?.("[data-open-pinned-sessions]")) {
      this.closeMenu();
      this.openSessionWindows(Array.from(this.document.querySelectorAll(".pinned-sessions-list .session-row:not(.is-worker)"), (row) => row.dataset.sessionPath));
      return;
    }

    if (event.target.closest?.("[data-open-blocked-windows]")) {
      this.closeMenu();
      this.openSessionWindows(this.blockedSessionPaths, this.blockedSessionGroup);
      return;
    }

    const action = event.target.closest?.("[data-session-action]");
    if (action && this.menu()?.contains(action)) {
      event.preventDefault();
      this.performAction(action.dataset.sessionAction);
      return;
    }
    if (!event.target.closest?.("[data-session-actions-menu]")) this.closeMenu();
  }

  handleContextMenu(event) {
    const row = event.target.closest?.(".session-row");
    if (!row) return;
    event.preventDefault();
    this.openMenu(row, { x: event.clientX, y: event.clientY });
  }

  handleKeydown(event) {
    const menu = this.menu();
    if (!menu) return;
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
      this.closeMenu({ restoreFocus: true });
      return;
    }
    // Only where the marks are, so Escape in the composer or on the page still stops a running task.
    if (event.key === "Escape" && this.markedPaths.size && event.target.closest?.(".session-row")) {
      event.preventDefault();
      event.stopImmediatePropagation?.();
      this.clearMarks();
      return;
    }
    if (!menu.hidden && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      this.moveMenuFocus(event.key);
      return;
    }
    if (event.key === "Tab" && !menu.hidden) this.closeMenu({ restoreFocus: true });
    this.openKeyboardMenu(event);
  }

  openKeyboardMenu(event) {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const row = event.target.closest?.(".session-row");
    if (!row) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    this.openMenu(row, { x: rect.left, y: rect.bottom });
  }

  mark(row, range) {
    // A range leaves out the sub-sessions folded out of sight, or behind a more line.
    const rows = Array.from(this.document.querySelectorAll(".session-sidebar .session-row")).filter((candidate) => !candidate.closest("details:not([open])") && candidate.getClientRects().length);
    const index = rows.indexOf(row);
    const anchor = rows.findIndex((candidate) => candidate.dataset.sessionPath === this.markAnchor);
    const path = row.dataset.sessionPath;
    if (range && anchor >= 0) {
      rows.slice(Math.min(anchor, index), Math.max(anchor, index) + 1).forEach((candidate) => this.markedPaths.add(candidate.dataset.sessionPath));
    } else {
      if (!range && this.markedPaths.has(path)) this.markedPaths.delete(path);
      else this.markedPaths.add(path);
      this.markAnchor = path;
    }
    this.applyMarks();
  }

  // Marks follow sessions across sidebar redraws, and drop those the sidebar no longer shows, so actions only touch visible sessions.
  applyMarks() {
    const rows = Array.from(this.document.querySelectorAll(".session-sidebar .session-row"));
    const shown = new Set(rows.map((row) => row.dataset.sessionPath));
    this.markedPaths.forEach((path) => { if (!shown.has(path)) this.markedPaths.delete(path); });
    rows.forEach((row) => row.classList.toggle("is-marked", this.markedPaths.has(row.dataset.sessionPath)));
  }

  clearMarks() {
    this.markedPaths.clear();
    this.markAnchor = null;
    this.applyMarks();
  }

  moveMenuFocus(key) {
    // offsetParent is null for items hidden by CSS, such as "Open in new window" on touch devices.
    const items = Array.from(this.menu()?.querySelectorAll("button") || []).filter((button) => !button.disabled && button.offsetParent !== null);
    if (items.length === 0) return;
    const current = items.indexOf(this.document.activeElement);
    let index = key === "End" ? items.length - 1 : 0;
    if (key === "ArrowDown") index = (current + 1) % items.length;
    if (key === "ArrowUp") index = (current - 1 + items.length) % items.length;
    items[index].focus();
  }

  openMenu(row, position) {
    const menu = this.menu();
    if (!row || !menu) return false;
    this.closeMenu();
    this.target = this.targetFor(row);
    const marked = Array.from(this.document.querySelectorAll(".session-sidebar .session-row.is-marked"));
    const multiple = marked.length > 1 && marked.includes(row);
    if (multiple) {
      this.target.targets = marked.map((markedRow) => this.targetFor(markedRow));
      this.target.pinned = this.target.targets.every((target) => target.pinned);
    }
    const heading = menu.querySelector("[data-session-actions-heading]");
    if (heading) {
      heading.textContent = `${marked.length} sessions`;
      heading.hidden = !multiple;
    }
    menu.querySelectorAll('[data-session-action="rename"]').forEach((item) => { item.hidden = multiple; });
    const openWindow = menu.querySelector('[data-session-action="window"]');
    if (openWindow) openWindow.textContent = multiple ? "Open in new windows" : "Open in new window";
    const pin = menu.querySelector("[data-session-action-pin]");
    if (pin) {
      pin.textContent = this.target.pinned ? "Unpin" : "Pin";
      pin.disabled = this.pinOperationActive;
    }
    this.configureDeleteAction(menu.querySelector("[data-session-action-delete]"));
    this.clearMenuError(menu);
    row.querySelector("[data-session-actions-toggle]")?.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    this.positionMenu(menu, position);
    menu.querySelector("button:not([hidden])")?.focus();
    return true;
  }

  targetFor(row) {
    return {
      row,
      path: row.dataset.sessionPath,
      name: row.dataset.sessionName,
      current: row.dataset.current === "true",
      busy: row.dataset.busy === "true",
      pinned: row.dataset.pinned === "true"
    };
  }

  configureDeleteAction(button) {
    if (!button) return;
    const multiple = !!this.target.targets;
    button.textContent = multiple ? "Delete sessions…" : "Delete session…";
    let reason = "";
    if (this.deletableTargets(this.target).length === 0) {
      reason = multiple ? "Cannot delete the current session or running sessions" : this.target.current ? "Cannot delete the current session" : "Cannot delete a running session";
    }
    button.setAttribute("aria-disabled", reason ? "true" : "false");
    button.title = reason;
  }

  clearMenuError(menu) {
    const error = menu.querySelector("[data-session-actions-error]");
    if (!error) return;
    error.hidden = true;
    error.textContent = "";
  }

  positionMenu(menu, { x = 0, y = 0 } = {}) {
    const bounds = menu.getBoundingClientRect();
    const width = bounds.width || 180;
    const height = bounds.height || Math.max(120, (bounds.bottom || 0) - (bounds.top || 0));
    menu.style.left = `${Math.max(8, Math.min(x, this.window.innerWidth - width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, this.window.innerHeight - height - 8))}px`;
  }

  closeMenu({ restoreFocus = false } = {}) {
    const menu = this.menu();
    if (menu) menu.hidden = true;
    this.target?.row.querySelector("[data-session-actions-toggle]")?.setAttribute("aria-expanded", "false");
    if (restoreFocus) this.restoreFocus();
  }

  restoreFocus() {
    const row = this.rowForPath(this.target?.path) || this.target?.row;
    const toggle = row?.querySelector("[data-session-actions-toggle]");
    toggle?.focus({ preventScroll: true });
    return !!toggle;
  }

  rowForPath(path) {
    return Array.from(this.document.querySelectorAll(".session-row")).find((row) => row.dataset.sessionPath === path);
  }

  performAction(action) {
    const target = this.target;
    if (!target || action === "delete" && this.deletableTargets(target).length === 0) return;
    this.closeMenu();
    // Marked sessions stay marked until they are deleted, so cancelling the delete keeps them.
    if (target.targets && action !== "delete") this.clearMarks();
    if (action === "rename") this.openRename(target);
    if (action === "pin") {
      this.restoreFocus();
      // One at a time, because a pin change refuses to start while another is running.
      const targets = (target.targets || [target]).filter((each) => each.pinned === target.pinned);
      (async () => { for (const each of targets) await this.togglePin(each); })().catch(() => {});
    }
    if (action === "window") {
      this.restoreFocus();
      this.openSessionWindows((target.targets || [target]).map((each) => each.path));
    }
    if (action === "delete") this.openDelete(target);
  }

  openSessionWindow(path, features = "noopener") {
    return this.window.open(`/?${new URLSearchParams({ session: path, session_only: "1" })}`, "_blank", features);
  }

  // The group is every session of the original request, also when only the windows the browser blocked are left to open.
  openSessionWindows(paths, group = paths) {
    let blocked = [];
    if (paths.length < 2 || this.window.gripiElectron) {
      paths.forEach((path) => this.openSessionWindow(path));
    } else {
      // A browser that blocks pop-ups lets one click open one window, and window.open reports a blocked window only
      // without noopener. So the second window opens without it, sharing this window's process, to learn whether the
      // rest will open. The desktop app blocks nothing and its window.open always returns null.
      this.openSessionWindow(paths[0]);
      const probe = this.openSessionWindow(paths[1], "");
      if (probe) {
        // Without noopener it also starts with a copy of this window's sessionStorage, which holds its notification identity.
        try { probe.sessionStorage.clear(); } catch (_error) {}
        paths.slice(2).forEach((path) => this.openSessionWindow(path));
      } else {
        blocked = paths.slice(1);
      }
    }
    this.blockedSessionPaths = blocked;
    this.blockedSessionGroup = group;
    const note = this.document.querySelector("[data-blocked-windows]");
    note.querySelector("[data-blocked-windows-count]").textContent = `Browser blocked ${blocked.length} ${blocked.length === 1 ? "window" : "windows"}.`;
    note.hidden = blocked.length === 0;
    const current = this.callbacks.currentSessionPath?.();
    // Every session in the group gets its own window, so this one moves on to a session outside it.
    if (paths.includes(current) && !blocked.includes(current)) this.callbacks.detachSession?.(group);
  }

  openRename(target) {
    const modal = this.document.querySelector('[data-modal="session-rename-modal"]');
    const form = modal?.querySelector("[data-session-rename-form]");
    if (!modal || !form) return;
    this.prepareForm(form);
    form.querySelector('[name="session"]').value = target.path;
    form.querySelector('[name="name"]').value = target.name;
    this.callbacks.openModal?.(modal);
    form.querySelector('[name="name"]').select?.();
  }

  openDelete(target) {
    const modal = this.document.querySelector('[data-modal="session-delete-modal"]');
    const form = modal?.querySelector("[data-session-delete-form]");
    if (!modal || !form) return;
    this.prepareForm(form);
    const multiple = !!target.targets;
    const deleting = this.deletableTargets(target);
    const list = form.querySelector("[data-session-delete-list]");
    list.replaceChildren(...deleting.map((each) => {
      const item = this.document.createElement("li");
      item.textContent = each.name;
      item.dataset.sessionPath = each.path;
      return item;
    }));
    list.hidden = !multiple;
    modal.querySelector("[data-session-delete-name]").textContent = multiple ? sessionCount(deleting.length) : target.name;
    const kept = [];
    if (target.targets?.some((each) => each.current)) kept.push("the current session");
    const running = (target.targets || []).filter((each) => each.busy && !each.current).length;
    if (running) kept.push(`${running} running ${running === 1 ? "session" : "sessions"}`);
    const keptNote = modal.querySelector("[data-session-delete-kept]");
    keptNote.textContent = `Keeps ${kept.join(" and ")}.`;
    keptNote.hidden = kept.length === 0;
    const label = multiple ? "Delete sessions" : "Delete session";
    modal.querySelector("h2").textContent = label;
    form.querySelector('[type="submit"]').textContent = label;
    this.callbacks.openModal?.(modal);
  }

  // The gateway refuses to delete the current session and running ones, so a delete of marked sessions leaves them out.
  deletableTargets(target) {
    return (target.targets || [target]).filter((each) => !each.current && !each.busy);
  }

  async togglePin(target, { restoreFocus = false } = {}) {
    if (this.pinOperationActive) return null;
    this.pinOperationActive = true;
    this.setPinControlsDisabled(true);
    const loadingPin = this.rowForPath(target.path)?.querySelector("[data-session-pin-toggle]") || target.row?.querySelector("[data-session-pin-toggle]");
    const idleLabel = loadingPin?.getAttribute("aria-label");
    const idleTitle = loadingPin?.title;
    const loadingLabel = `${target.pinned ? "Unpinning" : "Pinning"} session ${target.name}`;
    loadingPin?.classList.add("is-loading");
    loadingPin?.setAttribute("aria-busy", "true");
    loadingPin?.setAttribute("aria-label", loadingLabel);
    if (loadingPin) loadingPin.title = loadingLabel;
    let succeeded = false;
    try {
      const body = new URLSearchParams({ session: target.path, pinned: target.pinned ? "false" : "true" });
      const response = await fetch("/sessions/pin", { method: "POST", body, headers: { "Accept": "application/json" } });
      if (!response.ok) throw new Error("Could not update pinned session");
      const payload = await response.json();
      await this.callbacks.refresh?.();
      succeeded = true;
      return payload;
    } catch (error) {
      this.showPinError(target, error.message);
      throw error;
    } finally {
      this.pinOperationActive = false;
      this.setPinControlsDisabled(false);
      const pin = this.rowForPath(target.path)?.querySelector("[data-session-pin-toggle]") || loadingPin;
      pin?.classList.remove("is-loading");
      pin?.removeAttribute("aria-busy");
      if (pin && pin === loadingPin) {
        pin.setAttribute("aria-label", idleLabel);
        pin.title = idleTitle;
      }
      const fallback = this.document.querySelector?.("[data-sidebar-search-toggle]") || this.document.querySelector?.("[data-notification-toggle]") || this.document.querySelector?.("[data-sidebar-visibility-toggle]");
      if (succeeded && restoreFocus) (pin || fallback)?.focus({ preventScroll: true });
    }
  }

  setPinControlsDisabled(disabled) {
    this.document.body?.classList.toggle("session-pin-operation-active", disabled);
    this.document.querySelectorAll?.("[data-session-pin-toggle], [data-session-action-pin]").forEach((control) => { control.disabled = disabled; });
  }

  showPinError(target, message) {
    const row = this.rowForPath(target.path) || target.row;
    const toggle = row?.querySelector("[data-session-actions-toggle]");
    if (!toggle) return;
    const rect = toggle.getBoundingClientRect();
    this.openMenu(row, { x: rect.left, y: rect.bottom });
    const error = this.menu()?.querySelector("[data-session-actions-error]");
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  }

  handleSubmit(event) {
    const rename = event.target.closest?.("[data-session-rename-form]");
    const remove = event.target.closest?.("[data-session-delete-form]");
    const form = rename || remove;
    if (!form) return;
    event.preventDefault();
    this.submit(form, remove ? "delete" : "rename");
  }

  async submit(form, action) {
    const modal = form.closest("[data-modal]");
    if (modal.dataset.sessionActionPending === "true") return;
    const body = new FormData(form);
    const renameButton = action === "rename" ? form.querySelector('[type="submit"]') : null;
    if (renameButton) renameButton.textContent = "Renaming…";
    const controls = Array.from(modal.querySelectorAll("button, input"));
    controls.forEach((control) => { control.disabled = true; });
    modal.dataset.sessionActionPending = "true";
    this.clearError(form);
    try {
      await this.sendMutation(form, action, body);
    } finally {
      delete modal.dataset.sessionActionPending;
      if (renameButton) renameButton.textContent = "Rename";
      controls.forEach((control) => { control.disabled = false; });
    }
  }

  async sendMutation(form, action, body) {
    try {
      if (action === "rename") {
        const payload = await this.post(form, action, body);
        this.callbacks.renamed?.(payload);
      } else {
        await this.deleteListed(form);
      }
      delete form.closest("[data-modal]").dataset.sessionActionPending;
      this.callbacks.closeModal?.(form.closest("[data-modal]"));
      this.callbacks.showStatus?.(action === "rename" ? "Session renamed" : form.querySelector("[data-session-delete-list]").hidden ? "Session deleted" : "Sessions deleted");
      this.callbacks.refresh?.().catch(() => {});
    } catch (error) {
      this.showError(form, error.message);
    }
  }

  async post(form, action, body) {
    const response = await fetch(form.action, { method: "POST", body, headers: { "Accept": "application/json" } });
    const responseText = await response.text();
    let payload = null;
    try { payload = JSON.parse(responseText); } catch (_error) {}
    if (!response.ok) throw new Error(payload?.error || responseText.trim() || `Could not ${action} session`);
    return payload;
  }

  // One request per listed session, dropping each deleted one, so trying again after a failure skips them.
  async deleteListed(form) {
    const list = form.querySelector("[data-session-delete-list]");
    try {
      for (const item of Array.from(list.children)) {
        const session = item.dataset.sessionPath;
        // Read for every request, as the window can move on to a listed session while they run.
        await this.post(form, "delete", new URLSearchParams({ session, current_session: this.callbacks.currentSessionPath?.() || "" }));
        item.remove();
        this.markedPaths.delete(session);
      }
      if (!list.hidden) this.clearMarks();
    } finally {
      this.applyMarks();
      if (!list.hidden) form.querySelector("[data-session-delete-name]").textContent = sessionCount(list.children.length);
    }
  }

  prepareForm(form) {
    form.closest("[data-modal]").querySelectorAll("button, input").forEach((control) => { control.disabled = false; });
    this.clearError(form);
  }

  clearError(form) {
    const error = form?.querySelector("[data-session-action-error]");
    if (!error) return;
    error.hidden = true;
    error.textContent = "";
  }

  showError(form, message) {
    const error = form?.querySelector("[data-session-action-error]");
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  }

  menu() {
    return this.document.querySelector("[data-session-actions-menu]");
  }
}
