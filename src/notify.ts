import { config } from "./config.js";
import { store, newId, now } from "./store.js";
import { bus } from "./events.js";
import { sendOwnerEmail } from "./channels/email.js";
import type { Notification } from "./types.js";

/**
 * The human's window into the agent. Every notification lands in the dashboard; important and
 * critical ones are also pushed to every configured channel (Slack, Discord, Telegram, email).
 */
export async function notify(level: Notification["level"], title: string, body: string, leadId?: string) {
  const n: Notification = { id: newId(), level, title, body, leadId, read: false, deliveredTo: ["dashboard"], at: now() };
  const link = leadId ? `${config.appUrl}/admin#lead/${leadId}` : `${config.appUrl}/dashboard`;
  const text = `${level === "critical" ? "🚨" : level === "important" ? "🔔" : "ℹ️"} *${title}*\n${body}\n${link}`;

  if (level !== "info") {
    const pushes: [string, () => Promise<unknown>][] = [];
    const { slackWebhook, discordWebhook, telegramToken, telegramChatId, ownerEmail } = config.notify;
    if (slackWebhook) pushes.push(["slack", () => post(slackWebhook, { text })]);
    if (discordWebhook) pushes.push(["discord", () => post(discordWebhook, { content: text })]);
    if (telegramToken && telegramChatId)
      pushes.push(["telegram", () => post(`https://api.telegram.org/bot${telegramToken}/sendMessage`, { chat_id: telegramChatId, text })]);
    if (ownerEmail) pushes.push(["email", () => sendOwnerEmail(ownerEmail, `[Lead Agent] ${title}`, `${body}\n\n${link}`)]);
    for (const [name, fn] of pushes) {
      try { await fn(); n.deliveredTo.push(name); } catch (e) { console.error(`notify via ${name} failed:`, (e as Error).message); }
    }
  }
  await store.put("notifications", n);
  bus.emit("notification", n);
  return n;
}

async function post(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}
