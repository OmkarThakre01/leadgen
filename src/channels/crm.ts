import { config } from "../config.js";

/** Mirrors lead/deal changes to an external CRM or automation tool (HubSpot, Pipedrive, Zapier, Make, n8n…). */
export async function pushToCrm(event: string, data: unknown) {
  if (!config.channels.crmWebhook) return;
  try {
    await fetch(config.channels.crmWebhook, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, data, at: new Date().toISOString() }), signal: AbortSignal.timeout(10_000),
    });
  } catch (e) { console.error("CRM webhook failed:", (e as Error).message); }
}
