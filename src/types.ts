export type Id = string;

export const STAGES = [
  "new", "analyzed", "qualified", "disqualified", "contacted", "replied",
  "meeting", "proposal", "won", "lost", "opted_out",
] as const;
export type Stage = (typeof STAGES)[number];

/** What a source adapter returns. Everything downstream traces back to sourceUrl. */
export interface RawRecord {
  source: string;
  sourceId: string;
  sourceUrl: string;
  collectedAt: string;
  person: { name: string; title?: string; email?: string; linkedinUrl?: string; location?: string };
  company: { name: string; domain?: string; industry?: string; employees?: number };
  post?: { text: string; url: string; publishedAt?: string; linkedinUrn?: string; topics?: string[]; budget?: string; aiChecked?: boolean };
}

export interface Company {
  id: Id; name: string; domain?: string; industry?: string; employees?: number;
  sources: string[]; createdAt: string;
}

export interface ScoreBreakdown {
  serviceFit: number; buyingIntent: number; decisionMaker: number; timing: number; dataConfidence: number;
}

export interface Lead {
  id: Id; companyId: Id; dedupeKey: string;
  name: string; title?: string; email?: string; linkedinUrl?: string; location?: string;
  source: string; sourceUrl: string; collectedAt: string;
  stage: Stage; score?: number; breakdown?: ScoreBreakdown; reasons?: string[];
  /** The weights in force when this lead was scored (they change as the agent learns). */
  weights?: ScoreBreakdown;
  summary?: string; uncertainty?: string; matchedService?: string;
  nextAction?: string; nextActionAt?: string; followUps: number;
  createdAt: string; updatedAt: string;
}

export interface Post {
  id: Id; leadId: Id; sourceId: string; url: string; text: string;
  publishedAt?: string; linkedinUrn?: string; source: string; createdAt: string;
  /** Buyer posts: matched services, stated budget, and what the owner did with it. */
  topics?: string[]; budget?: string; saved?: boolean; hidden?: boolean; aiChecked?: boolean;
}

export interface BuyingSignal {
  id: Id; leadId: Id; type: string; evidence: string; sourceUrl: string; confidence: number; detectedAt: string;
}

export type DraftType = "email" | "follow_up" | "linkedin_comment" | "connection_note" | "reply";
export type DraftStatus = "pending_policy" | "auto_approved" | "needs_review" | "approved" | "rejected" | "sent" | "failed" | "skipped";

export interface Draft {
  id: Id; leadId: Id; type: DraftType; subject?: string; content: string; status: DraftStatus;
  critic?: { approve: boolean; risk: "low" | "medium" | "high"; issues: string[] };
  policyReasons?: string[]; approvedBy?: string; channelRef?: string;
  inReplyTo?: string; sendAfter?: string; createdAt: string; updatedAt: string;
}

export interface Activity {
  id: Id; leadId?: Id; channel: string; action: string; result: string; detail?: string;
  idempotencyKey?: string; at: string;
}

export interface Deal {
  id: Id; leadId: Id; stage: Stage; value: number; expectedCloseDate?: string; outcome?: string; createdAt: string; updatedAt: string;
}

export interface JobRun {
  id: Id; source: string; startedAt: string; finishedAt?: string; status: "ok" | "error" | "skipped";
  fetched: number; created: number; duplicates: number; error?: string; durationMs?: number;
}

export interface Job {
  id: Id; type: string; payload: Record<string, unknown>; idempotencyKey: string;
  status: "queued" | "running" | "done" | "dead"; runAt: string; attempts: number; maxAttempts: number;
  lastError?: string; createdAt: string; updatedAt: string;
}

export interface Notification {
  id: Id; level: "info" | "important" | "critical"; title: string; body: string; leadId?: Id;
  read: boolean; deliveredTo: string[]; at: string;
}

export interface Suppression { id: Id; key: string; reason: string; at: string }

export interface AgentEvent { id: Id; agent: string; kind: string; message: string; leadId?: Id; at: string }

export interface UsageRecord { id: Id; day: string; agent: string; inputTokens: number; outputTokens: number; costUsd: number; at: string }

export interface Collections {
  companies: Company; leads: Lead; posts: Post; signals: BuyingSignal; drafts: Draft;
  activities: Activity; deals: Deal; job_runs: JobRun; jobs: Job; notifications: Notification;
  suppressions: Suppression; events: AgentEvent; usage: UsageRecord; settings: { id: Id; value: unknown };
}
export type CollectionName = keyof Collections;
