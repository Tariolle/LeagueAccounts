// Development-only stand-in for the Tauri backend, used when the UI is opened
// in a plain browser (`npm run dev`).
// Never bundled into release builds. Everything lives only in memory.
import { ApiError, api, events, keyId, parseAccountLine, type AccountView, type BulkAddResult, type CompanionState, type Key, type LoginStep, type LoginUpdate, type NewAccount, type RefreshDone, type Settings, type UpdateAccount, type UpdateStatus } from "./api";

const lol = (tier: string, division: string, lp: string, finished = "Gold II", reached = finished) => ({
  tier,
  division,
  lp,
  reachedLastSeason: reached,
  finishedLastSeason: finished,
});
const tft = (tier: string, division: string, lp: string, lastSet = "Unranked") => ({ tier, division, lp, lastSet });

// Demo data: Diamond and above decay. One reading per urgency, read two days
// ago so the cards show the countdown rather than the raw reading.
const twoDaysAgo = Date.now() - 2 * 86_400_000;
const demoDecay: Record<string, AccountView["decay"]> = {
  mainacc01: { readAt: twoDaysAgo, seenAt: twoDaysAgo, solo: 11, flex: null },
  gm_lux: {
    readAt: twoDaysAgo, seenAt: twoDaysAgo, solo: 4, flex: 14,
    flexObservation: { readAt: twoDaysAgo - 86_400_000, seenAt: twoDaysAgo - 86_400_000 },
  },
  scholarly: { readAt: twoDaysAgo, seenAt: twoDaysAgo, solo: 1, flex: null },
};

const demoPhone: Record<string, boolean> = {
  mainacc01: true,
  duoqueen: true,
  smurfy_tr: false,
};

const now = Date.now();
const sample: AccountView[] = [
  ["mainacc01", "Hextech Fox#EUW", "EUW", "412", "main", lol("Diamond", "II", "57", "Emerald I", "Diamond IV 12LP"), tft("Master", "", "142", "Diamond I")],
  ["smurfy_tr", "Kebab Enjoyer#TR1", "TR", "187", "smurf", lol("Emerald", "IV", "23", "Platinum I"), tft("Gold", "III", "64", "Gold IV")],
  ["duoqueen", "Piltover Queen#NA1", "NA", "301", "", lol("Challenger", "", "1124", "Grandmaster 640LP", "Challenger 1302LP"), tft("Unranked", "", "")],
  ["aramonly", "Snowball King#EUW", "EUW", "95", "ARAM", lol("Unranked", "", "", "Unranked"), tft("Platinum", "I", "88", "Silver I")],
  ["ironwill", "Iron Will#EUNE", "EUNE", "38", "", lol("Silver", "I", "12", "Bronze II"), tft("Iron", "II", "40")],
  ["goldenboy", "Golden Boy#KR1", "KR", "256", "Lee Sin OTP", lol("Gold", "III", "76", "Gold I", "Platinum IV"), tft("Emerald", "II", "5", "Platinum II")],
  ["gm_lux", "Lux Main#EUW", "EUW", "520", "", lol("Grandmaster", "", "512", "Master 210LP"), tft("Diamond", "IV", "0", "Emerald I")],
  ["bronzie", "Bronze Spirit#TR1", "TR", "61", "", lol("Bronze", "I", "99", "Iron I"), tft("Bronze", "IV", "17")],
  ["scholarly", "Arcane Scholar#EUNE", "EUNE", "380", "TFT main", lol("Master", "", "210", "Diamond I"), tft("Challenger", "", "1040", "Grandmaster")],
  ["tidalwave", "Tidal Wave#BR1", "BR", "143", "duo with Leo", lol("Platinum", "II", "48", "Gold I"), tft("Grandmaster", "", "520", "Master")],
  ["firstrecall", "First Recall#KR1", "KR", "30", "fresh account", lol("Iron", "IV", "7", "Unranked"), tft("Silver", "II", "36", "Bronze I")],
].map(([accountId, name, regionDisplay, level, description, lolRank, tftRank]) => ({
  accountId: accountId as string,
  name: name as string,
  riotIdNotFound: false,
  region: (regionDisplay as string).toLowerCase(),
  regionDisplay: regionDisplay as string,
  level: level as string,
  description: description as string,
  hasPassword: true,
  // Demo data: half the accounts pin a language, the rest follow the client.
  locale: (regionDisplay as string) === "TW" ? "zh_MY" : null,
  // Demo data: the Vietnamese-region account shows the skip flag.
  skipProfileUpdate: (regionDisplay as string) === "VN2",
  lol: lolRank as AccountView["lol"],
  tft: tftRank as AccountView["tft"],
  rankProvenance: {
    source: "OP.GG", fetchedAt: now - 60_000, sourceUpdatedAt: now - 300_000,
    freshness: "fresh" as const, freshUntil: now + 600_000,
    renewalAttempted: false, renewalSucceeded: false, error: null,
  },
  tftProvenance: {
    source: "OP.GG", fetchedAt: now - 120_000, sourceUpdatedAt: null,
    freshness: "unknown" as const, freshUntil: null,
    renewalAttempted: false, renewalSucceeded: false, error: null,
  },
  ban: accountId === "smurfy_tr" ? { until: Date.now() + (6 * 24 + 13) * 3_600_000 } : null,
  phoneVerified: demoPhone[accountId as string] ?? null,
  decay: demoDecay[accountId as string] ?? null,
}));

type Handler<T> = (payload: T) => void;
const listeners = {
  step: [] as Handler<LoginStep>[],
  progress: [] as Handler<LoginUpdate | null>[],
  pending: [] as Handler<Key[]>[],
  update: [] as Handler<AccountView>[],
  done: [] as Handler<RefreshDone>[],
  status: [] as Handler<UpdateStatus>[],
  companion: [] as Handler<CompanionState>[],
};
const unlisten = () => () => {};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const settings: Settings = {
  autoRefresh: true,
  intervalMinutes: 30,
  startMinimized: false,
  launchAtStartup: false,
  loginMethod: "riot",
  launchGame: true,
  hideAfterLogin: true,
  switchOnQuit: true,
  // `&plugin=offer` proposes the button in the client, `&plugin=broken` reports a broken one.
  clientPlugin: new URLSearchParams(location.search).get("plugin") === "broken" ? "broken" : "off",
  clientPluginDeclined: new URLSearchParams(location.search).get("plugin") !== "offer",
  autoUpdate: true,
  uiScale: 100,
  uiLanguage: "en",
  riotClientFound: true,
  tftInstalled: true,
};

// Updates: `?scene=update` offers one at launch, `?scene=update-manual` one
// that can't be installed here, `?scene=restart` one already installed.
const release = { version: "3.1.0", name: "v3.1.0", url: "https://github.com/", notes: "", publishedAt: "" };
let update: UpdateStatus = { phase: "checking", current: "3.0.3-dev", release: null, received: 0, total: 0, installable: false, seq: 1 };
const setUpdate = (change: Partial<UpdateStatus>) => {
  update = { ...update, ...change, seq: update.seq + 1 };
  listeners.status.forEach((handler) => handler(update));
};
/** About six seconds of simulated download, then installed. */
function simulateInstall(): void {
  const total = 14_680_064;
  setUpdate({ phase: "downloading", received: 0, total });
  const timer = setInterval(() => {
    const received = Math.min(total, update.received + total / 30);
    setUpdate({ received });
    if (received < total) return;
    clearInterval(timer);
    setUpdate({ phase: "ready" });
  }, 200);
}

export function installMock(): void {
  const scene = new URLSearchParams(location.search).get("scene");
  setTimeout(() => {
    if (scene === "update") setUpdate({ phase: "available", release, installable: true });
    else if (scene === "update-manual") setUpdate({ phase: "available", release, installable: false });
    else if (scene === "restart") setUpdate({ phase: "ready", release, installable: true });
    else setUpdate({ phase: "upToDate", release: { ...release, version: "3.0.3" } });
  }, 300);
  let loadFailed = scene === "load-failed";
  let rankSaveFailed = scene === "rank-save-failed";
  let accounts = loadFailed ? [] : structuredClone(sample);
  if (scene === "empty" || scene === "client-missing") {
    accounts = [];
    settings.riotClientFound = scene === "empty";
  }
  const query = new URLSearchParams(location.search);
  const companion: CompanionState = { username: query.get("user"), open: true };
  const find = (key: Key) => accounts.find((account) => keyId(account) === keyId(key));
  const fakeFetch = (targets: AccountView[], exclusive = false) => {
    listeners.pending.forEach((handler) => handler(targets.map((account) => ({ accountId: account.accountId, region: account.region }))));
    targets.forEach((account, index) => {
      setTimeout(() => {
        const stored = find(account);
        if (stored?.name === account.name) {
          Object.assign(stored, account);
          listeners.update.forEach((handler) => handler(stored));
        }
        if (index === targets.length - 1) listeners.done.forEach((handler) => handler({ error: null, exclusive, auto: false }));
      }, 500 + index * 260);
    });
  };

  Object.assign(api, {
    bootstrap: async () => {
      return {
      accounts,
      regions: ["EUW", "EUNE", "NA", "KR", "TR", "BR", "JP", "OCE", "RU", "LAN", "LAS", "ME", "SEA", "TW", "VN"],
      locales: [
        { code: "en_US", name: "English (United States)", homePageWorks: true, launchable: true },
        { code: "zh_CN", name: "简体中文（中国大陆）", homePageWorks: false, launchable: false },
        { code: "zh_MY", name: "简体中文（马来西亚）", homePageWorks: true, launchable: true },
        { code: "zh_TW", name: "繁體中文（中國台灣）", homePageWorks: true, launchable: true },
        { code: "ja_JP", name: "日本語", homePageWorks: true, launchable: true },
        { code: "ko_KR", name: "한국어", homePageWorks: true, launchable: true },
      ],
      version: "3.0.3-dev",
      loggingAvailable: true,
      loadError: loadFailed ? { code: "load_failed", detail: null } : null,
      settings,
      schedule: { enabled: true, intervalMinutes: 30, nextAt: Date.now() + 23 * 60_000, lastAt: Date.now() - 7 * 60_000, running: false },
      };
    },
    appReady: async () => false,
    getSettings: async () => settings,
    updateSettings: async (input: object) => Object.assign(settings, input),
    login: async (key: Key, _tft: boolean, _closeRunning: boolean, launchBanned: boolean) => {
      const ban = accounts.find((account) => keyId(account) === keyId(key))?.ban;
      const steps: LoginStep[] = ["openClient", "signOut", "signIn", "launchGame", "updating", "launchGame", "done"];
      // Demo: this account always fails, after one automatic retry.
      if (scene === "login-failed") steps.splice(3, steps.length, "launchGame", "retrying", "openClient", "launchGame");
      for (const step of steps) {
        if (ban && settings.launchGame && !launchBanned && step === "launchGame") throw new ApiError("account_banned", ban.until == null ? "" : String(ban.until));
        listeners.step.forEach((handler) => handler(step));
        if (step === "updating") {
          for (const percent of [18, 42, 67, 91]) {
            listeners.progress.forEach((handler) => handler({ percent, remainingMs: (100 - percent) * 1200 }));
            await wait(160);
          }
        }
        await wait(step === "signIn" ? 1400 : 700);
      }
      if (scene === "login-failed") throw new ApiError("game_launch_failed");
      return "signedIn";
    },
    cancelLogin: async () => {},
    hideMain: async () => void (document.documentElement.dataset.hiddenToTray = "true"),
    showMain: async () => {},
    // The switch panel (`/companion.html`): `?user=` is the signed-in login name.
    companionBootstrap: async () => ({
      accounts,
      launchGame: settings.launchGame,
      uiLanguage: settings.uiLanguage,
      state: companion,
    }),
    companionReady: async () => {},
    companionMenu: async () => {},
    companionDismiss: async () => void (document.documentElement.dataset.dismissed = "true"),
    gameStatus: async () => ({ clientOpen: false, inGame: false, sameAccount: false }),
    updateStatus: async () => update,
    checkUpdate: async () => {
      await wait(400);
      if (update.phase === "ready" || update.phase === "downloading") return update;
      setUpdate({ phase: "available", release, installable: true });
      return update;
    },
    installUpdate: async () => {
      if (update.phase !== "available" || !update.installable) throw new ApiError("update_not_ready");
      simulateInstall();
      return update;
    },
    restartToUpdate: async () => {
      if (update.phase !== "ready") throw new ApiError("update_not_ready");
      setUpdate({ phase: "restarting" });
      // The new version starts like a fresh launch, without the demo scene.
      setTimeout(() => location.replace(location.pathname), 800);
    },
    openRelease: async () => {},
    listAccounts: async () => accounts,
    retryLoadAccounts: async () => {
      if (loadFailed) accounts = structuredClone(sample);
      loadFailed = false;
      return accounts;
    },
    addAccount: async (input: NewAccount) => {
      const account: AccountView = {
        accountId: input.accountId,
        name: input.name.trim(),
        riotIdNotFound: false,
        region: input.region.toLowerCase(),
        regionDisplay: input.region,
        description: input.description,
        level: "",
        hasPassword: true,
        locale: input.locale ?? null,
        skipProfileUpdate: input.skipProfileUpdate ?? false,
        lol: lol("Unranked", "", "", "N/A"),
        tft: tft("Unranked", "", "", "N/A"),
      };
      accounts.push(account);
      if (account.name) setTimeout(() => fakeFetch([{ ...account, level: "30", lol: lol("Silver", "II", "45", "Bronze I") }]), 50);
      return account;
    },
    multiAdd: async (text: string, region: string, locale: string | null): Promise<BulkAddResult> => {
      let added = 0;
      const skippedLines: number[] = [];
      for (const [index, line] of text.split("\n").entries()) {
        if (!line.trim()) continue;
        const input = parseAccountLine(line);
        if (!input || accounts.some((account) => account.accountId.toLowerCase() === input.accountId.toLowerCase() && account.region === region.toLowerCase())) {
          skippedLines.push(index);
          continue;
        }
        await api.addAccount({ ...input, region, description: "", locale });
        added++;
      }
      return { added, skippedLines };
    },
    updateAccount: async (key: Key, input: UpdateAccount) => {
      const account = find(key)!;
      const name = input.name.trim();
      const renamed = account.name !== name;
      Object.assign(account, {
        name,
        description: input.description,
        locale: input.locale,
        skipProfileUpdate: input.skipProfileUpdate ?? false,
      });
      if (renamed) {
        Object.assign(account, { riotIdNotFound: false, level: "", lol: lol("Unranked", "", "", "N/A"), tft: tft("Unranked", "", "", "N/A") });
        const updated = name ? { ...account, level: "30", lol: lol("Silver", "II", "45", "Bronze I") } : { ...account };
        setTimeout(() => fakeFetch([updated]), 50);
      }
      return account;
    },
    deleteAccount: async (key: Key) => {
      accounts = accounts.filter((account) => keyId(account) !== keyId(key));
    },
    refreshRanks: async () => {
      if (rankSaveFailed) {
        rankSaveFailed = false;
        const error = { code: "save_failed", detail: null };
        listeners.done.forEach(handler => handler({ error, exclusive: true, auto: false }));
        return 0;
      }
      setTimeout(() => fakeFetch(accounts, true), 50);
      return accounts.length;
    },
    copyAccountId: async () => {},
    copyPassword: async () => 30,
    exportData: async () => "C:\\Users\\demo\\credentials.json",
    importData: async () => null,
    openProfile: async () => {},
    openLogsFolder: async () => {},
    openHomeFixAuthor: async () => {},
    setUiLanguage: async () => {},
    openPenguLoader: async () => {},
    setPluginLabels: async (labels: Record<string, string>) => { document.documentElement.dataset.pluginLabels = JSON.stringify(labels); },
    enableClientPlugin: async () => { settings.clientPlugin = "on"; return true; },
    removeClientPlugin: async () => { settings.clientPlugin = "off"; return true; },
    clientPluginDeclined: async () => { settings.clientPluginDeclined = true; },
  } satisfies typeof api);
  Object.assign(events, {
    onClientSwitch: async (handler: Handler<Key>) => (window.addEventListener("mock-client-switch", (event) => handler((event as CustomEvent<Key>).detail)), unlisten()),
    onLoginStep: async (handler: Handler<LoginStep>) => (listeners.step.push(handler), unlisten()),
    onLoginUpdate: async (handler: Handler<LoginUpdate | null>) => (listeners.progress.push(handler), unlisten()),
    onCompanionState: async (handler: Handler<CompanionState>) => (listeners.companion.push(handler), unlisten()),
    onUpdateStatus: async (handler: Handler<UpdateStatus>) => (listeners.status.push(handler), unlisten()),
    onRefreshStarted: async () => unlisten(),
    onSchedule: async () => unlisten(),
    onRankPending: async (handler: Handler<Key[]>) => (listeners.pending.push(handler), unlisten()),
    onRankUpdate: async (handler: Handler<AccountView>) => (listeners.update.push(handler), unlisten()),
    onRefreshDone: async (handler: Handler<RefreshDone>) => (listeners.done.push(handler), unlisten()),
    onAccountUpdate: async () => unlisten(),
  } satisfies typeof events);
}
