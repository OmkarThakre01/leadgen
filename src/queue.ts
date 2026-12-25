import { store, newId, now } from "./store.js";
import { log } from "./events.js";
import { notify } from "./notify.js";
import type { Job } from "./types.js";

type Handler = (payload: any, job: Job) => Promise<void>;
const handlers = new Map<string, Handler>();

/** Errors that should not be retried (bad input, policy decisions). */
export class PermanentError extends Error {}
/** Errors that carry a provider-specified wait (Retry-After). */
export class RetryAfterError extends Error { constructor(msg: string, public ms: number) { super(msg); } }

export function register(type: string, h: Handler) { handlers.set(type, h); }

/** Idempotent enqueue: the same key never produces two jobs, so retries and re-imports can't double-act. */
export async function enqueue(type: string, payload: Record<string, unknown>, opts: { key?: string; delayMs?: number; maxAttempts?: number } = {}) {
  const idempotencyKey = opts.key ?? `${type}:${newId()}`;
  const existing = await store.findOne("jobs", { idempotencyKey });
  if (existing) return existing;
  const job: Job = {
    id: newId(), type, payload, idempotencyKey, status: "queued",
    runAt: new Date(Date.now() + (opts.delayMs ?? 0)).toISOString(),
    attempts: 0, maxAttempts: opts.maxAttempts ?? 5, createdAt: now(), updatedAt: now(),
  };
  try { return await store.put("jobs", job); } catch { return (await store.findOne("jobs", { idempotencyKey }))!; }
}

const backoff = (attempt: number) => Math.min(30 * 60_000, 2 ** attempt * 5_000) * (0.5 + Math.random());

let running = 0;
let timer: NodeJS.Timeout | undefined;
export const queueStats = { processed: 0, failed: 0, dead: 0 };

async function runOne(job: Job) {
  const h = handlers.get(job.type);
  const attempts = job.attempts + 1;
  try {
    if (!h) throw new PermanentError(`no handler for ${job.type}`);
    await h(job.payload, job);
    await store.patch("jobs", job.id, { status: "done", attempts, updatedAt: now() });
    queueStats.processed++;
  } catch (e) {
    const err = e as Error;
    queueStats.failed++;
    const permanent = err instanceof PermanentError || attempts >= job.maxAttempts;
    if (permanent) {
      queueStats.dead++;
      await store.patch("jobs", job.id, { status: "dead", attempts, lastError: err.message, updatedAt: now() });
      await log("queue", "dead_letter", `${job.type} failed permanently: ${err.message}`, job.payload.leadId as string);
      await notify("important", `Job moved to dead-letter queue: ${job.type}`, err.message, job.payload.leadId as string);
    } else {
      const wait = err instanceof RetryAfterError ? err.ms : backoff(attempts);
      await store.patch("jobs", job.id, {
        status: "queued", attempts, lastError: err.message, runAt: new Date(Date.now() + wait).toISOString(), updatedAt: now(),
      });
      await log("queue", "retry", `${job.type} attempt ${attempts} failed (${err.message}); retrying in ${Math.round(wait / 1000)}s`);
    }
  }
}

export function startWorkers(concurrency = 4) {
  // Recover jobs left "running" by a crash.
  store.find("jobs", { status: "running" }).then((js) => js.forEach((j) => store.patch("jobs", j.id, { status: "queued" })));
  const tick = async () => {
    while (running < concurrency) {
      const job = await store.claimJob();
      if (!job) break;
      running++;
      runOne(job).finally(() => running--);
    }
  };
  timer = setInterval(() => tick().catch((e) => console.error("queue tick", e)), 1000);
}
export function stopWorkers() { clearInterval(timer); }

export async function retryDead(id: string) {
  return store.patch("jobs", id, { status: "queued", attempts: 0, runAt: now(), updatedAt: now() });
}
