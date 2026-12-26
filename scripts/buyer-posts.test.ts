// Checks the LinkedIn buyer-post filter and page parser. No network, and a throwaway data file.
import os from "node:os";
import path from "node:path";
// Never touch real storage: these must be set before the app's modules load .env.
Object.assign(process.env, { DATA_FILE: path.join(os.tmpdir(), `buyer-posts-test-${Date.now()}.json`), SUPABASE_DB_URL: "", MONGODB_URI: "" });
const { classifyPost, postBody, postTime, slot, toRecord, uniqueTexts } = await import("../src/sources/linkedin-posts.js");
await (await import("../src/store.js")).initStore();

const SERVICES = ["custom software development", "web and mobile app development", "dedicated development teams", "IT staff augmentation", "AI automation"];
let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const is = (buyer: boolean, name: string, text: string) => { const v = classifyPost(text, SERVICES); check(`${buyer ? "keeps" : "drops"}: ${name}`, v.buyer === buyer, v.why); return v; };

const b = is(true, "founder with a budget", "We just closed our seed round. Now looking for a senior Next.js + Stripe agency for an 8-week billing rebuild. Budget $25k – $40k. DM me your best work. #nextjs");
check("reads the budget range", b.budget === "$25k – $40k", b.budget);
is(true, "asking for recommendations", "I'm currently looking for recommendations for software development agencies with healthcare experience.");
is(true, "small website project", "I'm looking for a freelance web developer for a one-time paid project. DM me with your portfolio and a quote!");
is(true, "company hiring an agency", "HIRING: looking for a reliable dev or agency to build an AI-powered e-learning platform. Budget: $50,000. DM with your portfolio.");
is(false, "seller asking a question", "Looking for a development partner for your next client project? Let's connect. We work with agencies. Send us a DM.");
is(false, "seller listing services", "We help startups build software. Our services: web apps, mobile apps. Hire our developers today, book a free call.");
is(false, "referral pitch", "Looking for marketing partners. You bring leads, we deliver software projects and you earn a commission on every deal.");
is(false, "job seeker", "Open to work! I am looking for a job as a React developer.");
is(false, "employee vacancy", "Hiring a full-time React developer. Salary 12 LPA, immediate joiners, send your CV.");
is(false, "wants an individual, not a company", "Looking for a web developer to build our website. Freelancers preferred, no agencies please.");
is(false, "a service we don't sell", "Looking for a wedding photographer company for June, recommendations please.");
is(false, "advice article", "If you are hiring an AI automation agency, look for five things before you sign: hands-on experience with n8n and Zapier.");
is(false, "closed request", "[CLOSED] Looking to connect with software development companies in Pune.");
is(false, "marketplace advert", "Looking to connect with agencies. Instead of you hunting for clients, we assign the projects to you. Web and app development.");
is(false, "co-founder search", "Looking for a technical co-founder and developers for my mobile app.");
is(false, "ordinary post", "Great week at the software summit, thanks to everyone who came by our stand.");

const url = "https://www.linkedin.com/posts/jane-doe-1a2b3c4d_hiring-activity-7539419523410681856-mQom";
check("reads the posting time from the URL", postTime(url)?.startsWith("2026-12-17T20:01:30") === true, postTime(url));
const simple = "I'm looking for a [web](https://x.co) developer to build our website. DM me.\n\nHi Jane, we offer great services!\n\n[Seller](https://in.linkedin.com/in/s?trk=public_post_comment_actor-name)2d\n\nCall us";
check("drops comments from a plain page", postBody(simple) === "I'm looking for a web developer to build our website. DM me.", postBody(simple));
const headed = "# A title\n\nAI generated this title.\n\n## Feed post\n\nLooking for an app developer.\n\nBudget is open.\n\nSam Seller\n\n21h\n\nHire us";
check("drops headings and comments from a headed page", postBody(headed) === "Looking for an app developer.\n\nBudget is open.", JSON.stringify(postBody(headed)));
const rec = toRecord({ url: url + "?trk=x", title: "I'm looking for… | Jane Doe | 12 comments | LinkedIn", raw_content: "I'm looking for a freelance web developer to build our website, DM me.\n\n[Jane](https://de.linkedin.com/in/jane-doe-1a2b3c4d?trk=public_post_comment-text) hi" });
check("builds a record with author, profile and clean link", rec?.person.name === "Jane Doe" && rec.person.linkedinUrl === "https://www.linkedin.com/in/jane-doe-1a2b3c4d" && rec.post?.url === url);

const copy = (id: string, at: string) => ({ ...rec!, sourceId: id, post: { ...rec!.post!, publishedAt: at } });
check("keeps only the earliest copy of a repost", uniqueTexts([copy("2", "2026-12-09"), copy("1", "2026-12-08")]).map((x) => x.sourceId).join() === "1");

// AI pass, against a fake API.
const { config } = await import("../src/config.js");
const { judgeBuyers } = await import("../src/ai/post-judge.js");
Object.assign(config.ai, { provider: "groq", groqKeys: ["g"], groqModel: "openai/gpt-oss-120b", geminiKeys: ["bad", "good"], geminiModel: "gemini-3.5-flash-lite" });
const realFetch = globalThis.fetch;
let calls: string[] = [];
const fail = (message: string) => Response.json({ error: { message } }, { status: 429 });
const reply = (url: string, results: unknown) => { const text = JSON.stringify({ results }); return Response.json(url.includes("groq") ? { choices: [{ message: { content: text } }] } : { candidates: [{ content: { parts: [{ text }] } }] }); };
const fake = (fn: (url: string, body: any, init: any) => Response) => { calls = []; globalThis.fetch = (async (u: any, init: any) => { calls.push(String(u)); return fn(String(u), JSON.parse(init.body), init); }) as typeof fetch; };

fake((u, b) => reply(u, JSON.parse(b.messages[1].content).filter((p: any) => p.post !== "skipped").map((p: any) => ({ id: p.id, buyer: p.post !== "seller" }))));
const j = await judgeBuyers([...Array(20).fill("buyer"), "seller", "skipped"]);
check("Groq verdicts line up across batches", calls.length === 2 && j.by === "Groq" && j.verdicts.length === 22 && !j.verdicts[20] && j.verdicts[21]);
fake((u, b) => (b.model === "openai/gpt-oss-120b" ? fail("rate limit") : reply(u, [{ id: 0, buyer: false }])));
check("uses the second Groq model when the first is rate limited", (await judgeBuyers(["x"])).verdicts[0] === false && calls.length === 2);
fake((u, _b, init) => (u.includes("groq") || init.headers["x-goog-api-key"] === "bad" ? fail("down") : reply(u, [{ id: 0, buyer: false }])));
const g = await judgeBuyers(["x"]);
check("falls back to Gemini, then to its next key", g.by === "Gemini" && g.verdicts[0] === false && calls.length === 4);
fake(() => fail("no quota"));
check("reports every provider's error when all fail", (await judgeBuyers(["x"]).catch((e) => e.message)) === "Groq: no quota | Gemini: no quota");

// Search keys take over from each other.
const { searchPosts } = await import("../src/sources/linkedin-search.js");
const { apiStatus } = await import("../src/api-status.js");
Object.assign(config.sources, { tavilyKeys: ["spent", "ok"], serperKeys: ["s"], braveKey: "" });
let used: string[] = [];
globalThis.fetch = (async (u: any, init: any) => {
  const key = (init.headers.authorization ?? init.headers["x-api-key"]).replace("Bearer ", ""); used.push(key);
  return key === "spent" ? Response.json({ detail: { error: "plan limit" } }, { status: 432 }) : Response.json({ results: [{ url }], organic: [{ link: url, title: "t", snippet: "s" }] });
}) as typeof fetch;
const quiet = console.log; console.log = () => {};
const hits = await searchPosts(["a", "b"]);
const first = used.join(); used = [];
await searchPosts(["c"]);
const later = used.join(); used = [];
config.sources.tavilyKeys = ["spent"]; const viaSerper = await searchPosts(["d"]);
config.sources.serperKeys = []; const none = await searchPosts(["e"]).catch((e) => e.message);
console.log = quiet;
check("moves to the next search key when credits end", hits.length === 2 && first === "spent,ok,ok", first);
check("leaves the spent key alone afterwards", later === "ok" && !!(await apiStatus())["Tavily 1"].restUntil, later);
check("moves on to a different search service", viaSerper[0]?.url === url);
check("says so when every search key is spent", /No search key is working/.test(none), String(none));
globalThis.fetch = realFetch;

const at = (h: number, m = 0) => new Date(2026, 11, 26, h, m), T = ["09:00", "14:00", "19:00"];
check("schedule: next and previous times", slot(1, at(15), T).getTime() === at(19).getTime() && slot(-1, at(15), T).getTime() === at(14).getTime() && slot(1, at(20), T).getDate() === 27 && slot(-1, at(8), T).getDate() === 25);
const short = toRecord({ url, title: "Looking for a web development agency to rebuild our website... | Jane Doe | LinkedIn", content: "Budget $5k. DM me your portfolio." });
check("reads a post from a short search extract", short?.post?.budget === "$5k" && short.person.name === "Jane Doe", JSON.stringify(short?.post?.text));

console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
