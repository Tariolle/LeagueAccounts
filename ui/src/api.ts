import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface Key {
  accountId: string;
  region: string;
}

export interface LolRank {
  tier: string;
  division: string;
  lp: string;
  reachedLastSeason: string;
  finishedLastSeason: string;
}

export interface TftRank {
  tier: string;
  division: string;
  lp: string;
  lastSet: string;
}

export type LoginMethod = "riot" | "previous";

export interface Settings {
  autoRefresh: boolean;
  intervalMinutes: number;
  startMinimized: boolean;
  launchAtStartup: boolean;
  loginMethod: LoginMethod;
  launchGame: boolean;
  /** Hide the window in the notification area after a login. */
  hideAfterLogin: boolean;
  /** Offer the other accounts in the League client's "Quit?" dialog. */
  switchOnQuit: boolean;
  /** "Switch account" inside the client itself. `broken`: it keeps League from starting normally. */
  clientPlugin: "off" | "on" | "broken";
  /** Its offer was declined, so it is not made again. */
  clientPluginDeclined: boolean;
  /** Install new releases automatically; when off, only notify. */
  autoUpdate: boolean;
  /** Interface size in percent; the window zooms and resizes with it. */
  uiScale: number;
  /** Empty until the welcome dialog has been answered once. */
  uiLanguage: string;
  riotClientFound: boolean;
  tftInstalled: boolean;
}

// `uiLanguage` is set through its own command, not the Settings form, so it is
// not part of what the form submits.
export type SettingsInput = Omit<Settings, "clientPlugin" | "clientPluginDeclined" | "riotClientFound" | "tftInstalled" | "uiLanguage">;

export interface Schedule {
  enabled: boolean;
  intervalMinutes: number;
  nextAt: number | null;
  lastAt: number | null;
  running: boolean;
}

export type LoginStep =
  | "closeLeague"
  | "openClient"
  | "signOut"
  | "signIn"
  | "verification"
  | "focus"
  | "type"
  | "launchGame"
  | "updating"
  /** The attempt failed and the backend starts over. */
  | "retrying"
  | "done";

/** Progress Riot reports while an update keeps the game from launching. */
export interface LoginUpdate {
  /** Share of the update already applied, 0-100, when Riot reports it. */
  percent: number | null;
  /** Riot's estimate of the time left, when it reports one. */
  remainingMs: number | null;
}

export interface GameStatus {
  clientOpen: boolean;
  inGame: boolean;
  sameAccount: boolean;
}

export interface Release {
  version: string;
  name: string;
  url: string;
  notes: string;
  publishedAt: string;
}

export type UpdatePhase =
  | "idle"
  | "checking"
  | "upToDate"
  | "available"
  | "downloading"
  | "ready"
  | "restarting"
  | "failed";

/**
 * "available" offers the release: installed by the app when `installable`,
 * otherwise downloaded from its release page, like after "failed". "ready" is
 * installed and starts on restart.
 */
export interface UpdateStatus {
  phase: UpdatePhase;
  current: string;
  /** The latest release when known, newer or not. */
  release: Release | null;
  received: number;
  total: number;
  /** The newer release can be downloaded and installed by the app. */
  installable: boolean;
  /** Increases with every change; an older snapshot is ignored. */
  seq: number;
}

export type LoginResult = "signedIn" | "typed" | "alreadySignedIn";

export interface RankProvenance {
  source: string;
  fetchedAt: number | null;
  sourceUpdatedAt: number | null;
  freshness: "fresh" | "stale" | "unknown";
  /** Set by the backend from its single age threshold. */
  freshUntil: number | null;
  renewalAttempted: boolean;
  renewalSucceeded: boolean;
  error: "profile_not_found" | "rate_limited" | "provider_unavailable" | "parsing_failed" | "forbidden" | "timeout" | "renewal_failed" | null;
}

export interface AccountView {
  rankProvenance?: RankProvenance | null;
  tftProvenance?: RankProvenance | null;
  accountId: string;
  name: string;
  riotIdNotFound: boolean;
  region: string;
  regionDisplay: string;
  description: string;
  level: string;
  hasPassword: boolean;
  /** Skip Riot's profile-update flow at sign-in (VN accounts). */
  skipProfileUpdate: boolean;
  /** Product locale this account starts the game in; null = Riot's choice. */
  locale: string | null;
  lol: LolRank;
  tft: TftRank;
  /** League suspension reported at the last Riot sign-in; `until` is null when permanent. */
  ban?: Ban | null;
  /** Whether Riot reported a verified phone number (required for Clash); null/absent until checked. */
  phoneVerified?: boolean | null;
  /** Rank decay the League client last reported for this account. */
  decay?: Decay | null;
}

export interface Ban {
  until: number | null;
}

export interface DecayObservation {
  /** Unix ms the countdown starts from: when the banked days last changed or a game was played. */
  readAt: number;
  /** Unix ms the client last reported these days; 0 in older saves. */
  seenAt: number;
  games?: number | null;
}

/** Banked days before each queue starts losing LP, as the League client reported them. */
export interface Decay extends DecayObservation {
  solo: number | null;
  flex: number | null;
  /** Days the Flex rank can lose LP once out of days before it surely leaves Diamond; absent in older saves. */
  flexDecayLimit?: number | null;
  /** Flex's observation when it differs from Solo/Duo's. */
  flexObservation?: DecayObservation;
}

export const accountLabel = (account: AccountView): string => account.name || account.accountId;

/** Backend failure: a stable code the UI translates, plus optional detail. */
export interface ErrorPayload {
  code: string;
  detail: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string | null = null,
  ) {
    super(code);
  }
}

export interface RefreshDone {
  error: ErrorPayload | null;
  /** True for a full refresh, false for a single-account refresh. */
  exclusive: boolean;
  auto: boolean;
}

export interface RefreshStarted {
  total: number;
  auto: boolean;
}

export interface LocaleOption {
  code: string;
  name: string;
  /// False when the client home page does not render in this locale.
  homePageWorks: boolean;
  /// False when the Riot Client substitutes another locale at launch.
  launchable: boolean;
}

export interface Bootstrap {
  accounts: AccountView[];
  regions: string[];
  locales: LocaleOption[];
  version: string;
  loggingAvailable: boolean;
  loadError: ErrorPayload | null;
  settings: Settings;
  schedule: Schedule;
}

/** What the League client is showing. */
export interface CompanionState {
  /** Login name of the signed-in account, when it is known. */
  username: string | null;
  /** Its "Quit?" dialog is open. */
  open: boolean;
}

export interface CompanionBootstrap {
  accounts: AccountView[];
  launchGame: boolean;
  uiLanguage: string;
  state: CompanionState;
}

export interface BatchResult {
  added: number;
  skipped: number;
}

export interface BulkAddResult {
  added: number;
  skippedLines: number[];
}

export interface UpdateAccount {
  name: string;
  description: string;
  locale: string | null;
  password?: string;
  skipProfileUpdate?: boolean;
}

export interface NewAccount {
  accountId: string;
  name: string;
  region: string;
  password: string;
  description: string;
  locale?: string | null;
  skipProfileUpdate?: boolean;
}

export function parseAccountLine(line: string): Pick<NewAccount, "accountId" | "name" | "password"> | undefined {
  // Mirrors `parse_account_line` in Rust: `--` separates fields, two fields
  // mean no Riot ID yet, and a three-field line needs all three filled. A
  // password that starts with `--` therefore fails to parse rather than
  // silently losing its dashes. The middle field must look like a Riot ID
  // (`Name#TAG`, no leading dash), so a password containing `--` or the old
  // `---` separator form is rejected instead of truncating the password.
  const parts = line.split("--").map((part) => part.trim());
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { accountId: parts[0], name: "", password: parts[1] };
  }
  if (parts.length === 3 && parts[0] && parts[1].includes("#") && !parts[1].startsWith("-") && parts[2]) {
    return { accountId: parts[0], name: parts[1], password: parts[2] };
  }
  return undefined;
}

export const keyOf = (account: AccountView): Key => ({
  accountId: account.accountId,
  region: account.region,
});

export const keyId = (key: Key): string => `${key.region}:${key.accountId}`;

/** Tauri rejects with the command's `Err(AppError)`; normalize to ApiError. */
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      const payload = error as ErrorPayload;
      throw new ApiError(payload.code, payload.detail);
    }
    throw new ApiError("unknown", String(error));
  }
}

export const api = {
  bootstrap: () => call<Bootstrap>("bootstrap"),
  appReady: () => call<boolean>("app_ready"),
  listAccounts: () => call<AccountView[]>("list_accounts"),
  retryLoadAccounts: () => call<AccountView[]>("retry_load_accounts"),
  addAccount: (input: NewAccount) => call<AccountView>("add_account", { input }),
  multiAdd: (text: string, region: string, locale: string | null) =>
    call<BulkAddResult>("multi_add", { text, region, locale }),
  /** `input.password` left undefined keeps the stored credential. */
  updateAccount: (key: Key, input: UpdateAccount) =>
    call<AccountView>("update_account", { key, input }),
  deleteAccount: (key: Key) => call<void>("delete_account", { key }),
  refreshRanks: (force = false) => call<number>("refresh_ranks", { force }),
  copyAccountId: (key: Key) => call<void>("copy_account_id", { key }),
  copyPassword: (key: Key) => call<number>("copy_password", { key }),
  /** `launchBanned` launches the game even if Riot reports a League ban. */
  login: (key: Key, tft: boolean, closeRunning: boolean, launchBanned: boolean) =>
    call<LoginResult>("login", { key, tft, closeRunning, launchBanned }),
  cancelLogin: () => call<void>("cancel_login"),
  /** Hide the main window in the notification area. */
  hideMain: () => call<void>("hide_main"),
  showMain: () => call<void>("show_main"),
  companionBootstrap: () => call<CompanionBootstrap>("companion_bootstrap"),
  companionReady: () => call<void>("companion_ready"),
  /** Make room for the account list, in CSS pixels; 0 closes it. */
  companionMenu: (height: number) => call<void>("companion_menu", { height }),
  companionDismiss: () => call<void>("companion_dismiss"),
  /** Texts shown by the League client plugin. */
  setPluginLabels: (labels: Record<string, string>) => call<void>("set_plugin_labels", { labels }),
  /** False when no folder was picked. */
  /** Whether the open client was reloaded; null when Windows' question was refused. */
  enableClientPlugin: () => call<boolean | null>("enable_client_plugin"),
  removeClientPlugin: () => call<boolean | null>("remove_client_plugin"),
  clientPluginDeclined: () => call<void>("client_plugin_declined"),
  gameStatus: (key: Key) => call<GameStatus>("game_status", { key }),
  updateStatus: () => call<UpdateStatus>("update_status"),
  checkUpdate: () => call<UpdateStatus>("check_update"),
  /** Download and install the offered update in the background. */
  installUpdate: () => call<UpdateStatus>("install_update"),
  restartToUpdate: () => call<void>("restart_to_update"),
  openRelease: (url: string) => call<void>("open_release", { url }),
  getSettings: () => call<Settings>("get_settings"),
  updateSettings: (input: SettingsInput) => call<Settings>("update_settings", { input }),
  /** Durable copy of the interface language, for when the webview cache is lost. */
  setUiLanguage: (language: string) => call<void>("set_ui_language", { language }),
  exportData: (title: string) => call<string | null>("export_data", { title }),
  importData: (title: string) => call<BatchResult | null>("import_data", { title }),
  openProfile: (key: Key, tft: boolean) => call<void>("open_profile", { key, tft }),
  openLogsFolder: () => call<void>("open_logs_folder"),
  /** Opens ABC's Bilibili page, where the zh-cn-home-locale plugin lives. */
  openHomeFixAuthor: () => call<void>("open_home_fix_author"),
  /** Opens Pengu Loader's site. */
  openPenguLoader: () => call<void>("open_pengu_loader"),
};

export const events = {
  /** An account was picked in the League client. */
  onClientSwitch: (handler: (key: Key) => void): Promise<UnlistenFn> =>
    listen<Key>("client-switch", (event) => handler(event.payload)),
  onLoginStep: (handler: (step: LoginStep) => void): Promise<UnlistenFn> =>
    listen<LoginStep>("login-step", (event) => handler(event.payload)),
  onLoginUpdate: (handler: (update: LoginUpdate | null) => void): Promise<UnlistenFn> =>
    listen<LoginUpdate | null>("login-update", (event) => handler(event.payload)),
  onCompanionState: (handler: (state: CompanionState) => void): Promise<UnlistenFn> =>
    listen<CompanionState>("companion-state", (event) => handler(event.payload)),
  onUpdateStatus: (handler: (status: UpdateStatus) => void): Promise<UnlistenFn> =>
    listen<UpdateStatus>("update-status", (event) => handler(event.payload)),
  onRefreshStarted: (handler: (started: RefreshStarted) => void): Promise<UnlistenFn> =>
    listen<RefreshStarted>("refresh-started", (event) => handler(event.payload)),
  onSchedule: (handler: (schedule: Schedule) => void): Promise<UnlistenFn> =>
    listen<Schedule>("schedule", (event) => handler(event.payload)),
  onRankPending: (handler: (keys: Key[]) => void): Promise<UnlistenFn> =>
    listen<Key[]>("rank-pending", (event) => handler(event.payload)),
  onRankUpdate: (handler: (account: AccountView) => void): Promise<UnlistenFn> =>
    listen<AccountView>("rank-update", (event) => handler(event.payload)),
  onRefreshDone: (handler: (done: RefreshDone) => void): Promise<UnlistenFn> =>
    listen<RefreshDone>("refresh-done", (event) => handler(event.payload)),
  onAccountUpdate: (handler: (account: AccountView) => void): Promise<UnlistenFn> =>
    listen<AccountView>("account-update", (event) => handler(event.payload)),
};
