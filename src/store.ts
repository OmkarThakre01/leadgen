import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { MongoClient, type Db } from "mongodb";
import { config } from "./config.js";
import { SupabaseStore } from "./store-supabase.js";
import type { CollectionName, Collections, Job } from "./types.js";

export const newId = () => crypto.randomUUID();
export const now = () => new Date().toISOString();

type Doc<C extends CollectionName> = Collections[C];

/** Storage contract. JSON file for zero-setup runs; Supabase or MongoDB when their URL is set. */
export interface Store {
  all<C extends CollectionName>(c: C): Promise<Doc<C>[]>;
  find<C extends CollectionName>(c: C, q: Partial<Doc<C>>): Promise<Doc<C>[]>;
  findOne<C extends CollectionName>(c: C, q: Partial<Doc<C>>): Promise<Doc<C> | undefined>;
  get<C extends CollectionName>(c: C, id: string): Promise<Doc<C> | undefined>;
  put<C extends CollectionName>(c: C, doc: Doc<C>): Promise<Doc<C>>;
  patch<C extends CollectionName>(c: C, id: string, p: Partial<Doc<C>>): Promise<Doc<C> | undefined>;
  remove<C extends CollectionName>(c: C, id: string): Promise<void>;
  /** Atomically claim the next due job (acts as the distributed lock across workers). */
  claimJob(): Promise<Job | undefined>;
  close(): Promise<void>;
}

const matches = (doc: any, q: Record<string, unknown>) => Object.entries(q).every(([k, v]) => doc[k] === v);

export class JsonStore implements Store {
  private data: Record<string, Record<string, any>> = {};
  private timer?: NodeJS.Timeout;
  constructor(private file: string) {
    if (fs.existsSync(file)) this.data = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  private col(c: string) { return (this.data[c] ??= {}); }
  private flush() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    }, 250);
  }
  async all<C extends CollectionName>(c: C) { return Object.values(this.col(c)).map((d) => structuredClone(d)) as Doc<C>[]; }
  async find<C extends CollectionName>(c: C, q: Partial<Doc<C>>) {
    return (await this.all(c)).filter((d) => matches(d, q));
  }
  async findOne<C extends CollectionName>(c: C, q: Partial<Doc<C>>) { return (await this.find(c, q))[0]; }
  async get<C extends CollectionName>(c: C, id: string) { const d = this.col(c)[id]; return d ? (structuredClone(d) as Doc<C>) : undefined; }
  async put<C extends CollectionName>(c: C, doc: Doc<C>) { this.col(c)[(doc as any).id] = structuredClone(doc); this.flush(); return doc; }
  async patch<C extends CollectionName>(c: C, id: string, p: Partial<Doc<C>>) {
    const cur = this.col(c)[id];
    if (!cur) return undefined;
    Object.assign(cur, structuredClone(p));
    this.flush();
    return structuredClone(cur) as Doc<C>;
  }
  async remove<C extends CollectionName>(c: C, id: string) { delete this.col(c)[id]; this.flush(); }
  async claimJob() {
    const t = now();
    const due = Object.values(this.col("jobs") as Record<string, Job>)
      .filter((j) => j.status === "queued" && j.runAt <= t)
      .sort((a, b) => a.runAt.localeCompare(b.runAt))[0];
    if (!due) return undefined;
    due.status = "running"; due.updatedAt = t; this.flush();
    return structuredClone(due);
  }
  async close() {
    clearTimeout(this.timer);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data));
  }
}

class MongoStore implements Store {
  constructor(private client: MongoClient, private db: Db) {}
  static async connect(uri: string) {
    const client = await new MongoClient(uri).connect();
    const db = client.db();
    await db.collection("leads").createIndex({ dedupeKey: 1 }, { unique: true });
    await db.collection("jobs").createIndex({ idempotencyKey: 1 }, { unique: true });
    await db.collection("jobs").createIndex({ status: 1, runAt: 1 });
    await db.collection("activities").createIndex({ idempotencyKey: 1 }, { sparse: true });
    return new MongoStore(client, db);
  }
  private c(c: string) { return this.db.collection<any>(c); }
  private strip<T>(d: any): T { if (d) delete d._id; return d; }
  async all<C extends CollectionName>(c: C) { return (await this.c(c).find({}).toArray()).map((d) => this.strip<Doc<C>>(d)); }
  async find<C extends CollectionName>(c: C, q: Partial<Doc<C>>) { return (await this.c(c).find(q).toArray()).map((d) => this.strip<Doc<C>>(d)); }
  async findOne<C extends CollectionName>(c: C, q: Partial<Doc<C>>) { return this.strip<Doc<C> | undefined>(await this.c(c).findOne(q)) ?? undefined; }
  async get<C extends CollectionName>(c: C, id: string) { return this.findOne(c, { id } as any); }
  async put<C extends CollectionName>(c: C, doc: Doc<C>) {
    await this.c(c).replaceOne({ id: (doc as any).id }, { ...doc }, { upsert: true });
    return doc;
  }
  async patch<C extends CollectionName>(c: C, id: string, p: Partial<Doc<C>>) {
    const r = await this.c(c).findOneAndUpdate({ id }, { $set: p }, { returnDocument: "after" });
    return this.strip<Doc<C> | undefined>(r) ?? undefined;
  }
  async remove<C extends CollectionName>(c: C, id: string) { await this.c(c).deleteOne({ id }); }
  async claimJob() {
    const t = now();
    const r = await this.c("jobs").findOneAndUpdate(
      { status: "queued", runAt: { $lte: t } },
      { $set: { status: "running", updatedAt: t } },
      { sort: { runAt: 1 }, returnDocument: "after" },
    );
    return this.strip<Job | undefined>(r) ?? undefined;
  }
  async close() { await this.client.close(); }
}

export let store: Store;
export async function initStore() {
  if (config.storage.supabaseUrl) {
    const s = await SupabaseStore.connect(config.storage.supabaseUrl).catch((e) => { throw new Error(`Could not connect to Supabase: ${e.message}. Check SUPABASE_DB_URL in .env (use the "Session pooler" connection string and your database password).`); });
    const n = await s.importOnce(config.storage.jsonPath);
    if (n) console.log(`  Copied ${n} records from ${config.storage.jsonPath} to Supabase`);
    return (store = s);
  }
  store = config.storage.mongoUri ? await MongoStore.connect(config.storage.mongoUri) : new JsonStore(config.storage.jsonPath);
  return store;
}
