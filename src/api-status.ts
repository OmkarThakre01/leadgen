// Remembers how each API key is doing: which to skip because its credits ran out, and what the dashboard shows.
import { store, now } from "./store.js";

export const API_STATUS = "api_status";
export interface KeyStatus { ok: boolean; error?: string; at: string; restUntil?: string }
let cache: Record<string, KeyStatus> | undefined;

export async function apiStatus(): Promise<Record<string, KeyStatus>> {
  return (cache ??= ((await store?.get("settings", API_STATUS))?.value as Record<string, KeyStatus>) ?? {});
}

export async function noteApi(name: string, s: { ok: boolean; error?: string; outOfCredits?: boolean }) {
  const all = await apiStatus(), prev = all[name];
  // Out of credits: leave this key alone until tomorrow, then try it once more.
  const restUntil = s.outOfCredits ? new Date(new Date().setUTCHours(24, 0, 0, 0)).toISOString() : undefined;
  all[name] = { ok: s.ok, error: s.error, at: now(), restUntil };
  if (!prev || prev.ok !== s.ok || prev.error !== s.error) await store?.put("settings", { id: API_STATUS, value: all });
}

export async function isResting(name: string) {
  const until = (await apiStatus())[name]?.restUntil;
  return !!until && until > now();
}
