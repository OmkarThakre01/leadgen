// Finds public LinkedIn posts through web search APIs. Uses one key at a time; when its credits end or it fails, the next takes over.
import { config } from "../config.js";
import { isResting, noteApi } from "../api-status.js";
import { log } from "../events.js";

export interface Found { url: string; title?: string; content?: string; raw_content?: string | null }
interface Engine { name: string; search: (query: string) => Promise<Found[]> }
class SearchError extends Error { constructor(message: string, public outOfCredits: boolean) { super(message); } }

async function call(url: string, init: RequestInit): Promise<any> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  const j: any = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const detail = [j.detail?.error, j.error?.detail, j.error?.message, j.message, j.detail].find((x) => typeof x === "string") ?? "";
  // Tavily uses 432/433 for spent plans; others use 402, 403 or say so in the message.
  const outOfCredits = [401, 402, 403, 432, 433].includes(r.status) || /credit|quota/i.test(detail);
  throw new SearchError(`${outOfCredits && r.status !== 401 ? "out of credits" : r.status === 401 ? "key rejected" : `HTTP ${r.status}`}${detail ? `: ${detail}` : ""}`, outOfCredits);
}

const tavily = (key: string) => async (query: string): Promise<Found[]> => (await call("https://api.tavily.com/search", {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ query, include_domains: ["linkedin.com/posts"], time_range: "month", max_results: 20, search_depth: "basic", include_raw_content: "markdown" }),
})).results ?? [];

// Serper and Brave return a title and a short extract, not the whole post.
const serper = (key: string) => async (query: string): Promise<Found[]> => ((await call("https://google.serper.dev/search", {
  method: "POST", headers: { "content-type": "application/json", "x-api-key": key },
  body: JSON.stringify({ q: `site:linkedin.com/posts ${query}`, tbs: "qdr:m", num: 20 }),
})).organic ?? []).map((x: any) => ({ url: x.link, title: x.title, content: x.snippet }));

const brave = (key: string) => async (query: string): Promise<Found[]> => ((await call(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(`site:linkedin.com/posts ${query}`)}&freshness=pm&count=20`, {
  headers: { accept: "application/json", "x-subscription-token": key },
})).web?.results ?? []).map((x: any) => ({ url: x.url, title: x.title, content: String(x.description ?? "").replace(/<[^>]+>/g, "") }));

export function engines(): Engine[] {
  const s = config.sources;
  const list = (name: string, keys: string[], make: (key: string) => Engine["search"]) => keys.map((k, i) => ({ name: keys.length > 1 ? `${name} ${i + 1}` : name, search: make(k) }));
  return [...list("Tavily", s.tavilyKeys, tavily), ...list("Serper", s.serperKeys, serper), ...list("Brave", s.braveKey ? [s.braveKey] : [], brave)];
}

/** Runs every query, moving to the next key whenever one stops working. Throws only if no key could answer anything. */
export async function searchPosts(queries: string[]): Promise<Found[]> {
  const out: Found[] = [], errors = new Map<string, string>(), failed = new Set<string>();
  let answered = 0;
  for (const q of queries) {
    for (const e of engines()) {
      if (failed.has(e.name)) continue;
      if (await isResting(e.name)) { errors.set(e.name, "out of credits"); continue; }
      try {
        out.push(...(await e.search(q)));
        answered++;
        await noteApi(e.name, { ok: true });
        break;
      } catch (err) {
        const message = (err as Error).message;
        failed.add(e.name); errors.set(e.name, message);
        await noteApi(e.name, { ok: false, error: message, outOfCredits: err instanceof SearchError && err.outOfCredits });
        await log("collector", "error", `${e.name} stopped (${message}); trying the next search key`);
      }
    }
  }
  if (!answered) throw new Error(`No search key is working. ${[...errors].map(([n, m]) => `${n}: ${m}`).join(" | ")}`);
  return out;
}
