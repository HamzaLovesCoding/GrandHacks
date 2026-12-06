/**
 * Find tech startup sponsor leads: active Y Combinator companies based in the
 * Bay Area, from the free public YC directory mirror (yc-oss, no key), then
 * the public email on each company's own website. New leads go into the
 * contact CSV as not_sent, with the same no-duplicate-company rule as the
 * other scrapers.
 *
 *   npm run startups -- --limit 300
 *   npm run startups -- --limit 50 --dry
 *
 * Startups that build things students can use (AI, developer tools, APIs,
 * hardware, robotics) are marked "Top" so the bot emails them before anyone
 * else. Sites already checked are remembered in data/.scrape-cache.json.
 */
import fs from "node:fs";
import { CONTACTS_CSV_PATH } from "../src/config.js";
import { companyDomain, loadContacts, mergeContacts, saveContacts } from "../src/contacts.js";
import { USER_AGENT, hostOf } from "../src/osm.js";
import { areaFor, fitRank } from "../src/places.js";
import { pushContacts } from "../src/sheet.js";
import { SPONSOR_LOCAL, SUPPORT_LOCAL, findEmailOnSite } from "../src/web.js";

const YC_URL = "https://yc-oss.github.io/api/companies/all.json";
const CACHE_PATH = "data/.scrape-cache.json";
const CONCURRENCY = 6;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const limit = Number(arg("limit", "200"));
const dry = process.argv.includes("--dry");

interface YcCompany {
  name: string;
  website?: string;
  all_locations?: string;
  status?: string;
  nonprofit?: boolean;
  industry?: string;
  subindustry?: string;
  industries?: string[];
  tags?: string[];
  team_size?: number | null;
  isHiring?: boolean;
}

// Products students can build with at a hackathon, so a prize or credits
// gets the company real use, not just a logo. Plain "AI" is not enough: most
// YC startups now list it.
const BUILDABLE = /developer tools|devops|\bapi\b|open source|infrastructure|databases?|robotics|hardware|drones|iot|computer vision|gaming|edtech/i;
const HARDWARE = /robotics|hardware|drones|iot|semiconductors?|electronics/i;
// Nothing a student hackathon should promote to minors.
const SKIP = /alcohol|tobacco|cannabis|vaping|gambling|betting|adult|dating/i;

/** The first Bay Area city in YC's "City, ST, Country; City, ..." location list. */
function bayCity(locations: string): { city: string; area: string } | null {
  for (const loc of locations.split(";")) {
    const city = loc.split(",")[0].trim();
    const area = areaFor(city, NaN, NaN);
    if (area && /\bCA\b/.test(loc)) return { city, area };
  }
  return null;
}

function classifyStartup(c: YcCompany): { sponsorFit: string; ask: string } {
  const text = [c.industry, c.subindustry, ...(c.industries ?? []), ...(c.tags ?? [])].join(" | ");
  const ask = HARDWARE.test(text) ? "Hardware, credits or prizes" : "Cash, credits or prizes";
  // A builder tool with a real team, or any startup big enough to have a budget.
  const team = c.team_size ?? 0;
  const top = (BUILDABLE.test(text) && team >= 10) || team >= 100;
  return { sponsorFit: top ? "Top" : "High", ask };
}

function loadCache(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return {};
  }
}

async function main(): Promise<void> {
  console.log("Downloading the YC company directory...");
  const res = await fetch(YC_URL, { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) throw new Error(`YC directory returned HTTP ${res.status}`);
  const all = (await res.json()) as YcCompany[];

  const contacts = loadContacts(CONTACTS_CSV_PATH);
  const knownDomains = new Set(contacts.map((c) => companyDomain(c.email)).filter(Boolean));
  const cache = loadCache();

  type Candidate = { host: string; c: YcCompany; city: string; area: string; sponsorFit: string; ask: string };
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const c of all) {
    if (c.status !== "Active" || c.nonprofit || !c.website) continue;
    const text = [c.industry, c.subindustry, ...(c.tags ?? [])].join(" ");
    if (SKIP.test(text)) continue;
    const where = bayCity(c.all_locations ?? "");
    if (!where) continue;
    const host = hostOf(c.website);
    if (!host || seen.has(host) || knownDomains.has(host) || host in cache) continue;
    seen.add(host);
    candidates.push({ host, c, ...where, ...classifyStartup(c) });
  }
  // Top fit first, then bigger teams (more likely to have a budget), hiring first.
  candidates.sort(
    (a, b) =>
      fitRank(a.sponsorFit) - fitRank(b.sponsorFit) ||
      (b.c.team_size ?? 0) - (a.c.team_size ?? 0) ||
      Number(b.c.isHiring ?? false) - Number(a.c.isHiring ?? false),
  );
  const top = candidates.filter((x) => x.sponsorFit === "Top").length;
  console.log(`${candidates.length} active Bay Area YC startups to check (${top} Top fit).`);

  const leads: Parameters<typeof mergeContacts>[1] = [];
  const queue = candidates.slice();
  let checked = 0;
  const enough = () => mergeContacts(contacts.map((c) => ({ ...c })), leads).added.length >= limit;

  async function worker(): Promise<void> {
    while (queue.length && !enough()) {
      const x = queue.shift()!;
      // Named staff at a startup are not who handles sponsorships; skip them.
      const email = await findEmailOnSite(x.c.website!, SPONSOR_LOCAL, false);
      cache[x.host] = email;
      checked++;
      // A company never uses a personal Gmail as its inbox; that's someone
      // quoted on the page.
      if (email && companyDomain(email) !== "") {
        // Only a support or sales desk listed: still worth an email, but after
        // startups with a founder, team or partnership inbox.
        const deskOnly = SUPPORT_LOCAL.test(email.split("@")[0]);
        leads.push({
          name: x.c.name,
          email,
          area: x.area,
          city: x.city,
          type: "Tech startup",
          sponsorFit: deskOnly && x.sponsorFit === "Top" ? "High" : x.sponsorFit,
          ask: x.ask,
        });
      }
      if (checked % 25 === 0) {
        console.log(`  checked ${checked} sites, ${leads.length} emails found so far`);
        if (!dry) fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const result = mergeContacts(contacts, leads);
  const extra = result.added.slice(limit);
  for (const c of extra) contacts.splice(contacts.indexOf(c), 1);
  const added = result.added.length - extra.length;

  if (dry) {
    for (const c of result.added.slice(0, 15)) console.log(`  ${c.sponsorFit.padEnd(4)} ${c.name} <${c.email}> ${c.city}`);
  } else {
    saveContacts(CONTACTS_CSV_PATH, contacts);
    fs.writeFileSync(CACHE_PATH, JSON.stringify(cache));
    if (await pushContacts(contacts)) console.log("Google Sheet updated.");
  }
  console.log(
    `${dry ? "[dry] " : ""}Checked ${checked} startup websites. Added ${added} new lead(s) ` +
      `(${result.added.slice(0, added).filter((c) => c.sponsorFit === "Top").length} Top fit), ` +
      `skipped ${result.skippedDuplicate} duplicate(s) and ${result.skippedInvalid} invalid. ` +
      `${CONTACTS_CSV_PATH} now has ${contacts.length} contact(s).`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
