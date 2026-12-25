import { defaultPolicy, type Policy } from "./config.js";
import { store, now } from "./store.js";
import type { Draft, Lead, ScoreBreakdown } from "./types.js";

export async function getPolicy(): Promise<Policy> {
  const s = await store.get("settings", "policy");
  return { ...defaultPolicy, ...((s?.value as Partial<Policy>) ?? {}) };
}
export async function setPolicy(p: Partial<Policy>) {
  const next = { ...(await getPolicy()), ...p };
  await store.put("settings", { id: "policy", value: next });
  return next;
}

// ---------- Scoring: transparent, weighted, explainable ----------
/** The blueprint's starting hypothesis. The learning loop (learning.ts) tunes from here. */
export const WEIGHTS: ScoreBreakdown = { serviceFit: 30, buyingIntent: 30, decisionMaker: 20, timing: 10, dataConfidence: 10 };
export const DIMENSIONS = Object.keys(WEIGHTS) as (keyof ScoreBreakdown)[];

/** Weights currently in force: learned ones if the agent has calibrated, otherwise the defaults. */
export async function getWeights(): Promise<ScoreBreakdown> {
  const s = await store.get("settings", "weights");
  return (s?.value as { current?: ScoreBreakdown } | undefined)?.current ?? WEIGHTS;
}

export function score(b: ScoreBreakdown, w: ScoreBreakdown = WEIGHTS) {
  const total = Math.round(DIMENSIONS.reduce((s, k) => s + w[k] * Math.max(0, Math.min(1, b[k])), 0));
  const reasons = DIMENSIONS.map((k) => {
    const v = b[k];
    const label = v >= 0.7 ? "HIGH" : v >= 0.4 ? "MED" : "LOW";
    return `${k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()).toUpperCase()}_${label} (+${Math.round(w[k] * v)})`;
  });
  return { total, reasons };
}

// ---------- Suppression ----------
export const suppressionKeys = (lead: Pick<Lead, "email" | "linkedinUrl">) =>
  [lead.email?.toLowerCase(), lead.linkedinUrl?.toLowerCase(), lead.email ? "domain:" + lead.email.split("@")[1]?.toLowerCase() : undefined].filter(Boolean) as string[];

export async function isSuppressed(lead: Lead) {
  for (const key of suppressionKeys(lead)) if (await store.findOne("suppressions", { key })) return true;
  return false;
}

// ---------- Send-time guardrails ----------
export type Decision =
  | { action: "send"; reasons: string[] }
  | { action: "escalate"; reasons: string[] }
  | { action: "defer"; until: Date; reasons: string[] }
  | { action: "hold"; reasons: string[] }
  | { action: "skip"; reasons: string[] };

export function nextWindow(p: Policy, from = new Date()): Date | undefined {
  const inWindow = (d: Date) => p.sendDays.includes(d.getDay()) && d.getHours() >= p.sendWindowStartHour && d.getHours() < p.sendWindowEndHour;
  if (inWindow(from)) return undefined;
  const d = new Date(from);
  for (let i = 0; i < 8 * 24; i++) {
    d.setMinutes(0, 0, 0); d.setHours(d.getHours() + 1);
    if (inWindow(d)) return new Date(d.getTime() + Math.random() * 20 * 60_000); // spread sends out
  }
  return undefined;
}

/** Decide whether the agent may send this on its own, right now. Order matters: hard stops first. */
export async function evaluate(draft: Draft, lead: Lead, opts: { humanApproved?: boolean; demo?: boolean } = {}): Promise<Decision> {
  const p = await getPolicy();
  if (p.killSwitch) return { action: "hold", reasons: ["Kill switch is on"] };
  if (p.autonomy === "paused") return { action: "hold", reasons: ["Autonomy paused"] };
  if (lead.stage === "opted_out" || (await isSuppressed(lead))) return { action: "skip", reasons: ["Recipient opted out / suppressed"] };
  if (draft.type !== "linkedin_comment" && !lead.email) return { action: "skip", reasons: ["No verified email address"] };
  if (["won", "lost", "meeting"].includes(lead.stage) && draft.type === "follow_up") return { action: "skip", reasons: [`Lead already ${lead.stage}`] };

  if (!opts.humanApproved) {
    const reasons: string[] = [];
    if (p.autonomy === "assisted") reasons.push("Assisted mode: human approval required");
    if (draft.type === "email" && (lead.score ?? 0) < p.autoSendMinScore) reasons.push(`Score ${lead.score} below auto-send threshold ${p.autoSendMinScore}`);
    if (draft.critic && !draft.critic.approve) reasons.push(`Critic rejected: ${draft.critic.issues.join("; ") || "unspecified"}`);
    if (draft.critic && draft.critic.risk !== "low") reasons.push(`Critic risk ${draft.critic.risk}`);
    if (reasons.length) return { action: "escalate", reasons };
  }

  const day = now().slice(0, 10);
  const sentToday = (await store.all("activities")).filter((a) => a.action === "sent" && a.at.startsWith(day));
  if (sentToday.length >= p.dailySendCap) {
    const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(p.sendWindowStartHour, 0, 0, 0);
    return { action: "defer", until: t, reasons: [`Daily cap ${p.dailySendCap} reached`] };
  }
  const domain = lead.email?.split("@")[1];
  if (domain && sentToday.filter((a) => a.detail?.endsWith("@" + domain)).length >= p.perDomainDailyCap) {
    return { action: "defer", until: new Date(Date.now() + 86_400_000), reasons: [`Per-domain cap reached for ${domain}`] };
  }
  if (!opts.demo) {
    const w = nextWindow(p);
    if (w) return { action: "defer", until: w, reasons: ["Outside sending window"] };
  }
  return { action: "send", reasons: [opts.humanApproved ? "Approved by human" : "Passed all guardrails"] };
}
