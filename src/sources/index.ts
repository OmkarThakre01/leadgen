import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";
import { now } from "../store.js";
import { RetryAfterError } from "../queue.js";
import { demoBatch } from "./demo.js";
import type { RawRecord } from "../types.js";

export interface Source { name: string; enabled: () => boolean; fetch: () => Promise<RawRecord[]> }

/** fetch() wrapper that turns provider rate limits into a scheduled retry instead of hammering the API. */
export async function http(url: string, init: RequestInit = {}) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (r.status === 429) throw new RetryAfterError(`${new URL(url).host} rate limited`, Number(r.headers.get("retry-after") ?? 60) * 1000);
  if (!r.ok) throw new Error(`${new URL(url).host} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json() as Promise<any>;
}

const domainOf = (u?: string) => { try { return u ? new URL(u.startsWith("http") ? u : `https://${u}`).hostname.replace(/^www\./, "") : undefined; } catch { return undefined; } };

// ---------- Demo: fictional prospects so the whole loop can be watched safely ----------
const demo: Source = { name: "demo", enabled: () => config.mode === "demo" && config.sources.demo, fetch: async () => demoBatch() };

// ---------- CSV drop folder: put files in data/inbox, they are imported and archived ----------
function parseCsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows.filter((r) => r.some((c) => c.trim()));
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h.trim().toLowerCase(), (r[i] ?? "").trim()])));
}

const csv: Source = {
  name: "csv",
  enabled: () => fs.existsSync(config.sources.csvPath),
  fetch: async () => {
    const dir = config.sources.csvPath, done = path.join(dir, "processed");
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".csv"));
    const out: RawRecord[] = [];
    for (const f of files) {
      for (const r of parseCsv(fs.readFileSync(path.join(dir, f), "utf8"))) {
        if (!r.name || !r.company) continue;
        const url = r.post_url || r.linkedin_url || r.source_url || `csv://${f}`;
        out.push({
          source: "csv", sourceId: r.id || `${r.email || r.linkedin_url || r.name}|${r.company}`.toLowerCase(), sourceUrl: url, collectedAt: now(),
          person: { name: r.name, title: r.title, email: r.email || undefined, linkedinUrl: r.linkedin_url || undefined, location: r.location },
          company: { name: r.company, domain: domainOf(r.domain || r.website), industry: r.industry, employees: r.employees ? Number(r.employees) : undefined },
          post: r.post_text ? { text: r.post_text, url, publishedAt: r.post_date || undefined, linkedinUrn: r.post_urn || undefined } : undefined,
        });
      }
      fs.mkdirSync(done, { recursive: true });
      fs.renameSync(path.join(dir, f), path.join(done, `${Date.now()}-${f}`));
    }
    return out;
  },
};

// ---------- Apollo: people matching the ICP (check your plan's allowed uses and credits) ----------
const apollo: Source = {
  name: "apollo",
  enabled: () => !!config.sources.apolloKey,
  fetch: async () => {
    const j = await http("https://api.apollo.io/api/v1/mixed_people/search", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": config.sources.apolloKey },
      body: JSON.stringify({
        person_titles: config.sources.apolloTitles, per_page: 25, page: 1,
        organization_num_employees_ranges: [`${config.icp.minEmployees},${config.icp.maxEmployees}`],
        ...(config.icp.locations.length ? { person_locations: config.icp.locations } : {}),
      }),
    });
    return (j.people ?? []).map((p: any): RawRecord => {
      const o = p.organization ?? {};
      const url = p.linkedin_url || `https://app.apollo.io/#/people/${p.id}`;
      return {
        source: "apollo", sourceId: p.id, sourceUrl: url, collectedAt: now(),
        person: { name: p.name, title: p.title, email: p.email && !String(p.email).includes("not_unlocked") ? p.email : undefined, linkedinUrl: p.linkedin_url, location: [p.city, p.country].filter(Boolean).join(", ") },
        company: { name: o.name ?? "Unknown", domain: domainOf(o.primary_domain || o.website_url), industry: o.industry, employees: o.estimated_num_employees },
        post: { text: [p.headline, o.short_description].filter(Boolean).join(". "), url },
      };
    });
  },
};

// ---------- Brave Search: public pages announcing launches / vendor searches ----------
const brave: Source = {
  name: "brave",
  enabled: () => !!config.sources.braveKey,
  fetch: async () => {
    const out: RawRecord[] = [];
    for (const q of config.sources.braveQueries) {
      const j = await http(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(q)}&freshness=pw&count=10`, {
        headers: { accept: "application/json", "x-subscription-token": config.sources.braveKey },
      });
      for (const r of j.web?.results ?? []) {
        const domain = domainOf(r.url);
        if (!domain || /linkedin\.com|facebook\.com|twitter\.com|x\.com|reddit\.com/.test(domain)) continue;
        out.push({
          source: "brave", sourceId: r.url, sourceUrl: r.url, collectedAt: now(),
          person: { name: `Team at ${domain}` },
          company: { name: r.profile?.name || domain, domain },
          post: { text: `${r.title}. ${r.description ?? ""}`.replace(/<[^>]+>/g, ""), url: r.url, publishedAt: r.page_age },
        });
      }
    }
    return out;
  },
};

// ---------- LinkedIn Lead Sync: people who submitted your Lead Gen Forms (requires approved access) ----------
const linkedinLeadSync: Source = {
  name: "linkedin_lead_sync",
  enabled: () => !!(config.sources.linkedinAccessToken && config.sources.linkedinAdAccount),
  fetch: async () => {
    const owner = encodeURIComponent(`(sponsoredAccount:urn:li:sponsoredAccount:${config.sources.linkedinAdAccount})`);
    const j = await http(`https://api.linkedin.com/rest/leadFormResponses?q=owner&owner=${owner}&leadType=(leadType:SPONSORED)&count=50`, {
      headers: { authorization: `Bearer ${config.sources.linkedinAccessToken}`, "linkedin-version": "202509", "x-restli-protocol-version": "2.0.0" },
    });
    return (j.elements ?? []).map((e: any): RawRecord => {
      const ans: Record<string, string> = {};
      for (const a of e.formResponse?.answers ?? []) ans[String(a.questionId ?? a.name ?? "").toLowerCase()] = a.answerDetails?.textQuestionAnswer?.answer ?? "";
      const pick = (...ks: string[]) => Object.entries(ans).find(([k]) => ks.some((x) => k.includes(x)))?.[1];
      const email = pick("email");
      return {
        source: "linkedin_lead_sync", sourceId: e.id, sourceUrl: `https://www.linkedin.com/campaignmanager/accounts/${config.sources.linkedinAdAccount}/leads`, collectedAt: now(),
        person: { name: [pick("first"), pick("last")].filter(Boolean).join(" ") || "LinkedIn lead", title: pick("title", "job"), email },
        company: { name: pick("company") || "Unknown", domain: domainOf(email?.split("@")[1]) },
        post: { text: `Submitted lead form: ${Object.values(ans).filter(Boolean).join(". ")}. Looking for more information about our services.`, url: `linkedin-lead:${e.id}` },
      };
    });
  },
};

export const sources: Source[] = [demo, csv, apollo, brave, linkedinLeadSync];
