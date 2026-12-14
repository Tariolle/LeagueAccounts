import { t } from "./i18n";
import { hydrateIcons, icon } from "./icons";

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape untrusted text (account names, descriptions) for HTML templates. */
export const esc = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char]);

export const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
};

export function fragment(html: string): HTMLElement {
  const template = document.createElement("template");
  template.innerHTML = html.trim();
  const element = template.content.firstElementChild as HTMLElement;
  hydrateIcons(element);
  return element;
}

export const reducedMotion = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Remove an element after its exit animation (or immediately without motion). */
export function leave(element: HTMLElement, className = "leaving"): Promise<void> {
  return new Promise((resolve) => {
    if (reducedMotion()) {
      element.remove();
      resolve();
      return;
    }
    element.classList.add(className);
    const done = () => {
      element.remove();
      resolve();
    };
    element.addEventListener("animationend", done, { once: true });
    setTimeout(done, 450);
  });
}

// ---------------------------------------------------------------- toasts

type ToastKind = "success" | "error" | "info";

const TOAST_ICONS: Record<ToastKind, string> = { success: "check", error: "alert", info: "info" };

interface Notice {
  kind: ToastKind;
  title: string;
  body: string;
  duration: number;
  count: number;
  refresh?: () => void;
  dismissIfIdle?: () => void;
}

const visible = new Set<Notice>();
const pending: Notice[] = [];

/** Never take focus on arrival. Return it only if the user was inside when closing. */
export function noticeFocus(element: HTMLElement): () => void {
  let previous = document.activeElement;
  element.addEventListener("focusin", (event) => {
    if (event.relatedTarget instanceof HTMLElement && !element.contains(event.relatedTarget)) previous = event.relatedTarget;
  });
  return () => {
    if (!element.contains(document.activeElement)) return;
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    if (element.contains(document.activeElement)) $("#search").focus({ preventScroll: true });
  };
}

export function toast(kind: ToastKind, title: string, message = "", duration = 3200): void {
  const clean = (text: string) => text.trim().replace(/[.。!！…]+$/, "");
  const body = clean(title) === clean(message) ? "" : message;
  const same = (item: Notice) => item.kind === kind && item.title === title && item.body === body;
  const match = [...visible].find(item => item.refresh && same(item)) ?? pending.find(same);
  if (match) {
    match.count++;
    match.refresh?.();
    return;
  }

  // At most two on screen. Queue errors ahead of routine feedback, without
  // displacing an error or interrupting someone reading a hovered/focused notice.
  const item: Notice = { kind, title, body, duration, count: 1 };
  const routine = pending.findIndex(entry => entry.kind !== "error");
  if (kind === "error" && routine >= 0) pending.splice(routine, 0, item);
  else pending.push(item);
  if (pending.length > 4) pending.pop();
  if (visible.size >= 2 && kind === "error") {
    [...visible].find(entry => entry.kind !== "error")?.dismissIfIdle?.();
  }
  showNext();
}

function showNext(): void {
  if (visible.size >= 2) return;
  const item = pending.shift();
  if (!item) return;
  visible.add(item);
  const { kind, title, body, duration } = item;
  const element = fragment(`
    <div class="toast toast-${kind}">
      <span class="toast-icon" aria-hidden="true">${icon(TOAST_ICONS[kind], 17)}</span>
      <div class="toast-body" role="${kind === "error" ? "alert" : "status"}" aria-atomic="true">
        <strong>${esc(title)}<span class="toast-count"></span></strong>
        ${body ? `<span>${esc(body)}</span>` : ""}
      </div>
      <button class="toast-close" aria-label="${esc(t("common.close"))}">${icon("x", 14)}</button>
    </div>`);
  const restoreFocus = noticeFocus(element);
  let remaining = duration;
  let started = 0;
  let timer: number | undefined;
  let closing = false;
  const busy = () => element.matches(":hover, :focus-within");
  const pause = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    remaining = Math.max(0, remaining - (performance.now() - started));
  };
  const dismiss = async () => {
    if (closing) return;
    closing = true;
    item.refresh = undefined;
    pause();
    restoreFocus();
    element.inert = true;
    await leave(element, "toast-out");
    visible.delete(item);
    showNext();
  };
  const resume = () => {
    if (closing || timer !== undefined || busy()) return;
    started = performance.now();
    timer = window.setTimeout(dismiss, remaining);
  };
  item.refresh = () => {
    pause();
    $(".toast-count", element).textContent = item.count > 1 ? ` ×${item.count}` : "";
    remaining = duration;
    resume();
  };
  item.dismissIfIdle = () => { if (!busy()) void dismiss(); };
  element.addEventListener("pointerenter", pause);
  element.addEventListener("pointerleave", resume);
  element.addEventListener("focusin", pause);
  element.addEventListener("focusout", () => queueMicrotask(resume));
  element.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.stopPropagation();
      void dismiss();
    }
  });
  $("button", element).addEventListener("click", dismiss);
  $("#toasts").append(element);
  item.refresh();
}

// ---------------------------------------------------------------- modals

export interface ModalAction {
  label: string;
  kind?: "primary" | "danger" | "ghost";
  value: string;
}

/**
 * Show a modal; resolves with the clicked action value, or null on dismiss.
 * `onSubmit` can validate a form and keep the modal open by returning false.
 * While a submission is pending the controls are disabled and the modal cannot
 * be dismissed, so a slow save cannot be duplicated or raced.
 */
export function modal(options: {
  title: string;
  body: string;
  actions: ModalAction[];
  defaultValue?: string;
  wide?: boolean;
  /// Stack the footer actions vertically; for dialogs whose labels are long
  /// enough that a single row would overflow the modal width.
  stacked?: boolean;
  onOpen?: (root: HTMLElement) => void;
  onSubmit?: (value: string, root: HTMLElement) => boolean | Promise<boolean>;
}): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = fragment(`
      <div class="overlay">
        <div class="modal${options.wide ? " modal-wide" : ""}" role="dialog" aria-modal="true" aria-label="${esc(options.title)}">
          <header class="modal-head">
            <h2>${esc(options.title)}</h2>
          </header>
          <div class="modal-close-mount">
            <button class="modal-close" data-value="__close" aria-label="${esc(t("common.close"))}"><span></span></button>
          </div>
          <form class="modal-body" novalidate>${options.body}</form>
          <footer class="modal-foot${options.stacked ? " is-stacked" : ""}">
            ${options.actions
              .map(
                (action) =>
                  `<button class="btn btn-${action.kind ?? "ghost"}" data-value="${esc(action.value)}">${esc(action.label)}</button>`,
              )
              .join("")}
          </footer>
        </div>
      </div>`);
    const previousFocus = document.activeElement as HTMLElement | null;
    $("#modal-root").append(overlay);
    options.onOpen?.(overlay);
    const fields = overlay.querySelector<HTMLElement>("input, textarea, select");
    /** A no-input danger confirm defaults to its cancel action, not the danger. */
    const defaultAction = (): ModalAction | undefined => {
      if (options.defaultValue !== undefined) {
        return options.actions.find((action) => action.value === options.defaultValue);
      }
      if (!fields && options.actions.some((action) => action.kind === "danger")) {
        return options.actions.find((action) => action.kind !== "danger");
      }
      return options.actions.find((action) => action.kind === "primary" || action.kind === "danger");
    };
    const actionButtons = [...overlay.querySelectorAll<HTMLButtonElement>(".modal-foot button[data-value]")];
    const defaultButton = actionButtons.find((button) => button.dataset.value === defaultAction()?.value);
    (fields ?? defaultButton ?? overlay.querySelector<HTMLElement>(".modal-close"))?.focus();

    let closed = false;
    let submitting = false;
    const wasDisabled = new Map<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, boolean>();
    const lock = (locked: boolean) => {
      if (locked) {
        overlay.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
          "button, input, select, textarea",
        ).forEach((control) => {
          wasDisabled.set(control, control.disabled);
          control.disabled = true;
        });
      } else {
        wasDisabled.forEach((original, control) => {
          control.disabled = original;
        });
        wasDisabled.clear();
      }
    };
    const close = (value: string | null) => {
      if (closed) return;
      closed = true;
      document.removeEventListener("keydown", onKey, true);
      void leave(overlay, "overlay-out");
      previousFocus?.focus?.();
      resolve(value);
    };
    const submit = async (value: string) => {
      if (closed || submitting) return;
      if (!options.onSubmit) {
        close(value);
        return;
      }
      submitting = true;
      lock(true);
      let accepted = false;
      try {
        accepted = await options.onSubmit(value, overlay);
      } catch {
        // A failed save leaves the form open so it can be submitted again.
        return;
      } finally {
        submitting = false;
        lock(false);
        if (!accepted && document.activeElement === document.body) {
          overlay.querySelector<HTMLElement>('[data-value="save"]')?.focus();
        }
      }
      if (closed || !accepted) return;
      close(value);
    };
    const onKey = (event: KeyboardEvent) => {
      // A child dialog owns the keyboard until it closes. Ignore its exit
      // animation too, so the editor becomes active as soon as it is dismissed.
      const top = [...document.querySelectorAll("#modal-root > .overlay:not(.overlay-out)")].at(-1);
      if (closed || top !== overlay) return;
      if (event.key === "Tab") {
        const focusable = [...overlay.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex='0']")]
          .filter(control => control.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!submitting) close(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay && !submitting) close(null);
    });
    overlay.querySelectorAll<HTMLButtonElement>("[data-value]").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.preventDefault();
        if (submitting) return;
        const value = button.dataset.value ?? "";
        if (value === "__close") close(null);
        else void submit(value);
      });
    });
    overlay.querySelector("form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      const primary = defaultAction();
      if (primary) void submit(primary.value);
    });
  });
}

// ---------------------------------------------------------------- context menu

export interface MenuItem {
  label: string;
  icon: string;
  danger?: boolean;
  run: () => void;
}

// The client's context menus have no separators or shortcut chips.
export function contextMenu(x: number, y: number, items: MenuItem[]): void {
  closeMenu();
  const menu = fragment(`
    <div class="menu" role="menu">
      ${items
        .map(
          (item, index) => `<button class="menu-item${item.danger ? " danger" : ""}" role="menuitem" data-index="${index}">
                 ${icon(item.icon, 15)}<span>${esc(item.label)}</span>
               </button>`,
        )
        .join("")}
    </div>`);
  $("#menu-root").append(menu);
  const { innerWidth, innerHeight } = window;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - rect.height - 8)}px`;
  menu.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (!button) return;
    const item = items[Number(button.dataset.index)];
    closeMenu();
    item.run();
  });
  setTimeout(() => {
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("blur", closeMenu);
  });
}

function outside(event: MouseEvent) {
  if (!(event.target as HTMLElement).closest(".menu")) closeMenu();
}

function escape(event: KeyboardEvent) {
  if (event.key === "Escape") {
    event.stopPropagation();
    closeMenu();
  }
}

export function closeMenu(): void {
  document.removeEventListener("mousedown", outside, true);
  document.removeEventListener("keydown", escape, true);
  window.removeEventListener("blur", closeMenu);
  document.querySelectorAll<HTMLElement>("#menu-root .menu").forEach((menu) => void leave(menu, "menu-out"));
}
