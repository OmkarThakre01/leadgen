import crypto from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { config } from "../config.js";

let transport: Transporter | undefined;
const smtp = () => (transport ??= nodemailer.createTransport(config.channels.smtpUrl));
export const emailLive = () => config.mode === "live" && !!config.channels.smtpUrl;

const secret = () => config.webhookSecret || "dev-secret";
export const unsubToken = (leadId: string) => `${leadId}.${crypto.createHmac("sha256", secret()).update(leadId).digest("hex").slice(0, 16)}`;
export function verifyUnsub(token: string) {
  const [leadId] = token.split(".");
  return leadId && unsubToken(leadId) === token ? leadId : undefined;
}

/**
 * Sends outreach with a real sender identity, postal address and one-click unsubscribe
 * (List-Unsubscribe headers) as anti-spam rules require. In demo mode nothing leaves the machine.
 */
export async function sendOutreach(opts: { leadId: string; to: string; subject: string; body: string; inReplyTo?: string }) {
  const unsub = `${config.appUrl}/u/${unsubToken(opts.leadId)}`;
  const text = `${opts.body}\n\n--\n${config.company.name} · ${config.company.postalAddress}\nNot relevant? Unsubscribe: ${unsub}`;
  if (!emailLive()) return { messageId: `dry-run-${crypto.randomUUID()}`, dryRun: true, text };
  const info = await smtp().sendMail({
    from: `${config.company.senderName} <${config.channels.fromEmail}>`,
    to: opts.to, subject: opts.subject, text,
    headers: {
      "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      ...(opts.inReplyTo ? { "In-Reply-To": opts.inReplyTo, References: opts.inReplyTo } : {}),
    },
  });
  return { messageId: info.messageId as string, dryRun: false, text };
}

export async function sendOwnerEmail(to: string, subject: string, body: string) {
  if (!config.channels.smtpUrl) return;
  await smtp().sendMail({ from: config.channels.fromEmail, to, subject, text: body });
}
