// Deterministic stand-ins for the Claude agents, used when ANTHROPIC_API_KEY is not set so the
// whole pipeline can be exercised offline. Same output shapes as the real agents.
import { config } from "../config.js";
import type { Lead, Company, Post } from "../types.js";
import type { Analysis, Outreach, Critique, ReplyAnalysis } from "./agents.js";

const RULES: { type: Analysis["signals"][number]["type"]; re: RegExp; service: string; w: number }[] = [
  { type: "vendor_search", re: /[^.!?]*(looking for|recommend|need) (an? )?(agency|developer|partner|freelancer|team)[^.!?]*[.!?]?/i, service: "web app development", w: 0.95 },
  { type: "vendor_search", re: /[^.!?]*(agency|developer|partner)[^.!?]*recommend[^.!?]*[.!?]?/i, service: "web app development", w: 0.9 },
  { type: "launch", re: /[^.!?]*(launch|launching|going live|opening)[^.!?]*(store|shop|website|site|app)[^.!?]*[.!?]?/i, service: "e-commerce store development", w: 0.8 },
  { type: "hiring", re: /[^.!?]*hiring[^.!?]*(developer|engineer|shopify|ecommerce|e-commerce)[^.!?]*[.!?]?/i, service: "e-commerce store development", w: 0.7 },
  { type: "pain_point", re: /[^.!?]*(slow|outdated|conversion|checkout|abandon|migrat)[^.!?]*[.!?]?/i, service: "website redesign", w: 0.65 },
  { type: "funding", re: /[^.!?]*(raised|seed round|series [ab]|funding)[^.!?]*[.!?]?/i, service: "web app development", w: 0.5 },
  { type: "tech_change", re: /[^.!?]*(automat|manual process|spreadsheets?)[^.!?]*[.!?]?/i, service: "AI automation", w: 0.6 },
];

export function analyse(lead: Lead, company: Company, post?: Post): Analysis {
  const text = post?.text ?? "";
  const signals = RULES.flatMap((r) => {
    const m = text.match(r.re);
    return m ? [{ type: r.type, evidence: m[0].trim(), confidence: r.w, service: r.service }] : [];
  });
  const title = (lead.title ?? "").toLowerCase();
  const decisionMaker = config.icp.roles.some((r) => title.includes(r)) ? 0.9 : /manager|lead|head/.test(title) ? 0.5 : 0.2;
  const industryFit = config.icp.industries.some((i) => (company.industry ?? "").toLowerCase().includes(i)) ? 1 : 0.4;
  const top = signals.sort((a, b) => b.confidence - a.confidence)[0];
  const disqualify = /open to work|looking for a job|we are an agency|our agency/i.test(text)
    ? "Job seeker or competitor" : !text ? "No post or evidence available" : null;
  const ageDays = post?.publishedAt ? (Date.now() - Date.parse(post.publishedAt)) / 86_400_000 : 30;
  // Hedged or far-off intent ("might look at it next year") is not a current buying signal.
  const hedged = /\b(might|maybe|someday|eventually|next year|at some point)\b/i.test(text);
  return {
    signals: signals.map(({ service, ...s }) => s),
    serviceFit: top ? Math.min(1, 0.5 + 0.5 * industryFit * top.confidence) : 0.15,
    buyingIntent: (top?.confidence ?? 0.05) * (hedged ? 0.5 : 1),
    decisionMaker,
    timing: hedged ? 0.3 : ageDays < 7 ? 0.9 : ageDays < 30 ? 0.6 : 0.3,
    dataConfidence: top ? 0.8 : 0.3,
    matchedService: top?.service ?? config.company.services[0],
    summary: `${lead.name} is ${lead.title ?? "a contact"} at ${company.name}${company.industry ? ` (${company.industry})` : ""}. ${top ? `Their post suggests a ${top.type.replace("_", " ")} signal relevant to ${top.service}.` : "No clear buying signal found."}`,
    uncertainty: top ? "Budget, timeline and whether they already have a vendor are unknown." : "Insufficient evidence of a need.",
    disqualifyReason: disqualify,
  };
}

export function writeOutreach(lead: Lead, a: Analysis, evidence: string[]): Outreach {
  const first = lead.name.split(" ")[0];
  const quote = evidence[0] ? `"${evidence[0].slice(0, 90)}${evidence[0].length > 90 ? "…" : ""}"` : "your recent update";
  const c = config.company;
  return {
    emailSubject: `Re: ${a.matchedService}`,
    emailBody: `Hi ${first},\n\nSaw your post — ${quote}. We help teams like yours with ${a.matchedService}, and a couple of things usually make the biggest difference early on: a fast checkout and a launch plan that doesn't slip.\n\nWould a 15-minute call to share what has worked for similar teams be useful? Happy to send notes instead if that's easier.\n\n${c.senderName}\n${c.senderTitle}, ${c.name}`,
    linkedinComment: `Congrats on the progress, ${first}. One thing that helped teams we've seen at this stage: test checkout on mobile with real users before launch day. Good luck!`,
    connectionNote: `Hi ${first}, enjoyed your post about ${a.matchedService.split(" ")[0]} plans. Would be glad to connect and swap notes.`,
  };
}

export function writeFollowUp(lead: Lead, n: number) {
  const first = lead.name.split(" ")[0];
  const last = n >= config.schedule.followUpDays.length;
  return {
    subject: last ? "Closing the loop" : "Quick follow-up",
    body: last
      ? `Hi ${first},\n\nI'll stop here so I don't crowd your inbox. If ${lead.matchedService ?? "this"} becomes a priority later, just reply and I'll pick it up.\n\n${config.company.senderName}`
      : `Hi ${first},\n\nFollowing up with one idea: a short pre-launch checklist we use (performance, checkout, analytics). Want me to send it over? No call needed.\n\n${config.company.senderName}`,
  };
}

export function critique(text: string, evidence: string[]): Critique {
  const issues: string[] = [];
  if (/guarantee|100%|act now|limited time|!!/i.test(text)) issues.push("Pushy or absolute language");
  if (text.length > 1200) issues.push("Too long");
  if (!evidence.length) issues.push("No evidence to ground personalisation");
  return { approve: issues.length === 0, risk: issues.length ? "medium" : "low", issues, grounded: evidence.length > 0 };
}

export function classifyReply(text: string): ReplyAnalysis {
  const t = text.toLowerCase();
  const intent: ReplyAnalysis["intent"] =
    /unsubscribe|remove me|stop emailing|don't contact/.test(t) ? "unsubscribe"
    : /out of (the )?office|on leave|vacation/.test(t) ? "out_of_office"
    : /not interested|no thanks|no thank you/.test(t) ? "negative"
    : /not the right person|wrong person/.test(t) ? "wrong_person"
    : /next quarter|later|not now|busy/.test(t) ? "not_now"
    : /\b(call|chat|meet|interested|sounds good|let's talk|yes)\b/.test(t) ? "positive"
    : /\?/.test(t) ? "question" : "other";
  const wantsMeeting = intent === "positive";
  return {
    intent, wantsMeeting, returnDate: null, summary: text.slice(0, 140),
    suggestedReply: intent === "positive" || intent === "question"
      ? `Thanks for getting back to me! Here's my calendar — pick any slot that works: ${config.company.meetingLink}\n\n${config.company.senderName}`
      : null,
  };
}

export function digest(s: Record<string, any>) {
  return `Today the agent collected ${s.newLeads} new leads, qualified ${s.qualified}, sent ${s.sent} messages and received ${s.replies} replies (${s.positive} positive). ${s.meetings} meetings booked. ${s.escalations} items need your attention. AI spend $${Number(s.aiSpend).toFixed(2)}.`;
}
