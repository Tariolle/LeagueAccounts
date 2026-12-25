// "Switch account", shown under the League client's own "Quit?" dialog. The
// backend places the window, and shows it only while that dialog is open.

import "./companion.css";

import { ApiError, accountLabel, api, events, keyId, keyOf, type AccountView, type CompanionBootstrap, type LoginStep } from "./api";
import { activeBan, banRemaining, dateTime } from "./ban";
import { $, esc } from "./dom";
import { asLang, errorText, t, useLang, type MessageKey } from "./i18n";
import { icon } from "./icons";
import { savedMode } from "./prefs";
import { MANY, WHEEL, wheel } from "./wheel";
import { compareRanks, emblem, rankLabel, rankOf } from "./ranks";

type View =
  | { kind: "idle" }
  | { kind: "list" }
  | { kind: "busy"; account: AccountView; text: string }
  | { kind: "done"; account: AccountView }
  | { kind: "failed"; message: string };

/** Client pixels, as in companion.css. */
const ROW = 36;

let boot: CompanionBootstrap;
let view: View = { kind: "idle" };

const panel = $("#panel");

/** Every other login, best rank first. */
function choices(): AccountView[] {
  const current = boot.state.username?.toLowerCase();
  const mode = savedMode();
  return boot.accounts
    .filter((account) => account.accountId.toLowerCase() !== current)
    .sort((a, b) => compareRanks(rankOf(a, mode), rankOf(b, mode)) || accountLabel(a).localeCompare(accountLabel(b)));
}

function row(account: AccountView): string {
  const mode = savedMode();
  const rank = rankOf(account, mode);
  return `
    <button class="row" data-key="${esc(keyId(keyOf(account)))}">
      ${emblem(rank.tier, 22, mode)}
      <span class="row-name">${esc(accountLabel(account))}</span>
      ${activeBan(account) ? `<span class="row-ban">${icon("alert", 12)}</span>` : ""}
      <span class="row-rank">${esc(rankLabel(rank))}</span>
    </button>`;
}

function status(account: AccountView, text: string, end: string): string {
  return `<div class="status">
    ${emblem(rankOf(account, savedMode()).tier, 26, savedMode())}
    <span class="who"><strong>${esc(accountLabel(account))}</strong><small>${esc(text)}</small></span>${end}
  </div>`;
}

function render(): void {
  panel.dataset.kind = view.kind;
  if (view.kind === "busy") {
    panel.innerHTML = `${status(view.account, view.text, `<button class="link" data-do="cancel">${esc(t("common.cancel"))}</button>`)}
      <span class="progress" aria-hidden="true"></span>`;
  } else if (view.kind === "done") {
    panel.innerHTML = status(view.account, t("login.success"), `<span class="check">${icon("check", 16)}</span>`);
  } else if (view.kind === "failed") {
    panel.innerHTML = `<div class="status"><span class="message" title="${esc(view.message)}">${esc(view.message)}</span>
      <button class="link" data-do="${retryable ? "retry" : "app"}">${esc(retryable ? t("load.retry") : "League Accounts")}</button>
      <button class="close" data-do="dismiss" aria-label="${esc(t("common.close"))}">${icon("x", 12)}</button></div>`;
  } else {
    const open = view.kind === "list";
    const accounts = open ? choices() : [];
    const turns = accounts.length > MANY;
    panel.innerHTML = `<button class="btn" data-do="list" aria-expanded="${open}">${esc(t("panel.switch"))}</button>
      ${open ? `<div class="list${turns ? " wheel" : ""}">${accounts.map(row).join("")}</div>` : ""}`;
    if (turns) wheel($(".list", panel));
  }
}

/** The account to try again after a failure that may pass. */
let retryable: AccountView | null = null;

function show(next: View): void {
  const height = (value: View) => {
    if (value.kind !== "list") return 0;
    const count = choices().length;
    return count > MANY ? WHEEL : count * ROW;
  };
  const changed = height(next) !== height(view);
  view = next;
  render();
  if (changed) void api.companionMenu(height(next));
}

async function reload(): Promise<void> {
  boot = await api.companionBootstrap();
  const language = asLang(boot.uiLanguage);
  if (language) useLang(language);
  // Redrawing under the pointer could swallow a click.
  if (view.kind !== "list") render();
}

const banMessage = (until: number | null): string =>
  until == null ? t("ban.stoppedPermanent") : t("ban.stopped", { date: dateTime(until), time: banRemaining(until) });

const FINAL = new Set(["riot_auth_rejected", "riot_rate_limited", "riot_client_missing", "no_password", "not_found", "account_banned"]);

async function login(account: AccountView): Promise<void> {
  if (view.kind === "busy") return;
  retryable = null;
  // Going on despite a ban takes a confirmation, which only the app asks for.
  const ban = boot.launchGame ? activeBan(account) : null;
  if (ban) return show({ kind: "failed", message: banMessage(ban.until) });
  show({ kind: "busy", account, text: t("login.title") });
  try {
    // Picking an account here is the request to leave the open client; the
    // backend still refuses while a match is on.
    await api.login(keyOf(account), savedMode() === "tft", true, false);
    show({ kind: "done", account });
    // The backend hides the panel meanwhile.
    setTimeout(() => {
      if (view.kind === "done") show({ kind: "idle" });
      void reload();
    }, 3000);
  } catch (error) {
    const { code, detail } = error instanceof ApiError ? error : new ApiError("unknown");
    if (code === "login_cancelled") return show({ kind: "idle" });
    if (!FINAL.has(code)) retryable = account;
    show({
      kind: "failed",
      message:
        code === "account_banned" ? banMessage(Number(detail) || null)
        : code === "league_running" ? t("login.inGameTitle")
        : errorText(code, detail),
    });
  }
}

const STEPS: Partial<Record<LoginStep, MessageKey>> = {
  closeLeague: "login.step.closeLeague",
  openClient: "login.step.openClient",
  signOut: "login.step.signOut",
  signIn: "login.step.signIn",
  verification: "login.step.verification",
  launchGame: "login.step.launchGame",
  updating: "login.step.updating",
  retrying: "login.step.retrying",
};

function wire(): void {
  panel.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const key = target.closest<HTMLElement>("[data-key]")?.dataset.key;
    const account = key && boot.accounts.find((entry) => keyId(keyOf(entry)) === key);
    if (account) return void login(account);
    const button = target.closest<HTMLButtonElement>("[data-do]");
    switch (button?.dataset.do) {
      case "list":
        return show({ kind: view.kind === "list" ? "idle" : "list" });
      case "cancel":
        button.disabled = true;
        return void api.cancelLogin();
      case "retry":
        if (retryable) void login(retryable);
        return;
      case "app":
        void api.showMain();
        break;
      case "dismiss":
        break;
      default:
        return;
    }
    show({ kind: "idle" });
    void api.companionDismiss();
  });
  document.addEventListener("contextmenu", (event) => event.preventDefault());
}

async function start(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window) && import.meta.env.DEV) (await import("./mock")).installMock();
  document.documentElement.dataset.mode = savedMode();
  await reload();
  wire();
  await Promise.all([
    events.onCompanionState((state) => {
      boot.state = state;
      if (!state.open && view.kind === "list") show({ kind: "idle" });
      // Accounts or settings may have changed since it was last open.
      if (state.open) void reload();
    }),
    events.onLoginStep((step) => {
      const key = STEPS[step];
      if (key && view.kind === "busy") show({ ...view, text: t(key) });
    }),
    events.onLoginUpdate((progress) => {
      if (view.kind !== "busy" || progress?.percent == null) return;
      show({ ...view, text: `${t("login.step.updating")} · ${Math.round(progress.percent)}%` });
    }),
  ]);
  // A state sent while the listeners were being attached would be missed.
  await reload();
  await document.fonts.ready;
  await api.companionReady();
}

void start().catch((error) => console.error("The switch panel could not start", error));
