import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import { config } from "./config.js";
import { initStore, store, newId, now } from "./store.js";
import { bus, log } from "./events.js";
import { notify } from "./notify.js";
import { enqueue, startWorkers, stopWorkers, queueStats, retryDead } from "./queue.js";
import { collectAll, dailyStats, setStage, suppress, eraseLead, LEAD_DATA } from "./pipeline.js";
import { getPolicy, setPolicy, getWeights, WEIGHTS } from "./policy.js";
import { learningState, recordEdit, resetWeights, styleExamples } from "./learning.js";
import { aiEnabled, spendToday } from "./ai/claude.js";
import { sources } from "./sources/index.js";
import { routerEnabled } from "./ai/router.js";
import { engines } from "./sources/linkedin-search.js";
import { AI_CHECK, LINKEDIN_POSTS, slot, topicsFor } from "./sources/linkedin-posts.js";
import { verifyUnsub, emailLive } from "./channels/email.js";
import { linkedinCommentsLive } from "./channels/linkedin.js";
import { STAGES, type Stage } from "./types.js";

await initStore();
const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.text({ type: "text/csv", limit: "5mb" }));

// ---------- Public: unsubscribe + webhooks ----------
const unsubscribe = async (req: Request, res: Response) => {
  const leadId = verifyUnsub(String(req.params.token));
  const lead = leadId ? await store.get("leads", leadId) : undefined;
  if (lead) { await suppress(lead, "Clicked unsubscribe link"); await log("compliance", "opt_out", `${lead.name} unsubscribed`, lead.id); }
  res.type("html").send(`<!doctype html><meta name=viewport content="width=device-width"><body style="font-family:system-ui;padding:40px;text-align:center"><h2>You're unsubscribed</h2><p>You won't hear from ${config.company.name} again.</p>`);
};
app.get("/u/:token", unsubscribe);
app.post("/u/:token", unsubscribe);

const checkSecret = (req: Request, res: Response, next: NextFunction) => {
  if (!config.webhookSecret) return next();
  const got = String(req.headers["x-webhook-secret"] ?? req.query.secret ?? "");
  const a = Buffer.from(got), b = Buffer.from(config.webhookSecret);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  res.status(401).json({ error: "bad secret" });
};

/** Inbound email (point your provider's inbound-parse webhook here: SendGrid, Postmark, Mailgun, Resend…). */
app.post("/webhooks/inbound-email", checkSecret, async (req, res) => {
  const b = req.body ?? {};
  const fromRaw = String(b.from ?? b.From ?? b.sender ?? "");
  const from = (fromRaw.match(/[^<\s]+@[^>\s]+/)?.[0] ?? fromRaw).toLowerCase();
  const text = String(b.text ?? b.TextBody ?? b["stripped-text"] ?? b.plain ?? "");
  const lead = await store.findOne("leads", { email: from });
  if (!lead) { res.json({ ok: true, matched: false }); return; }
  await enqueue("reply", { leadId: lead.id, text, messageId: b.messageId ?? b.MessageID }, { key: `reply:${b.messageId ?? b.MessageID ?? newId()}` });
  res.json({ ok: true, matched: true });
});

/** Meeting booked (Cal.com or Calendly webhook). */
app.post("/webhooks/meeting", checkSecret, async (req, res) => {
  const p = req.body?.payload ?? req.body ?? {};
  const email = p.attendees?.[0]?.email ?? p.invitee?.email ?? p.email;
  const startTime = p.startTime ?? p.scheduled_event?.start_time ?? p.start_time;
  await enqueue("meeting_booked", { email, startTime }, { key: `meeting:${email}:${startTime}` });
  res.json({ ok: true });
});

// ---------- Public landing page (holds no lead data) ----------
app.get("/", (_req, res) => {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const s = config.company.services;
  const vars: Record<string, string> = {
    COMPANY: config.company.name.replace(/^\p{Ll}/u, (c) => c.toUpperCase()),
    SERVICES: s.length > 1 ? `${s.slice(0, -1).join(", ")} or ${s.at(-1)}` : s.join(""),
  };
  res.type("html").send(fs.readFileSync(path.resolve("public/home.html"), "utf8").replace(/\{\{(\w+)\}\}/g, (_m, k) => esc(vars[k] ?? "")));
});

// ---------- Dashboard auth ----------
app.use((req, res, next) => {
  if (!config.dashboardPassword) return next();
  const [, b64] = (req.headers.authorization ?? "").split(" ");
  const [, pass] = Buffer.from(b64 ?? "", "base64").toString().split(":");
  if (pass === config.dashboardPassword) return next();
  res.set("WWW-Authenticate", 'Basic realm="Lead Agent"').status(401).send("Auth required");
});
app.get("/dashboard", (_req, res) => { res.sendFile(path.resolve("public/feed.html")); });
// The full outreach console. In find-only mode the buyer feed is the whole app.
app.get("/admin", (_req, res) => { config.findOnly ? res.redirect("/dashboard") : res.sendFile(path.resolve("public/index.html")); });
app.use(express.static(path.resolve("public"), { index: false }));

// ---------- Live stream ----------
app.get("/api/stream", (req, res) => {
  res.set({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.flushHeaders();
  const send = (type: string) => (data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const onE = send("event"), onN = send("notification");
  bus.on("event", onE); bus.on("notification", onN);
  const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => { bus.off("event", onE); bus.off("notification", onN); clearInterval(ping); });
});

// ---------- API ----------
const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) =>
  fn(req, res).catch((e) => res.status(500).json({ error: (e as Error).message }));
const byNewest = <T extends { at?: string; createdAt?: string }>(a: T, b: T) => (b.at ?? b.createdAt ?? "").localeCompare(a.at ?? a.createdAt ?? "");

app.get("/api/overview", wrap(async (_req, res) => {
  const [leads, drafts, notifications, events, runs] = await Promise.all([store.all("leads"), store.all("drafts"), store.all("notifications"), store.all("events"), store.all("job_runs")]);
  const count = (s: Stage) => leads.filter((l) => l.stage === s).length;
  const reached = (ss: Stage[]) => leads.filter((l) => ss.includes(l.stage)).length;
  const lastRun = (name: string) => runs.filter((r) => r.source === name).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  res.json({
    mode: config.mode, findOnly: config.findOnly, aiEnabled: aiEnabled(), model: config.ai.model, emailLive: emailLive(), linkedinLive: linkedinCommentsLive(),
    policy: await getPolicy(), spendToday: await spendToday(), budget: config.ai.dailyBudgetUsd, queue: queueStats,
    today: await dailyStats(new Date(new Date().setHours(0, 0, 0, 0)).toISOString()),
    funnel: {
      discovered: leads.length,
      qualified: reached(["qualified", "contacted", "replied", "meeting", "proposal", "won", "lost"]),
      contacted: new Set((await store.find("activities", { action: "sent", channel: "email" })).map((a) => a.leadId)).size,
      replied: reached(["replied", "meeting", "proposal", "won"]),
      meetings: reached(["meeting", "proposal", "won"]),
      won: count("won"),
    },
    stages: Object.fromEntries(STAGES.map((s) => [s, count(s)])),
    needsReview: drafts.filter((d) => d.status === "needs_review" && !["linkedin_comment", "connection_note"].includes(d.type)).length,
    linkedinQueue: drafts.filter((d) => d.status === "needs_review" && ["linkedin_comment", "connection_note"].includes(d.type)).length,
    unread: notifications.filter((n) => !n.read).length,
    notifications: notifications.sort(byNewest).slice(0, 30),
    events: events.sort(byNewest).slice(0, 80),
    sources: sources.map((s) => ({ name: s.name, enabled: s.enabled(), lastRun: lastRun(s.name) })),
  });
}));

app.get("/api/leads", wrap(async (_req, res) => {
  const companies = new Map((await store.all("companies")).map((c) => [c.id, c]));
  res.json((await store.all("leads")).sort(byNewest).map((l) => ({ ...l, company: companies.get(l.companyId)?.name })));
}));

app.get("/api/leads/:id", wrap(async (req, res) => {
  const lead = await store.get("leads", String(req.params.id));
  if (!lead) { res.status(404).json({ error: "not found" }); return; }
  const id = lead.id;
  res.json({
    lead, weights: lead.weights ?? WEIGHTS, company: await store.get("companies", lead.companyId),
    posts: await store.find("posts", { leadId: id }), signals: await store.find("signals", { leadId: id }),
    drafts: (await store.find("drafts", { leadId: id })).sort(byNewest),
    activities: (await store.find("activities", { leadId: id })).sort(byNewest),
    events: (await store.find("events", { leadId: id })).sort(byNewest),
    deal: await store.findOne("deals", { leadId: id }),
  });
}));

app.post("/api/leads/:id/stage", wrap(async (req, res) => {
  const lead = await store.get("leads", String(req.params.id));
  const stage = req.body?.stage as Stage;
  if (!lead || !STAGES.includes(stage)) { res.status(400).json({ error: "bad request" }); return; }
  if (stage === "opted_out") await suppress(lead, "Marked by human"); else await setStage(lead, stage, "set by human");
  if (["proposal", "won", "lost"].includes(stage)) {
    const deal = await store.findOne("deals", { leadId: lead.id });
    if (deal) await store.patch("deals", deal.id, { stage, outcome: stage === "won" || stage === "lost" ? stage : undefined, updatedAt: now() });
    else await store.put("deals", { id: newId(), leadId: lead.id, stage, value: Number(req.body?.value ?? 0), createdAt: now(), updatedAt: now() });
  }
  res.json({ ok: true });
}));

app.post("/api/deals/:leadId", wrap(async (req, res) => {
  const leadId = String(req.params.leadId);
  const deal = await store.findOne("deals", { leadId });
  const value = Number(req.body?.value ?? 0);
  if (deal) await store.patch("deals", deal.id, { value, updatedAt: now() });
  else await store.put("deals", { id: newId(), leadId, stage: "proposal", value, createdAt: now(), updatedAt: now() });
  res.json({ ok: true });
}));

// ---------- LinkedIn buyer posts ----------
app.get("/api/buyer-posts", wrap(async (_req, res) => {
  const [posts, leads, runs] = await Promise.all([store.find("posts", { source: LINKEDIN_POSTS }), store.all("leads"), store.find("job_runs", { source: LINKEDIN_POSTS })]);
  const byId = new Map(leads.map((l) => [l.id, l]));
  const src = sources.find((s) => s.name === LINKEDIN_POSTS)!;
  const last = runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  res.json({
    enabled: src.enabled(), hasKey: engines().length > 0, mode: config.mode, nextRun: slot(1).toISOString(),
    lastRun: last && { at: last.startedAt, status: last.status, error: last.error },
    aiCheck: routerEnabled() ? ((await store.get("settings", AI_CHECK))?.value ?? { ok: true }) : null,
    company: config.company.name, services: config.company.services, topics: topicsFor(config.company.services).map((t) => t.label),
    posts: posts.filter((p) => !p.hidden).sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
      .map((p) => ({ id: p.id, leadId: p.leadId, url: p.url, text: p.text, publishedAt: p.publishedAt, topics: p.topics ?? [], budget: p.budget, saved: !!p.saved, author: byId.get(p.leadId)?.name ?? "LinkedIn member", profileUrl: byId.get(p.leadId)?.linkedinUrl })),
  });
}));
app.post("/api/buyer-posts/refresh", wrap(async (_req, res) => { await collectAll({ force: true, only: LINKEDIN_POSTS }); res.json({ ok: true }); }));
app.post("/api/buyer-posts/:id", wrap(async (req, res) => {
  const post = await store.get("posts", String(req.params.id));
  if (!post || post.source !== LINKEDIN_POSTS) { res.status(404).json({ error: "not found" }); return; }
  const { saved, hidden } = req.body ?? {};
  await store.patch("posts", post.id, { ...(typeof saved === "boolean" ? { saved } : {}), ...(typeof hidden === "boolean" ? { hidden } : {}) });
  res.json({ ok: true });
}));

app.get("/api/drafts", wrap(async (req, res) => {
  const leads = new Map((await store.all("leads")).map((l) => [l.id, l]));
  const all = (await store.all("drafts")).filter((d) => !req.query.status || d.status === req.query.status).sort(byNewest);
  res.json(all.slice(0, 300).map((d) => ({ ...d, leadName: leads.get(d.leadId)?.name, leadTitle: leads.get(d.leadId)?.title, email: leads.get(d.leadId)?.email })));
}));

app.post("/api/drafts/:id/:action", wrap(async (req, res) => {
  const id = String(req.params.id), action = String(req.params.action);
  const d = await store.get("drafts", id);
  if (!d) { res.status(404).json({ error: "not found" }); return; }
  const edits = { content: req.body?.content ?? d.content, subject: req.body?.subject ?? d.subject, updatedAt: now() };
  if (action === "approve") {
    await recordEdit(d.type, d.content, edits.content);
    await store.patch("drafts", id, { ...edits, status: "approved", approvedBy: "human" });
    await enqueue("send", { draftId: id, humanApproved: true }, { key: `send:${id}:human` });
  } else if (action === "reject") await store.patch("drafts", id, { status: "rejected", updatedAt: now() });
  else if (action === "posted") {
    await store.patch("drafts", id, { status: "sent", approvedBy: "human", updatedAt: now() });
    await store.put("activities", { id: newId(), leadId: d.leadId, channel: "linkedin", action: "sent", result: "manual", detail: d.type, idempotencyKey: `sent:${id}`, at: now() });
  } else { res.status(400).json({ error: "unknown action" }); return; }
  await log("human", action, `${d.type} draft ${action}`, d.leadId);
  res.json({ ok: true });
}));

app.get("/api/analytics", wrap(async (_req, res) => {
  const [leads, acts, usage, runs, signals] = await Promise.all([store.all("leads"), store.all("activities"), store.all("usage"), store.all("job_runs"), store.all("signals")]);
  const days = [...Array(14)].map((_, i) => new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10));
  const per = (pred: (a: (typeof acts)[number]) => boolean) => days.map((d) => acts.filter((a) => a.at.startsWith(d) && pred(a)).length);
  const scored = leads.filter((l) => l.score !== undefined);
  const buckets = [0, 20, 40, 60, 80].map((lo) => ({ range: `${lo}-${lo + 19}`, count: scored.filter((l) => l.score! >= lo && l.score! < lo + 20 + (lo === 80 ? 1 : 0)).length }));
  const bySource = Object.entries(leads.reduce<Record<string, { total: number; qualified: number; replied: number }>>((m, l) => {
    const s = (m[l.source] ??= { total: 0, qualified: 0, replied: 0 });
    s.total++;
    if (!["new", "analyzed", "disqualified"].includes(l.stage)) s.qualified++;
    if (["replied", "meeting", "proposal", "won"].includes(l.stage)) s.replied++;
    return m;
  }, {})).map(([source, v]) => ({ source, ...v }));
  const deals = await store.all("deals");

  // Blueprint KPIs. "Reached" uses stage history, so a lead that met and then went cold still counts as a meeting.
  const reached = (s: Stage) => new Set([...acts.filter((a) => a.action === "stage_change" && a.result === s).map((a) => a.leadId), ...leads.filter((l) => l.stage === s).map((l) => l.id)]);
  const emailed = new Set(acts.filter((a) => a.action === "sent" && a.channel === "email").map((a) => a.leadId));
  const isPositive = (a: (typeof acts)[number]) => a.action === "reply_received" && ["positive", "question"].includes(a.result);
  const positiveLeads = new Set(acts.filter(isPositive).map((a) => a.leadId));
  const qualifiedSet = reached("qualified"), meetingSet = new Set([...reached("meeting"), ...reached("proposal"), ...reached("won")]);
  const proposalSet = new Set([...reached("proposal"), ...reached("won")]), wonSet = reached("won");
  const ratio = (n: number, d: number) => (d ? n / d : null);
  const realRuns = runs.filter((r) => r.status !== "skipped");
  const jobs = await store.all("jobs");

  // Weekly trend (Monday-based, UTC) — the blueprint's "qualified leads vs positive replies" view plus reliability and cost.
  const weekOf = (iso: string) => { const d = new Date(iso.slice(0, 10) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
  const weeks = [...Array(8)].map((_, i) => weekOf(new Date(Date.now() - (7 - i) * 7 * 86_400_000).toISOString()));
  const perWeek = <T,>(xs: T[], at: (x: T) => string | undefined) => weeks.map((w) => xs.filter((x) => { const t = at(x); return !!t && weekOf(t) === w; }).length);
  const learning = await learningState();

  res.json({
    weeks,
    weekly: {
      qualified: perWeek(acts.filter((a) => a.action === "stage_change" && a.result === "qualified"), (a) => a.at),
      sent: perWeek(acts.filter((a) => a.action === "sent" && a.channel === "email"), (a) => a.at),
      positive: perWeek(acts.filter(isPositive), (a) => a.at),
      meetings: perWeek(acts.filter((a) => a.action === "stage_change" && a.result === "meeting"), (a) => a.at),
      errors: perWeek([...runs.filter((r) => r.status === "error").map((r) => r.startedAt), ...jobs.filter((j) => j.status === "dead").map((j) => j.updatedAt)], (t) => t),
      cost: weeks.map((w) => usage.filter((u) => weekOf(u.day) === w).reduce((s, u) => s + u.costUsd, 0)),
    },
    kpis: {
      qualifiedLeads: qualifiedSet.size,
      positiveReplyRate: ratio(positiveLeads.size, emailed.size),
      meetingConversion: ratio(meetingSet.size, qualifiedSet.size),
      proposalConversion: ratio(wonSet.size, proposalSet.size),
      costPerQualifiedLead: ratio(usage.reduce((s, u) => s + u.costUsd, 0), qualifiedSet.size),
      jobSuccessRate: ratio(realRuns.filter((r) => r.status === "ok").length, realRuns.length),
    },
    learning: { weights: await getWeights(), defaults: WEIGHTS, history: learning.history.slice(0, 10), styleExamples: (await styleExamples()).length },
    days,
    newLeads: days.map((d) => leads.filter((l) => l.createdAt.startsWith(d)).length),
    qualified: per((a) => a.action === "stage_change" && a.result === "qualified"),
    sent: per((a) => a.action === "sent"),
    replies: per((a) => a.action === "reply_received"),
    meetings: per((a) => a.action === "stage_change" && a.result === "meeting"),
    cost: days.map((d) => usage.filter((u) => u.day === d).reduce((s, u) => s + u.costUsd, 0)),
    scoreBuckets: buckets, bySource,
    signalTypes: Object.entries(signals.reduce<Record<string, number>>((m, s) => ((m[s.type] = (m[s.type] ?? 0) + 1), m), {})),
    jobSuccessRate: realRuns.length ? realRuns.filter((r) => r.status === "ok").length / realRuns.length : 1,
    pipelineValue: deals.filter((d) => d.stage !== "lost").reduce((s, d) => s + d.value, 0),
    wonValue: deals.filter((d) => d.stage === "won").reduce((s, d) => s + d.value, 0),
    totals: {
      sent: acts.filter((a) => a.action === "sent").length,
      replies: acts.filter((a) => a.action === "reply_received").length,
      qualified: leads.filter((l) => !["new", "analyzed", "disqualified"].includes(l.stage)).length,
      aiCost: usage.reduce((s, u) => s + u.costUsd, 0),
    },
  });
}));

app.get("/api/system", wrap(async (_req, res) => {
  const jobs = await store.all("jobs");
  res.json({
    runs: (await store.all("job_runs")).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 60),
    dead: jobs.filter((j) => j.status === "dead").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    upcoming: jobs.filter((j) => j.status === "queued").sort((a, b) => a.runAt.localeCompare(b.runAt)).slice(0, 40),
    counts: { queued: jobs.filter((j) => j.status === "queued").length, running: jobs.filter((j) => j.status === "running").length, done: jobs.filter((j) => j.status === "done").length, dead: jobs.filter((j) => j.status === "dead").length },
    suppressions: await store.all("suppressions"),
  });
}));

app.post("/api/learning/retrain", wrap(async (_req, res) => {
  await enqueue("calibrate", { force: true }, { key: `calibrate:manual:${Date.now()}`, maxAttempts: 1 });
  await log("human", "policy", "Retraining requested");
  res.json({ ok: true });
}));
app.post("/api/learning/reset", wrap(async (_req, res) => { await resetWeights(); res.json({ ok: true }); }));

/** Data-subject requests: export everything held about a lead, or erase it (the suppression entry is kept so they are never contacted again). */
app.get("/api/leads/:id/export", wrap(async (req, res) => {
  const lead = await store.get("leads", String(req.params.id));
  if (!lead) { res.status(404).json({ error: "not found" }); return; }
  const out: Record<string, unknown> = { exportedAt: now(), lead, company: await store.get("companies", lead.companyId) };
  for (const c of LEAD_DATA) out[c] = await store.find(c, { leadId: lead.id });
  res.set("content-disposition", `attachment; filename="lead-${lead.id}.json"`).json(out);
}));
app.post("/api/leads/:id/erase", wrap(async (req, res) => {
  const lead = await store.get("leads", String(req.params.id));
  if (!lead) { res.status(404).json({ error: "not found" }); return; }
  await eraseLead(lead);
  res.json({ ok: true });
}));

app.post("/api/jobs/:id/retry", wrap(async (req, res) => { await retryDead(String(req.params.id)); res.json({ ok: true }); }));
app.get("/api/policy", wrap(async (_req, res) => { res.json(await getPolicy()); }));
app.post("/api/policy", wrap(async (req, res) => {
  const p = await setPolicy(req.body ?? {});
  await log("human", "policy", `Policy updated: ${Object.keys(req.body ?? {}).join(", ")}`);
  if (req.body?.killSwitch === true) await notify("critical", "Kill switch activated", "All outbound actions are stopped.");
  res.json(p);
}));
app.post("/api/run-now", wrap(async (_req, res) => { await collectAll({ force: true }); res.json({ ok: true }); }));
app.post("/api/notifications/read-all", wrap(async (_req, res) => {
  for (const n of await store.find("notifications", { read: false })) await store.patch("notifications", n.id, { read: true });
  res.json({ ok: true });
}));
app.post("/api/import", wrap(async (req, res) => {
  const text = typeof req.body === "string" ? req.body : String(req.body?.csv ?? "");
  if (!text.includes(",")) { res.status(400).json({ error: "send CSV text" }); return; }
  fs.mkdirSync(config.sources.csvPath, { recursive: true });
  fs.writeFileSync(path.join(config.sources.csvPath, `upload-${Date.now()}.csv`), text);
  await enqueue("collect", { source: "csv" }, { key: `collect:csv:${Date.now()}`, maxAttempts: 1 });
  res.json({ ok: true });
}));

// ---------- Scheduler ----------
startWorkers(4);
const interval = (config.mode === "demo" ? Math.min(config.schedule.collectEveryMin, 1) : config.schedule.collectEveryMin) * 60_000;
const collectTimer = setInterval(() => collectAll().catch(console.error), interval);
const digestTimer = setInterval(() => {
  const d = new Date();
  if (d.getUTCHours() === config.schedule.digestHourUtc) enqueue("digest", {}, { key: `digest:${d.toISOString().slice(0, 10)}` }).catch(console.error);
}, 5 * 60_000);
// Training: re-fit scoring to outcomes daily (every 5 minutes in demo, where a "day" is a minute).
const learnEveryMs = config.mode === "demo" ? 5 * 60_000 : 86_400_000;
const learnTimer = setInterval(() => enqueue("calibrate", {}, { key: `calibrate:${Math.floor(Date.now() / learnEveryMs)}`, maxAttempts: 1 }).catch(console.error), Math.min(learnEveryMs, 60 * 60_000));
setTimeout(() => collectAll().catch(console.error), 2000);

const server = app.listen(config.port, async () => {
  console.log(`\n  Autonomous lead agent running → ${config.appUrl}`);
  console.log(`  mode=${config.mode}  ai=${aiEnabled() ? config.ai.model : "offline heuristics (set ANTHROPIC_API_KEY)"}  email=${emailLive() ? "LIVE" : "dry-run"}  storage=${config.storage.supabaseUrl ? "Supabase" : config.storage.mongoUri ? "MongoDB" : config.storage.jsonPath}\n`);
  await log("system", "start", `Agent started in ${config.mode} mode, collecting every ${interval / 60_000} min`);
});

const shutdown = async () => {
  clearInterval(collectTimer); clearInterval(digestTimer); clearInterval(learnTimer); stopWorkers();
  server.close(); await store.close(); process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
