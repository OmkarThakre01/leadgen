// One question, several AI providers: tries Groq and Gemini in order (AI_PROVIDER first) until one answers.
import { config } from "../config.js";
import { noteApi } from "../api-status.js";

const PAUSE_MS = 1000, TIMEOUT_MS = 20_000;
type Provider = "Groq" | "Gemini";
interface Attempt { provider: Provider; model: string; key: string; name: string }

const unique = (xs: string[]) => [...new Set(xs)];
const named = (provider: string, keys: string[]) => keys.map((key, i) => ({ key, name: keys.length > 1 ? `${provider} ${i + 1}` : provider }));

function attempts(): Attempt[] {
  const c = config.ai;
  const list = (provider: Provider, models: string[], keys: string[]) => unique(models).flatMap((model) => named(provider, keys).map((k): Attempt => ({ provider, model, ...k })));
  const groq = list("Groq", [c.groqModel, "openai/gpt-oss-20b"], c.groqKeys);
  const gemini = list("Gemini", [c.geminiModel, "gemini-3.5-flash-lite", "gemini-3.5-flash"], c.geminiKeys);
  return c.provider === "groq" ? [...groq, ...gemini] : c.provider === "gemini" ? [...gemini, ...groq] : [];
}
export const routerEnabled = () => attempts().length > 0;

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(TIMEOUT_MS), body: JSON.stringify(body) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message ?? `HTTP ${r.status}`);
  return j;
}

async function call({ provider, model, key }: Attempt, system: string, input: string, schema: object): Promise<string> {
  if (provider === "Groq") {
    const j = await post("https://api.groq.com/openai/v1/chat/completions", { authorization: `Bearer ${key}` }, {
      model, temperature: 0,
      messages: [{ role: "system", content: system }, { role: "user", content: input }],
      response_format: { type: "json_schema", json_schema: { name: "result", strict: true, schema } },
    });
    return j.choices?.[0]?.message?.content ?? "";
  }
  const j = await post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { "x-goog-api-key": key }, {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: input }] }],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: schema },
  });
  return (j.candidates?.[0]?.content?.parts ?? []).filter((p: any) => !p.thought).map((p: any) => p.text ?? "").join("");
}

/** Structured answer from the first provider that works. Throws, listing each provider's error, if none does. */
export async function askJson<T>(system: string, input: string, schema: object, parse: (raw: any) => T): Promise<{ data: T; by: Provider }> {
  const errors = new Map<string, string>();
  for (const a of attempts()) {
    if (errors.size) await new Promise((r) => setTimeout(r, PAUSE_MS));
    try {
      const data = parse(JSON.parse(await call(a, system, input, schema)));
      await noteApi(a.name, { ok: true });
      return { data, by: a.provider };
    } catch (e) {
      errors.set(a.provider, (e as Error).message);
      await noteApi(a.name, { ok: false, error: (e as Error).message });
    }
  }
  throw new Error([...errors].map(([p, m]) => `${p}: ${m}`).join(" | ") || "No AI key is set");
}
