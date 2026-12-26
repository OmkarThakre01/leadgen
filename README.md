# Autonomous Lead Agent

An upgrade of the *AI LinkedIn Lead Generation Agent* PoC blueprint. The PoC had a human approve every step. Here the agent runs the loop itself: it finds leads, researches them, scores them, writes and sends outreach, follows up, reads replies, books meetings, and updates the CRM. Your job is to **get notified, watch, and step in only when you want to.**

```
 Sources ──► Collect & dedupe ──► Analyst (Claude) ──► Score ──► Writer (Claude) ──► Critic (Claude)
 (every 5 min)                   evidence verified     0–100                         quality gate
                                                                                         │
     ┌───────────────────────────── Guardrail policy engine ◄──────────────────────────────┘
     │  pass → send automatically      fail → notify you (or skip, your choice)
     ▼
 Email / LinkedIn API ──► Follow-ups (day 3, 7) ──► Reply classifier (Claude) ──► auto-reply with meeting link
                                                    unsubscribe → suppress forever
                                                    meeting booked → deal created → 🔔 you
```

## Run it

```bash
npm install
cp .env.example .env
npm start
```

Open http://localhost:4000. It starts in **demo mode**: fictional prospects, simulated replies, and nothing leaves your machine. A demo "day" lasts one minute, so you can watch follow-ups, replies and meetings happen within a few minutes.

Add `ANTHROPIC_API_KEY` to switch the agents from offline heuristics to Claude (`claude-opus-5-5`).

## What the agent does on its own

| Step | Agent | What happens |
|---|---|---|
| Collect | collector | Polls every enabled source on a schedule. Each source has its own circuit breaker (it pauses for 15 min after 3 failures and alerts you). |
| Dedupe | collector | Matches on email, then LinkedIn URL, then name + domain. Importing the same records again changes nothing. |
| Analyse | analyst | Pulls out buying signals with exact quotes. Any quote not found word-for-word in the source is dropped, so the agent can't make up evidence. |
| Score | policy | Weighted 0–100 score: fit 30, intent 30, decision-maker 20, timing 10, confidence 10. The reason codes show how each score was reached. |
| Write | writer | Writes a first email, a LinkedIn comment and a connection note. Follow-ups and replies are written later. |
| Self-review | critic | A second Claude pass checks each draft for unsupported claims, pushy wording and brand risk. This check replaces human review. |
| Act | policy → channels | Sends when every guardrail passes. Otherwise it asks you, or skips the draft if you've set it to skip. |
| Follow up | writer | Sends follow-ups on day 3 and day 7, and stops as soon as the lead replies, opts out or books a meeting. |
| Replies | replies | Sorts each reply into positive, question, not-now, negative, unsubscribe, out-of-office or wrong-person, and acts on it. |
| Meetings | crm | A Cal.com or Calendly webhook moves the lead to "meeting", creates a deal and alerts you. |
| Learn | learner | Re-fits the scoring weights to real outcomes once a day (every 5 min in demo). See below. |
| Report | digest | Sends a daily summary to your channels. |

## How the agent trains itself

The blueprint's 30/30/20/10/10 weights are only a starting guess. The **learner** checks them against what actually happened:

- **Training data.** Every emailed lead with an outcome becomes one example. Engaged (1): positive reply or question, meeting, proposal, won. Not engaged (0): negative reply, not now, wrong person, opted out, or the sequence ended with no reply after 3 days.
- **Fit.** A logistic regression over the five score dimensions measures which dimensions actually predict engagement.
- **Safety rails.** Training waits for `learnMinSamples` outcomes (default 20, with at least 3 of each kind). Each dimension stays between 5 and 50 points and moves at most 5 points per run. New weights are kept only if they rank past outcomes at least as well as the current ones (measured by AUC). Every run is logged in the training history.
- **Effect.** Only new scoring uses the new weights. Each lead stores the weights it was scored with, so its score explanation always matches.
- **Writing.** When you edit a draft before approving it, the before/after pair is saved. Your last 5 edits are given to the writer agent as style examples.

Control it in **Analytics → Learning** (Retrain now, Reset to defaults) and **Guardrails → Self-learning scoring**. One caveat: the agent only sees outcomes for leads it contacted, which are mostly high scorers. Lower the auto-send threshold for a while if you want it to learn about the middle of the range too.

## Trends and KPIs (dashboard → Analytics)

These follow the blueprint's definitions: qualified leads, positive reply rate (positive replies ÷ leads emailed), meeting conversion (meetings ÷ qualified), proposal conversion (won ÷ proposals), AI cost per qualified lead, and job success rate. There are weekly trends for qualified leads vs positive replies, plus emails, meetings and worker errors, alongside the 14-day daily charts.

## Data requests

Each lead's drawer has **Export data**, which downloads everything held about the lead as JSON, and **Erase**, which deletes the lead's records but keeps the suppression entry so they are never contacted again.

## How you stay informed

- **Dashboard.** A live activity feed shows every agent action as it happens. Each lead has a full timeline with its evidence, score breakdown, every message sent, and why each decision was made.
- **Push notifications.** Slack, Discord, Telegram, email and browser notifications for positive replies, booked meetings, escalations, source outages, dead-letter jobs, budget limits and the daily report.
- **Kill switch.** One click stops all outbound activity.

## Guardrails (dashboard → Guardrails)

You can change: the autonomy level (full / assisted / paused), the score needed to qualify, the score needed to auto-send, daily and per-domain send caps, the sending window, the number of follow-ups, auto-replies, and what happens to blocked drafts (ask you or skip).

Always on, whatever the settings: opt-out suppression, evidence verification, an unsubscribe link and postal address in every email, idempotent sends (a retry can never send twice), the AI daily budget cap, and treatment of web text as untrusted data so prompt injections are ignored.

## Integrations

| Integration | Env vars | Notes |
|---|---|---|
| Claude | `ANTHROPIC_API_KEY` | Structured outputs, adaptive thinking, server-side refusal fallback, cost tracking |
| CSV | `SOURCE_CSV_PATH` | Drop files in `data/inbox` or upload them in System. See `data/sample-leads.csv` |
| Apollo | `APOLLO_API_KEY` | People search filtered by your ICP |
| Brave Search | `BRAVE_SEARCH_API_KEY` | Public pages from the past week matching your intent queries |
| LinkedIn buyer posts | `TAVILY_API_KEY`, `SERPER_API_KEY`, `COMPANY_SERVICES`, `LINKEDIN_POST_TIMES` | Public posts found through web search (keys take over from each other when credits end), filtered to people asking to buy your services. Live mode only |
| LinkedIn Lead Sync | `LINKEDIN_ACCESS_TOKEN`, `LINKEDIN_LEADSYNC_ACCOUNT` | Lead Gen Form submissions. Requires approved access |
| LinkedIn comments | `LINKEDIN_COMMENTS_ENABLED`, `LINKEDIN_AUTHOR_URN` | Official `socialActions` API only. Requires an approved product |
| Email out | `SMTP_URL`, `FROM_EMAIL` | Any SMTP provider. Use a dedicated sending domain with SPF, DKIM and DMARC |
| Email in | `POST /webhooks/inbound-email` | SendGrid, Postmark, Mailgun or Resend inbound parse |
| Meetings | `POST /webhooks/meeting` | Cal.com or Calendly booking webhook |
| CRM | `CRM_WEBHOOK_URL` | Every stage change goes to HubSpot, Pipedrive, Zapier, Make or n8n |
| Storage | `SUPABASE_DB_URL` or `MONGODB_URI` | Optional. Uses a JSON file if empty. Supabase data sits in a private `leadgen` schema |
| Alerts | `SLACK_WEBHOOK_URL`, `DISCORD_WEBHOOK_URL`, `TELEGRAM_*`, `OWNER_EMAIL` | |

### About LinkedIn

The agent never logs in to LinkedIn or drives a browser on it. That breaks LinkedIn's terms, and LinkedIn bans the accounts that do it. Without approved API access:
- **Comments and connection notes** are still written and reviewed by the critic, then placed in **Needs you → LinkedIn ready-to-post**. You copy, post and click "I posted it".
- **Lead discovery** comes from Apollo, search, CSV and Lead Sync instead. The **LinkedIn buyer posts** tab uses public posts that web search has indexed, so new posts can take days to appear and not every post is found.

When LinkedIn approves your app for Community Management, set `LINKEDIN_COMMENTS_ENABLED=true` and the agent posts comments itself, under the same guardrails.

## Going live checklist

1. Set `AGENT_MODE=live`, `SMTP_URL`, `FROM_EMAIL`, your real `COMPANY_*` and `ICP_*` values, and `COMPANY_POSTAL_ADDRESS`.
2. Set `DASHBOARD_PASSWORD` and `WEBHOOK_SECRET`, and deploy behind HTTPS.
3. Start in **assisted** mode for a few days, read what the agent writes, then switch to **full**.
4. Start with a low `dailySendCap` (10–20) while the sending domain warms up.
5. Check the anti-spam and data-protection rules where your recipients are (CAN-SPAM, GDPR/PECR, CASL…).

## Project layout

```
src/server.ts          API, webhooks, live stream, scheduler
src/pipeline.ts        the autonomous loop (collect → analyse → write → act → follow up → replies → meetings)
src/policy.ts          scoring + guardrails
src/learning.ts        self-training: outcome labels, logistic fit, bounded weight updates, style examples
src/ai/agents.ts       Claude agents: analyst, writer, critic, reply classifier, digest
src/ai/mock.ts         offline heuristics for running without an API key
src/sources/           demo, CSV, Apollo, Brave, LinkedIn Lead Sync
src/channels/          email, LinkedIn, CRM webhook
src/queue.ts           persistent job queue: retries, backoff + jitter, Retry-After, dead-letter
src/store.ts           JSON file or MongoDB
public/index.html      dashboard
```

`npm test` runs a scripted end-to-end check against an isolated data file.
