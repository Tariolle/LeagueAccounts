import "./main.css";

import { ApiError, accountLabel, api, events, keyId, keyOf, parseAccountLine, type AccountView, type Ban, type Decay, type DecayObservation, type Key, type LocaleOption, type Schedule, type Settings, type UpdateAccount } from "./api";
import { activeBan, banRemaining, dateTime } from "./ban";
import { PREFS_KEY } from "./prefs";
import { openLoginOverlay, type LoginOverlay } from "./login";
import { LANGUAGES, applyStatic, asLang, en, errorText, fromBrowser, lang, localeTag, localizeRank, needsLanguageChoice, setLang, t, tierName, useLang, type Lang, type MessageKey } from "./i18n";
import { $, closeMenu, contextMenu, esc, fragment, leave, modal, reducedMotion, toast } from "./dom";
import { hydrateIcons, icon } from "./icons";
import { observeSelects } from "./dropdown";
import { watchTierNames } from "./fit";
import { wireControlMotion } from "./motion";
import { wireTooltips } from "./tooltips";
import { failStartup, revealApp } from "./startup";
import { checkUpdateNow, wireUpdates } from "./update";
import {
  APEX,
  TIER_ORDER,
  duoEligibility,
  rankObservation,
  type DuoResult,
  compareRanks,
  emblem,
  isRanked,
  lpProgress,
  normalizeTier,
  palette,
  rankLabel,
  rankOf,
  type Mode,
  TIERS,
} from "./ranks";

type View = "grid" | "list";
type Sort = "rank" | "name" | "level" | "region";

const state = {
  accounts: [] as AccountView[],
  loadFailed: false,
  regions: [] as string[],
  locales: [] as LocaleOption[],
  mode: "lol" as Mode,
  view: "grid" as View,
  sort: "rank" as Sort,
  tierFilter: null as string | null,
  search: "",
  regionFilter: "all",
  friendTier: "all",
  friendDivision: "I",
  selected: null as string | null,
  pending: new Set<string>(),
  refreshing: false,
  refreshTotal: 0,
  refreshDone: 0,
  settings: null as Settings | null,
  schedule: null as Schedule | null,
};

// ---------------------------------------------------------------- preferences

function loadPrefs(): void {
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    if (prefs.mode === "lol" || prefs.mode === "tft") state.mode = prefs.mode;
    if (prefs.view === "grid" || prefs.view === "list") state.view = prefs.view;
    if (["rank", "name", "level", "region"].includes(prefs.sort)) state.sort = prefs.sort;
  } catch {
    // Storage unavailable: keep defaults.
  }
}

function savePrefs(): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ mode: state.mode, view: state.view, sort: state.sort }));
  } catch {
    // Non-essential.
  }
}

// ---------------------------------------------------------------- helpers

const byId = (id: string) => state.accounts.find((account) => keyId(keyOf(account)) === id);

function splitRiotId(name: string): [string, string] {
  const index = name.lastIndexOf("#");
  return index < 0 ? [name.trim(), ""] : [name.slice(0, index).trim(), name.slice(index + 1).trim()];
}

function duoFor(account: AccountView): DuoResult | null {
  if (state.mode !== "lol" || state.friendTier === "all") return null;
  const friend = { tier: state.friendTier, division: state.friendDivision, lp: "" };
  const server = state.regions.includes(account.regionDisplay) ? account.regionDisplay : null;
  // Filter on the rank the card shows, however old it is.
  return duoEligibility(account.lol, friend, server);
}

function visibleAccounts(): AccountView[] {
  const query = state.search.trim().toLowerCase();
  const list = state.accounts.filter((account) => {
    const rank = rankOf(account, state.mode);
    if (query && !`${account.name} ${account.accountId} ${account.description}`.toLowerCase().includes(query)) {
      return false;
    }
    if (state.regionFilter !== "all" && account.regionDisplay !== state.regionFilter) return false;
    if (state.tierFilter && normalizeTier(rank.tier) !== state.tierFilter) return false;
    return duoFor(account) !== "outside";
  });
  const byName = (a: AccountView, b: AccountView) => accountLabel(a).localeCompare(accountLabel(b), "tr");
  const sorters: Record<Sort, (a: AccountView, b: AccountView) => number> = {
    rank: (a, b) => compareRanks(rankOf(a, state.mode), rankOf(b, state.mode)) || byName(a, b),
    name: byName,
    level: (a, b) => (Number(b.level) || 0) - (Number(a.level) || 0) || byName(a, b),
    region: (a, b) => a.regionDisplay.localeCompare(b.regionDisplay) || byName(a, b),
  };
  return list.sort(sorters[state.sort]);
}

// ---------------------------------------------------------------- card rendering

function historyLine(account: AccountView): string {
  if (state.mode === "tft") {
    return `<span>${t("card.lastSet")}</span><b>${esc(localizeRank(account.tft.lastSet))}</b>`;
  }
  const reached = account.lol.reachedLastSeason || "N/A";
  return `<span>${t("card.lastSeason")}</span><b>${esc(localizeRank(reached))}</b>`;
}

function cardSignature(account: AccountView, pending: boolean): string {
  return JSON.stringify([
    account, state.mode, pending, lang(), banChip(account), decayChip(account),
    rankObservation(account, state.mode).status,
  ]);
}

/** The suspension still in force; a timed one disappears once it ends. */
function banChip(account: AccountView): string {
  const ban = activeBan(account);
  if (!ban) return "";
  const label = ban.until == null ? t("ban.permanent") : t("ban.chip", { time: banRemaining(ban.until) });
  const detail = ban.until == null ? t("ban.permanent") : t("ban.until", { date: dateTime(ban.until) });
  return `<span class="chip chip-ban" data-tooltip="${esc(detail)}">${icon("alert", 11)}<span class="chip-label">${esc(label)}</span></span>`;
}

const DAY_MS = 86_400_000;
/** Tiers Riot decays for inactivity; it starts at Diamond. */
const DECAY_TIERS = new Set(["Diamond", ...APEX]);
/**
 * Days a Flex rank can keep losing LP before it surely leaves Diamond, for a
 * reading saved before the backend worked it out from the reported tier: all
 * of Diamond is 400 LP, lost at 50 a day. Nothing else reports a Flex rank, so
 * a Flex count out of days for longer is dropped rather than left red for good.
 */
const FLEX_DECAY_DAYS = 8;

interface DecayLeft {
  solo: number | null;
  flex: number | null;
  soonest: number;
}

/**
 * Banked days left in each queue: what the League client last reported, minus
 * one for every day since. Riot reports decay only to the signed-in account's
 * client, so this is an estimate until the client is open on that account
 * again, accurate to about a day (Riot's nightly check runs at its own hour).
 */
function decayLeft(account: AccountView, decay: Decay): DecayLeft | null {
  const now = Date.now();
  const elapsed = (readAt: number) => Math.max(0, Math.floor((now - readAt) / DAY_MS));
  const flexElapsed = elapsed((decay.flexObservation ?? decay).readAt);
  // A Solo/Duo rank OP.GG shows below Diamond since the reading can no longer
  // decay (decay itself demotes out of Diamond). An OP.GG rank older than the
  // reading is not trusted over it: OP.GG lags behind a promotion. Flex has no
  // other source than the client, so it is only trusted for as long as decay
  // could leave it in Diamond.
  const solo = rankOf(account, "lol");
  const provenance = account.rankProvenance;
  const rankAt = provenance?.sourceUpdatedAt ?? provenance?.fetchedAt ?? 0;
  const soloDecays = lastRead(decay) > rankAt || !isRanked(solo) || DECAY_TIERS.has(normalizeTier(solo.tier));
  const result = {
    solo: soloDecays && decay.solo != null ? Math.max(0, decay.solo - elapsed(decay.readAt)) : null,
    flex: decay.flex != null && flexElapsed - decay.flex <= (decay.flexDecayLimit ?? FLEX_DECAY_DAYS)
      ? Math.max(0, decay.flex - flexElapsed) : null,
  };
  const known = [result.solo, result.flex].filter((days): days is number => days != null);
  return known.length ? { ...result, soonest: Math.min(...known) } : null;
}

/** When the League client last reported this reading; older saves only know when it changed. */
const lastRead = (observation: DecayObservation): number =>
  Math.max(observation.readAt, observation.seenAt);

/** Explain the countdown: what each queue has left, how decay works and how fresh the count is. */
function decayDetail(decay: Decay, left: DecayLeft): string {
  const queues = [
    left.solo == null ? "" : t("decay.solo", { d: left.solo }),
    left.flex == null ? "" : t("decay.flex", { d: left.flex }),
  ].filter(Boolean).join(" · ");
  const observation = left.flex === left.soonest && left.solo !== left.soonest
    ? decay.flexObservation ?? decay : decay;
  return [
    t("decay.banked", { queues }),
    t("decay.rules", { diamond: tierName("Diamond"), master: tierName("Master") }),
    t("decay.read", { date: dateTime(lastRead(observation)) }),
  ].join("\n");
}

function decayChip(account: AccountView): string {
  if (state.mode !== "lol" || !account.decay) return "";
  const left = decayLeft(account, account.decay);
  if (!left) return "";
  const decaying = left.soonest === 0;
  const urgency = decaying ? " is-decaying" : left.soonest <= 3 ? " is-soon" : "";
  const label = decaying ? t("decay.now") : t("decay.chip", { d: left.soonest });
  return `<span class="chip chip-decay${urgency}" data-tooltip="${esc(decayDetail(account.decay, left))}">${icon("clock", 11)}<span class="chip-label">${esc(label)}</span></span>`;
}

function phoneChip(account: AccountView): string {
  if (!account.phoneVerified) return "";
  const label = t("phone.linked");
  const detail = `${label}\n${t("phone.detail")}`;
  return `<span class="chip chip-phone" role="img" tabindex="0" data-tooltip="${esc(detail)}" aria-label="${esc(label)}">${icon("mobile", 14)}</span>`;
}

/** Where the rank comes from and when, in the rank's tooltip rather than on the card. */
function rankTooltip(account: AccountView): string {
  const { status, source, sourceAt, fetchedAt } = rankObservation(account, state.mode);
  const label = status === "rate_limited" ? t("rank.limited")
    : status === "unavailable" && normalizeTier(rankOf(account, state.mode).tier) !== "Error" ? t("rank.error")
    : status === "stale" ? t("rank.stale") : "";
  return [
    label,
    source,
    sourceAt && t("rank.asOf", { date: dateTime(sourceAt) }),
    fetchedAt && t("rank.checked", { date: dateTime(fetchedAt) }),
  ].filter(Boolean).join("\n");
}

function cardInner(account: AccountView, pending: boolean): string {
  const rank = rankOf(account, state.mode);
  const tier = normalizeTier(rank.tier);
  const [gameName, tag] = splitRiotId(accountLabel(account));
  const lp = isRanked(rank) && rank.lp ? `<span class="lp">${esc(rank.lp)} LP</span>` : "";
  return `
    <div class="card-top">
      <div class="identity">
        <div class="name" data-tooltip="${esc(accountLabel(account))}">
          <span class="game-name">${esc(gameName)}</span>${tag ? `<span class="tag">#${esc(tag)}</span>` : ""}
          ${account.name ? `<button class="icon-btn copy-riot-id" data-act="copy-riot-id" aria-label="${esc(t("card.copyRiotId"))}" data-tooltip="${esc(t("card.copyRiotId"))}">${icon("copy", 13)}</button>` : ""}
        </div>
        <div class="meta">
          <span class="chips">
            <span class="chip chip-region">${esc(account.regionDisplay)}</span>
            ${account.level ? `<span class="chip chip-level">${esc(t("card.level"))} <b>${esc(account.level)}</b></span>` : ""}
            ${banChip(account)}
            ${decayChip(account)}
            ${phoneChip(account)}
            ${account.description ? `<span class="chip chip-note" tabindex="0" data-tooltip="${esc(account.description)}" aria-label="${esc(account.description)}">${icon("info", 12)}</span>` : ""}
          </span>
          <span class="acc-id" data-tooltip="${esc(t("card.accountId"))}">${icon("users", 12)}${esc(account.accountId)}</span>
        </div>
      </div>
      <button class="icon-btn card-more" data-act="menu" aria-label="${esc(t("card.more"))}" data-tooltip="${esc(t("card.more"))}">${icon("more")}</button>
    </div>
    <div class="card-rank">
      <div class="emblem-wrap">${emblem(tier, 132, state.mode)}</div>
      <div class="rank-block${pending ? " is-pending" : ""}">
      ${!account.name || account.riotIdNotFound ? `
      <div class="rank-notice${account.riotIdNotFound ? " rank-not-found" : ""}">${esc(t(account.name ? "card.riotIdNotFound" : "card.noRiotId"))}</div>
      <button class="rank-edit" data-act="edit">${esc(t(account.name ? "card.updateRiotId" : "card.addRiotId"))}</button>` : `
      <div class="rank-line"><span class="rank-name" data-tooltip="${esc(rankTooltip(account))}">${esc(rankLabel(rank))}</span></div>
      ${lp}
      <div class="lp-bar${APEX.has(tier) ? " apex" : ""}"><span style="--p:${lpProgress(rank)}"></span></div>
      `}
      </div>
    </div>
    ${account.name && !account.riotIdNotFound ? `<div class="history">${historyLine(account)}</div>` : ""}
    <div class="card-actions">
      <button class="btn btn-play" data-act="login">${icon("login", 15)}${esc(t("card.login"))}</button>
    </div>`;
}

function updateCard(element: HTMLElement, account: AccountView): void {
  const id = keyId(keyOf(account));
  const pending = state.pending.has(id);
  const signature = cardSignature(account, pending);
  const colors = palette(rankOf(account, state.mode).tier);
  element.style.setProperty("--tier", colors.base);
  element.style.setProperty("--tier-light", colors.light);
  element.style.setProperty("--tier-dark", colors.dark);
  element.classList.toggle("selected", state.selected === id);
  element.classList.toggle("banned", activeBan(account) !== null);
  element.classList.toggle("apex", APEX.has(normalizeTier(rankOf(account, state.mode).tier)));
  if (element.dataset.signature === signature) return;
  const wasPending = element.dataset.pending === "1";
  element.dataset.signature = signature;
  element.dataset.pending = pending ? "1" : "0";
  element.innerHTML = cardInner(account, pending);
  if (wasPending && !pending && !reducedMotion()) {
    element.classList.remove("rank-arrived");
    void element.offsetWidth;
    element.classList.add("rank-arrived");
  }
}

/** The running version, from the backend at boot; Settings shows it. */
let appVersion = "";
let firstRender = true;

function renderAccounts(): void {
  const container = $("#accounts");
  const list = state.loadFailed ? [] : visibleAccounts();
  $("#load-error").hidden = !state.loadFailed;
  $<HTMLButtonElement>("#open-add").disabled = state.loadFailed;
  $("#account-count").hidden = state.loadFailed;
  $("#account-count").textContent = t("page.count", { shown: list.length, total: state.accounts.length });
  const existing = new Map<string, HTMLElement>();
  container.querySelectorAll<HTMLElement>(":scope > .card").forEach((element) => {
    existing.set(element.dataset.key ?? "", element);
  });

  const wanted = new Set(list.map((account) => keyId(keyOf(account))));
  existing.forEach((element, id) => {
    if (!wanted.has(id)) element.remove();
  });

  let entering = 0;
  list.forEach((account, index) => {
    const id = keyId(keyOf(account));
    let element = existing.get(id);
    if (!element) {
      element = document.createElement("article");
      element.className = "card";
      element.dataset.key = id;
      element.tabIndex = 0;
      element.addEventListener("focusin", () => select(id));
      element.style.setProperty("--i", String(Math.min(entering++, 14)));
      element.classList.add(firstRender ? "enter-stagger" : "enter");
      element.addEventListener("animationend", (event) => {
        if (event.target === element) element?.classList.remove("enter", "enter-stagger");
      });
    }
    updateCard(element, account);
    if (container.children[index] !== element) {
      container.insertBefore(element, container.children[index] ?? null);
      if (existing.has(id) && !reducedMotion()) {
        element.getAnimations().forEach(animation => animation.cancel());
        element.animate([{ opacity: .4 }, { opacity: 1 }], { duration: 200, easing: "linear" });
      }
    }
  });
  firstRender = false;

  const empty = $("#empty");
  empty.hidden = state.loadFailed || list.length > 0;
  if (!empty.hidden) {
    const noAccounts = state.accounts.length === 0;
    empty.innerHTML = `
      <div class="empty-art"><img src="/league/icons/empty-poro.svg" width="88" height="88" alt="" /></div>
      <h2>${t(noAccounts ? "empty.noneTitle" : "empty.noMatchTitle")}</h2>
      <p>${t(noAccounts ? "empty.noneText" : "empty.noMatchText")}</p>
      ${noAccounts && state.settings ? `<p class="client-detection">${state.settings.riotClientFound
        ? t("empty.clientFound")
        : `${t("settings.clientMissing")} ${t("empty.clientHelp")}`}</p>` : ""}
      ${
        noAccounts
          ? `<button class="btn btn-primary" data-empty="add">${icon("plus")} ${t("side.add")}</button>`
          : `<button class="btn btn-ghost" data-empty="clear">${icon("x")} ${t("empty.clear")}</button>`
      }`;
  }
}

// ---------------------------------------------------------------- tier filter

/** The tiers that have accounts, as crests: a click filters to that tier, a second click clears it. */
function renderDistribution(): void {
  const counts = new Map<string, number>();
  for (const account of state.accounts) {
    const tier = normalizeTier(rankOf(account, state.mode).tier);
    counts.set(tier, (counts.get(tier) ?? 0) + 1);
  }
  $("#distribution").innerHTML = TIER_ORDER.filter((tier) => counts.has(tier))
    .map((tier) => {
      const active = state.tierFilter === tier;
      const label = `${tierName(tier)} (${counts.get(tier) ?? 0})`;
      return `<button class="dist-row${active ? " active" : ""}" data-tier="${tier}" aria-pressed="${active}" aria-label="${esc(label)}" data-tooltip="${esc(label)}">
        <span class="dist-emblem">${emblem(tier, 24, state.mode)}</span>
      </button>`;
    })
    .join("");
}

function renderControls(): void {
  document.documentElement.dataset.mode = state.mode;
  $("#queue-label").textContent = t(state.mode === "lol" ? "page.queueLol" : "page.queueTft");
  document.querySelectorAll<HTMLButtonElement>(".mode-btn").forEach((button) => {
    button.setAttribute("aria-selected", String(button.dataset.mode === state.mode));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
  });
  const accounts = $("#accounts");
  accounts.classList.toggle("grid", state.view === "grid");
  accounts.classList.toggle("list", state.view === "list");
  $("#friend-wrap").classList.toggle("collapsed", state.mode !== "lol");
  $("#friend-wrap").inert = state.mode !== "lol";
  $<HTMLSelectElement>("#sort").value = state.sort;
}

function render(): void {
  populateRegions();
  renderSchedule();
  renderControls();
  renderAccounts();
  renderDistribution();
}

// ---------------------------------------------------------------- actions

function upsert(account: AccountView): void {
  const id = keyId(keyOf(account));
  const index = state.accounts.findIndex((candidate) => keyId(keyOf(candidate)) === id);
  if (index >= 0) state.accounts[index] = account;
  else state.accounts.push(account);
}

const describe = (error: unknown): string =>
  error instanceof ApiError ? errorText(error.code, error.detail) : errorText("unknown", String(error));

async function retryLoad(): Promise<void> {
  const button = $<HTMLButtonElement>("#retry-load");
  if (button.disabled || !state.loadFailed) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  const hint = $("#load-error p");
  hint.textContent = "";
  try {
    state.accounts = await api.retryLoadAccounts();
    state.loadFailed = false;
    render();
    if (document.activeElement === document.body || document.activeElement === button) {
      $(state.accounts.length ? "#search" : "#open-add").focus();
    }
  } catch {
    hint.dataset.i18n = "load.failedAgain";
    hint.textContent = t("load.failedAgain");
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
    if (state.loadFailed && document.activeElement === document.body) button.focus();
  }
}

async function guard<T>(
  work: () => Promise<T>, failTitle: MessageKey, form?: HTMLElement,
): Promise<{ ok: true; value: T } | { ok: false }> {
  form?.querySelector(".form-error")?.remove();
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    // Backend details may include paths or account identifiers. Show only translated copy.
    const reason = error instanceof ApiError && !["unknown", "save_failed"].includes(error.code)
      ? errorText(error.code) : "";
    if (form) {
      const note = fragment(`<div class="inline-error form-error" role="alert">${icon("alert", 16)}<span></span></div>`);
      $("span:last-child", note).textContent = reason || t(failTitle);
      const body = form.querySelector(".modal-body");
      if (body) body.after(note);
      else form.append(note);
      note.scrollIntoView({ block: "nearest" });
    } else {
      toast("error", t(failTitle), reason, 5000);
    }
    return { ok: false };
  }
}

async function copyId(account: AccountView): Promise<void> {
  if ((await guard(() => api.copyAccountId(keyOf(account)), "toast.copyFailed")).ok) {
    toast("success", t("toast.idCopied"));
  }
}

/// Copy the login username. Unlike the password it is not a secret, so it goes
/// straight to the clipboard without the app's private-write handling.
async function copyUsername(account: AccountView): Promise<void> {
  try {
    await navigator.clipboard.writeText(account.accountId);
  } catch {
    toast("error", t("toast.copyFailed"));
    return;
  }
  toast("success", t("toast.usernameCopied"));
}

/// Copy the account's `Name#TAG`. A Riot ID is public information, so like the
/// username it goes straight to the clipboard.
async function copyRiotId(account: AccountView): Promise<void> {
  const riotId = accountLabel(account);
  try {
    await navigator.clipboard.writeText(riotId);
  } catch {
    toast("error", t("toast.copyFailed"));
    return;
  }
  toast("success", t("toast.riotIdCopied"));
}

async function copyPassword(account: AccountView): Promise<void> {
  const ttl = await guard(() => api.copyPassword(keyOf(account)), "toast.passFailed");
  if (ttl.ok) toast("success", t("toast.passCopied"), t("toast.passCopiedText", { seconds: ttl.value }));
}

let loginBusy = false;
let activeLogin: LoginOverlay | null = null;

/** Ask before closing an open League/TFT client or match that belongs to another account. */
async function confirmCloseLeague(account: AccountView, inGame: boolean): Promise<boolean> {
  const answer = await modal({
    title: t(inGame ? "login.inGameTitle" : "login.closeTitle"),
    body: `<div class="warning${inGame ? " danger" : ""}">${icon("alert", 18)}<p>${esc(
      t(inGame ? "login.inGameText" : "login.closeText", { name: accountLabel(account) }),
    )}</p></div>`,
    // Standalone TFT does not report in-match state, so Enter always cancels rather than closing an active client.
    defaultValue: "cancel",
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("login.closeConfirm"), value: "close", kind: inGame ? "danger" : "primary" },
    ],
  });
  return answer === "close";
}

/** Ask before signing in to an account Riot reported as banned. */
async function confirmBannedLogin(account: AccountView, ban: Ban): Promise<boolean> {
  const name = accountLabel(account);
  const text = ban.until == null
    ? t("ban.permanentText", { name })
    : t("ban.text", { name, date: dateTime(ban.until), time: banRemaining(ban.until) });
  const answer = await modal({
    title: t("ban.title"),
    body: `<div class="warning danger">${icon("alert", 18)}<p>${esc(text)}</p></div>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("ban.confirm"), value: "login", kind: "danger" },
    ],
  });
  return answer === "login";
}

/** `closeLeague` skips the question: the account was picked in the client itself. */
async function login(account: AccountView, closeLeague = false): Promise<void> {
  if (loginBusy) return;
  loginBusy = true;
  try {
    // A banned account can still sign in to the Riot Client; only the game disconnects.
    const launching = state.settings?.loginMethod !== "previous" && Boolean(state.settings?.launchGame);
    const ban = launching ? activeBan(account) : null;
    if (ban && !(await confirmBannedLogin(account, ban))) return;
    await runLogin(account, closeLeague, ban !== null);
  } finally {
    loginBusy = false;
    activeLogin = null;
  }
}

async function runLogin(account: AccountView, closeRunning = false, launchBanned = false): Promise<void> {
  const viaRiot = state.settings?.loginMethod !== "previous";
  const key = keyOf(account);

  // Never sign another account in under an open League client or match.
  if (viaRiot && !closeRunning) {
    const checked = await guard(() => api.gameStatus(key), "toast.loginFailed");
    if (!checked.ok) return;
    const status = checked.value;
    if ((status.clientOpen || status.inGame) && !status.sameAccount) {
      if (!(await confirmCloseLeague(account, status.inGame))) return;
      return runLogin(account, true, launchBanned);
    }
  }

  const launching = Boolean(viaRiot && state.settings?.launchGame);
  const overlay = openLoginOverlay({
    account,
    tier: rankOf(account, state.mode).tier,
    viaRiot,
    closeLeague: closeRunning,
    launchGame: launching,
    onCancel: () => void api.cancelLogin(),
  });
  activeLogin = overlay;
  try {
    const result = await api.login(key, state.mode === "tft", closeRunning, launchBanned);
    if (result === "signedIn") {
      overlay.succeed(t("login.success"));
    } else if (result === "alreadySignedIn") {
      overlay.succeed(t("toast.alreadySignedIn"));
    } else if (result === "typed") {
      if (viaRiot) overlay.finishInClient();
      else overlay.succeed(t("toast.loggedIn"));
    }
    // Leave the result up just long enough to read it, then get out of the way.
    if (state.settings?.hideAfterLogin && !(result === "typed" && viaRiot)) {
      setTimeout(() => {
        // A login started meanwhile needs the window.
        if (activeLogin) return;
        overlay.close();
        void api.hideMain().catch(() => {});
      }, 1200);
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === "login_cancelled") {
      overlay.close();
    } else if (error instanceof ApiError && error.code === "account_banned") {
      // Riot reported the ban after sign-in; the game was not started.
      const until = Number(error.detail) || null;
      overlay.fail(
        until == null ? t("ban.stoppedPermanent") : t("ban.stopped", { date: dateTime(until), time: banRemaining(until) }),
        t("ban.title"),
      );
    } else if (error instanceof ApiError && error.code === "league_running") {
      // The client was opened between the check and the login: ask again.
      overlay.close();
      activeLogin = null;
      return runLogin(account, false, launchBanned);
    } else {
      // Trying again cannot fix these, and repeating a refused password can lock the account.
      const final = error instanceof ApiError
        && ["riot_auth_rejected", "riot_rate_limited", "riot_client_missing", "no_password", "not_found"].includes(error.code);
      // Back through `login`, which checks again what is open and who is signed in.
      overlay.fail(describe(error), undefined, final ? undefined : () => void login(account));
    }
  }
}

function select(id: string | null, focus = false): void {
  state.selected = id;
  document.querySelectorAll<HTMLElement>("#accounts > .card").forEach((element) => {
    const selected = element.dataset.key === id;
    element.classList.toggle("selected", selected);
    if (selected && focus) {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
    }
  });
}

/** Toggle a password field between masked and readable. */
function wireReveal(root: ParentNode): void {
  const reveal = root.querySelector<HTMLElement>("[data-reveal]");
  const input = root.querySelector<HTMLInputElement>('[name="password"]');
  if (!reveal || !input) return;
  reveal.addEventListener("click", () => {
    const hidden = input.type === "password";
    input.type = hidden ? "text" : "password";
    reveal.innerHTML = icon(hidden ? "eye-off" : "eye", 15);
  });
}

/** `<option>` list for the per-account game language, including "Riot's choice". */
function localeOptionsHtml(selected: string | null): string {
  const auto = `<option value=""${selected ? "" : " selected"}>${esc(t("locale.auto"))}</option>`;
  return auto + state.locales
    .map((locale) => {
      const mark = locale.homePageWorks ? "" : ` — ${esc(t("locale.homeBroken"))}`;
      return `<option value="${esc(locale.code)}"${locale.code === selected ? " selected" : ""}>${esc(locale.name)}${mark}</option>`;
    })
    .join("");
}

/**
 * Picking `zh_CN` silently costs the user the client's home page, so ask
 * before it is kept. The dialog offers the two locales that render it and,
 * for anyone who insists on `zh_CN`, the external plugin that repairs it.
 * Resolves with the locale to use, or null when the pick is unchanged.
 */
async function askHomeFix(select: HTMLSelectElement, chosen: string): Promise<void> {
  const locale = state.locales.find((entry) => entry.code === chosen);
  if (!locale || locale.homePageWorks) return;
  const previous = select.dataset.previous ?? "";
  const choice = await modal({
    title: t("locale.fixTitle"),
    body: `
      <p class="hint">${t("locale.fixBody")}</p>
      <p class="hint">${t("locale.fixPartial")}</p>
      <p class="hint">${t("locale.fixPlugin")}</p>
      <div class="fix-links">
        <button type="button" class="btn btn-ghost" data-pengu-link>${t("locale.fixPengu")}</button>
        <button type="button" class="btn btn-ghost" data-author-link>${t("locale.fixAuthor")}</button>
      </div>`,
    actions: [
      { label: t("locale.fixZhMy"), value: "zh_MY", kind: "primary" },
      { label: t("locale.fixZhTw"), value: "zh_TW" },
      { label: t("locale.keepZhCn"), value: "keep" },
    ],
    stacked: true,
    onOpen: (root) => {
      // Both open a page and leave the dialog open: they are references for
      // the third paragraph, not the dialog's decision.
      root.querySelectorAll<HTMLElement>("[data-pengu-link], [data-author-link]").forEach((link) => {
        link.addEventListener("click", () => {
          const pengu = link.hasAttribute("data-pengu-link");
          void guard(
            () => (pengu ? api.openPenguLoader() : api.openHomeFixAuthor()),
            "toast.browserFailed",
          );
        });
      });
    },
  });
  if (choice === null) {
    select.value = previous;
    return;
  }
  select.value = choice === "keep" ? chosen : choice;
  select.dataset.previous = select.value;
}

/// Ask before a broken-home-page language is kept, and remember the last
/// good pick so dismissing the dialog can put it back.
function wireHomeFix(select: HTMLSelectElement): void {
  select.dataset.previous = select.value;
  select.addEventListener("change", () => {
    const chosen = select.value;
    const locale = state.locales.find((entry) => entry.code === chosen);
    if (!locale || locale.homePageWorks) {
      // A good pick is remembered immediately; the prompt would have no
      // earlier value to fall back to otherwise.
      select.dataset.previous = chosen;
      return;
    }
    void askHomeFix(select, chosen);
  });
}

/// The profile-update skip only means anything for a Vietnamese account, so
/// the toggle appears once that region is chosen instead of sitting there for
/// every account as a flag the user has to reason about.
function wireVnToggle(root: ParentNode): void {
  const region = root.querySelector<HTMLSelectElement>('select[name="region"]');
  const toggle = root.querySelector<HTMLElement>("[data-vn-only]");
  if (!region || !toggle) return;
  const update = () => {
    const vietnamese = region.value.toLowerCase() === "vn";
    toggle.hidden = !vietnamese;
    if (!vietnamese) {
      const box = toggle.querySelector<HTMLInputElement>('input[name="skipProfileUpdate"]');
      if (box) box.checked = false;
    }
  };
  region.addEventListener("change", update);
  update();
}

async function editAccount(account: AccountView): Promise<void> {
  const localeOptions = localeOptionsHtml(account.locale);
  await modal({
    title: t("edit.title"),
    body: `
      <label class="field"><span>${t("edit.riotId")} <em>${t("add.optional")}</em></span>
        <input name="name" value="${esc(account.name)}" placeholder="${esc(t("add.riotIdPh"))}" spellcheck="false" /></label>
      <label class="field"><span>${t("edit.description")}</span>
        <input name="description" value="${esc(account.description)}" placeholder="${esc(t("edit.descriptionPh"))}" /></label>
      <div class="field-row">
        <label class="field"><span>${t("edit.locale")}</span>
          <div class="select-wrap full"><select name="locale">${localeOptions}</select></div></label>
      </div>
      <label class="field"><span>${t("edit.password")}</span>
        <div class="password">
          <input name="password" type="password" autocomplete="new-password" placeholder="${esc(t("edit.passwordPh"))}" />
          <button type="button" class="icon-btn" data-reveal aria-label="${esc(t("add.show"))}" data-tooltip="${esc(t("add.show"))}">${icon("eye", 15)}</button>
        </div></label>
      <label class="toggle-row" data-vn-only${account.region === "vn" ? "" : " hidden"}>
        <span class="toggle-text"><strong>${esc(t("vn.skip"))}</strong><span>${esc(t("vn.skipHint"))}</span></span>
        <input type="checkbox" name="skipProfileUpdate" ${account.skipProfileUpdate ? "checked" : ""}/>
        <span class="switch"></span>
      </label>
      <p class="hint">${t("edit.hint")}</p>
      <p class="hint">${t("edit.localeHint")}</p>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    onOpen: (root) => { wireReveal(root); wireHomeFix($<HTMLSelectElement>('[name="locale"]', root)); },
    onSubmit: async (value, root) => {
      if (value !== "save") return true;
      const name = $<HTMLInputElement>('[name="name"]', root).value;
      const description = $<HTMLInputElement>('[name="description"]', root).value;
      const locale = $<HTMLSelectElement>('[name="locale"]', root).value || null;
      const password = $<HTMLInputElement>('[name="password"]', root).value;
      const skipProfileUpdate = $<HTMLInputElement>('[name="skipProfileUpdate"]', root).checked;
      const input: UpdateAccount = {
        name,
        description,
        locale,
        password: password.trim() || undefined,
        skipProfileUpdate,
      };
      const updated = await guard(() => api.updateAccount(keyOf(account), input),
        "toast.saveFailed", root,
      );
      if (!updated.ok) return false;
      upsert(updated.value);
      render();
      toast("success", t("toast.updated"));
      return true;
    },
  });
}

async function deleteAccount(account: AccountView): Promise<void> {
  const answer = await modal({
    title: t("delete.title"),
    body: `
      <div class="confirm-account">
        ${emblem(rankOf(account, state.mode).tier, 44, state.mode)}
        <div><strong>${esc(accountLabel(account))}</strong><span>${esc(account.accountId)} · ${esc(account.regionDisplay)}</span></div>
      </div>
      <p class="hint">${t("delete.hint")}</p>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("delete.confirm"), value: "delete", kind: "danger" },
    ],
  });
  if (answer !== "delete") return;
  const id = keyId(keyOf(account));
  if (!(await guard(() => api.deleteAccount(keyOf(account)), "toast.deleteFailed")).ok) return;
  const element = document.querySelector<HTMLElement>(`#accounts > .card[data-key="${CSS.escape(id)}"]`);
  if (element) await leave(element, "card-out");
  state.accounts = state.accounts.filter((candidate) => keyId(keyOf(candidate)) !== id);
  if (state.selected === id) state.selected = null;
  render();
  toast("success", t("toast.deleted"));
}

function openMenu(account: AccountView, x: number, y: number): void {
  select(keyId(keyOf(account)));
  contextMenu(x, y, [
    ...(account.name ? [{
      label: t(state.mode === "lol" ? "menu.opgg" : "menu.opggTft"),
      icon: "external-link",
      run: () => void guard(() => api.openProfile(keyOf(account), state.mode === "tft"), "toast.openFailed"),
    }] : []),
    { label: t("menu.copyUsername"), icon: "copy", run: () => void copyUsername(account) },
    { label: t("card.copyId"), icon: "copy", run: () => void copyId(account) },
    { label: t("card.copyPassword"), icon: "key", run: () => void copyPassword(account) },
    { label: t("menu.edit"), icon: "pencil", run: () => void editAccount(account) },
    { label: t("menu.delete"), icon: "trash", danger: true, run: () => void deleteAccount(account) },
  ]);
}

async function refreshAll(force = false): Promise<void> {
  if (state.loadFailed || state.refreshing || state.schedule?.running) return;
  state.refreshing = true;
  state.refreshTotal = 0;
  state.refreshDone = 0;
  renderSchedule();
  const count = await guard(() => api.refreshRanks(force), "toast.refreshFailed");
  if (!count.ok) {
    state.refreshing = false;
    renderSchedule();
    return;
  }
  state.refreshTotal = count.value;
  renderSchedule();
}

// ---------------------------------------------------------------- schedule & settings

/** "h:mm:ss" or "m:ss", like the client's ladder-update countdown. */
function countdown(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Header countdown: "NEXT RANK UPDATE: 22:41", "REFRESHING RANKS 3/11", or "AUTO REFRESH IS OFF". */
function renderSchedule(): void {
  const root = $<HTMLButtonElement>("#schedule");
  const schedule = state.schedule;
  const running = Boolean(schedule?.running || state.refreshing);
  const remaining = schedule?.nextAt ? schedule.nextAt - Date.now() : 0;
  let label: string;
  let time = "";
  if (running) {
    label = t("schedule.running").replace(/…$/, "");
    if (state.refreshTotal) time = `${state.refreshDone}/${state.refreshTotal}`;
  } else if (!schedule || !schedule.enabled) {
    label = t("schedule.off");
  } else if (remaining > 1000) {
    label = `${t("schedule.nextLabel")}:`;
    time = countdown(remaining);
  } else {
    label = t("schedule.soon");
  }
  root.classList.toggle("off", !schedule?.enabled && !running);
  root.classList.toggle("running", running);
  root.disabled = state.loadFailed || running;
  $<HTMLButtonElement>("#rank-save-error button").disabled = root.disabled;
  root.setAttribute("aria-busy", String(running));
  $(".ladder-update-label", root).textContent = label;
  $(".ladder-update-time", root).textContent = time;
}

/** Interface size presets in percent; the backend zooms the window and resizes it with them. */
const UI_SCALES = [80, 90, 100, 110, 125, 150, 175, 200];

let settingsOpen = false;

async function openSettings(): Promise<void> {
  if (settingsOpen) return;
  settingsOpen = true;
  try {
    await openSettingsModal();
  } finally {
    settingsOpen = false;
  }
}

async function openSettingsModal(): Promise<void> {
  const loaded = await guard(() => api.getSettings(), "toast.settingsFailed");
  if (!loaded.ok) return;
  const current = loaded.value;
  const languageOptions = LANGUAGES.map(
    (language) => `<option value="${language.code}"${language.code === lang() ? " selected" : ""}>${esc(language.name)}</option>`,
  ).join("");
  const percent = new Intl.NumberFormat(localeTag(), { style: "percent" });
  // Keep a size set outside the presets (edited settings file) selectable.
  const scaleOptions = [...new Set([...UI_SCALES, current.uiScale])]
    .sort((a, b) => a - b)
    .map((scale) => `<option value="${scale}"${scale === current.uiScale ? " selected" : ""}>${esc(percent.format(scale / 100))}</option>`)
    .join("");
  const toggle = (name: string, checked: boolean, label: string, hint = "", disabled = false) => `
    <label class="toggle-row${disabled ? " disabled" : ""}">
      <span class="toggle-text"><strong>${esc(label)}</strong>${hint ? `<span>${esc(hint)}</span>` : ""}</span>
      <input type="checkbox" name="${name}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""}/>
      <span class="switch"></span>
    </label>`;
  await modal({
    title: t("settings.title"),
    wide: true,
    body: `
      <div class="settings-grid">
      <div class="settings-col">
      <section class="settings-section">
        <h3>${esc(t("settings.general"))}</h3>
        <label class="field inline"><span>${esc(t("settings.language"))}</span>
          <div class="select-wrap"><select name="language">${languageOptions}</select></div></label>
        <label class="field inline"><span>${esc(t("settings.scale"))}</span>
          <div class="select-wrap"><select name="uiScale">${scaleOptions}</select></div></label>
        ${toggle("launchAtStartup", current.launchAtStartup, t("settings.startup"))}
        ${toggle("startMinimized", current.startMinimized, t("settings.minimized"), t("settings.minimizedHint"))}
        ${toggle("hideAfterLogin", current.hideAfterLogin, t("settings.hideAfterLogin"), t("settings.hideAfterLoginHint"))}
        ${toggle("switchOnQuit", current.switchOnQuit, t("settings.switchOnQuit"), t("settings.switchOnQuitHint"))}
        <div class="plugin-row">
          <span class="toggle-text"><strong>${esc(t("plugin.title"))}</strong><span>${esc(t("plugin.hint"))}</span></span>
          <button type="button" class="btn btn-ghost" data-plugin></button>
        </div>
      </section>
      <section class="settings-section">
        <h3>${esc(t("settings.refresh"))}</h3>
        ${toggle("autoRefresh", current.autoRefresh, t("settings.autoRefresh"))}
        <div class="interval-row">
          <span>${esc(t("settings.interval"))}</span>
          <div class="interval-presets">${[5, 15, 30, 60, 120].map((value) => `<button type="button" data-interval="${value}">${value}</button>`).join("")}</div>
          <label class="interval-input"><input name="intervalMinutes" type="number" min="5" max="1440" step="5" value="${current.intervalMinutes}"/><span>${esc(t("settings.minutes"))}</span></label>
        </div>
      </section>
      </div>
      <div class="settings-col">
      <section class="settings-section">
        <h3>${esc(t("settings.login"))}</h3>
        <label class="radio-row"><input type="radio" name="loginMethod" value="riot" ${current.loginMethod === "riot" ? "checked" : ""}/>
          <span class="toggle-text"><strong>${esc(t("settings.methodRiot"))}</strong><span>${esc(current.riotClientFound ? t("settings.methodRiotHint") : t("settings.clientMissing"))}</span></span></label>
        <label class="radio-row"><input type="radio" name="loginMethod" value="previous" ${current.loginMethod === "previous" ? "checked" : ""}/>
          <span class="toggle-text"><strong>${esc(t("settings.methodPrevious"))}</strong><span>${esc(t("settings.methodPreviousHint"))}</span></span></label>
        ${toggle("launchGame", current.launchGame, t("settings.launchGame"), t("settings.launchGameHint"))}
      </section>
      <section class="settings-section">
        <h3>${esc(t("settings.updates"))}</h3>
        ${toggle("autoUpdate", current.autoUpdate, t("settings.autoUpdate"), t("settings.autoUpdateHint"))}
        <div class="update-row">
          <span>${esc(t("settings.version", { version: appVersion }))}</span>
          <span class="update-result"></span>
          <button type="button" class="btn btn-ghost" data-check-update>${icon("refresh-cw", 14)}${esc(t("settings.checkNow"))}</button>
        </div>
      </section>
      </div>
      <section class="settings-section settings-footer-section">
        <h3>${esc(t("settings.data"))}</h3>
        <div class="settings-tools">
          ${state.loadFailed ? "" : `
          <button type="button" class="btn btn-ghost" data-tool="import">${icon("download", 14)}${esc(t("side.import"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="export">${icon("upload", 14)}${esc(t("side.export"))}</button>`}
          <button type="button" class="btn btn-ghost" data-tool="logs">${icon("folder-open", 14)}${esc(t("side.logs"))}</button>
          <button type="button" class="btn btn-ghost" data-tool="shortcuts">${icon("keyboard", 14)}${esc(t("side.shortcuts"))}</button>
        </div>
        <p class="settings-tool-result" role="status" hidden></p>
      </section>
      </div>`,
    actions: [
      { label: t("common.cancel"), value: "cancel" },
      { label: t("common.save"), value: "save", kind: "primary" },
    ],
    onOpen: (root) => {
      const interval = $<HTMLInputElement>('[name="intervalMinutes"]', root);
      const autoRefresh = $<HTMLInputElement>('[name="autoRefresh"]', root);
      const riotOnly = ["launchGame", "switchOnQuit"].map((name) => $<HTMLInputElement>(`[name="${name}"]`, root));
      const sync = () => {
        root.querySelectorAll<HTMLElement>("[data-interval]").forEach((button) => button.classList.toggle("active", button.dataset.interval === interval.value));
        root.querySelector(".interval-row")?.classList.toggle("disabled", !autoRefresh.checked);
        const riot = $<HTMLInputElement>('[name="loginMethod"][value="riot"]', root).checked;
        riotOnly.forEach((input) => {
          input.disabled = !riot;
          input.closest(".toggle-row")?.classList.toggle("disabled", !riot);
        });
      };
      const plugin = $<HTMLButtonElement>("[data-plugin]", root);
      const showPlugin = () => { plugin.textContent = t(state.settings?.clientPlugin === "off" ? "plugin.install" : "plugin.remove"); };
      plugin.addEventListener("click", () => void (state.settings?.clientPlugin === "off" ? enableClientPlugin() : removeClientPlugin()).then(showPlugin));
      showPlugin();
      const toolResult = $<HTMLElement>(".settings-tool-result", root);
      const showToolResult = (kind: "success" | "error", text: string) => {
        toolResult.dataset.kind = kind;
        toolResult.textContent = text;
        toolResult.hidden = !text;
        if (text) toolResult.scrollIntoView({ block: "nearest" });
      };
      root.addEventListener("click", (event) => {
        const check = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-check-update]");
        if (check) void checkUpdateNow(check, $(".update-result", root));
        // Tools open over Settings, so unsaved changes survive them.
        const tool = (event.target as HTMLElement).closest<HTMLElement>("[data-tool]")?.dataset.tool;
        if (tool === "import") void importData(showToolResult);
        if (tool === "export") void exportData(showToolResult);
        if (tool === "logs") {
          void guard(() => api.openLogsFolder(), "toast.logsFailed").then((res) => {
            if (!res.ok) showToolResult("error", t("toast.logsFailed"));
          });
        }
        if (tool === "shortcuts") showShortcuts();
        const preset = (event.target as HTMLElement).closest<HTMLElement>("[data-interval]");
        if (preset) {
          interval.value = preset.dataset.interval ?? "30";
          sync();
        }
      });
      root.addEventListener("input", sync);
      root.addEventListener("change", sync);
      sync();
    },
    onSubmit: async (value, root) => {
      if (value !== "save") return true;
      const checked = (name: string) => $<HTMLInputElement>(`[name="${name}"]`, root).checked;
      const minutes = Math.round(Number($<HTMLInputElement>('[name="intervalMinutes"]', root).value) || 30);
      const saved = await guard(
        () =>
          api.updateSettings({
            autoRefresh: checked("autoRefresh"),
            intervalMinutes: Math.min(1440, Math.max(5, minutes)),
            startMinimized: checked("startMinimized"),
            launchAtStartup: checked("launchAtStartup"),
            loginMethod: $<HTMLInputElement>('[name="loginMethod"]:checked', root).value as Settings["loginMethod"],
            launchGame: checked("launchGame"),
            hideAfterLogin: checked("hideAfterLogin"),
            switchOnQuit: checked("switchOnQuit"),
            autoUpdate: checked("autoUpdate"),
            uiScale: Number($<HTMLSelectElement>('[name="uiScale"]', root).value),
          }),
        "toast.settingsFailed", root,
      );
      if (!saved.ok) return false;
      state.settings = saved.value;
      const language = $<HTMLSelectElement>('[name="language"]', root).value as Lang;
      if (language !== lang() && !(await changeLanguage(language))) return false;
      toast("success", t("settings.saved"));
      return true;
    },
  });
}

/** Put "Switch account" inside the League client, after saying what it involves. False when declined there. */
async function enableClientPlugin(refuse: MessageKey = "common.cancel"): Promise<boolean> {
  const answer = await modal({
    title: t("plugin.title"),
    body: `
      <p class="hint">${esc(t("plugin.hint"))}</p>
      <p class="hint">${esc(t("plugin.steps"))}</p>
      <div class="warning">${icon("alert", 18)}<p>${esc(t("plugin.risk"))}</p></div>`,
    actions: [
      { label: t(refuse), value: "no" },
      { label: t("plugin.install"), value: "enable", kind: "primary" },
    ],
  });
  if (answer !== "enable") return false;
  const enabled = await guard(() => api.enableClientPlugin(), "err.plugin_failed");
  if (!enabled.ok || !state.settings) return true;
  if (enabled.value === null) {
    toast("info", t("plugin.refused"));
    return true;
  }
  state.settings.clientPlugin = "on";
  toast("success", t(enabled.value ? "plugin.reloading" : "plugin.installed"));
  return true;
}

async function removeClientPlugin(): Promise<void> {
  const removed = await guard(() => api.removeClientPlugin(), "err.plugin_failed");
  if (!removed.ok || removed.value === null || !state.settings) return;
  state.settings.clientPlugin = "off";
  toast("success", t(removed.value ? "plugin.reloading" : "plugin.removed"));
}

/** At launch: propose it until it is declined, or say that it stopped working. */
async function checkClientPlugin(): Promise<void> {
  const { settings } = state;
  if (!settings) return;
  if (settings.clientPlugin === "broken") {
    const answer = await modal({
      title: t("plugin.title"),
      body: `<div class="warning">${icon("alert", 18)}<p>${esc(t("plugin.broken"))}</p></div>`,
      defaultValue: "later",
      actions: [
        { label: t("common.cancel"), value: "later" },
        { label: t("plugin.remove"), value: "remove", kind: "primary" },
      ],
    });
    if (answer === "remove") await removeClientPlugin();
  } else if (settings.clientPlugin === "off" && !settings.clientPluginDeclined
    && settings.riotClientFound && settings.loginMethod === "riot" && settings.switchOnQuit) {
    // A refused Windows prompt or a failure is worth another try next time.
    if (await enableClientPlugin("plugin.no")) return;
    settings.clientPluginDeclined = true;
    await api.clientPluginDeclined().catch(() => {});
  }
}

/** The plugin runs in the League client, without these dictionaries. */
function sendPluginLabels(): void {
  const tiers = Object.keys(TIERS).map((tier) => [tier, tierName(tier)]);
  void api.setPluginLabels({
    ...Object.fromEntries(tiers),
    switch: t("panel.switch"),
    inMatch: t("login.inGameTitle"),
    busy: t("err.login_busy"),
    failed: t("err.unknown"),
  }).catch(() => {});
}

// ---------------------------------------------------------------- add drawer

function openAddDrawer(tab: "single" | "multi" = "single"): void {
  if (state.loadFailed || document.querySelector(".drawer-overlay")) return;
  const regionOptions = state.regions
    .map((region) => `<option${region === lastRegion() ? " selected" : ""}>${esc(region)}</option>`)
    .join("");
  const overlay = fragment(`
    <div class="drawer-overlay">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(t("add.title"))}">
        <header class="drawer-head">
          <div>
            <h2>${t("add.title")}</h2>
            <p>${t("add.subtitle")}</p>
          </div>
          <button class="icon-btn" data-close aria-label="${esc(t("common.close"))}">${icon("x")}</button>
        </header>
        <div class="tabs" role="tablist">
          <span class="tab-pill"></span>
          <button role="tab" data-tab="single">${t("add.tabSingle")}</button>
          <button role="tab" data-tab="multi">${t("add.tabMulti")}</button>
        </div>
        <div class="tab-panels">
          <form class="tab-panel" data-panel="single" novalidate>
            <label class="field"><span>${t("add.accountId")}</span>
              <input name="accountId" autocomplete="off" spellcheck="false" placeholder="${esc(t("add.accountIdPh"))}" /></label>
            <label class="field"><span>${t("edit.riotId")} <em>${t("add.optional")}</em></span>
              <input name="name" autocomplete="off" spellcheck="false" placeholder="${esc(t("add.riotIdPh"))}" /></label>
            <div class="field-row">
              <label class="field"><span>${t("add.region")}</span><div class="select-wrap full"><select name="region">${regionOptions}</select></div></label>
            </div>
            <label class="field"><span>${t("add.password")}</span>
              <div class="password">
                <input name="password" type="password" autocomplete="new-password" />
                <button type="button" class="icon-btn" data-reveal aria-label="${esc(t("add.show"))}" data-tooltip="${esc(t("add.show"))}">${icon("eye", 15)}</button>
              </div></label>
            <label class="field"><span>${t("edit.description")} <em>${t("add.optional")}</em></span>
              <input name="description" autocomplete="off" placeholder="${esc(t("edit.descriptionPh"))}" /></label>
            <label class="field"><span>${t("edit.locale")}</span>
              <div class="select-wrap full"><select name="locale">${localeOptionsHtml(lastLocale())}</select></div></label>
            <label class="toggle-row" data-vn-only hidden>
              <span class="toggle-text"><strong>${esc(t("vn.skip"))}</strong><span>${esc(t("vn.skipHint"))}</span></span>
              <input type="checkbox" name="skipProfileUpdate"/>
              <span class="switch"></span>
            </label>
            <button class="btn btn-primary btn-block" type="submit">${icon("plus")} ${t("add.submit")}</button>
          </form>
          <form class="tab-panel" data-panel="multi" novalidate>
            <label class="field"><span>${t("add.multiLabel")}</span>
              <textarea name="text" rows="9" spellcheck="false" placeholder="${esc(t("add.multiPh")).replace(/\n/g, "&#10;")}"></textarea></label>
            <p class="hint">${t("add.multiHint", { format: "<code>AccountID--Name#TAG--password</code>", short: "<code>AccountID--password</code>", dash: "<code>--</code>", one: "<code>-</code>" })} <span class="multi-count"></span></p>
            <label class="field"><span>${t("add.multiRegion")}</span><div class="select-wrap full"><select name="region">${regionOptions}</select></div></label>
            <label class="field"><span>${t("edit.locale")}</span>
              <div class="select-wrap full"><select name="locale">${localeOptionsHtml(lastLocale())}</select></div></label>
            <button class="btn btn-primary btn-block" type="submit">${icon("plus")} ${t("add.multiSubmit")}</button>
          </form>
        </div>
      </aside>
    </div>`);
  $("#drawer-root").append(overlay);
  const drawer = $(".drawer", overlay);

  const setTab = (name: string) => {
    drawer.dataset.tab = name;
    drawer.querySelectorAll<HTMLElement>("[data-tab]").forEach((button) => {
      button.setAttribute("aria-selected", String(button.dataset.tab === name));
    });
    drawer.querySelector<HTMLInputElement>(`[data-panel="${name}"] input, [data-panel="${name}"] textarea`)?.focus();
  };
  setTab(tab);
  drawer.querySelectorAll<HTMLElement>("[data-tab]").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab ?? "single"));
  });

  const close = () => {
    document.removeEventListener("keydown", onKey, true);
    void leave(overlay, "drawer-out");
  };
  const onKey = (event: KeyboardEvent) => {
    // A modal opened from the drawer (the zh_CN language prompt) owns Escape
    // while it is up; closing the drawer underneath it would discard the form.
    if (event.key === "Escape" && !document.querySelector("#modal-root .modal")) {
      event.stopPropagation();
      close();
    }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("mousedown", (event) => {
    if (event.target === overlay) close();
  });
  $("[data-close]", overlay).addEventListener("click", close);

  wireReveal(overlay);
  // Both panels carry their own language select; each needs its own listener.
  overlay.querySelectorAll<HTMLSelectElement>('select[name="locale"]').forEach(wireHomeFix);
  wireVnToggle(overlay);

  const textarea = $<HTMLTextAreaElement>("textarea", overlay);
  const counter = $(".multi-count", overlay);
  const updateMultiCount = () => {
    const lines = textarea.value.split("\n").filter((line) => line.trim());
    const valid = lines.filter((line) => parseAccountLine(line));
    counter.textContent = lines.length ? t("add.multiCount", { valid: valid.length, total: lines.length }) : "";
  };
  textarea.addEventListener("input", updateMultiCount);

  const single = $<HTMLFormElement>('[data-panel="single"]', overlay);
  single.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(single);
    const value = (name: string) => String(data.get(name) ?? "");
    const missing = ["accountId", "password"].filter((name) => !value(name).trim());
    single.querySelectorAll("input").forEach((input) => input.classList.toggle("invalid", missing.includes(input.name)));
    if (missing.length) {
      shake(drawer);
      return;
    }
    const button = $<HTMLButtonElement>('button[type="submit"]', single);
    button.disabled = true;
    rememberRegion(value("region"));
    rememberLocale(value("locale"));
    const added = await guard(
      () =>
        api.addAccount({
          accountId: value("accountId"),
          name: value("name"),
          region: value("region"),
          password: value("password"),
          description: value("description"),
          locale: value("locale") || null,
          skipProfileUpdate: single.querySelector<HTMLInputElement>('[name="skipProfileUpdate"]')?.checked ?? false,
        }),
      "toast.addFailed", single,
    );
    button.disabled = false;
    if (!added.ok) return;
    upsert(added.value);
    state.selected = keyId(keyOf(added.value));
    render();
    single.reset();
    $<HTMLSelectElement>('[name="region"]', single).value = lastRegion();
    $<HTMLInputElement>('[name="accountId"]', single).focus();
    toast("success", t("toast.added"));
  });

  const multi = $<HTMLFormElement>('[data-panel="multi"]', overlay);
  multi.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $<HTMLButtonElement>('button[type="submit"]', multi);
    if (button.disabled) return;
    const data = new FormData(multi);
    const text = String(data.get("text") ?? "");
    const region = String(data.get("region") ?? "");
    const locale = String(data.get("locale") ?? "");
    if (!text.trim()) {
      shake(drawer);
      return;
    }
    rememberRegion(region);
    const regionSelect = $<HTMLSelectElement>('[name="region"]', multi);
    button.disabled = true;
    textarea.readOnly = true;
    regionSelect.disabled = true;
    try {
      const response = await guard(() => api.multiAdd(text, region, locale || null), "toast.multiFailed", multi);
      if (!response.ok) return;
      const result = response.value;
      const lines = text.split("\n");
      textarea.value = result.skippedLines.map((index) => lines[index]).join("\n");
      updateMultiCount();
      state.accounts = await api.listAccounts();
      render();
      const skipped = result.skippedLines.length;
      toast(
        result.added ? "success" : "info",
        t("toast.multiAdded", { count: result.added }),
        skipped ? t("toast.multiSkipped", { count: skipped }) : "",
      );
      if (result.added && !skipped) close();
      else textarea.focus();
    } finally {
      button.disabled = false;
      textarea.readOnly = false;
      regionSelect.disabled = false;
    }
  });
}

function shake(element: HTMLElement): void {
  element.classList.remove("shake");
  void element.offsetWidth;
  element.classList.add("shake");
}

function lastRegion(): string {
  try {
    return localStorage.getItem("leagueaccounts.region") ?? "EUW";
  } catch {
    return "EUW";
  }
}

function rememberRegion(region: string): void {
  try {
    localStorage.setItem("leagueaccounts.region", region);
  } catch {
    // Non-essential.
  }
}

/** Last language picked in the add drawer, so adding several accounts is quick. */
function lastLocale(): string | null {
  try {
    return localStorage.getItem("leagueaccounts.locale") || null;
  } catch {
    return null;
  }
}

function rememberLocale(locale: string): void {
  try {
    if (locale) localStorage.setItem("leagueaccounts.locale", locale);
    else localStorage.removeItem("leagueaccounts.locale");
  } catch {
    // Non-essential.
  }
}

// ---------------------------------------------------------------- side actions

async function exportData(onResult?: (kind: "success" | "error", text: string) => void): Promise<void> {
  const answer = await modal({
    title: t("export.title"),
    body: `<div class="warning">${icon("alert", 18)}<p>${t("export.warning")}</p></div>`,
    actions: [
      // The warning is about exporting plaintext passwords, so the highlighted
      // choice is the one that keeps them on the machine.
      { label: t("common.cancel"), value: "cancel", kind: "primary" },
      { label: t("export.confirm"), value: "export" },
    ],
  });
  if (answer !== "export") return;
  const path = await guard(() => api.exportData(t("export.dialog")), "toast.exportFailed");
  if (!path.ok) {
    onResult?.("error", t("toast.exportFailed"));
    return;
  }
  if (path.value) {
    toast("success", t("toast.exported"));
    onResult?.("success", t("toast.exported"));
  }
}

async function importData(onResult?: (kind: "success" | "error", text: string) => void): Promise<void> {
  const response = await guard(() => api.importData(t("import.dialog")), "toast.importFailed");
  if (!response.ok) {
    onResult?.("error", t("toast.importFailed"));
    return;
  }
  if (!response.value) return;
  const result = response.value;
  state.accounts = await api.listAccounts();
  render();
  const title = t("toast.imported", { count: result.added });
  const detail = result.skipped ? t("toast.importSkipped", { count: result.skipped }) : "";
  toast("success", title, detail);
  onResult?.("success", detail ? `${title} ${detail}` : title);
}

function showShortcuts(): void {
  const rows: [string, string][] = [
    ["Ctrl + Shift + V", t("sc.login")],
    ["Ctrl + C", t("card.copyId")],
    ["Ctrl + Shift + C", t("card.copyPassword")],
    ["Delete", t("sc.delete")],
    ["↑ ↓ / ← →", t("sc.nav")],
    ["Ctrl + F", t("sc.search")],
    ["Ctrl + N", t("sc.add")],
    ["Ctrl + R / F5", t("sc.refresh")],
    ["Ctrl + Shift + R / Shift + F5", t("sc.forceRefresh")],
    ["Ctrl + 1 / 2", t("sc.mode")],
    ["Ctrl + ,", t("sc.settings")],
    [t("sc.dblclick"), t("sc.dblclickText")],
    [t("sc.rightclick"), t("card.more")],
  ];
  void modal({
    title: t("shortcuts.title"),
    body: `<div class="shortcuts">${rows.map(([keys, label]) => `<kbd>${esc(keys)}</kbd><span>${esc(label)}</span>`).join("")}</div>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
  });
}

// ---------------------------------------------------------------- language


/** First run: pick the interface language before using the app.
 *
 * The dialog is rendered in the language the OS is set to, so a Chinese player
 * reads Chinese before choosing anything — the app previously greeted everyone
 * in English while only preselecting their language in the dropdown. The
 * English text is repeated under it, because the reader is by definition
 * someone whose language preference is not known yet.
 */
async function welcomeLanguage(): Promise<void> {
  const detected = fromBrowser(navigator.language);
  // Applied without being stored: `needsLanguageChoice` must still see an empty
  // slot until the user answers.
  useLang(detected);
  applyLanguage();
  const options = LANGUAGES.map(
    (language) =>
      `<option value="${language.code}"${language.code === detected ? " selected" : ""}>${esc(language.name)}</option>`,
  ).join("");
  // English is the reference dictionary, so it is the one translation always
  // available. Only the sentence is repeated: the English title is the dialog's
  // own heading, and showing it in the body read as a stray second title.
  const english = detected === "en" ? "" : `
      <p class="hint welcome-english">${esc(en["welcome.text"])}</p>`;
  const answer = await modal({
    title: t("welcome.title"),
    body: `
      <p class="hint">${esc(t("welcome.text"))}</p>${english}
      <label class="field"><span>${esc(t("settings.language"))}</span>
        <div class="select-wrap full"><select name="language">${options}</select></div></label>`,
    actions: [{ label: t("common.ok"), value: "ok", kind: "primary" }],
    onSubmit: async (_value, root) => {
      const language = $<HTMLSelectElement>('[name="language"]', root).value as Lang;
      return changeLanguage(language);
    },
  });
  // Closed without choosing — Escape, the X, or a click outside: keep the
  // language the dialog was already showing rather than asking again on the
  // next launch. Only answering used to store a choice, so a dismissal made
  // the question repeat forever.
  if (answer === null) {
    await changeLanguage(lang());
  }
}

/** Translate static markup and the option lists built in code. */
function applyLanguage(): void {
  applyStatic();
  sendPluginLabels();
  const friendTier = $<HTMLSelectElement>("#friend-tier");
  const selectedTier = friendTier.value || state.friendTier;
  friendTier.innerHTML =
    `<option value="all">${esc(t("toolbar.all"))}</option>` +
    ["Master", "Diamond", "Emerald", "Platinum", "Gold", "Silver", "Bronze", "Iron"]
      .map((tier) => `<option value="${tier}">${esc(tierName(tier))}</option>`)
      .join("");
  friendTier.value = selectedTier;
}

async function changeLanguage(next: Lang): Promise<boolean> {
  const saved = await guard(() => api.setUiLanguage(next), "toast.settingsFailed");
  if (!saved.ok) return false;
  // Only publish the choice after its durable settings write succeeds.
  setLang(next);
  applyLanguage();
  render();
  return true;
}

// ---------------------------------------------------------------- wiring

function wire(): void {
  document.querySelectorAll<HTMLButtonElement>(".mode-btn").forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode as Mode));
  });
  document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
    button.addEventListener("click", () => {
      state.view = button.dataset.view as View;
      savePrefs();
      firstRender = true;
      $("#accounts").innerHTML = "";
      render();
    });
  });

  const search = $<HTMLInputElement>("#search");
  search.addEventListener("input", () => {
    state.search = search.value;
    renderAccounts();
  });

  const regionFilter = $<HTMLSelectElement>("#region-filter");
  regionFilter.addEventListener("change", () => {
    state.regionFilter = regionFilter.value;
    render();
  });
  const friendTier = $<HTMLSelectElement>("#friend-tier");
  const friendDivision = $<HTMLSelectElement>("#friend-division");
  friendDivision.innerHTML = ["I", "II", "III", "IV"].map((division) => `<option>${division}</option>`).join("");
  const onFriend = () => {
    state.friendTier = friendTier.value;
    state.friendDivision = friendDivision.value;
    friendDivision.disabled = state.friendTier === "all" || state.friendTier === "Master";
    render();
  };
  friendTier.addEventListener("change", onFriend);
  friendDivision.addEventListener("change", onFriend);
  friendDivision.disabled = true;

  const sort = $<HTMLSelectElement>("#sort");
  sort.addEventListener("change", () => {
    state.sort = sort.value as Sort;
    savePrefs();
    renderAccounts();
  });

  $("#schedule").addEventListener("click", () => void refreshAll());
  $("#rank-save-error button").addEventListener("click", () => void refreshAll());
  $("#retry-load").addEventListener("click", () => void retryLoad());
  $("#open-add").addEventListener("click", () => openAddDrawer());
  document.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (action === "settings") void openSettings();
    });
  });

  $("#distribution").addEventListener("click", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-tier]");
    if (!row) return;
    state.tierFilter = state.tierFilter === row.dataset.tier ? null : (row.dataset.tier ?? null);
    render();
  });

  $("#empty").addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-empty]");
    if (button?.dataset.empty === "add") openAddDrawer();
    if (button?.dataset.empty === "clear") clearFilters();
  });

  const accounts = $("#accounts");
  accounts.addEventListener("click", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    if (!card) return;
    const account = byId(card.dataset.key ?? "");
    if (!account) return;
    select(card.dataset.key ?? null);
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
    if (action === "login") void login(account);
    if (action === "copy-riot-id") void copyRiotId(account);
    if (action === "menu") {
      const rect = (event.target as HTMLElement).closest("button")!.getBoundingClientRect();
      openMenu(account, rect.left, rect.bottom + 6);
    }
    if (action === "edit") void editAccount(account);
  });
  accounts.addEventListener("dblclick", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    const account = card && byId(card.dataset.key ?? "");
    if (account) void editAccount(account);
  });
  accounts.addEventListener("contextmenu", (event) => {
    const card = (event.target as HTMLElement).closest<HTMLElement>(".card");
    const account = card && byId(card.dataset.key ?? "");
    if (!account) return;
    event.preventDefault();
    openMenu(account, event.clientX, event.clientY);
  });

  document.addEventListener("contextmenu", (event) => {
    if (!(event.target as HTMLElement).closest("input, textarea")) event.preventDefault();
  });
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("scroll", closeMenu, true);
}

function clearFilters(): void {
  state.search = "";
  state.regionFilter = "all";
  state.tierFilter = null;
  state.friendTier = "all";
  $<HTMLInputElement>("#search").value = "";
  $<HTMLSelectElement>("#region-filter").value = "all";
  $<HTMLSelectElement>("#friend-tier").value = "all";
  $<HTMLSelectElement>("#friend-division").disabled = true;
  render();
}

function setMode(mode: Mode): void {
  if (state.mode === mode) return;
  state.mode = mode;
  savePrefs();
  if (state.tierFilter) state.tierFilter = null;
  const container = $("#accounts");
  container.classList.remove("mode-swap");
  void container.offsetWidth;
  container.classList.add("mode-swap");
  render();
}

function populateRegions(): void {
  const regions = [...new Set(state.accounts.map((account) => account.regionDisplay))];
  const all = state.regions.filter((region) => regions.includes(region));
  const select = $<HTMLSelectElement>("#region-filter");
  select.innerHTML = `<option value="all">${esc(t("toolbar.allRegions"))}</option>` + all.map((region) => `<option>${esc(region)}</option>`).join("");
  if (!all.includes(state.regionFilter)) state.regionFilter = "all";
  select.value = state.regionFilter;
}

function moveSelection(step: number, columns: boolean): void {
  const cards = [...document.querySelectorAll<HTMLElement>("#accounts > .card")];
  if (!cards.length) return;
  let index = cards.findIndex((card) => card.dataset.key === state.selected);
  let delta = step;
  if (columns && cards.length > 1) {
    const top = cards[0].getBoundingClientRect().top;
    const perRow = cards.filter((card) => Math.abs(card.getBoundingClientRect().top - top) < 4).length;
    delta = step * perRow;
  }
  index = index < 0 ? 0 : Math.max(0, Math.min(cards.length - 1, index + delta));
  select(cards[index].dataset.key ?? null, true);
}

function onKeyDown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement;
  const typing = target.matches("input, textarea, select");
  const overlayOpen = Boolean(document.querySelector(".overlay, .drawer-overlay, .login-overlay"));
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();

  if ((ctrl && key === "r") || event.key === "F5") {
    event.preventDefault();
    if (!overlayOpen) void refreshAll(event.shiftKey);
    return;
  }
  if (overlayOpen) return;
  if (ctrl && key === "f") {
    event.preventDefault();
    $<HTMLInputElement>("#search").select();
    return;
  }
  if (ctrl && key === ",") {
    event.preventDefault();
    void openSettings();
    return;
  }
  if (ctrl && key === "n") {
    event.preventDefault();
    openAddDrawer();
    return;
  }
  if (ctrl && (key === "1" || key === "2")) {
    event.preventDefault();
    setMode(key === "1" ? "lol" : "tft");
    return;
  }
  const selected = state.selected ? byId(state.selected) : undefined;
  if (ctrl && event.shiftKey && key === "v" && selected) {
    event.preventDefault();
    void login(selected);
    return;
  }
  if (typing) {
    if (event.key === "Escape" && target.id === "search") {
      target.blur();
    }
    return;
  }
  // The password has its own chord: a repeated Ctrl+C must never turn into it.
  if (ctrl && key === "c" && selected && !window.getSelection()?.toString()) {
    event.preventDefault();
    void (event.shiftKey ? copyPassword(selected) : copyId(selected));
    return;
  }
  if (event.key === "Delete" && selected) {
    event.preventDefault();
    void deleteAccount(selected);
    return;
  }
  if (event.key === "Escape") {
    select(null);
    return;
  }
  const arrows: Record<string, [number, boolean]> = {
    ArrowDown: [1, true],
    ArrowUp: [-1, true],
    ArrowRight: [1, false],
    ArrowLeft: [-1, false],
  };
  if (event.key in arrows) {
    event.preventDefault();
    const [step, columns] = arrows[event.key];
    // Up and down move a whole row in both views: the list also pairs accounts.
    moveSelection(step, columns);
  }
}

async function wireWindow(): Promise<void> {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const appWindow = getCurrentWindow();
  const actions: Record<string, () => Promise<void>> = {
    minimize: () => appWindow.minimize(),
    maximize: () => appWindow.toggleMaximize(),
    close: () => appWindow.close(),
  };
  document.querySelectorAll<HTMLButtonElement>("[data-win]").forEach((button) => {
    button.addEventListener("click", () => void actions[button.dataset.win ?? ""]());
  });
  // Maximize turns into restore while maximized, including after a title bar double-click.
  const maximize = $<HTMLButtonElement>('[data-win="maximize"]');
  const sync = async () => {
    const maximized = await appWindow.isMaximized();
    maximize.classList.toggle("is-maximized", maximized);
    maximize.dataset.i18nAria = maximized ? "win.restore" : "win.maximize";
    applyStatic(maximize.parentElement!);
  };
  void sync();
  void appWindow.onResized(() => void sync());
}

async function wireEvents(): Promise<void> {
  await events.onClientSwitch((key) => {
    const account = state.accounts.find((entry) => keyId(entry) === keyId(key));
    if (account) void login(account, true);
  });
  await events.onLoginStep((step) => activeLogin?.step(step));
  await events.onLoginUpdate((progress) => activeLogin?.update(progress));
  await events.onRefreshStarted(({ total }) => {
    state.refreshing = true;
    state.refreshTotal = total;
    state.refreshDone = 0;
    renderSchedule();
  });
  await events.onSchedule((schedule) => {
    state.schedule = schedule;
    renderSchedule();
  });
  await events.onRankPending((keys: Key[]) => {
    keys.forEach((key) => state.pending.add(keyId(key)));
    renderAccounts();
  });
  await events.onRankUpdate((account) => {
    state.pending.delete(keyId(keyOf(account)));
    upsert(account);
    if (state.refreshing) state.refreshDone = Math.min(state.refreshTotal, state.refreshDone + 1);
    renderAccounts();
    renderDistribution();
    renderSchedule();
  });
  await events.onAccountUpdate((account) => {
    upsert(account);
    renderAccounts();
  });
  await events.onRefreshDone(({ error, exclusive }) => {
    // A single-account success must not erase a failed full save.
    if (error || exclusive) $("#rank-save-error").hidden = !error;
    // Only a full refresh ends the progress state; single-account refreshes
    // (after adding or renaming) may finish while it is still running.
    // Success is silent: the cards and the header countdown already show it.
    if (exclusive && state.refreshing) {
      state.refreshing = false;
      state.pending.clear();
    }
    render();
  });
}

const IN_TAURI = "__TAURI_INTERNALS__" in window;

/** Dev-only: `?scene=` opens a screen with demo data (used for README screenshots). */
function runDemoScene(): void {
  const scene = new URLSearchParams(location.search).get("scene");
  const byName = (part: string) => state.accounts.find((account) => account.name.includes(part))!;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  void (async () => {
    await wait(300);
    if (scene === "tft") setMode("tft");
    if (scene === "list") {
      state.view = "list";
      $("#accounts").innerHTML = "";
      render();
    }
    if (scene === "settings") void openSettings();
    if (scene === "add") openAddDrawer();
    if (scene === "login") void login(byName("Hextech"));
    // The mock bans Kebab Enjoyer: logging in asks first, with the time left.
    if (scene === "banned") void login(byName("Kebab"));
    if (scene === "menu") {
      const card = document.querySelector<HTMLElement>("#accounts > .card:nth-child(2)")!;
      const rect = card.getBoundingClientRect();
      openMenu(byName("Lux"), rect.left + 180, rect.top + 60);
    }
  })();
}

async function start(): Promise<void> {
  if (!IN_TAURI && import.meta.env.DEV) {
    (await import("./mock")).installMock();
    $("#dev-tools").hidden = false;
    $("#reset-demo").addEventListener("click", () => {
      localStorage.removeItem(PREFS_KEY);
      location.reload();
    });
  }
  loadPrefs();
  useLang(lang());
  applyLanguage();
  hydrateIcons();
  wireTooltips();
  wireControlMotion();
  wire();
  const boot = await api.bootstrap();
  state.accounts = boot.accounts;
  state.loadFailed = Boolean(boot.loadError);
  state.regions = boot.regions;
  state.locales = boot.locales;
  state.settings = boot.settings;
  state.schedule = boot.schedule;
  // The webview cache may have been rebuilt, which would bring the welcome
  // dialog back on a launch that is not the first. The settings file is the
  // record of that decision, so restore from it before deciding to ask.
  const remembered = asLang(boot.settings.uiLanguage);
  if (needsLanguageChoice() && remembered) {
    // The webview cache was rebuilt but the settings file kept the decision.
    setLang(remembered);
    applyLanguage();
  } else if (!needsLanguageChoice() && !remembered) {
    // Chosen before this field existed: copy the cached value into the
    // settings file so the record survives the next cache rebuild.
    void guard(() => api.setUiLanguage(lang()), "toast.settingsFailed");
  }
  appVersion = boot.version;
  render();
  if (!boot.loggingAvailable) toast("info", t("toast.noLogging"), t("toast.noLoggingText"));
  await Promise.all([wireEvents(), wireUpdates(), IN_TAURI ? wireWindow() : Promise.resolve()]);
  renderSchedule();
  setInterval(renderSchedule, 1000);
  // Cards only rebuild when their signature changes, e.g. "Updated" turning stale.
  setInterval(renderAccounts, 30_000);
  await revealApp();
  // First run: ask the user before anything else, in a language they chose.
  if (needsLanguageChoice()) await welcomeLanguage();
  void checkClientPlugin();
  if (!IN_TAURI && import.meta.env.DEV) runDemoScene();
}

observeSelects();
watchTierNames();
void start().catch(failStartup);
