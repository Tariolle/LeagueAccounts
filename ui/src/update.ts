// Updates: offer a newer release, download it once the user accepts, then
// offer a restart into it. Closing the app instead is enough: the next launch
// runs the new version. A release the app can't install, or a failed install,
// falls back to the release page.
import { ApiError, api, events, type UpdateStatus } from "./api";
import { $, esc, fragment, leave, noticeFocus, toast } from "./dom";
import { errorText, localeTag, t } from "./i18n";
import { icon } from "./icons";

type Kind = "offer" | "manual" | "progress" | "ready";

let current: UpdateStatus | null = null;
let banner: HTMLElement | null = null;
/** Banners closed this session, as "kind:version"; Settings › Check now shows them again. */
const dismissed = new Set<string>();

const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code) : "";

/** Subscribe before reading the state, so no change in between is missed. */
export async function wireUpdates(): Promise<void> {
  await events.onUpdateStatus(apply);
  apply(await api.updateStatus());
}

function apply(status: UpdateStatus): void {
  if (current && status.seq < current.seq) return;
  current = status;
  showBanner();
  renderResult();
}

function kindOf(status: UpdateStatus): Kind | null {
  if (!status.release) return null;
  switch (status.phase) {
    case "available":
      return status.installable ? "offer" : "manual";
    case "failed":
      return "manual";
    case "downloading":
      return "progress";
    case "ready":
    case "restarting":
      return "ready";
    default:
      return null;
  }
}

const megabytes = (bytes: number): string =>
  new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1048576);

const closeButton = (): string =>
  `<button class="icon-btn" data-update="close" aria-label="${esc(t("common.close"))}" data-tooltip="${esc(t("common.close"))}">${icon("x")}</button>`;

function template(kind: Kind, status: UpdateStatus): string {
  const version = status.release?.version ?? "";
  switch (kind) {
    case "offer":
      return `
        <div class="update-body">
          <strong>${esc(t("update.available"))}</strong>
          <span>${esc(t("update.offer", { version }))}</span>
        </div>
        <button class="btn btn-primary" data-update="install">${icon("download", 15)}${esc(t("update.install"))}</button>
        ${closeButton()}`;
    case "manual":
      return `
        <div class="update-body">
          <strong>${esc(t("update.available"))}</strong>
          <span>${esc(t(status.phase === "failed" ? "update.failedText" : "update.text", { version }))}</span>
        </div>
        <button class="btn btn-primary" data-update="open">${icon("download", 15)}${esc(t("update.download"))}</button>
        ${closeButton()}`;
    case "progress": {
      const label = t("update.downloading", { version });
      return `
        <div class="update-body">
          <strong>${esc(label)}</strong>
          <div class="update-meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(label)}"><span></span></div>
          <span class="update-progress-detail"></span>
        </div>
        ${closeButton()}`;
    }
    case "ready":
      return `
        <div class="update-body">
          <strong>${esc(t("update.ready"))}</strong>
          <span>${esc(t("update.readyText", { version }))}</span>
        </div>
        <button class="btn btn-primary" data-update="restart">${icon("refresh-cw", 15)}${esc(t("update.restart"))}</button>
        ${closeButton()}`;
  }
}

/**
 * Show the banner for the current state, keeping the one already shown for it
 * (progress events only update it). `force` shows a banner closed earlier.
 */
function showBanner(force = false): void {
  const status = current;
  // A periodic check keeps the banner it found last time.
  if (status?.phase === "checking") return;
  const kind = status && kindOf(status);
  const key = kind ? `${kind}:${status.release?.version}` : "";
  if (banner && banner.dataset.key === key) return renderBanner();
  removeBanner();
  if (!status || !kind) return;
  if (force) dismissed.delete(key);
  if (dismissed.has(key)) return;
  const element = fragment(`<div class="update-banner" role="status" data-key="${esc(key)}"${kind === "progress" ? " data-update-progress" : ""}>${template(kind, status)}</div>`);
  banner = element;
  document.querySelectorAll(".update-banner").forEach((old) => old.remove());
  const restoreFocus = noticeFocus(element);
  $("#toasts").after(element);
  element.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-update]");
    if (button?.dataset.update === "close") restoreFocus();
    if (button) void act(button.dataset.update!, element, key);
  });
  renderBanner();
}

function renderBanner(): void {
  if (!banner || !current) return;
  const meter = banner.querySelector<HTMLElement>(".update-meter");
  if (meter) {
    const fraction = current.total ? Math.min(1, current.received / current.total) : 0;
    // CSSOM, not a style attribute: the packaged CSP blocks inline style attributes.
    $("span", meter).style.transform = `scaleX(${fraction})`;
    meter.setAttribute("aria-valuenow", String(Math.floor(fraction * 100)));
    $(".update-progress-detail", banner).textContent = current.total
      ? `${megabytes(current.received)} / ${megabytes(current.total)} MB`
      : "";
  }
  if (current.phase === "restarting") {
    banner.querySelectorAll("button").forEach((button) => (button.disabled = true));
  }
}

function removeBanner(): void {
  banner?.remove();
  banner = null;
}

async function act(action: string, element: HTMLElement, key: string): Promise<void> {
  if (action === "close") {
    dismissed.add(key);
    if (banner === element) banner = null;
    void leave(element, "toast-out");
    return;
  }
  if (action === "open") {
    const url = current?.release?.url ?? "";
    api.openRelease(url).catch((error) => toast("error", t("toast.openFailed"), describe(error), 5000));
    return;
  }
  const buttons = element.querySelectorAll("button");
  buttons.forEach((button) => (button.disabled = true));
  try {
    if (action === "install") apply(await api.installUpdate());
    // The app exits into the new version.
    if (action === "restart") await api.restartToUpdate();
  } catch (error) {
    // A login or rank refresh is running, for example: try again later.
    toast("error", t("toast.updateInstallFailed"), describe(error), 5000);
    buttons.forEach((button) => (button.disabled = false));
  }
}

// ---------------------------------------------------------------- Settings › Check now

export async function checkUpdateNow(button: HTMLButtonElement, output: HTMLElement): Promise<void> {
  button.disabled = true;
  output.removeAttribute("role");
  output.dataset.live = "";
  output.textContent = "…";
  try {
    apply(await api.checkUpdate());
    // Asked for explicitly: show the offer again even if it was closed.
    showBanner(true);
    renderResult();
  } catch (error) {
    delete output.dataset.live;
    output.setAttribute("role", "alert");
    output.textContent = describe(error) || t("toast.updateFailed");
  } finally {
    button.disabled = false;
  }
}

/** Keep the Settings line current while a check or install it started runs. */
function renderResult(): void {
  const output = document.querySelector<HTMLElement>(".update-result[data-live]");
  if (!output || !current) return;
  const version = current.release?.version ?? "";
  const text: Record<UpdateStatus["phase"], string> = {
    idle: "",
    checking: "…",
    upToDate: t(current.release ? "update.latest" : "update.none"),
    available: t(current.installable ? "update.offer" : "update.text", { version }),
    failed: t("update.failedText", { version }),
    downloading: t("update.downloading", { version }),
    ready: t("update.readyText", { version }),
    restarting: t("update.applying"),
  };
  output.textContent = text[current.phase];
}
