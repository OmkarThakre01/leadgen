// Supabase (Postgres) storage. Everything lives in a private "leadgen" schema that Supabase's public API does not expose.
import fs from "node:fs";
import pg from "pg";
import type { CollectionName, Collections, Job } from "./types.js";
import type { Store } from "./store.js";

type Doc<C extends CollectionName> = Collections[C];

const SCHEMA = `
create schema if not exists leadgen;
create table if not exists leadgen.documents (
  collection text not null, id text not null, data jsonb not null,
  seq bigserial, updated_at timestamptz not null default now(),
  primary key (collection, id));
alter table leadgen.documents enable row level security;
create index if not exists documents_data on leadgen.documents using gin (data jsonb_path_ops);
create unique index if not exists documents_job_key on leadgen.documents ((data->>'idempotencyKey')) where collection = 'jobs';
create unique index if not exists documents_lead_key on leadgen.documents ((data->>'dedupeKey')) where collection = 'leads';
create or replace view leadgen.linkedin_posts as
  select p.data->>'publishedAt' as published_at, l.data->>'name' as author, p.data->>'budget' as budget, p.data->'topics' as services,
    p.data->>'text' as post, p.data->>'url' as url, coalesce((p.data->>'saved')::boolean, false) as saved, coalesce((p.data->>'hidden')::boolean, false) as hidden
  from leadgen.documents p left join leadgen.documents l on l.collection = 'leads' and l.id = p.data->>'leadId'
  where p.collection = 'posts' and p.data->>'source' = 'linkedin_posts';`;

/** Postgres cannot store NUL characters, which scraped text sometimes contains. */
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "string" ? x.replaceAll("\u0000", "") : x));

export class SupabaseStore implements Store {
  private constructor(private pool: pg.Pool) {}

  static async connect(url: string, max = 5): Promise<SupabaseStore> {
    const u = new URL(url);
    const local = ["localhost", "127.0.0.1"].includes(u.hostname);
    u.search = "";
    // Traffic is always encrypted. Set SUPABASE_CA_FILE (Supabase → Database settings → SSL) to also verify the server's certificate.
    const ca = process.env.SUPABASE_CA_FILE;
    const pool = new pg.Pool({ connectionString: u.toString(), max, connectionTimeoutMillis: 15_000, idleTimeoutMillis: 10 * 60_000, keepAlive: true, ssl: local ? false : ca ? { ca: fs.readFileSync(ca, "utf8") } : { rejectUnauthorized: false } });
    pool.on("error", (e) => console.error("supabase connection", e.message));
    try { await pool.query(SCHEMA); } catch (e) { await pool.end(); throw e; }
    return new SupabaseStore(pool);
  }

  /** First run only: copy the local JSON file in, so nothing collected so far is lost. */
  async importOnce(file: string): Promise<number> {
    if (!fs.existsSync(file)) return 0;
    if ((await this.pool.query("select 1 from leadgen.documents limit 1")).rowCount) return 0;
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Record<string, any>>;
    const rows = Object.entries(data).flatMap(([c, docs]) => Object.values(docs).map((d) => [c, d.id, json(d)]));
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      for (let i = 0; i < rows.length; i += 200) {
        const part = rows.slice(i, i + 200);
        await client.query("insert into leadgen.documents (collection, id, data) select * from unnest($1::text[], $2::text[], $3::jsonb[]) on conflict do nothing", [part.map((r) => r[0]), part.map((r) => r[1]), part.map((r) => r[2])]);
      }
      await client.query("commit");
    } catch (e) { await client.query("rollback"); throw e; } finally { client.release(); }
    return rows.length;
  }

  private async rows(sql: string, args: unknown[]) { return (await this.pool.query(sql, args)).rows.map((r) => r.data); }

  async all<C extends CollectionName>(c: C) { return (await this.rows("select data from leadgen.documents where collection = $1 order by seq", [c])) as Doc<C>[]; }
  async find<C extends CollectionName>(c: C, q: Partial<Doc<C>>, limit?: number) {
    const missing = Object.entries(q).filter(([, v]) => v === undefined).map(([k]) => k);
    return (await this.rows(`select data from leadgen.documents where collection = $1 and data @> $2::jsonb and not (data ?| $3::text[]) order by seq${limit ? ` limit ${limit}` : ""}`, [c, json(q), missing])) as Doc<C>[];
  }
  async findOne<C extends CollectionName>(c: C, q: Partial<Doc<C>>) { return (await this.find(c, q, 1))[0]; }
  async get<C extends CollectionName>(c: C, id: string) { return (await this.rows("select data from leadgen.documents where collection = $1 and id = $2", [c, id]))[0] as Doc<C> | undefined; }
  async put<C extends CollectionName>(c: C, doc: Doc<C>) {
    await this.pool.query("insert into leadgen.documents (collection, id, data) values ($1, $2, $3::jsonb) on conflict (collection, id) do update set data = excluded.data, updated_at = now()", [c, (doc as any).id, json(doc)]);
    return doc;
  }
  async patch<C extends CollectionName>(c: C, id: string, p: Partial<Doc<C>>) {
    const cleared = Object.entries(p).filter(([, v]) => v === undefined).map(([k]) => k);
    return (await this.rows("update leadgen.documents set data = (data - $3::text[]) || $4::jsonb, updated_at = now() where collection = $1 and id = $2 returning data", [c, id, cleared, json(p)]))[0] as Doc<C> | undefined;
  }
  async remove<C extends CollectionName>(c: C, id: string) { await this.pool.query("delete from leadgen.documents where collection = $1 and id = $2", [c, id]); }
  async claimJob() {
    const t = new Date().toISOString();
    return (await this.rows(`update leadgen.documents set data = data || jsonb_build_object('status', 'running', 'updatedAt', $1::text), updated_at = now()
      where collection = 'jobs' and id = (select id from leadgen.documents where collection = 'jobs' and data @> '{"status":"queued"}' and data->>'runAt' <= $1::text
        order by data->>'runAt' limit 1 for update skip locked) returning data`, [t]))[0] as Job | undefined;
  }
  async close() { await this.pool.end(); }
}
