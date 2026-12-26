import { RetryAfterError } from "../queue.js";
import type { RawRecord } from "../types.js";

export interface Source { name: string; enabled: () => boolean; fetch: () => Promise<RawRecord[]>;
  /** For sources that cost credits: is a scheduled run due, given the last good one? Manual runs ignore it. */
  due?: (lastOk?: string) => boolean }

/** fetch() wrapper that turns provider rate limits into a scheduled retry instead of hammering the API. */
export async function http(url: string, init: RequestInit = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (r.status === 429) throw new RetryAfterError(`${new URL(url).host} rate limited`, Number(r.headers.get("retry-after") ?? 60) * 1000);
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json() as Promise<any>;
}
