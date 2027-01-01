// Source checking for Paylane Verify: does a cited page exist, and does it
// contain the quoted words? Fetches URLs strangers submit, so every hop is
// checked, size and time are bounded, and page content is NEVER returned
// (it could carry instructions aimed at the calling agent).
export const MAX_SOURCES = 5;
const MAX_BYTES = 400_000;
const HOP_TIMEOUT_MS = 6_000;
const MAX_REDIRECTS = 3;
const MIN_QUOTE_CHARS = 12;

export interface SourceInput { url: string; quote?: string }
/** confirmed: loads and contains the quote. reachable: loads, no quote was
 *  given. quote_not_found / unreachable: evidence against the citation.
 *  inconclusive: we could not tell, which is NOT evidence that it is fake. */
export type SourceStatus = 'confirmed' | 'reachable' | 'quote_not_found' | 'unreachable' | 'inconclusive';
export interface SourceResult { url: string; status: SourceStatus; reason: string; httpStatus?: number }

/** Inconclusive reasons that mean OUR fetch never got an answer from
 *  the site (timeout / connection failure), as opposed to the site
 *  answering and the check being unable to judge (403, JS-only page,
 *  quote only in page source, ...). The distinction matters to
 *  retrying callers — the worker's Verify gate treats a
 *  transport-blocked check as "couldn't check" (retryable), never as
 *  a verdict on the work (round-2 fix #3). */
export const TRANSPORT_INCONCLUSIVE_REASONS = new Set(['TIMED_OUT', 'NO_RESPONSE']);

/** HTTP statuses that mean the SITE is having a transient failure
 *  (rate limited / bad gateway / unavailable / gateway timeout), not
 *  that it judged the citation. A source answering one of these is a
 *  transport failure for gate purposes — the check produced no
 *  verdict and must be retryable (round-3 fix #6, probe L). Other
 *  non-OK statuses (401/403/5xx oddballs like 500) stay genuine
 *  inconclusive: the site answered, we could not judge. */
export const TRANSPORT_HTTP_STATUSES = new Set([429, 502, 503, 504]);
export const TRANSPORT_STATUS_REASON = 'SITE_TEMPORARILY_UNAVAILABLE';

/** Why a URL may not be fetched; null = allowed. */
export function urlProblem(raw: string, ownHost?: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return 'NOT_A_URL'; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'ONLY_HTTP_AND_HTTPS';
  if (u.username || u.password) return 'CREDENTIALS_IN_URL';
  if (u.port) return 'CUSTOM_PORT';
  const h = u.hostname.toLowerCase().replace(/\.$/, '');
  // URL() has already normalized forms like 0x7f000001 or 2130706433.
  if (h.startsWith('[') || /^\d+(\.\d+){3}$/.test(h)) return 'IP_ADDRESS';
  if (!h.includes('.') || /(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa|onion)$/.test(h)) return 'PRIVATE_HOST';
  if (ownHost && h === ownHost.toLowerCase()) return 'THIS_SERVICE';
  return null;
}

/** Letters and digits only, so markup, spacing and curly quotes do not
 *  matter; decimal points and minus signs stay so 10.5 never equals 105. */
export function normalizeText(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[\u2012-\u2015\u2212]/g, '-')
    .replace(/(\d)[.,](?=\d)/g, '$1_').replace(/-(?=\d)/g, '~').replace(/[^\p{L}\p{N}_~%]+/gu, '');
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', hellip: '...' };
/** Visible text of an HTML page. Linear scan: no backtracking regex over
 *  attacker-controlled input. */
export function htmlToText(html: string): string {
  const lower = html.toLowerCase();
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    let lt = html.indexOf('<', i);
    while (lt >= 0 && !/[a-z/!?]/i.test(html[lt + 1] ?? '')) lt = html.indexOf('<', lt + 1); // "a < b" is text
    if (lt < 0) { out.push(html.slice(i)); break; }
    out.push(html.slice(i, lt));
    const skip = ['<!--', '<script', '<style', '<noscript', '<template'].find((t) => lower.startsWith(t, lt));
    const close = skip === '<!--' ? '-->' : skip ? `</${skip.slice(1)}` : '>';
    const end = lower.indexOf(close, lt + 1);
    if (end < 0) break;
    i = skip && skip !== '<!--' ? (lower.indexOf('>', end) + 1 || html.length) : end + close.length;
    out.push(' ');
  }
  return out.join('').replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
  });
}

async function readCapped(res: Response): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    size += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (size > MAX_BYTES) { await reader.cancel().catch(() => {}); return { text, truncated: true }; }
  }
}

/** true only when DNS says the name does not exist. Any doubt is false. */
async function domainMissing(host: string): Promise<boolean> {
  try {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`, { headers: { Accept: 'application/dns-json' }, signal: AbortSignal.timeout(3_000) });
    return r.ok && ((await r.json()) as { Status?: number }).Status === 3;
  } catch { return false; }
}

export async function checkSource(input: SourceInput, ownHost?: string): Promise<SourceResult> {
  const say = (status: SourceStatus, reason: string, httpStatus?: number): SourceResult =>
    ({ url: input.url, status, reason, ...(httpStatus ? { httpStatus } : {}) });
  let url = input.url;
  const signal = AbortSignal.timeout(HOP_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const problem = urlProblem(url, ownHost);
      if (problem) return say(hop === 0 && (problem === 'NOT_A_URL' || problem === 'PRIVATE_HOST') ? 'unreachable' : 'inconclusive', `${hop === 0 ? 'URL' : 'REDIRECT'}_NOT_ALLOWED:${problem}`);
      const res = await fetch(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'PaylaneVerify/1.0 (+https://pay-lane.com/docs)', Accept: 'text/html,text/plain,application/json;q=0.9,*/*;q=0.1' } });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        await res.body?.cancel().catch(() => {});
        url = new URL(res.headers.get('location')!, url).toString();
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 404 || res.status === 410) return say('unreachable', 'PAGE_NOT_FOUND', res.status);
        // Transient site failure (429/502/503/504): no verdict was
        // possible — mark it with the transport reason so retrying
        // callers park instead of recording needs_review (round-3 #6).
        if (TRANSPORT_HTTP_STATUSES.has(res.status)) return say('inconclusive', TRANSPORT_STATUS_REASON, res.status);
        // Workers answer 530 for an unresolvable name, but also for outages.
        if (res.status === 530 && (await domainMissing(new URL(url).hostname))) return say('unreachable', 'DOMAIN_DOES_NOT_EXIST');
        return say('inconclusive', 'SITE_REFUSED_OR_FAILED', res.status);
      }
      if (input.quote === undefined) { await res.body?.cancel().catch(() => {}); return say('reachable', 'PAGE_LOADS', res.status); }
      const type = (res.headers.get('content-type') ?? '').toLowerCase();
      if (type && !/text\/|json|xml/.test(type)) { await res.body?.cancel().catch(() => {}); return say('inconclusive', 'UNREADABLE_CONTENT_TYPE', res.status); }
      const { text, truncated } = await readCapped(res);
      const page = normalizeText(/html|xml/.test(type) || !type ? htmlToText(text) : text);
      if (page.includes(normalizeText(input.quote))) return say('confirmed', 'QUOTE_FOUND', res.status);
      // Found only in scripts or markup: the page may show it once it runs.
      if (normalizeText(text).includes(normalizeText(input.quote))) return say('inconclusive', 'QUOTE_ONLY_IN_PAGE_SOURCE', res.status);
      if (truncated) return say('inconclusive', 'PAGE_TOO_LARGE_TO_READ_FULLY', res.status);
      if (page.length < 200) return say('inconclusive', 'PAGE_HAS_LITTLE_TEXT_MAY_NEED_JAVASCRIPT', res.status);
      return say('quote_not_found', 'QUOTE_NOT_ON_PAGE', res.status);
    }
    return say('inconclusive', 'TOO_MANY_REDIRECTS');
  } catch (e: any) {
    if (signal.aborted) return say('inconclusive', 'TIMED_OUT');
    // A thrown error can be the site, the network or our own limits. Only a
    // name that does not exist counts against the citation.
    let host = '';
    try { host = new URL(url).hostname; } catch { return say('inconclusive', 'BAD_REDIRECT'); }
    return (await domainMissing(host)) ? say('unreachable', 'DOMAIN_DOES_NOT_EXIST') : say('inconclusive', 'NO_RESPONSE');
  }
}

/** Shape check for a list of sources; returns the list or an error string. */
export function parseSources(raw: unknown): SourceInput[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return 'sources must be a non-empty array of URLs or {url, quote} objects.';
  if (raw.length > MAX_SOURCES) return `At most ${MAX_SOURCES} sources per call; got ${raw.length}. Check the rest in another call.`;
  const out: SourceInput[] = [];
  for (const [i, s] of raw.entries()) {
    const url = typeof s === 'string' ? s : s?.url;
    const quote = typeof s === 'string' ? undefined : s?.quote;
    if (typeof url !== 'string' || url.length > 2048) return `sources[${i}] needs a url string (max 2048 characters).`;
    if (quote !== undefined && (typeof quote !== 'string' || quote.length > 1000 || normalizeText(quote).length < MIN_QUOTE_CHARS))
      return `sources[${i}].quote must have at least ${MIN_QUOTE_CHARS} letters or digits (max 1000 characters): a shorter quote matches almost any page.`;
    out.push({ url, ...(quote !== undefined ? { quote } : {}) });
  }
  return out;
}
export const checkSources = (list: SourceInput[], ownHost?: string) => Promise.all(list.map((s) => checkSource(s, ownHost)));
