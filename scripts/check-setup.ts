// Validates .env before going live. Never emails a prospect.
//   npm run check                → checks config, Claude key, SMTP login
//   npm run check -- --send-test → also posts a test alert to Slack and emails OWNER_EMAIL
import Anthropic from "@anthropic-ai/sdk";
import nodemailer from "nodemailer";
import { config } from "../src/config.js";

const sendTest = process.argv.includes("--send-test");
let errors = 0, warnings = 0;
const ok = (m: string) => console.log(`  ✓ ${m}`);
const bad = (m: string) => { console.log(`  ✗ ${m}`); errors++; };
const warn = (m: string) => { console.log(`  ! ${m}`); warnings++; };

console.log("\nCore");
config.mode === "live" ? ok("AGENT_MODE=live") : warn(`AGENT_MODE=${config.mode} (nothing will really be sent)`);
config.dashboardPassword.length >= 12 ? ok("DASHBOARD_PASSWORD set") : bad("DASHBOARD_PASSWORD missing or shorter than 12 characters");
config.webhookSecret.length >= 16 ? ok("WEBHOOK_SECRET set") : bad("WEBHOOK_SECRET missing or shorter than 16 characters");
/localhost|127\.0\.0\.1/.test(config.appUrl)
  ? warn("APP_URL is localhost — unsubscribe links in emails won't work for recipients. Deploy and set a public HTTPS URL before real sends.")
  : config.appUrl.startsWith("https://") ? ok(`APP_URL ${config.appUrl}`) : bad("APP_URL must be https:// in production");

console.log("\nCompany & ICP");
const c = config.company;
const placeholder = (v: string) => !v || /^your |your-link|your business|one sentence/i.test(v);
for (const [k, v] of Object.entries({ COMPANY_NAME: c.name, COMPANY_VALUE_PROP: c.valueProp, COMPANY_POSTAL_ADDRESS: c.postalAddress, SENDER_NAME: c.senderName, SENDER_TITLE: c.senderTitle, MEETING_LINK: c.meetingLink }))
  placeholder(v) ? bad(`${k} still has a placeholder`) : ok(`${k}: ${v}`);
ok(`Services: ${c.services.join("; ")}`);
ok(`ICP: ${config.icp.industries.join(", ")} | roles: ${config.icp.roles.join(", ")} | ${config.icp.minEmployees}-${config.icp.maxEmployees} employees${config.icp.locations.length ? ` | ${config.icp.locations.join(", ")}` : ""}`);

console.log("\nClaude");
if (!config.ai.apiKey) bad("ANTHROPIC_API_KEY missing (agent would fall back to offline heuristics)");
else {
  try {
    const client = new Anthropic({ apiKey: config.ai.apiKey });
    const r = await client.messages.create({
      model: config.ai.model, max_tokens: 1024,
      output_config: { effort: "low" },
      messages: [{ role: "user", content: "Reply with the single word: ready" }],
    } as any);
    ok(`${config.ai.model} responded (${r.usage.input_tokens + r.usage.output_tokens} tokens, < $0.01)`);
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) bad("API key rejected — check ANTHROPIC_API_KEY");
    else if (e instanceof Anthropic.NotFoundError) bad(`Model ${config.ai.model} not available on this key`);
    else if (e instanceof Anthropic.RateLimitError) warn("Rate limited — key works but is busy; try again shortly");
    else bad(`Claude call failed: ${(e as Error).message}`);
  }
}

console.log("\nEmail");
if (!config.channels.smtpUrl) bad("SMTP_URL missing");
else {
  const t = nodemailer.createTransport(config.channels.smtpUrl);
  try {
    await t.verify();
    ok(`SMTP login OK (${new URL(config.channels.smtpUrl).hostname})`);
    if (sendTest && config.notify.ownerEmail) {
      await t.sendMail({ from: config.channels.fromEmail, to: config.notify.ownerEmail, subject: "Lead agent: test email", text: "If you can read this, outbound email works." });
      ok(`Test email sent to ${config.notify.ownerEmail}`);
    }
  } catch (e) { bad(`SMTP failed: ${(e as Error).message}`); }
}
/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(config.channels.fromEmail) ? ok(`FROM_EMAIL ${config.channels.fromEmail}`) : bad("FROM_EMAIL missing or invalid");

console.log("\nAlerts");
const slack = config.notify.slackWebhook;
if (!slack) warn("SLACK_WEBHOOK_URL not set — alerts only appear in the dashboard");
else if (!slack.startsWith("https://hooks.slack.com/")) bad("SLACK_WEBHOOK_URL doesn't look like a Slack incoming webhook");
else if (sendTest) {
  const r = await fetch(slack, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "✅ Lead agent connected. You'll get positive replies, meetings, escalations and the daily report here." }) });
  r.ok ? ok("Test alert posted to Slack") : bad(`Slack returned HTTP ${r.status}`);
} else ok("SLACK_WEBHOOK_URL set (run with --send-test to post a test message)");

console.log("\nLead sources");
const srcs = [["CSV folder", config.sources.csvPath], ["Apollo", config.sources.apolloKey], ["Brave Search", config.sources.braveKey], ["LinkedIn buyer posts", config.mode === "live" && config.sources.linkedinPosts && [...config.sources.tavilyKeys, ...config.sources.serperKeys, config.sources.braveKey].some(Boolean)], ["LinkedIn Lead Sync", config.sources.linkedinAccessToken && config.sources.linkedinAdAccount]];
const active = srcs.filter(([, v]) => v).map(([n]) => n);
ok(`Active: ${active.join(", ")}`);
if (active.length === 1) warn("Only CSV import is active — drop files in data/inbox or add an Apollo/Brave key for automatic discovery");

console.log(`\n${errors ? `${errors} problem(s) to fix` : "Ready to go live"}${warnings ? `, ${warnings} warning(s)` : ""}.\n`);
process.exit(errors ? 1 : 0);
