import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { z } from "zod";
import { config } from "../config.js";
import { store, newId, now } from "../store.js";
import { PermanentError, RetryAfterError } from "../queue.js";
import { notify } from "../notify.js";

const client = config.ai.apiKey ? new Anthropic({ apiKey: config.ai.apiKey, maxRetries: 3 }) : undefined;
export const aiEnabled = () => !!client;

// Claude Opus 5.5 list prices per million tokens.
const PRICE = { input: 4, output: 20 };

export async function spendToday() {
  const day = now().slice(0, 10);
  return (await store.find("usage", { day })).reduce((s, u) => s + u.costUsd, 0);
}

let budgetAlerted = "";

/** One structured Claude call: returns schema-validated output or throws. */
export async function structured<S extends z.ZodType>(
  agent: string, system: string, user: string, schema: S, effort: "low" | "medium" | "high" = "medium",
): Promise<z.infer<S>> {
  if (!client) throw new PermanentError("ANTHROPIC_API_KEY not set");
  const day = now().slice(0, 10);
  if ((await spendToday()) >= config.ai.dailyBudgetUsd) {
    if (budgetAlerted !== day) {
      budgetAlerted = day;
      await notify("critical", "AI daily budget reached", `Spend hit $${config.ai.dailyBudgetUsd}. AI work pauses until tomorrow (UTC).`);
    }
    const midnight = new Date(day + "T00:00:00Z").getTime() + 86_400_000;
    throw new RetryAfterError("AI daily budget reached", midnight - Date.now() + 60_000);
  }

  let res;
  try {
    res = await client.beta.messages.create({
      model: config.ai.model,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort, format: zodOutputFormat(schema) },
      system,
      messages: [{ role: "user", content: user }],
    } as any);
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new RetryAfterError("Claude rate limited", 30_000);
    if (e instanceof Anthropic.BadRequestError) throw new PermanentError(`Claude rejected request: ${e.message}`);
    throw e; // 5xx / network: normal retry with backoff
  }

  const u = res.usage;
  const costUsd = (u.input_tokens * PRICE.input + u.output_tokens * PRICE.output) / 1e6;
  await store.put("usage", { id: newId(), day, agent, inputTokens: u.input_tokens, outputTokens: u.output_tokens, costUsd, at: now() });

  if (res.stop_reason === "refusal") throw new PermanentError("Claude declined this request");
  if (res.stop_reason === "max_tokens") throw new Error("Claude output truncated");
  const text = res.content.flatMap((b: any) => (b.type === "text" ? [b.text] : [])).join("");
  const parsed = schema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`Claude output failed schema: ${parsed.error.message}`);
  return parsed.data;
}
