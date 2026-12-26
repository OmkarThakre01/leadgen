// Runs the same storage checks on the JSON file store and on the Supabase store (against a real Postgres engine in memory).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import type { Store } from "../src/store.js";

// Never touch real storage: this test talks only to the in-memory database below.
Object.assign(process.env, { SUPABASE_DB_URL: "", MONGODB_URI: "", SUPABASE_CA_FILE: "" });
const { JsonStore } = await import("../src/store.js");
const { SupabaseStore } = await import("../src/store-supabase.js");

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => { console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const job = (id: string, runAt: string) => ({ id, type: "t", payload: {}, idempotencyKey: `k-${id}`, status: "queued", runAt, attempts: 0, maxAttempts: 1, createdAt: runAt, updatedAt: runAt }) as any;

async function contract(name: string, s: Store) {
  await s.put("leads", { id: "a", name: "Ana's \u0000 “café” 🚀", email: "a@x.co", dedupeKey: "a" } as any);
  await s.put("leads", { id: "b", name: "Bo", dedupeKey: "b" } as any);
  check(`${name}: finds by field`, (await s.find("leads", { email: "a@x.co" })).length === 1 && (await s.findOne("leads", { name: "Bo" } as any))?.id === "b");
  check(`${name}: an undefined field only matches records without it`, (await s.find("leads", { email: undefined })).map((l) => l.id).join() === "b");
  await s.patch("leads", "a", { title: "CEO", email: undefined });
  const a = (await s.get("leads", "a"))!;
  check(`${name}: patch sets, clears and keeps fields`, a.title === "CEO" && a.email === undefined && a.name.includes("café"));
  check(`${name}: patching a missing record returns nothing`, (await s.patch("leads", "zz", { title: "x" })) === undefined);
  await s.put("jobs", job("late", "2026-01-02T00:00:00.000Z")); await s.put("jobs", job("early", "2026-01-01T00:00:00.000Z")); await s.put("jobs", job("future", "2999-01-01T00:00:00.000Z"));
  const claimed = await Promise.all([s.claimJob(), s.claimJob(), s.claimJob()]);
  check(`${name}: each due job is claimed once, oldest first`, claimed.map((j) => j?.id ?? "-").join() === "early,late,-", claimed.map((j) => j?.id ?? "-").join());
  await s.remove("leads", "b");
  check(`${name}: remove and all`, (await s.all("leads")).map((l) => l.id).join() === "a");
}

const file = path.join(os.tmpdir(), `store-test-${Date.now()}.json`);
const json = new JsonStore(`${file}.contract`);
await contract("JSON", json);
await json.close(); fs.rmSync(`${file}.contract`, { force: true });

const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port: 54329, host: "127.0.0.1" });
await server.start();
const url = "postgresql://postgres:postgres@127.0.0.1:54329/postgres";
fs.writeFileSync(file, JSON.stringify({ leads: { l1: { id: "l1", name: "Old lead", dedupeKey: "l1" } }, posts: { p1: { id: "p1", leadId: "l1", source: "linkedin_posts", text: "Need an agency", url: "u", topics: ["Web"], publishedAt: "2026-12-01" } } }));
const s = await SupabaseStore.connect(url, 1);
check("Supabase: copies local data in on first start only", (await s.importOnce(file)) === 2 && (await s.importOnce(file)) === 0);
const view = (await db.query<any>("select * from leadgen.linkedin_posts")).rows;
check("Supabase: readable posts view", view.length === 1 && view[0].author === "Old lead" && view[0].saved === false);
check("Supabase: row level security is on", (await db.query<any>("select relrowsecurity r from pg_class where oid = 'leadgen.documents'::regclass")).rows[0].r === true);
await s.remove("leads", "l1");
await contract("Supabase", s);
check("Supabase: refuses a second job with the same key", await s.put("jobs", { ...job("x", "2026-01-01"), idempotencyKey: "k-early" }).then(() => false, () => true));
await s.close();
await new Promise((r) => setTimeout(r, 500)); // the in-memory server takes one connection at a time
const again = await SupabaseStore.connect(url, 1);
check("Supabase: data survives a restart", (await again.get("leads", "a"))?.title === "CEO");
await again.close(); await server.stop(); await db.close(); fs.rmSync(file, { force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
