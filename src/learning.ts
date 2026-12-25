// The agent's training loop. The blueprint's 30/30/20/10/10 weights are a starting hypothesis;
// this re-fits them against what actually happened to the leads the agent contacted, and adopts
// the new weights only when they rank past outcomes at least as well as the current ones.
import { store, now } from "./store.js";
import { log } from "./events.js";
import { notify } from "./notify.js";
import { getPolicy, getWeights, WEIGHTS, DIMENSIONS } from "./policy.js";
import type { Activity, Lead, ScoreBreakdown } from "./types.js";

const POSITIVE_REPLIES = ["positive", "question"];
/** Guardrails on self-tuning: no dimension may vanish or dominate, and weights move gradually. */
const MIN_W = 5, MAX_W = 50, MAX_STEP = 5;

export interface Calibration {
  at: string; samples: number; positives: number; aucBefore: number; aucAfter: number;
  from: ScoreBreakdown; to: ScoreBreakdown; adopted: boolean; reason: string;
}
export interface LearningState { current?: ScoreBreakdown; history: Calibration[] }

export async function learningState(): Promise<LearningState> {
  const s = await store.get("settings", "weights");
  return { history: [], ...((s?.value as LearningState | undefined) ?? {}) };
}

/**
 * 1 = the lead engaged (positive reply, meeting, proposal, won); 0 = it was contacted and went
 * nowhere (negative, opted out, or the sequence finished without a reply). Undefined = no outcome yet.
 */
export function outcome(lead: Lead, acts: Activity[], settleMs: number): 0 | 1 | undefined {
  const sent = acts.filter((a) => a.action === "sent" && a.channel === "email");
  if (!sent.length || !lead.breakdown) return undefined;
  if (["meeting", "proposal", "won"].includes(lead.stage)) return 1;
  if (acts.some((a) => a.action === "reply_received" && POSITIVE_REPLIES.includes(a.result))) return 1;
  if (["lost", "opted_out"].includes(lead.stage)) return 0;
  const lastSent = sent.map((a) => a.at).sort().at(-1)!;
  const silent = !acts.some((a) => a.action === "reply_received");
  if (lead.stage === "contacted" && silent && lead.nextAction?.startsWith("Sequence finished") && Date.now() - Date.parse(lastSent) > settleMs) return 0;
  return undefined;
}

/** Probability that a random engaged lead outscores a random dead one. 0.5 = the score is noise. */
export function auc(scores: number[], ys: number[]) {
  let wins = 0, pairs = 0;
  for (let i = 0; i < ys.length; i++) for (let j = 0; j < ys.length; j++) {
    if (ys[i] !== 1 || ys[j] !== 0) continue;
    pairs++;
    wins += scores[i] > scores[j] ? 1 : scores[i] === scores[j] ? 0.5 : 0;
  }
  return pairs ? wins / pairs : 0.5;
}

/** L2-regularised logistic regression on standardised features. Returns one coefficient per dimension. */
export function fitLogistic(X: number[][], y: number[], iters = 2000, lr = 0.1, l2 = 0.1) {
  const d = X[0].length, n = X.length;
  const mean = [...Array(d)].map((_, k) => X.reduce((s, r) => s + r[k], 0) / n);
  const sd = [...Array(d)].map((_, k) => Math.sqrt(X.reduce((s, r) => s + (r[k] - mean[k]) ** 2, 0) / n) || 1);
  const Z = X.map((r) => r.map((v, k) => (v - mean[k]) / sd[k]));
  const beta = new Array(d).fill(0);
  let b0 = 0;
  for (let it = 0; it < iters; it++) {
    const g = new Array(d).fill(0);
    let g0 = 0;
    for (let i = 0; i < n; i++) {
      const p = 1 / (1 + Math.exp(-(b0 + Z[i].reduce((s, v, k) => s + v * beta[k], 0))));
      const e = p - y[i];
      g0 += e;
      for (let k = 0; k < d; k++) g[k] += e * Z[i][k];
    }
    b0 -= (lr * g0) / n;
    for (let k = 0; k < d; k++) beta[k] -= lr * (g[k] / n + l2 * beta[k]);
  }
  return beta;
}

/** Turn coefficients into bounded, gradual weight changes that still sum to 100. */
export function proposeWeights(cur: ScoreBreakdown, beta: number[], samples: number): ScoreBreakdown {
  const pos = beta.map((b) => Math.max(b, 0));
  const sum = pos.reduce((s, v) => s + v, 0);
  if (!sum) return { ...cur };
  // Trust the data more as evidence accumulates, but never more than half per calibration.
  const trust = Math.min(0.5, samples / 200);
  const delta = DIMENSIONS.map((k, i) => {
    const d = trust * ((100 * pos[i]) / sum - cur[k]);
    return Math.min(MAX_STEP, MAX_W - cur[k], Math.max(-MAX_STEP, MIN_W - cur[k], d));
  });
  // Balance gains against losses so the total stays 100 without any dimension exceeding its step or bounds.
  const gain = delta.filter((d) => d > 0).reduce((s, d) => s + d, 0), loss = -delta.filter((d) => d < 0).reduce((s, d) => s + d, 0);
  const m = Math.min(gain, loss);
  const ints = DIMENSIONS.map((k, i) => Math.round(cur[k] + (delta[i] > 0 ? (delta[i] * m) / gain : delta[i] < 0 ? (delta[i] * m) / loss : 0)));
  ints[ints.indexOf(Math.max(...ints))] += 100 - ints.reduce((s, v) => s + v, 0);
  return Object.fromEntries(DIMENSIONS.map((k, i) => [k, ints[i]])) as unknown as ScoreBreakdown;
}

const weighted = (b: ScoreBreakdown, w: ScoreBreakdown) => DIMENSIONS.reduce((s, k) => s + w[k] * b[k], 0);

/** One training pass over every lead with a known outcome. Safe to run as often as you like. */
export async function calibrate(settleMs: number, opts: { force?: boolean } = {}): Promise<Calibration | undefined> {
  const p = await getPolicy();
  if (!p.autoLearn && !opts.force) return undefined;
  const [leads, acts] = await Promise.all([store.all("leads"), store.all("activities")]);
  const byLead = new Map<string, Activity[]>();
  for (const a of acts) if (a.leadId) (byLead.get(a.leadId) ?? byLead.set(a.leadId, []).get(a.leadId)!).push(a);

  const sample = leads.flatMap((l) => {
    const y = outcome(l, byLead.get(l.id) ?? [], settleMs);
    return y === undefined ? [] : [{ b: l.breakdown!, y }];
  });
  const positives = sample.filter((s) => s.y === 1).length;
  const from = await getWeights();
  const state = await learningState();
  const record = async (c: Calibration) => {
    await store.put("settings", { id: "weights", value: { current: c.adopted ? c.to : state.current, history: [c, ...state.history].slice(0, 30) } });
    return c;
  };
  const base = { at: now(), samples: sample.length, positives, from, to: from, aucBefore: 0.5, aucAfter: 0.5, adopted: false };

  if (sample.length < p.learnMinSamples || positives < 3 || sample.length - positives < 3) {
    return record({ ...base, reason: `Waiting for data: ${sample.length}/${p.learnMinSamples} outcomes (${positives} engaged, ${sample.length - positives} not)` });
  }

  const ys = sample.map((s) => s.y);
  const beta = fitLogistic(sample.map((s) => DIMENSIONS.map((k) => s.b[k])), ys);
  const to = proposeWeights(from, beta, sample.length);
  const aucBefore = auc(sample.map((s) => weighted(s.b, from)), ys);
  const aucAfter = auc(sample.map((s) => weighted(s.b, to)), ys);
  const changed = DIMENSIONS.some((k) => to[k] !== from[k]);
  const adopted = changed && aucAfter >= aucBefore;
  const reason = !changed ? "Current weights already fit the outcomes"
    : adopted ? `Ranking quality ${aucBefore.toFixed(2)} → ${aucAfter.toFixed(2)} on ${sample.length} outcomes`
    : `Rejected: new weights rank past outcomes worse (${aucAfter.toFixed(2)} < ${aucBefore.toFixed(2)})`;
  const c = await record({ ...base, to, aucBefore, aucAfter, adopted, reason });

  const diff = DIMENSIONS.filter((k) => to[k] !== from[k]).map((k) => `${k} ${from[k]}→${to[k]}`).join(", ");
  await log("learner", adopted ? "retrained" : "evaluated", adopted ? `Scoring weights updated: ${diff}. ${reason}` : reason);
  if (adopted) await notify("info", "Agent retrained its lead scoring", `${diff}\n${reason}`);
  return c;
}

/** Reset to the blueprint's default weights (history is kept for audit). */
export async function resetWeights() {
  const state = await learningState();
  const from = await getWeights();
  const c: Calibration = { at: now(), samples: 0, positives: 0, aucBefore: 0.5, aucAfter: 0.5, from, to: WEIGHTS, adopted: true, reason: "Reset to defaults by human" };
  await store.put("settings", { id: "weights", value: { current: WEIGHTS, history: [c, ...state.history].slice(0, 30) } });
  await log("human", "policy", "Scoring weights reset to defaults");
}

// ---------- Learning from the human: edited drafts become style examples for the writer ----------
export interface StyleExample { type: string; before: string; after: string; at: string }

export async function styleExamples(): Promise<StyleExample[]> {
  return ((await store.get("settings", "style_examples"))?.value as StyleExample[] | undefined) ?? [];
}

export async function recordEdit(type: string, before: string, after: string) {
  if (before.trim() === after.trim()) return;
  const xs = [{ type, before, after, at: now() }, ...(await styleExamples())].slice(0, 5);
  await store.put("settings", { id: "style_examples", value: xs });
  await log("learner", "style", `Learned from your edit to a ${type.replace("_", " ")} — future drafts will follow it`);
}
