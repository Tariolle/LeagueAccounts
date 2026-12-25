// How long a League ban lasts, as text. Shared by the main window and the switch panel.

import type { AccountView, Ban } from "./api";
import { localeTag, t } from "./i18n";

export function activeBan(account: AccountView): Ban | null {
  const ban = account.ban;
  return ban && (ban.until == null || ban.until > Date.now()) ? ban : null;
}

export function banRemaining(until: number): string {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return t("ban.days", { d: days, h: hours });
  if (hours) return t("ban.hours", { h: hours, m: minutes % 60 });
  return t("ban.minutes", { m: minutes });
}

export const dateTime = (until: number): string =>
  new Date(until).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" });
