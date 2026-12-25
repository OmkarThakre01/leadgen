import { now } from "../store.js";
import type { RawRecord } from "../types.js";

// Fictional people and companies (example.com domains) covering positive, negative,
// irrelevant, duplicate and ambiguous cases, as the PoC test plan requires.
const POOL: [string, string, string, string, string, number, string][] = [
  ["Priya Nair", "Founder", "Saffron & Sage", "retail", "saffronsage.example.com", 12, "Super excited to share that we're launching our online store next month! Moving our boutique spice line from markets to a proper D2C shop."],
  ["Marcus Lee", "CEO", "Northpeak Gear", "consumer goods", "northpeak.example.com", 45, "We are looking for an agency to rebuild our e-commerce site before the holiday season. Recommendations welcome."],
  ["Elena Rossi", "Head of Ecommerce", "Vela Home", "e-commerce", "velahome.example.com", 80, "Our checkout conversion dropped after the last theme update and mobile pages feel slow. Time to fix it properly."],
  ["Tom Becker", "CTO", "Ledgerly", "saas", "ledgerly.example.com", 30, "We just raised our seed round and are hiring a senior full-stack engineer to speed up product development."],
  ["Aisha Khan", "Co-Founder", "Bloom Basket", "d2c", "bloombasket.example.com", 8, "Still running orders out of spreadsheets and it's getting painful. Need to automate fulfilment before we scale."],
  ["Jake Turner", "Software Developer", "Freelance", "it services", "", 1, "Open to work! Looking for a job as a React developer, DM me."],
  ["Sofia Martins", "Marketing Manager", "Pixel Forge Agency", "marketing", "pixelforge.example.com", 25, "Our agency just delivered three Shopify launches this quarter. Proud of the team!"],
  ["Daniel Kim", "VP Marketing", "Brightside Pets", "retail", "brightside.example.com", 120, "Great conference this week. Lots of interesting conversations about community."],
  ["Hannah Schmidt", "COO", "Alpenroot Teas", "consumer goods", "alpenroot.example.com", 18, "Going live with our new website and wholesale portal in two weeks. Nervous and excited!"],
  ["Ravi Patel", "Founder", "Kiteway Travel", "travel", "kiteway.example.com", 6, "Thinking about whether we need an app or just a better site. Anyone have a developer partner they'd recommend?"],
  ["Lucy Grant", "Head of Growth", "Oat & Ember", "d2c", "oatember.example.com", 40, "Cart abandonment is our biggest leak right now. Testing new checkout flows next sprint."],
  ["Omar Haddad", "Founder", "Cedar Craft", "e-commerce", "cedarcraft.example.com", 4, "Launching our handmade furniture shop online soon. Need a developer who understands Shopify."],
];

let cursor = 0;
export function demoBatch(): RawRecord[] {
  const n = 2 + Math.floor(Math.random() * 3);
  const out: RawRecord[] = [];
  for (let i = 0; i < n; i++) {
    // Occasionally re-emit an earlier record to exercise deduplication.
    const idx = Math.random() < 0.2 && cursor > 0 ? Math.floor(Math.random() * cursor) : cursor++ % POOL.length;
    const [name, title, company, industry, domain, employees, text] = POOL[idx % POOL.length];
    const slug = name.toLowerCase().replace(/\W+/g, "-");
    const url = `https://www.linkedin.com/posts/${slug}-demo-${idx % POOL.length}`;
    out.push({
      source: "demo", sourceId: `demo-${idx % POOL.length}`, sourceUrl: url, collectedAt: now(),
      person: { name, title, email: domain ? `${slug.split("-")[0]}@${domain}` : undefined, linkedinUrl: `https://www.linkedin.com/in/${slug}-demo` },
      company: { name: company, domain: domain || undefined, industry, employees },
      post: { text, url, publishedAt: new Date(Date.now() - Math.random() * 5 * 86_400_000).toISOString() },
    });
  }
  return out;
}

/** Fictional replies, used in demo mode to exercise the reply-handling loop. */
export const DEMO_REPLIES = {
  positive: [
    "Hi, thanks for reaching out — yes, this is timely. Happy to have a quick call next week.",
    "Interesting. What would something like this typically cost?",
  ],
  negative: [
    "Not interested, thanks.",
    "I'm out of the office until Monday with limited access to email.",
    "Please unsubscribe me from your list.",
    "We're focused on other things this quarter, maybe later.",
  ],
};
