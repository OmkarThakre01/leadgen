import { EventEmitter } from "node:events";
import { store, newId, now } from "./store.js";
import type { AgentEvent } from "./types.js";

/** Everything the agents do is published here: saved for audit and streamed live to the dashboard. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export async function log(agent: string, kind: string, message: string, leadId?: string) {
  const e: AgentEvent = { id: newId(), agent, kind, message, leadId, at: now() };
  await store.put("events", e);
  bus.emit("event", e);
  console.log(`[${e.at.slice(11, 19)}] ${agent.padEnd(10)} ${kind.padEnd(12)} ${message}`);
  return e;
}
