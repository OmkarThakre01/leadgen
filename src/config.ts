import fs from "node:fs";
import path from "node:path";

// Minimal .env loader so the app runs without extra dependencies.
const envFile = path.resolve(process.cwd(), ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const env = (k: string, d = "") => process.env[k] ?? d;
const num = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const bool = (k: string, d: boolean) => (process.env[k] ? process.env[k] === "true" : d);
const list = (k: string, d: string[] = []) =>
  process.env[k] ? process.env[k]!.split(",").map((s) => s.trim()).filter(Boolean) : d;
/** KEY, KEY1, KEY2, KEY3: spare keys are used when the ones before them stop working. */
const keys = (k: string) => [...new Set([k, `${k}1`, `${k}2`, `${k}3`].map((x) => env(x)).filter(Boolean))];

export const config = {
  port: num("PORT", 4000),
  appUrl: env("APP_URL", "http://localhost:4000"),
  dashboardPassword: env("DASHBOARD_PASSWORD"),
  webhookSecret: env("WEBHOOK_SECRET"),
  /** demo = fictional data, simulated replies, no real sends. live = real integrations. */
  mode: env("AGENT_MODE", "demo") as "demo" | "live",
  /** Demo mode only: simulate prospect replies and meeting bookings. */
  simulateReplies: bool("DEMO_SIMULATE_REPLIES", true),

  /** Only find and score leads: never draft or send outreach. */
  findOnly: bool("FIND_ONLY", false),

  ai: {
    apiKey: env("ANTHROPIC_API_KEY"),
    /** "groq" or "gemini": who double-checks the LinkedIn buyer posts first. The other is the backup if its key is set. */
    provider: env("AI_PROVIDER"),
    groqKeys: keys("GROQ_API_KEY"),
    groqModel: env("GROQ_MODEL", "openai/gpt-oss-120b"),
    geminiKeys: keys("GEMINI_API_KEY"),
    geminiModel: env("GEMINI_MODEL", "gemini-3.5-flash-lite"),
    model: env("AI_MODEL", "claude-opus-5-5"),
    dailyBudgetUsd: num("AI_DAILY_BUDGET_USD", 10),
  },

  storage: { supabaseUrl: env("SUPABASE_DB_URL"), mongoUri: env("MONGODB_URI"), jsonPath: env("DATA_FILE", "data/db.json") },

  // What the company sells and who it sells to (the ICP). The agents reason against this.
  company: {
    name: env("COMPANY_NAME", "Acme Digital Studio"),
    services: list("COMPANY_SERVICES", ["e-commerce store development", "web app development", "website redesign", "AI automation"]),
    valueProp: env("COMPANY_VALUE_PROP", "We ship fast, conversion-focused e-commerce and web products for growing companies."),
    senderName: env("SENDER_NAME", "Alex"),
    senderTitle: env("SENDER_TITLE", "Partnerships"),
    postalAddress: env("COMPANY_POSTAL_ADDRESS", "123 Example Street, City, Country"),
    meetingLink: env("MEETING_LINK", "https://cal.com/your-company/intro"),
  },
  icp: {
    industries: list("ICP_INDUSTRIES", ["retail", "e-commerce", "d2c", "saas", "consumer goods"]),
    roles: list("ICP_ROLES", ["founder", "co-founder", "ceo", "cto", "head of growth", "head of ecommerce", "vp marketing", "coo"]),
    locations: list("ICP_LOCATIONS", []),
    minEmployees: num("ICP_MIN_EMPLOYEES", 2),
    maxEmployees: num("ICP_MAX_EMPLOYEES", 500),
  },

  schedule: {
    collectEveryMin: num("COLLECT_EVERY_MIN", 5),
    followUpDays: list("FOLLOW_UP_DAYS", ["3", "7"]).map(Number),
    digestHourUtc: num("DIGEST_HOUR_UTC", 17),
  },

  sources: {
    demo: bool("SOURCE_DEMO", true),
    csvPath: env("SOURCE_CSV_PATH", "data/inbox"),
    apolloKey: env("APOLLO_API_KEY"),
    apolloTitles: list("APOLLO_TITLES", ["founder", "ceo", "head of ecommerce"]),
    braveKey: env("BRAVE_SEARCH_API_KEY"),
    braveQueries: list("BRAVE_QUERIES", ["launching new online store", "hiring ecommerce developer", "looking for web agency"]),
    tavilyKeys: keys("TAVILY_API_KEY"),
    serperKeys: keys("SERPER_API_KEY"),
    linkedinPosts: bool("SOURCE_LINKEDIN_POSTS", true),
    /** Times of day (this computer's clock) to look for new posts. */
    linkedinPostTimes: list("LINKEDIN_POST_TIMES", ["09:00", "14:00", "19:00"]).filter((t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t)),
    linkedinPostMaxAgeDays: num("LINKEDIN_POST_MAX_AGE_DAYS", 30),
    /** Optional. Separate with | because queries can contain commas. Empty = built from COMPANY_SERVICES. */
    linkedinPostQueries: env("LINKEDIN_POST_QUERIES").split("|").map((s) => s.trim()).filter(Boolean),
    linkedinAccessToken: env("LINKEDIN_ACCESS_TOKEN"),
    linkedinAdAccount: env("LINKEDIN_LEADSYNC_ACCOUNT"),
  },

  channels: {
    smtpUrl: env("SMTP_URL"),
    fromEmail: env("FROM_EMAIL", "alex@example.com"),
    linkedinCommentsEnabled: bool("LINKEDIN_COMMENTS_ENABLED", false),
    linkedinAuthorUrn: env("LINKEDIN_AUTHOR_URN"),
    crmWebhook: env("CRM_WEBHOOK_URL"),
  },

  notify: {
    slackWebhook: env("SLACK_WEBHOOK_URL"),
    discordWebhook: env("DISCORD_WEBHOOK_URL"),
    telegramToken: env("TELEGRAM_BOT_TOKEN"),
    telegramChatId: env("TELEGRAM_CHAT_ID"),
    ownerEmail: env("OWNER_EMAIL"),
  },
};

/** Runtime-tunable guardrails. Defaults here; overrides persist in the store and are editable from the dashboard. */
export const defaultPolicy = {
  /** full = agent acts on its own within guardrails; assisted = agent drafts, human approves; paused = nothing outbound. */
  autonomy: env("AUTONOMY", "full") as "full" | "assisted" | "paused",
  killSwitch: false,
  qualifyMinScore: num("QUALIFY_MIN_SCORE", 55),
  autoSendMinScore: num("AUTO_SEND_MIN_SCORE", 70),
  /** What to do with drafts the guardrails reject in full mode: ask the human, or just skip them. */
  onEscalation: "notify" as "notify" | "skip",
  dailySendCap: num("DAILY_SEND_CAP", 40),
  perDomainDailyCap: 2,
  sendWindowStartHour: 8,
  sendWindowEndHour: 18,
  sendDays: [1, 2, 3, 4, 5],
  autoReplyToPositive: true,
  maxFollowUps: 2,
  /** Let the agent re-tune its scoring weights from real outcomes (replies, meetings, wins). */
  autoLearn: true,
  /** Outcomes needed before the agent trusts its own calibration. */
  learnMinSamples: 20,
};
export type Policy = typeof defaultPolicy;
