/**
 * Research list of big Bay Area companies (500+ employees) for warm,
 * human outreach. Big companies rarely answer a cold email to a general
 * inbox; they sponsor through a sponsorship form, a university or student
 * program, a developer relations team, or a giving/community program. So this
 * script does NOT add them to the bot's send list. For each company it finds
 * those pages on the company's own site (and a published partnership email,
 * if there is one) so a teammate knows where to apply or who to ask.
 *
 *   npm run bigcos
 *   npm run bigcos -- --min 2000      (only companies with 2,000+ employees)
 *
 * Source: Wikidata (free public query service, no key): companies with an
 * official website and an employee count whose headquarters city is in the
 * Bay Area. Results go to BIGCOS_CSV_PATH (default data/bigcos.csv, which is
 * git-ignored) and the sheet's "Big companies" tab.
 */
import fs from "node:fs";
import { stringify } from "csv-stringify/sync";
import { USER_AGENT, hostOf } from "../src/osm.js";
import { areaFor, areaOf } from "../src/places.js";
import { pushTab } from "../src/sheet.js";
import { SPONSOR_LOCAL, allowedByRobots, getText, pickEmail } from "../src/web.js";

const OUT_PATH = process.env.BIGCOS_CSV_PATH ?? "data/bigcos.csv";
const WIKIDATA_URL = "https://query.wikidata.org/sparql";
const CONCURRENCY = 4;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const minEmployees = Number(arg("min", "500"));

const CITIES = [
  "San Francisco", "San Jose", "Santa Clara", "Mountain View", "Palo Alto", "Sunnyvale", "Menlo Park",
  "Cupertino", "Redwood City", "Oakland", "Berkeley", "San Mateo", "Fremont", "South San Francisco",
  "Milpitas", "Foster City", "San Carlos", "Emeryville", "Pleasanton", "Los Gatos", "Burlingame",
  "Redwood Shores", "San Ramon", "Brisbane", "Campbell", "Los Altos", "Newark", "Walnut Creek",
  "Dublin", "Livermore", "Hayward", "Alameda", "San Bruno", "Belmont",
];

const QUERY = `SELECT ?c ?cLabel (SAMPLE(?web) AS ?w) (MAX(?emp) AS ?e) (SAMPLE(?n) AS ?h) (SAMPLE(?coord) AS ?pt)
  (GROUP_CONCAT(DISTINCT ?indL; separator="; ") AS ?ind) WHERE {
  VALUES ?n { ${CITIES.map((c) => `"${c}"@en`).join(" ")} }
  ?city rdfs:label ?n ; wdt:P17 wd:Q30 ; wdt:P625 ?coord .
  ?c wdt:P159 ?city ; wdt:P856 ?web ; wdt:P1128 ?emp .
  FILTER(?emp >= ${minEmployees})
  FILTER NOT EXISTS { ?c wdt:P576 [] }
  OPTIONAL { ?c wdt:P452 ?ind . ?ind rdfs:label ?indL . FILTER(LANG(?indL)="en") }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} GROUP BY ?c ?cLabel`;

// Wikidata also lists universities, hospitals and the like; those are not
// sponsor prospects for this list.
const NOT_A_COMPANY = /universit|college|school|hospital|health system|county|city of|government|museum|church/i;
const TECH = /software|semiconductor|internet|computer|technology|electronics|artificial intelligence|video game|cloud|telecom|network|data|devops|security|e-commerce|social media|robot|hardware|search engine/i;

// Pages a teammate should look at, in the order they're most useful.
// Matched against the link's visible text only (paths are too noisy: a
// company's "education" product line is not a student program).
const PAGE_KINDS: [string, RegExp][] = [
  ["sponsorPage", /sponsor(ship)?s?|hackathons?/i],
  ["studentPage", /universit(y|ies)|students?|early[- ]careers?|internships?|campus recruit/i],
  ["developerPage", /^\s*(developers?|developer (program|portal|community|hub)s?)\s*$/i],
  ["givingPage", /foundation|philanthrop|giving|social impact|community (investment|grants?)/i],
];
const LINK = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi;

interface BigCo {
  name: string;
  website: string;
  employees: number;
  city: string;
  area: string;
  industry: string;
  tech: string;
  email: string;
  sponsorPage: string;
  studentPage: string;
  developerPage: string;
  givingPage: string;
  note: string;
  search: string;
}
const COLUMNS: (keyof BigCo)[] = [
  "name", "website", "employees", "city", "area", "industry", "tech", "email",
  "sponsorPage", "studentPage", "developerPage", "givingPage", "note", "search",
];

/** One-click web search for the company's sponsorship channel. */
function searchLink(name: string): string {
  const q = `"${name.replace(/,? (Inc\.?|Ltd\.?|Corporation|Holdings?)$/i, "")}" hackathon sponsorship OR "student hackathon" OR "university relations"`;
  return `https://www.google.com/search?q=${encodeURIComponent(q)}`;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

/** Same company if the link's host shares the site's base domain (e.g. careers.amd.com for amd.com). */
function sameCompany(url: string, host: string): boolean {
  const h = hostOf(url);
  const base = host.split(".").slice(-2).join(".");
  return h === host || h.endsWith(`.${base}`) || h === base;
}

async function research(co: BigCo): Promise<void> {
  const origin = new URL(co.website).origin;
  const host = hostOf(origin);
  if (!(await allowedByRobots(origin, "/"))) {
    co.note = "Site blocks automated visits; use the search link.";
    return;
  }
  const home = await getText(origin);
  if (!home) {
    co.note = "Homepage didn't load for the script; use the search link.";
    return;
  }
  co.email = pickEmail(home, host, SPONSOR_LOCAL, false);
  for (const m of home.matchAll(LINK)) {
    let url: string;
    try {
      url = new URL(m[1], origin).href;
    } catch {
      continue;
    }
    if (!/^https?:/i.test(url) || !sameCompany(url, host)) continue;
    const text = stripTags(m[2]);
    for (const [key, re] of PAGE_KINDS) {
      if (!co[key as keyof BigCo] && re.test(text)) {
        (co as unknown as Record<string, string>)[key] = url;
        break;
      }
    }
  }
  // A sponsorship or contact page may publish the partnership inbox.
  if (!co.email && co.sponsorPage && (await allowedByRobots(origin, new URL(co.sponsorPage).pathname))) {
    const page = await getText(co.sponsorPage);
    if (page) co.email = pickEmail(page, host, SPONSOR_LOCAL, false);
  }
  const found = PAGE_KINDS.filter(([k]) => co[k as keyof BigCo]).length;
  if (!found && !co.email) co.note = "No program pages linked from the homepage; use the search link.";
}

async function main(): Promise<void> {
  console.log(`Asking Wikidata for Bay Area companies with ${minEmployees}+ employees...`);
  const res = await fetch(`${WIKIDATA_URL}?query=${encodeURIComponent(QUERY)}`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/sparql-results+json" },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`Wikidata returned HTTP ${res.status}; try again in a few minutes`);
  const rows = ((await res.json()) as { results: { bindings: Record<string, { value: string }>[] } }).results.bindings;

  const byHost = new Map<string, BigCo>();
  for (const r of rows) {
    const name = r.cLabel?.value ?? "";
    const industry = r.ind?.value ?? "";
    if (!name || /^Q\d+$/.test(name) || NOT_A_COMPANY.test(`${name} ${industry}`)) continue;
    // Several US cities share a name (Newark, Dublin); keep only Bay Area ones.
    const [lon, lat] = (r.pt?.value.match(/-?[\d.]+/g) ?? []).map(Number);
    if (!areaOf(lat, lon)) continue;
    let website: string;
    try {
      website = new URL(r.w.value).origin; // drop country paths like /ja-jp/
    } catch {
      continue;
    }
    const host = hostOf(website);
    const co: BigCo = {
      name,
      website,
      employees: Math.round(Number(r.e.value)),
      city: r.h.value,
      area: areaFor(r.h.value, lat, lon),
      industry,
      tech: TECH.test(`${industry} ${name}`) ? "yes" : "no",
      email: "", sponsorPage: "", studentPage: "", developerPage: "", givingPage: "", note: "",
      search: searchLink(name),
    };
    const prev = byHost.get(host);
    if (!prev || co.employees > prev.employees) byHost.set(host, co);
  }
  const list = [...byHost.values()];
  console.log(`${list.length} companies. Checking their websites for sponsorship, student, developer and giving pages...`);

  const queue = list.slice();
  let done = 0;
  async function worker(): Promise<void> {
    while (queue.length) {
      const co = queue.shift()!;
      await research(co);
      if (++done % 20 === 0) console.log(`  checked ${done}/${list.length}`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  // Tech first (students build with their products), then biggest first.
  list.sort((a, b) => Number(b.tech === "yes") - Number(a.tech === "yes") || b.employees - a.employees);
  fs.writeFileSync(OUT_PATH, stringify(list, { header: true, columns: COLUMNS }));
  const rowsOut = list.map((c) => COLUMNS.map((k) => String(c[k])));
  if (await pushTab("Big companies", COLUMNS, rowsOut, "N")) console.log("Google Sheet updated.");

  const withPage = list.filter((c) => PAGE_KINDS.some(([k]) => c[k as keyof BigCo])).length;
  console.log(
    `Wrote ${list.length} companies to ${OUT_PATH} (${list.filter((c) => c.tech === "yes").length} tech). ` +
      `${withPage} have at least one program page, ${list.filter((c) => c.email).length} a published email.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
