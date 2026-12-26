import { config } from "./config.js";
import { store, newId, now } from "./store.js";
import { log } from "./events.js";
import { notify } from "./notify.js";
import { register, enqueue, PermanentError } from "./queue.js";
import { sources } from "./sources/index.js";
import { DEMO_REPLIES } from "./sources/demo.js";
import * as agents from "./ai/agents.js";
import { spendToday } from "./ai/claude.js";
import { getPolicy, getWeights, evaluate, score, isSuppressed, suppressionKeys } from "./policy.js";
import { calibrate } from "./learning.js";
import { sendOutreach } from "./channels/email.js";
import { postComment, linkedinCommentsLive } from "./channels/linkedin.js";
import { pushToCrm } from "./channels/crm.js";
import type { RawRecord, Lead, Draft, Stage, DraftType } from "./types.js";

const demo = config.mode === "demo";
/** In demo mode a "day" lasts one minute so follow-ups and replies can be watched in real time. */
export const DAY_MS = demo ? 60_000 : 86_400_000;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim();
const normUrl = (u?: string) => u?.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/+$/, "");

export async function setStage(lead: Lead, stage: Stage, why: string) {
  const from = lead.stage;
  if (from === stage) return;
  await store.patch("leads", lead.id, { stage, updatedAt: now() });
  await store.put("activities", { id: newId(), leadId: lead.id, channel: "system", action: "stage_change", result: stage, detail: `${from} → ${stage}: ${why}`, at: now() });
  await log("crm", "stage", `${lead.name}: ${from} → ${stage} (${why})`, lead.id);
  await pushToCrm("lead.stage_changed", { leadId: lead.id, name: lead.name, email: lead.email, from, to: stage, why });
  lead.stage = stage;
}

// ---------- 1. Collect: every source on a schedule, with circuit breakers ----------
const breaker = new Map<string, { fails: number; openUntil: number }>();

export async function collectAll({ force = false, only }: { force?: boolean; only?: string } = {}) {
  for (const s of sources.filter((s) => s.enabled() && (!only || s.name === only))) {
    if (!force && s.due) {
      const lastOk = (await store.find("job_runs", { source: s.name, status: "ok" })).map((r) => r.startedAt).sort().at(-1);
      if (!s.due(lastOk)) continue;
    }
    await enqueue("collect", { source: s.name }, { key: `collect:${s.name}:${Math.floor(Date.now() / 60_000)}`, maxAttempts: 1 });
  }
}

register("collect", async ({ source }) => {
  const src = sources.find((s) => s.name === source);
  if (!src) throw new PermanentError(`unknown source ${source}`);
  const b = breaker.get(source) ?? { fails: 0, openUntil: 0 };
  const run = { id: newId(), source, startedAt: now(), status: "ok" as "ok" | "error" | "skipped", fetched: 0, created: 0, duplicates: 0 } as import("./types.js").JobRun;
  if (b.openUntil > Date.now()) {
    run.status = "skipped"; run.error = "circuit open"; run.finishedAt = now();
    await store.put("job_runs", run);
    return;
  }
  const t0 = Date.now();
  try {
    const recs = await src.fetch();
    run.fetched = recs.length;
    for (const r of recs) (await ingest(r)) ? run.created++ : run.duplicates++;
    breaker.set(source, { fails: 0, openUntil: 0 });
    await log("collector", "collected", `${source}: ${recs.length} fetched, ${run.created} new, ${run.duplicates} duplicates`);
  } catch (e) {
    run.status = "error"; run.error = (e as Error).message;
    b.fails++;
    if (b.fails >= 3) {
      b.openUntil = Date.now() + 15 * 60_000;
      await notify("critical", `Source "${source}" disabled for 15 min`, `3 consecutive failures. Last error: ${run.error}`);
    }
    breaker.set(source, b);
    await log("collector", "error", `${source} failed: ${run.error}`);
  } finally {
    run.finishedAt = now(); run.durationMs = Date.now() - t0;
    await store.put("job_runs", run);
  }
});

/** Validate, normalise and deduplicate one record. Returns true if it produced something new. */
export async function ingest(r: RawRecord): Promise<boolean> {
  if (!r.person?.name || !r.company?.name || !r.sourceUrl) return false;
  const email = r.person.email?.toLowerCase().trim();
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) r.person.email = undefined;
  const dedupeKey = email || (r.person.linkedinUrl ? "li:" + normUrl(r.person.linkedinUrl) : `${norm(r.person.name)}|${r.company.domain ?? norm(r.company.name)}`);

  const postKey = `${r.source}:${r.sourceId}`;
  if (await store.findOne("posts", { sourceId: postKey })) return false;

  let lead = await store.findOne("leads", { dedupeKey });
  let isNew = false;
  if (!lead) {
    let company = r.company.domain ? await store.findOne("companies", { domain: r.company.domain }) : await store.findOne("companies", { name: r.company.name });
    if (!company) {
      company = { id: newId(), name: r.company.name, domain: r.company.domain, industry: r.company.industry, employees: r.company.employees, sources: [r.source], createdAt: now() };
      await store.put("companies", company);
    }
    lead = {
      id: newId(), companyId: company.id, dedupeKey, name: r.person.name, title: r.person.title, email: r.person.email?.toLowerCase(),
      linkedinUrl: r.person.linkedinUrl, location: r.person.location, source: r.source, sourceUrl: r.sourceUrl, collectedAt: r.collectedAt,
      stage: "new", followUps: 0, createdAt: now(), updatedAt: now(),
    };
    await store.put("leads", lead);
    isNew = true;
    await log("collector", "new_lead", `${lead.name} (${lead.title ?? "?"}) at ${company.name} via ${r.source}`, lead.id);
  }
  if (await isSuppressed(lead)) return isNew;
  if (r.post) {
    const post = { id: newId(), leadId: lead.id, sourceId: postKey, url: r.post.url, text: r.post.text, publishedAt: r.post.publishedAt, linkedinUrn: r.post.linkedinUrn, topics: r.post.topics, budget: r.post.budget, aiChecked: r.post.aiChecked, source: r.source, createdAt: now() };
    await store.put("posts", post);
    // New evidence on a lead we haven't contacted yet: (re)analyse.
    if (["new", "analyzed", "disqualified"].includes(lead.stage)) await enqueue("analyze", { leadId: lead.id, postId: post.id }, { key: `analyze:${post.id}` });
    return true;
  }
  // No post (e.g. a bare CSV row): still analyse new leads on their profile alone, so none sit at "new" forever.
  if (isNew) await enqueue("analyze", { leadId: lead.id }, { key: `analyze:lead:${lead.id}` });
  return isNew;
}

// ---------- 2. Analyse + score ----------
register("analyze", async ({ leadId, postId }) => {
  const lead = await store.get("leads", leadId);
  if (!lead) throw new PermanentError("lead missing");
  const company = (await store.get("companies", lead.companyId))!;
  const post = postId ? await store.get("posts", postId) : undefined;
  const a = await agents.analyse(lead, company, post);

  // Anti-fabrication: keep only evidence that literally appears in the source text.
  const source = norm(post?.text ?? "");
  const verified = a.signals.filter((s) => s.evidence && source.includes(norm(s.evidence)));
  const dropped = a.signals.length - verified.length;
  if (dropped) await log("analyst", "guardrail", `Dropped ${dropped} signal(s) whose evidence was not in the source`, lead.id);
  if (!verified.length) { a.buyingIntent = Math.min(a.buyingIntent, 0.2); a.dataConfidence = Math.min(a.dataConfidence, 0.3); }

  for (const s of verified) await store.put("signals", { id: newId(), leadId, type: s.type, evidence: s.evidence, sourceUrl: post?.url ?? lead.sourceUrl, confidence: s.confidence, detectedAt: now() });

  const breakdown = { serviceFit: a.serviceFit, buyingIntent: a.buyingIntent, decisionMaker: a.decisionMaker, timing: a.timing, dataConfidence: a.dataConfidence };
  const weights = await getWeights();
  const { total, reasons } = score(breakdown, weights);
  const p = await getPolicy();
  const qualified = !a.disqualifyReason && total >= p.qualifyMinScore && verified.length > 0;
  await store.patch("leads", leadId, {
    score: total, breakdown, weights, reasons: a.disqualifyReason ? [`DISQUALIFIED: ${a.disqualifyReason}`, ...reasons] : reasons,
    summary: a.summary, uncertainty: a.uncertainty, matchedService: a.matchedService,
    nextAction: qualified ? (config.findOnly ? "Contact them yourself (find-only mode)" : "Draft and send first-touch outreach") : "None — below threshold", updatedAt: now(),
  });
  Object.assign(lead, { score: total, summary: a.summary, matchedService: a.matchedService });
  await log("analyst", "scored", `${lead.name}: ${total}/100, ${verified.length} signal(s)${a.disqualifyReason ? `, disqualified (${a.disqualifyReason})` : ""}`, leadId);
  await setStage(lead, qualified ? "qualified" : a.disqualifyReason || total < p.qualifyMinScore ? "disqualified" : "analyzed", qualified ? `score ${total}` : a.disqualifyReason ?? `score ${total} < ${p.qualifyMinScore}`);
  if (qualified && !config.findOnly) await enqueue("outreach", { leadId }, { key: `outreach:${leadId}` });
});

// ---------- 3. Write + self-review ----------
async function saveDraft(leadId: string, type: DraftType, content: string, extra: Partial<Draft> = {}) {
  const d: Draft = { id: newId(), leadId, type, content, status: "pending_policy", createdAt: now(), updatedAt: now(), ...extra };
  return store.put("drafts", d);
}

register("outreach", async ({ leadId }) => {
  const lead = (await store.get("leads", leadId))!;
  if (lead.stage !== "qualified") return;
  const evidence = (await store.find("signals", { leadId })).map((s) => s.evidence);
  const a = { summary: lead.summary ?? "", matchedService: lead.matchedService ?? config.company.services[0] } as agents.Analysis;
  const o = await agents.writeOutreach(lead, a, evidence);

  const c = await agents.critique("email", `Subject: ${o.emailSubject}\n\n${o.emailBody}`, evidence);
  const email = await saveDraft(leadId, "email", o.emailBody, { subject: o.emailSubject, critic: c });
  await log("writer", "drafted", `Email for ${lead.name} — critic: ${c.approve ? "approved" : "rejected"} (${c.risk} risk)`, leadId);
  await enqueue("send", { draftId: email.id }, { key: `send:${email.id}` });

  // LinkedIn engagement: their post's comment + a connection note.
  const post = (await store.find("posts", { leadId })).sort((x, y) => y.createdAt.localeCompare(x.createdAt))[0];
  if (post?.url.includes("linkedin.com")) {
    const cc = await agents.critique("linkedin comment", o.linkedinComment, evidence);
    const comment = await saveDraft(leadId, "linkedin_comment", o.linkedinComment, { critic: cc, channelRef: post.linkedinUrn ?? post.url });
    await enqueue("send", { draftId: comment.id }, { key: `send:${comment.id}` });
  }
  if (lead.linkedinUrl) {
    await saveDraft(leadId, "connection_note", o.connectionNote, {
      status: "needs_review", policyReasons: ["LinkedIn has no public API for connection requests — copy and send manually if you want"],
    });
  }
});

// ---------- 4. Guardrails → act ----------
register("send", async ({ draftId, humanApproved }) => {
  const draft = await store.get("drafts", draftId);
  if (!draft || ["sent", "rejected", "skipped"].includes(draft.status)) return;
  const lead = (await store.get("leads", draft.leadId))!;
  const p = await getPolicy();

  // Idempotency: never send the same draft twice, even if the job is retried.
  if (await store.findOne("activities", { idempotencyKey: `sent:${draftId}` })) return;

  // LinkedIn comments without approved API access are handed to the human (never automated via scraping/bots).
  if (draft.type === "linkedin_comment" && !linkedinCommentsLive()) {
    await store.patch("drafts", draftId, { status: "needs_review", policyReasons: ["LinkedIn API commenting not enabled — ready to post manually"], updatedAt: now() });
    return;
  }

  const d = await evaluate(draft, lead, { humanApproved, demo });
  await store.patch("drafts", draftId, { policyReasons: d.reasons, updatedAt: now() });
  if (d.action === "defer") {
    await log("policy", "deferred", `${draft.type} to ${lead.name} deferred: ${d.reasons.join("; ")}`, lead.id);
    await enqueue("send", { draftId, humanApproved }, { key: `send:${draftId}:${d.until.getTime()}`, delayMs: d.until.getTime() - Date.now() });
    return;
  }
  if (d.action === "hold") { await log("policy", "held", `${draft.type} to ${lead.name}: ${d.reasons.join("; ")}`, lead.id); await store.patch("drafts", draftId, { status: "needs_review" }); return; }
  if (d.action === "skip") { await store.patch("drafts", draftId, { status: "skipped" }); await log("policy", "skipped", `${lead.name}: ${d.reasons.join("; ")}`, lead.id); return; }
  if (d.action === "escalate") {
    if (p.onEscalation === "skip") {
      await store.patch("drafts", draftId, { status: "skipped" });
      await log("policy", "skipped", `${lead.name}: ${d.reasons.join("; ")} (escalations set to skip)`, lead.id);
    } else {
      await store.patch("drafts", draftId, { status: "needs_review" });
      await log("policy", "escalated", `${lead.name}: ${d.reasons.join("; ")}`, lead.id);
      await notify("important", `Review needed: ${draft.type} to ${lead.name}`, d.reasons.join("\n"), lead.id);
    }
    return;
  }

  // Send.
  let ref: string;
  if (draft.type === "linkedin_comment") {
    ref = await postComment(draft.channelRef!, config.channels.linkedinAuthorUrn, draft.content);
  } else {
    const r = await sendOutreach({ leadId: lead.id, to: lead.email!, subject: draft.subject ?? "Quick question", body: draft.content, inReplyTo: draft.inReplyTo });
    ref = r.messageId;
  }
  await store.put("activities", {
    id: newId(), leadId: lead.id, channel: draft.type === "linkedin_comment" ? "linkedin" : "email", action: "sent",
    result: demo ? "dry_run" : "delivered", detail: draft.type === "linkedin_comment" ? draft.channelRef : lead.email, idempotencyKey: `sent:${draftId}`, at: now(),
  });
  await store.patch("drafts", draftId, { status: "sent", approvedBy: humanApproved ? "human" : "agent", channelRef: ref, updatedAt: now() });
  await log("outreach", "sent", `${draft.type} → ${lead.name}${demo ? " (demo dry-run, nothing left this machine)" : ""}`, lead.id);

  if (draft.type === "email" || draft.type === "follow_up") {
    if (lead.stage === "qualified") await setStage(lead, "contacted", "first email sent");
    // Next follow-up number: 1 after the first email, then one past the follow-up just sent.
    const n = draft.type === "email" ? 1 : lead.followUps + 1;
    const days = config.schedule.followUpDays[n - 1];
    if (days !== undefined && n <= p.maxFollowUps) {
      const at = new Date(Date.now() + days * DAY_MS);
      await store.patch("leads", lead.id, { nextAction: `Follow-up #${n}`, nextActionAt: at.toISOString() });
      await enqueue("followup", { leadId: lead.id, n }, { key: `followup:${lead.id}:${n}`, delayMs: days * DAY_MS });
    } else {
      await store.patch("leads", lead.id, { nextAction: "Sequence finished — waiting for reply", nextActionAt: undefined });
    }
    if (demo && config.simulateReplies && Math.random() < 0.55) {
      // Simulated prospects behave like real ones: clearer intent → more likely to reply positively.
      // This gives the learning loop a real pattern to discover in demo mode.
      const b = lead.breakdown;
      const pPositive = b ? 0.1 + 0.5 * b.buyingIntent * b.timing + 0.3 * b.decisionMaker * b.serviceFit : 0.4;
      const pool = Math.random() < pPositive ? DEMO_REPLIES.positive : DEMO_REPLIES.negative;
      await enqueue("reply", { leadId: lead.id, text: pool[Math.floor(Math.random() * pool.length)], simulated: true }, { delayMs: 15_000 + Math.random() * 40_000 });
    }
  }
});

// ---------- 5. Follow-ups ----------
register("followup", async ({ leadId, n }) => {
  const lead = (await store.get("leads", leadId))!;
  if (lead.stage !== "contacted") return; // replied, opted out, booked… sequence stops
  const prev = (await store.find("drafts", { leadId })).filter((d) => d.status === "sent").sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const f = await agents.writeFollowUp(lead, n, prev?.content ?? "");
  const evidence = (await store.find("signals", { leadId })).map((s) => s.evidence);
  const c = await agents.critique("follow-up email", f.body, evidence);
  const d = await saveDraft(leadId, "follow_up", f.body, { subject: f.subject, critic: c, inReplyTo: prev?.channelRef });
  await store.patch("leads", leadId, { followUps: n });
  await log("writer", "drafted", `Follow-up #${n} for ${lead.name}`, leadId);
  await enqueue("send", { draftId: d.id }, { key: `send:${d.id}` });
});

// ---------- 6. Replies: classify and act ----------
register("reply", async ({ leadId, text, messageId, simulated }) => {
  const lead = (await store.get("leads", leadId))!;
  const act = await store.put("activities", { id: newId(), leadId, channel: "email", action: "reply_received", result: "received", detail: String(text).slice(0, 500), at: now() });
  const r = await agents.classifyReply(lead, text);
  // The intent is the outcome label the learning loop trains on.
  await store.patch("activities", act.id, { result: r.intent });
  await log("replies", "classified", `${lead.name} replied: ${r.intent}${simulated ? " (simulated)" : ""} — "${String(text).slice(0, 60)}"`, leadId);
  const p = await getPolicy();

  switch (r.intent) {
    case "positive":
    case "question": {
      await setStage(lead, "replied", r.intent);
      await notify("important", `${r.intent === "positive" ? "Positive reply" : "Question"} from ${lead.name}`, `"${String(text).slice(0, 300)}"\n\n${p.autoReplyToPositive ? "The agent is replying with your meeting link." : "Waiting for your reply."}`, leadId);
      if (p.autoReplyToPositive && r.suggestedReply) {
        const evidence = [String(text)];
        const c = await agents.critique("reply", r.suggestedReply, evidence);
        const d = await saveDraft(leadId, "reply", r.suggestedReply, { subject: "Re: our conversation", critic: c, inReplyTo: messageId });
        await enqueue("send", { draftId: d.id }, { key: `send:${d.id}` });
      }
      if (simulated && r.wantsMeeting && Math.random() < 0.7) await enqueue("meeting_booked", { email: lead.email, simulated: true }, { delayMs: 20_000 + Math.random() * 30_000 });
      break;
    }
    case "unsubscribe":
      await suppress(lead, "Asked to unsubscribe");
      break;
    case "negative":
    case "wrong_person":
      await setStage(lead, "lost", r.intent);
      await store.patch("leads", leadId, { nextAction: "None", nextActionAt: undefined });
      break;
    case "out_of_office": {
      const back = r.returnDate ? Date.parse(r.returnDate) : NaN;
      const delay = Number.isFinite(back) ? Math.max(back - Date.now(), 0) + DAY_MS : 5 * DAY_MS;
      await enqueue("followup", { leadId, n: lead.followUps + 1 }, { key: `followup:${leadId}:ooo:${Date.now()}`, delayMs: delay });
      break;
    }
    case "not_now":
      await setStage(lead, "lost", "not now — re-engage later");
      await store.patch("leads", leadId, { nextAction: "Re-engage in 90 days", nextActionAt: new Date(Date.now() + 90 * DAY_MS).toISOString() });
      break;
    default:
      await setStage(lead, "replied", "unclear reply");
      await notify("important", `Unclear reply from ${lead.name}`, `"${String(text).slice(0, 300)}"`, leadId);
  }
});

export async function suppress(lead: Lead, reason: string) {
  for (const key of suppressionKeys(lead).filter((k) => !k.startsWith("domain:"))) {
    if (!(await store.findOne("suppressions", { key }))) await store.put("suppressions", { id: newId(), key, reason, at: now() });
  }
  for (const d of await store.find("drafts", { leadId: lead.id })) if (!["sent", "rejected", "skipped"].includes(d.status)) await store.patch("drafts", d.id, { status: "skipped" });
  await setStage(lead, "opted_out", reason);
  await store.patch("leads", lead.id, { nextAction: "Never contact again", nextActionAt: undefined });
}

/** Every collection that holds a lead's personal data, keyed by leadId. */
export const LEAD_DATA = ["posts", "signals", "drafts", "activities", "events", "deals", "notifications"] as const;

/** Right-to-erasure: delete everything about the lead but keep its suppression keys so it is never contacted again. */
export async function eraseLead(lead: Lead) {
  await suppress(lead, "Erasure request");
  for (const c of LEAD_DATA) for (const d of await store.find(c, { leadId: lead.id })) await store.remove(c, d.id);
  for (const j of (await store.all("jobs")).filter((j) => j.payload.leadId === lead.id && j.status === "queued")) await store.remove("jobs", j.id);
  await store.remove("leads", lead.id);
  await log("compliance", "erased", "A lead's personal data was erased on request (suppression kept)");
}

// ---------- 7. Meetings → deals ----------
register("meeting_booked", async ({ email, startTime, simulated }) => {
  const lead = email ? await store.findOne("leads", { email: String(email).toLowerCase() }) : undefined;
  if (!lead) { await notify("important", "Meeting booked by unknown contact", `${email} booked ${startTime ?? "a meeting"}.`); return; }
  await setStage(lead, "meeting", "meeting booked");
  if (!(await store.findOne("deals", { leadId: lead.id }))) {
    await store.put("deals", { id: newId(), leadId: lead.id, stage: "meeting", value: 0, createdAt: now(), updatedAt: now() });
  }
  await store.patch("leads", lead.id, { nextAction: `Meeting ${startTime ? "on " + startTime : "booked"} — prepare`, nextActionAt: startTime });
  await notify("important", `📅 Meeting booked with ${lead.name}${simulated ? " (simulated)" : ""}`, `${lead.title ?? ""} — ${lead.summary ?? ""}`, lead.id);
});

// ---------- 8. Daily digest ----------
export async function dailyStats(sinceIso = new Date(Date.now() - 86_400_000).toISOString()) {
  const after = <T extends { at?: string; createdAt?: string }>(xs: T[]) => xs.filter((x) => (x.at ?? x.createdAt ?? "") >= sinceIso);
  const acts = after(await store.all("activities"));
  const leads = await store.all("leads");
  const replyEvents = acts.filter((a) => a.action === "reply_received");
  return {
    newLeads: after(leads).length,
    qualified: acts.filter((a) => a.action === "stage_change" && a.result === "qualified").length,
    sent: acts.filter((a) => a.action === "sent").length,
    replies: replyEvents.length,
    positive: acts.filter((a) => a.action === "stage_change" && a.result === "replied").length,
    meetings: acts.filter((a) => a.action === "stage_change" && a.result === "meeting").length,
    escalations: (await store.find("drafts", { status: "needs_review" })).length,
    aiSpend: await spendToday(),
  };
}

// ---------- 9. Learn: re-fit scoring weights to real outcomes ----------
register("calibrate", async ({ force }) => {
  // A silent lead only counts as "no response" once its last message has had 3 days to land.
  await calibrate(3 * DAY_MS, { force: !!force });
});

register("digest", async () => {
  const stats = await dailyStats();
  const text = await agents.writeDigest(stats);
  await notify("important", "Daily lead agent report", text);
});
