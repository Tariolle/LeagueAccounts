// The client bar: one line docked to the League or Riot Client that signs in
// to, or switches to, a saved account. The backend places and shows the window.

import "./styles.css";
import "./league.css";
import "./client-controls.css";
import "./companion.css";

import { ApiError, accountLabel, api, events, keyId, keyOf, type AccountView, type CompanionBootstrap, type LoginStep } from "./api";
import { activeBan, banRemaining, dateTime } from "./ban";
import { $, esc } from "./dom";
import { asLang, errorText, t, useLang, type MessageKey } from "./i18n";
import { icon } from "./icons";
import { savedMode } from "./prefs";
import { compareRanks, emblem, rankLabel, rankOf } from "./ranks";

type View =
  | { kind: "idle" }
  | { kind: "busy"; account: AccountView; text: string }
  | { kind: "done"; account: AccountView }
  | { kind: "failed"; message: string };

const ROW = 40;
const MAX_ROWS = 7;

let boot: CompanionBootstrap;
let view: View = { kind: "idle" };
let open = false;
/** The account picked for the sign-in screen; null follows the last one used. */
let picked: string | null = null;

const bar = $("#bar");
const list = $("#list");

const signedIn = (): AccountView | undefined => {
  const name = boot.state.username?.toLowerCase();
  return name ? boot.accounts.find((account) => account.accountId.toLowerCase() === name) : undefined;
};

/** Accounts to offer: every other login, best rank first. */
function choices(): AccountView[] {
  const current = boot.state.username?.toLowerCase();
  const mode = savedMode();
  return boot.accounts
    .filter((account) => account.accountId.toLowerCase() !== current)
    .sort((a, b) => compareRanks(rankOf(a, mode), rankOf(b, mode)) || accountLabel(a).localeCompare(accountLabel(b)));
}

function suggested(): AccountView | undefined {
  const byId = (id: string | null) => boot.accounts.find((account) => keyId(keyOf(account)) === id);
  return byId(picked) ?? byId(boot.lastAccount && keyId(boot.lastAccount)) ?? choices()[0];
}

const identity = (account: AccountView | undefined, caption: string) => `
  ${emblem(account ? rankOf(account, savedMode()).tier : "Unranked", 28, savedMode())}
  <span class="who"><small>${esc(caption)}</small><strong>${esc(account ? accountLabel(account) : t("bar.unsaved"))}</strong></span>`;

function renderBar(): void {
  bar.dataset.kind = view.kind;
  const close = `<button class="bar-icon" data-do="dismiss" aria-label="${esc(t("common.close"))}">${icon("x", 12)}</button>`;
  const app = `<button class="bar-icon" data-do="app" aria-label="${esc(t("bar.open"))}" title="${esc(t("bar.open"))}"><img src="/icon.png" alt="" width="18" height="18" /></button>`;
  const chevron = icon("chevron-down", 14);
  if (view.kind === "busy") {
    bar.innerHTML = `${identity(view.account, view.text)}
      <button class="btn" data-do="cancel">${esc(t("common.cancel"))}</button><span class="bar-progress" aria-hidden="true"></span>`;
  } else if (view.kind === "done") {
    bar.innerHTML = `${identity(view.account, t("login.success"))}<span class="bar-check">${icon("check", 16)}</span>`;
  } else if (view.kind === "failed") {
    bar.innerHTML = `<span class="bar-alert">${icon("alert", 18)}</span>
      <span class="message" title="${esc(view.message)}">${esc(view.message)}</span>${app}${close}`;
  } else if (boot.state.username) {
    const others = choices().length > 0;
    bar.innerHTML = `${identity(signedIn(), t("bar.signedIn"))}
      ${others ? `<button class="btn" data-do="list" aria-haspopup="listbox" aria-expanded="${open}">${esc(t("bar.switch"))}${chevron}</button>` : ""}${app}${close}`;
  } else {
    const account = suggested();
    bar.innerHTML = `
      <button class="pick" data-do="list" aria-haspopup="listbox" aria-expanded="${open}">${identity(account, t("bar.signInWith"))}${chevron}</button>
      <button class="btn btn-primary" data-do="login">${esc(t("bar.signIn"))}</button>${app}${close}`;
  }
}

function renderList(): void {
  const mode = savedMode();
  list.hidden = !open;
  list.innerHTML = open
    ? choices().map((account) => `
        <button class="row" role="option" data-key="${esc(keyId(keyOf(account)))}">
          ${emblem(rankOf(account, mode).tier, 24, mode)}
          <span class="row-name">${esc(accountLabel(account))}</span>
          ${activeBan(account) ? `<span class="row-ban">${icon("alert", 12)}</span>` : ""}
          <span class="row-rank">${esc(rankLabel(rankOf(account, mode)))}</span>
          <span class="row-region">${esc(account.regionDisplay)}</span>
        </button>`).join("")
    : "";
}

function render(): void {
  document.body.classList.toggle("up", boot.state.up);
  renderBar();
  renderList();
}

function toggleList(next: boolean): void {
  if (open === next) return;
  open = next;
  render();
  // Two pixels for the list's own border.
  void api.companionMenu(open ? Math.min(choices().length, MAX_ROWS) * ROW + 2 : 0);
}

async function reload(): Promise<void> {
  boot = await api.companionBootstrap();
  const language = asLang(boot.uiLanguage);
  if (language) useLang(language);
  render();
}

function banMessage(until: number | null): string {
  return until == null ? t("ban.stoppedPermanent") : t("ban.stopped", { date: dateTime(until), time: banRemaining(until) });
}

function show(next: View): void {
  view = next;
  renderBar();
}

async function login(account: AccountView): Promise<void> {
  if (view.kind === "busy") return;
  toggleList(false);
  // Going on despite a ban takes a confirmation, which only the app asks for.
  const ban = boot.launchGame ? activeBan(account) : null;
  if (ban) return show({ kind: "failed", message: banMessage(ban.until) });
  show({ kind: "busy", account, text: t("login.title") });
  try {
    // Picking an account here is the request to leave the open client; the
    // backend still refuses while a match is on.
    await api.login(keyOf(account), savedMode() === "tft", true, false);
    picked = null;
    show({ kind: "done", account });
    // The backend hides the bar meanwhile.
    setTimeout(() => {
      if (view.kind === "done") view = { kind: "idle" };
      void reload();
    }, 3000);
  } catch (error) {
    const { code, detail } = error instanceof ApiError ? error : new ApiError("unknown");
    if (code === "login_cancelled") show({ kind: "idle" });
    else if (code === "account_banned") show({ kind: "failed", message: banMessage(Number(detail) || null) });
    else if (code === "league_running") show({ kind: "failed", message: t("login.inGameTitle") });
    else show({ kind: "failed", message: errorText(code, detail) });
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
};

function wire(): void {
  bar.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-do]");
    const action = button?.dataset.do;
    if (action === "list") toggleList(!open);
    if (action === "login") {
      const account = suggested();
      if (account) void login(account);
    }
    if (action === "cancel") {
      button!.disabled = true;
      void api.cancelLogin();
    }
    if (action === "app") void api.showMain();
    if (action === "dismiss" || (action === "app" && view.kind === "failed")) {
      open = false;
      view = { kind: "idle" };
      render();
      void api.companionDismiss();
    }
  });
  list.addEventListener("click", (event) => {
    const key = (event.target as HTMLElement).closest<HTMLElement>("[data-key]")?.dataset.key;
    const account = boot.accounts.find((entry) => keyId(keyOf(entry)) === key);
    if (!account) return;
    if (boot.state.username) return void login(account);
    picked = key!;
    toggleList(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") toggleList(false);
  });
  document.addEventListener("contextmenu", (event) => event.preventDefault());
  // Clicking back into the client closes the list.
  window.addEventListener("blur", () => toggleList(false));
}

async function start(): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window) && import.meta.env.DEV) (await import("./mock")).installMock();
  document.documentElement.dataset.mode = savedMode();
  await reload();
  wire();
  await Promise.all([
    events.onCompanionState((state) => {
      const switched = state.username !== boot.state.username;
      boot.state = state;
      document.body.classList.toggle("up", state.up);
      // Another client or account is in front: saved accounts may have changed too.
      if (switched) void reload();
    }),
    events.onLoginStep((step) => {
      const key = STEPS[step];
      if (key && view.kind === "busy") show({ ...view, text: t(key) });
    }),
    events.onLoginUpdate((progress) => {
      if (view.kind !== "busy" || progress?.percent == null) return;
      show({ ...view, text: `${t("login.step.updating")} · ${Math.round(progress.percent)}%` });
    }),
    events.onRankUpdate(() => void reload()),
    events.onAccountUpdate(() => void reload()),
  ]);
  // A state sent while the listeners were being attached would be missed.
  await reload();
  await document.fonts.ready;
  await api.companionReady();
}

void start().catch((error) => console.error("The client bar could not start", error));
