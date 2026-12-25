/** Where the main window keeps its view preferences; the switch panel reads the game mode. */
export const PREFS_KEY = import.meta.env.DEV ? "leagueaccounts.dev.prefs" : "leagueaccounts.prefs";

export function savedMode(): "lol" | "tft" {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}").mode === "tft" ? "tft" : "lol";
  } catch {
    return "lol";
  }
}
