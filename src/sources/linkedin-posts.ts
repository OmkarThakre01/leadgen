// LinkedIn buyer posts: public posts, found through web search APIs (no LinkedIn login, cookies or bots),
// then filtered down to people asking to buy one of the services this company sells.
import { config } from "../config.js";
import { now, store } from "../store.js";
import { judgeBuyers } from "../ai/post-judge.js";
import { routerEnabled } from "../ai/router.js";
import { log } from "../events.js";
import type { Source } from "./http.js";
import { engines, searchPosts, type Found } from "./linkedin-search.js";
import type { RawRecord } from "../types.js";

export const LINKEDIN_POSTS = "linkedin_posts";

/** `service` decides if we sell it (matched against COMPANY_SERVICES); `post` decides if a post asks for it. */
interface Topic { label: string; service: RegExp; post: RegExp; query: string }
const TOPICS: Topic[] = [
  { label: "Software", service: /software|saas|\bapp/i, post: /\bsoftware\b|\bsaas\b|\bmvp\b|full[- ]?stack|back-?end|\bcrm\b|\berp\b|tech(nical|nology)? partner|\bplatform\b/i, query: "looking for a software development agency, recommendations please" },
  { label: "Web", service: /\bweb/i, post: /\bweb ?(site|app|dev|design)|wordpress|webflow|framer|shopify|woocommerce|next\.?js|\breact\b|front-?end|landing page|online store/i, query: "looking for a web developer or agency to build website, budget, DM me your portfolio" },
  { label: "Mobile", service: /mobile|\bapps?\b/i, post: /mobile app|\bios\b|\bandroid\b|flutter|react native|app develop/i, query: "need a mobile app development company to build my app, DM me" },
  { label: "Dev team", service: /dedicated|staff aug|outsourc|team/i, post: /(dedicated|remote|offshore|outsourc\w*|dev(elopment)?) (dev\w* )?(team|partner)s?|staff augmentation|outsourc|contract developers?/i, query: "looking for development partner or dedicated developers to outsource project" },
  { label: "AI & automation", service: /\bai\b|automation/i, post: /\bai\b[^.!?\n]{0,40}(agent|automat|develop|engineer|expert|integrat|chatbot|platform|team)|automation (expert|specialist|agency|engineer|developer)|\bn8n\b|\bzapier\b|make\.com|chatbot/i, query: "looking for AI automation expert or agency to build workflow for my business" },
  { label: "E-commerce", service: /e-?commerce|shopify|online store/i, post: /shopify|woocommerce|e-?commerce|online store/i, query: "looking for Shopify developer or ecommerce agency for my store" },
  { label: "Design", service: /design|ui\/?ux|branding/i, post: /ui\/?ux|\bfigma\b|web design|product design|brand(ing)? design|logo/i, query: "looking for UI UX designer or design agency for project, share portfolio" },
  { label: "Marketing", service: /marketing|\bseo\b|\bads\b/i, post: /\bseo\b|digital marketing|google ads|meta ads|social media (manager|agency)/i, query: "looking for a digital marketing agency, recommendations please" },
];
export const topicsFor = (services: string[]) => TOPICS.filter((t) => services.some((s) => t.service.test(s)));

// ---------- Buyer or seller? ----------
const PROVIDER = "agenc(?:y|ies)|developers?|devs?|designers?|freelancers?|engineers?|compan(?:y|ies)|partners?|experts?|specialists?|consultants?|teams?|contractors?|studios?|someone";
const BUYING = [
  new RegExp(`\\b(?:looking (?:for|to (?:hire|connect with|work with))|look for|need(?:ed|s|ing)?|seeking|searching for|in search of|hiring|require[sd]?|want to hire)\\b[^!?\\n]{0,140}?\\b(?:${PROVIDER})\\b`, "i"),
  new RegExp(`\\b(?:recommend(?:ations?)?|suggest(?:ions?)?|refer(?:rals?)?)\\b[^!?\\n]{0,80}?\\b(?:${PROVIDER})\\b`, "i"),
  new RegExp(`\\b(?:${PROVIDER})\\b[^.!?\\n]{0,40}\\b(?:wanted|needed|required)\\b`, "i"),
];
const PROJECT = /\b(freelanc\w*|project|budget|agenc(y|ies)|contract|quot(e|ation)|proposal|one[- ]time)\b/i;
const SELLING = [
  /\b(looking for|need|want|searching for|struggling (to|with))\b[^.!?\n]{0,120}\?\s*(🤝\s*)?(we|our|i|let'?s|at|look no further|contact|hire|you)\b/i,
  /\b(we|i) (can )?(help|offer|provide|speciali[sz]e|deliver|build|develop|design|create)\b/i,
  /\bwe(['’]ve| have) (been building|built|delivered|helped)\b/i,
  /\b(our|my) (services|expertise|clients say|portfolio|tech stack)\b|\bwhat we (deliver|do|offer)\b|\bwhy (choose|partner with|work with) (us|me)\b/i,
  /\b(looking for|open to|seeking|available for|accepting)\b[^.!?\n]{0,30}\b(new |more |freelance |remote )?(clients?|projects|opportunit(y|ies)|gigs|roles?|work|a job|collaborations?)\b/i,
  /\b(bring|send|refer) (us |me )?(leads|clients|projects)\b|\bearn (a )?commission\b|\b(marketing|sales|referral|lead generation) partners?\b/i,
  /\b(hire|contact|message|dm) (me|us) (today|now|for|to (build|discuss|get))\b|\bbook a (free )?(call|consultation|demo)\b|\bstaff augmentation (services|engagement)\b|\bwhite[- ]label\b/i,
  /\btop \d+\+?\b|\bhow to (choose|hire|find)\b|#opentowork|open to work/i,
];
/** "Looking for a developer? Let's talk": a question aimed at the reader is an advert, whatever else the post says. */
const PITCH = /^[^\p{L}]*(are you |is your \w+ )?(still )?(looking for|need|want|planning to|searching for|struggling)\b[^.!?\n]{0,140}\?/iu;
const ADVICE = /\bthings to (look for|check|know|ask)\b|\blook for \w+ things\b|\bbefore you (sign|hire|choose)\b|\bchoosing the right\b|\bshould you (choose|hire)\b|\b\d+ [^.!?\n]{0,40}(companies|agencies) (for|in|to)\b/i;
const MARKETPLACE = /\bhunting for clients\b|\bassign (the |you )?projects\b|\bjoin our (platform|network|marketplace)\b/i;
const COFOUNDER = /\bco-?founder (wanted|needed)\b|\b(looking for|seeking) (a )?(technical )?co-?founder\b|\bjoin (an?|our|my) [^.!?\n]{0,25}(venture|startup|founding team)\b/i;
const CLOSED = /^\W*closed\b|\[closed\]|\b(position|requirement|project) (is |has been )?(now )?(closed|filled)\b/i;
const INDIVIDUALS_ONLY = /\bno (agencies|agency|companies)\b|\b(agencies|companies),? (please )?(do not|don['’]?t|need not|stay away)\b|\b(rather than|not|instead of) (with )?(a |an )?[^.!?\n]{0,30}\b(agency|agencies|company)\b|\b(individuals?|freelancers?) only\b/i;
const EMPLOYMENT = /\b(full[- ]time|salary|ctc|lpa|notice period|immediate joiners?|job description|walk-?in|on-?site role|work from office|send (your )?(resume|cv)|apply (now|here)|permanent (role|position)|internship|vacanc(y|ies))\b/gi;

export interface Verdict { buyer: boolean; topics: string[]; budget?: string; why: string }

/** Rules, not guesses: a post must ask for a provider, ask for something we sell, and not read like an advert or a job ad. */
export function classifyPost(text: string, services = config.company.services): Verdict {
  const topics = topicsFor(services).filter((t) => t.post.test(text)).map((t) => t.label);
  const budget = text.match(/\bbudget\s*[:\-–]\s*(\d[\d,.]*\s?(?:k|lakhs?)?(?:\s?(?:-|–|to)\s?\d[\d,.]*\s?(?:k|lakhs?)?)?(?:\s?(?:USD|EUR|GBP|INR|AED))?)\b/i)?.[1].trim() ?? text.match(/(?:[$€£₹]|\b(?:USD|EUR|GBP|INR|AED|Rs\.?)\s?)\s?\d[\d,.]*\s?(?:k|m|lakhs?)?\b(?:\s?(?:-|–|—|to)\s?[$€£₹]?\s?\d[\d,.]*\s?(?:k|m|lakhs?)?\b)?/i)?.[0].trim();
  const no = (why: string): Verdict => ({ buyer: false, topics, budget, why });
  if (!BUYING.some((r) => r.test(text))) return no("not asking for a provider");
  if (PITCH.test(text)) return no("seller or job seeker");
  if (CLOSED.test(text)) return no("already closed");
  if (ADVICE.test(text)) return no("article or advice");
  if (MARKETPLACE.test(text)) return no("marketplace advert");
  if (COFOUNDER.test(text)) return no("looking for a co-founder");
  if (INDIVIDUALS_ONLY.test(text)) return no("wants an individual, not a company");
  const selling = SELLING.filter((r) => r.test(text)).length;
  if (selling >= 2 || (selling === 1 && !budget && !/\b(recommend|dm me|share your|your (portfolio|quote|rates)|send (me|us))/i.test(text))) return no("seller or job seeker");
  const jobTerms = new Set((text.match(EMPLOYMENT) ?? []).map((s) => s.toLowerCase())).size;
  if (jobTerms >= 2 || (jobTerms === 1 && !PROJECT.test(text))) return no("job advert");
  if (!topics.length) return no("not one of our services");
  return { buyer: true, topics, budget, why: "asking to buy" };
}

// ---------- Reading a public post page ----------
const plain = (s: string) => s
  .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
  .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/\\([*_\-#.[\]()|~])/g, "$1").replace(/\*\*|__/g, "")
  .replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim();

/** Only the author's own words. Comments (mostly sellers pitching) are cut and never stored. */
export function postBody(raw: string): string {
  const blocks = raw.replace(/\r/g, "").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  const titled = /^#{1,2}\s/.test(blocks[0] ?? "");
  // Heading pages open with a title, sometimes a notice about it, then a "feed post" heading.
  if (titled) blocks.splice(0, blocks.slice(0, 5).findLastIndex((b) => /^#{1,3}\s[^\n]*$/.test(b)) + 1);
  // Pages without a heading hold the whole post in the first block; everything after it is comments.
  if (!titled) return plain(blocks[0] ?? "");
  const isComment = (b: string) => /trk=public_post_(comment|feed)/.test(b) || /^(\([^)]*\)\s*)?\d{1,2}\s?(min|mo|yr|h|d|w|m|y)$/i.test(b);
  let end = blocks.findIndex(isComment);
  if (end > 0 && /^\(?[^)]*\)?\s*\d/.test(blocks[end]) && !/trk=/.test(blocks[end])) end--; // the commenter's name sits just above their timestamp
  const body = blocks.slice(0, end < 0 ? 1 : Math.max(end, 1)).join("\n\n");
  return plain(body.replace(/\*\*[^*\n]{2,60}\*\*\s*$/, "")); // trailing bold name = first commenter's or author's label
}

/** LinkedIn activity ids start with the creation time in milliseconds. */
export function postTime(url: string): string | undefined {
  const id = url.match(/(?:activity|share|ugcPost)[-:](\d{19})/)?.[1];
  return id ? new Date(Number(BigInt(id) >> 22n)).toISOString() : undefined;
}

function authorOf(title: string, raw: string, slug: string) {
  const parts = title.split(" | ").map((s) => s.trim()).filter((s) => s && !/^linkedin$/i.test(s) && !/^\d[\d,.]* (comments?|reactions?|likes?)$/i.test(s));
  const last = parts.length > 1 ? parts.at(-1)!.replace(/\s+posted on the topic.*$/i, "") : "";
  if (last && last.length <= 60) return last;
  const heading = raw.match(/^#\s+(?:(.+?)['’]s Post|Post \S+ (.+))$/m);
  if (heading) return (heading[1] ?? heading[2]).trim();
  return slug.replace(/-[0-9a-f]*\d[0-9a-f]*$/, "").split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

/** Without the full page, the title usually opens with the post itself and the extract carries more of it. */
function fromExtract(r: Found): string {
  const title = (r.title ?? "").split(" | ")[0].replace(/\s+-\s+LinkedIn$/i, "").replace(/\s*(…|\.\.\.)$/, "").trim();
  const extract = plain(r.content ?? "");
  return extract.toLowerCase().includes(title.toLowerCase().slice(0, 40)) ? extract : [title, extract].filter(Boolean).join("\n\n");
}

export function toRecord(r: Found): RawRecord | undefined {
  const slug = r.url.match(/linkedin\.com\/posts\/([^_/?#]+)_/)?.[1];
  const publishedAt = postTime(r.url);
  if (!slug || !publishedAt) return;
  const raw = r.raw_content ?? "";
  const text = (raw ? postBody(raw) : fromExtract(r)).slice(0, 3000);
  const v = classifyPost(text);
  if (!v.buyer) return;
  const url = r.url.split(/[?#]/)[0];
  const esc = slug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const kind = raw.match(new RegExp(`linkedin\\.com/(in|company)/${esc}(?![\\w-])`))?.[1];
  const name = authorOf(r.title ?? "", raw, slug);
  return {
    source: LINKEDIN_POSTS, sourceId: url.match(/\d{19}/)![0], sourceUrl: url, collectedAt: now(),
    person: { name, linkedinUrl: kind ? `https://www.linkedin.com/${kind}/${slug}` : undefined },
    company: { name: kind === "company" ? name : "Unknown" },
    post: { text, url, publishedAt, topics: v.topics, budget: v.budget },
  };
}

/** The same text is often reposted from several accounts: keep only the earliest copy. */
export function uniqueTexts(recs: RawRecord[]): RawRecord[] {
  const seen = new Set<string>();
  return [...recs].sort((a, b) => a.post!.publishedAt!.localeCompare(b.post!.publishedAt!)).filter((r) => {
    const key = r.post!.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 200);
    return !seen.has(key) && !!seen.add(key);
  });
}

export const AI_CHECK = "post_ai_check";
/** The AI pass over new posts, plus stored ones it missed while unavailable. If it fails, the rules' result stands and the dashboard says why. */
async function aiPass(recs: RawRecord[]): Promise<RawRecord[]> {
  if (!routerEnabled()) return recs;
  const stored = await store.find("posts", { source: LINKEDIN_POSTS });
  const known = new Set(stored.map((p) => p.sourceId));
  const missed = stored.filter((p) => !p.aiChecked && !p.hidden && !p.saved);
  const fresh = recs.filter((r) => !known.has(`${r.source}:${r.sourceId}`));
  if (!fresh.length && !missed.length) return recs;
  try {
    const { verdicts, by } = await judgeBuyers([...fresh.map((r) => r.post!.text), ...missed.map((p) => p.text)]);
    const rejected = new Set(fresh.filter((_, i) => !verdicts[i]));
    for (const r of fresh) r.post!.aiChecked = true;
    const hide = missed.filter((_, i) => !verdicts[fresh.length + i]);
    for (const p of missed) await store.patch("posts", p.id, { aiChecked: true, ...(hide.includes(p) ? { hidden: true } : {}) });
    await store.put("settings", { id: AI_CHECK, value: { ok: true, by, at: now() } });
    await log("collector", "filtered", `${by} checked ${verdicts.length} posts and removed ${rejected.size + hide.length}`);
    return recs.filter((r) => !rejected.has(r));
  } catch (e) {
    const error = (e as Error).message;
    await store.put("settings", { id: AI_CHECK, value: { ok: false, error, at: now() } });
    await log("collector", "error", `AI check skipped, using rules only: ${error}`);
    return recs;
  }
}

/** The nearest scheduled time before (-1) or after (+1) `at`. A run missed while the app was off happens at the next start. */
export function slot(dir: -1 | 1, at = new Date(), times = config.sources.linkedinPostTimes): Date {
  const all = [-1, 0, 1].flatMap((day) => (times.length ? times : ["09:00"]).map((t) => {
    const [h, m] = t.split(":").map(Number);
    return new Date(at.getFullYear(), at.getMonth(), at.getDate() + day, h, m);
  })).sort((a, b) => a.getTime() - b.getTime());
  return dir < 0 ? all.filter((d) => d <= at).at(-1)! : all.find((d) => d > at)!;
}

export const linkedinPosts: Source = {
  name: LINKEDIN_POSTS,
  enabled: () => config.mode === "live" && config.sources.linkedinPosts && engines().length > 0,
  due: (lastOk) => !lastOk || lastOk < slot(-1).toISOString(),
  fetch: async () => {
    const queries = config.sources.linkedinPostQueries.length ? config.sources.linkedinPostQueries : topicsFor(config.company.services).map((t) => t.query);
    const found = new Map<string, Found>();
    for (const x of await searchPosts(queries)) found.set(x.url.match(/\d{19}/)?.[0] ?? x.url, x);
    const oldest = new Date(Date.now() - config.sources.linkedinPostMaxAgeDays * 86_400_000).toISOString();
    const recs = await aiPass(uniqueTexts([...found.values()].flatMap((x) => toRecord(x) ?? []).filter((r) => r.post!.publishedAt! >= oldest)));
    await log("collector", "filtered", `LinkedIn: read ${found.size} public posts, kept ${recs.length} from buyers of your services`);
    return recs;
  },
};
