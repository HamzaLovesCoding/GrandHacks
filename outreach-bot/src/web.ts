/** Polite website fetching and email extraction, shared by the scrapers. */
import { companyDomain } from "./contacts.js";
import { USER_AGENT, hostOf } from "./osm.js";

const FETCH_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 1_500_000;

export async function getText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,text/plain" },
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const type = res.headers.get("content-type") ?? "";
    if (!/text\/(html|plain)/i.test(type)) return null;
    const text = await res.text();
    return text.slice(0, MAX_HTML_BYTES);
  } catch {
    return null;
  }
}

/** Minimal robots.txt check: honor "Disallow" rules in the "User-agent: *" group. */
export async function allowedByRobots(origin: string, path: string): Promise<boolean> {
  const robots = await getText(`${origin}/robots.txt`);
  if (!robots) return true;
  let inStarGroup = false;
  for (const rawLine of robots.split(/\r?\n/)) {
    const line = rawLine.split("#")[0].trim();
    const [key, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (/^user-agent$/i.test(key)) inStarGroup = value === "*";
    else if (inStarGroup && /^disallow$/i.test(key) && value && path.startsWith(value)) {
      return false;
    }
  }
  return true;
}

const EMAIL_IN_TEXT = /[a-z0-9._+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
// Never useful for a sponsorship ask: files, vendors, and inboxes for billing,
// security, legal, hiring, press or investors.
const JUNK_EMAIL = /\.(png|jpe?g|gif|svg|webp|css|js)$|@2x|example\.|sentry|wixpress|domain\.com|email\.com|yourname|no-?reply|privacy|legal|abuse|dmca|unsubscribe|webmaster|postmaster|^[0-9a-f]{16,}@|-(jp|cn|kr|de|fr|uk|asia|emea|apac|eu|in)@|^(billing|invoices?|accounts?|payments?|finance|ap|ar|security|trust|compliance|gdpr|dpo|tax\w*|careers|jobs|recruit\w*|talent|hr|people|press|media\w*|pr|investor\w*|ir|vulnerability|bugs?|disclosure|carriers?|vendors?|suppliers?|procurement|invites?|feedback|returns?|shipping)[._@-]/i;
export const SPONSOR_LOCAL = /^(sponsor|partner|marketing|community|devrel|developers?|events?|giving|donations?|hello|hi|info|contact|team|founders?|office)/i;
export const SUPPORT_LOCAL = /^(support|help|care|customer|service|orders?|sales)/i;
const PERSON_LOCAL = /^[a-z]+[._][a-z]+$/;

/**
 * Lower is better: team inboxes that handle partnerships first, then other
 * shared inboxes, then a named person, then support/sales desks.
 */
function emailRank(email: string, preferred: RegExp): number {
  const local = email.split("@")[0];
  if (preferred.test(local)) return 0;
  if (SUPPORT_LOCAL.test(local)) return 3;
  if (PERSON_LOCAL.test(local)) return 2;
  return 1;
}

/**
 * Best email on a page, "" if none. With allowPerson false, named staff
 * addresses (jane.doe@company.com) are skipped; free-mail ones (often a small
 * shop owner's only inbox) are always allowed.
 */
export function pickEmail(html: string, siteHost: string, preferred: RegExp = SPONSOR_LOCAL, allowPerson = true): string {
  const decoded = html
    .replace(/\\u00([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#64;|%40|\[at\]/gi, "@");
  const found = [...new Set((decoded.match(EMAIL_IN_TEXT) ?? []).map((e) => e.toLowerCase()))]
    .filter((e) => !JUNK_EMAIL.test(e))
    .filter((e) => allowPerson || companyDomain(e) === "" || !PERSON_LOCAL.test(e.split("@")[0]));
  // Only the business's own address, or a free-mail one (many small shops use
  // gmail). Anything else on the page is usually a web agency or vendor.
  const own = found.filter((e) => {
    const d = e.split("@")[1];
    return d === siteHost || d.endsWith(`.${siteHost}`) || siteHost.endsWith(`.${d}`) || companyDomain(e) === "";
  });
  own.sort((a, b) => emailRank(a, preferred) - emailRank(b, preferred));
  return own[0] ?? "";
}

const CONTACT_LINK = /href=["']([^"'#]*(?:contact|about|connect|reach)[^"'#]*)["']/i;

/**
 * The public email on a business's own site, "" if none. Takes a partnership
 * inbox from the homepage right away; otherwise also checks a contact/about
 * page and keeps the best one found.
 */
export async function findEmailOnSite(website: string, preferred: RegExp = SPONSOR_LOCAL, allowPerson = true): Promise<string> {
  const start = /^https?:\/\//i.test(website) ? website : `https://${website}`;
  let origin: string;
  try {
    origin = new URL(start).origin;
  } catch {
    return "";
  }
  const host = hostOf(start);
  if (!(await allowedByRobots(origin, "/"))) return "";

  const home = await getText(start);
  if (!home) return "";
  let best = pickEmail(home, host, preferred, allowPerson);
  if (best && emailRank(best, preferred) === 0) return best;

  const link = home.match(CONTACT_LINK)?.[1];
  let linkUrl = "";
  try {
    linkUrl = link ? new URL(link, start).href : "";
  } catch {}
  const candidates = [linkUrl, `${origin}/contact`, `${origin}/contact-us`];
  for (const url of [...new Set(candidates.filter(Boolean))].slice(0, 2)) {
    if (hostOf(url) !== host) continue;
    if (!(await allowedByRobots(origin, new URL(url).pathname))) continue;
    const page = await getText(url);
    const email = page ? pickEmail(page, host, preferred, allowPerson) : "";
    if (email && (!best || emailRank(email, preferred) < emailRank(best, preferred))) best = email;
    if (best && emailRank(best, preferred) === 0) break;
  }
  return best;
}
