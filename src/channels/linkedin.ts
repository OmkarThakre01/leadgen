import { config } from "../config.js";

/**
 * LinkedIn actions go only through LinkedIn's official API with the permissions your app was granted.
 * Commenting on a post requires an approved product (e.g. Community Management API) and the post URN.
 * Without that, comments are handed to a human as a one-click "ready to post" item — no scraping,
 * no browser automation, which would violate LinkedIn's terms and risk the company account.
 */
export const linkedinCommentsLive = () =>
  config.mode === "live" && config.channels.linkedinCommentsEnabled && !!config.sources.linkedinAccessToken;

export async function postComment(postUrn: string, authorUrn: string, text: string) {
  const r = await fetch(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}/comments`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.sources.linkedinAccessToken}`,
      "linkedin-version": "202509", "x-restli-protocol-version": "2.0.0", "content-type": "application/json",
    },
    body: JSON.stringify({ actor: authorUrn, object: postUrn, message: { text } }),
  });
  if (!r.ok) throw new Error(`LinkedIn comment failed: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.headers.get("x-restli-id") ?? "ok";
}
