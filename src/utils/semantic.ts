// Semantic validation layer (2026-12-28) — schema compliance is not
// semantic correctness. A research deliverable can be perfect JSON and
// still be stale, uncited, internally inconsistent, or padded thin.
// Buyers commit deterministic semantic gates alongside the JSON Schema,
// either embedded in the schema as `x-paylane-semantic` (hashed with the
// schema, enforced on every settle/release path via deliverableErrors)
// or passed as `semantic` to POST /validate.
//
// Deterministic only: no LLM judging, no network fetches. Citations are
// checked for presence/shape/domain diversity, never fetched. Freshness
// compares a deliverable timestamp against now (injectable for tests).
export interface SemanticError { instancePath: string; keyword: string; message: string }

const MAX_RULES = 32;
const PATH_RE = /^\$?(?:\.[A-Za-z0-9_-]+|\[\d+\]|\[\*\])*$/;

export function getPath(data: unknown, path: string): unknown[] {
  // Returns all values at path; [*] expands arrays.
  let cur: unknown[] = [data];
  const tokens = path.replace(/^\$/, '').match(/\.[A-Za-z0-9_-]+|\[\d+\]|\[\*\]/g) ?? [];
  for (const t of tokens) {
    const next: unknown[] = [];
    for (const v of cur) {
      if (t === '[*]') { if (Array.isArray(v)) next.push(...v); }
      else if (t.startsWith('[')) { const i = Number(t.slice(1, -1)); if (Array.isArray(v) && i < v.length) next.push(v[i]); }
      else { const k = t.slice(1); if (v && typeof v === 'object' && !Array.isArray(v) && k in (v as any)) next.push((v as any)[k]); }
    }
    cur = next;
  }
  return cur;
}
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Structural check of a semantic rule block; null = acceptable. */
export function semanticProblem(rules: unknown): string | null {
  if (rules === undefined) return null;
  if (!isObj(rules)) return 'x-paylane-semantic must be an object.';
  const allowed = new Set(['citations', 'freshness', 'numericRanges', 'crossField', 'minLength', 'requiredTerms']);
  for (const k of Object.keys(rules)) if (!allowed.has(k)) return `Unknown semantic rule "${k}". Allowed: ${[...allowed].join(', ')}.`;
  let count = 0;
  const pathOk = (p: unknown) => typeof p === 'string' && p.length <= 200 && PATH_RE.test(p);
  const arr = (v: unknown, name: string) => {
    if (v === undefined) return null;
    if (!Array.isArray(v) || v.length > MAX_RULES) return `semantic.${name} must be an array of at most ${MAX_RULES} rules.`;
    count += v.length; return null;
  };
  for (const n of ['numericRanges', 'crossField', 'minLength', 'requiredTerms']) { const e = arr(rules[n], n); if (e) return e; }
  if (rules.citations !== undefined) {
    count++;
    const c = rules.citations;
    if (!isObj(c) || !pathOk(c.path) || !Number.isInteger(c.min) || c.min < 1 || c.min > 100) return 'semantic.citations needs {path, min:1..100, requireUrl?, minDistinctDomains?}.';
    if (c.minDistinctDomains !== undefined && (!Number.isInteger(c.minDistinctDomains) || c.minDistinctDomains < 1)) return 'semantic.citations.minDistinctDomains must be a positive integer.';
  }
  if (rules.freshness !== undefined) {
    count++;
    const f = rules.freshness;
    if (!isObj(f) || !pathOk(f.path) || !isNum(f.maxAgeSeconds) || f.maxAgeSeconds <= 0) return 'semantic.freshness needs {path, maxAgeSeconds>0, maxFutureSeconds?}.';
  }
  for (const r of rules.numericRanges ?? []) if (!isObj(r) || !pathOk(r.path) || (r.min === undefined && r.max === undefined) || (r.min !== undefined && !isNum(r.min)) || (r.max !== undefined && !isNum(r.max))) return 'semantic.numericRanges[] needs {path, min?/max?}.';
  for (const r of rules.crossField ?? []) {
    if (!isObj(r) || !['sumEquals', 'lte', 'gte', 'equals'].includes(r.type) || !Array.isArray(r.paths) || r.paths.length < 1 || r.paths.length > 16 || (r.type !== 'sumEquals' && r.paths.length < 2) || !r.paths.every(pathOk)) return 'semantic.crossField[] needs {type:sumEquals|lte|gte|equals, paths:[2..16], target?, tolerance?}.';
    if (r.type === 'sumEquals' && !pathOk(r.target)) return 'semantic.crossField sumEquals needs a target path.';
  }
  for (const r of rules.minLength ?? []) if (!isObj(r) || !pathOk(r.path) || (r.minChars === undefined && r.minWords === undefined && r.minItems === undefined)) return 'semantic.minLength[] needs {path, minChars?/minWords?/minItems?}.';
  for (const r of rules.requiredTerms ?? []) if (!isObj(r) || !pathOk(r.path) || !Array.isArray(r.terms) || !r.terms.length || r.terms.length > 32 || !r.terms.every((t: unknown) => typeof t === 'string' && t.length <= 100)) return 'semantic.requiredTerms[] needs {path, terms:[1..32 strings]}.';
  if (count > MAX_RULES) return `Too many semantic rules (max ${MAX_RULES}).`;
  return null;
}

function parseTime(v: unknown): number | null {
  if (isNum(v)) return v > 1e12 ? v / 1000 : v; // epoch s or ms
  if (typeof v === 'string') { const t = Date.parse(v); return Number.isNaN(t) ? null : t / 1000; }
  return null;
}

/** Run semantic gates. Empty array = pass. */
export function semanticErrors(rules: unknown, data: unknown, nowSeconds = Math.floor(Date.now() / 1000)): SemanticError[] {
  if (!isObj(rules)) return [];
  const errs: SemanticError[] = [];
  const err = (path: string, kw: string, message: string) => errs.push({ instancePath: path, keyword: `semantic:${kw}`, message });

  if (rules.citations) {
    const { path, min, requireUrl = true, minDistinctDomains } = rules.citations;
    const vals = getPath(data, path).flatMap((v) => (Array.isArray(v) ? v : [v]));
    const urls: string[] = [];
    for (const v of vals) {
      const s = typeof v === 'string' ? v : isObj(v) ? (v.url ?? v.href ?? v.source) : null;
      if (typeof s === 'string') { try { const u = new URL(s); if (u.protocol === 'https:' || u.protocol === 'http:') urls.push(u.hostname.toLowerCase()); } catch { /* not a URL */ } }
    }
    const counted = requireUrl ? urls.length : vals.length;
    if (counted < min) err(path, 'citations', `requires at least ${min} citation${requireUrl ? ' URL' : ''}s at ${path}, found ${counted}.`);
    if (minDistinctDomains && new Set(urls).size < minDistinctDomains) err(path, 'citations', `requires citations from at least ${minDistinctDomains} distinct domains, found ${new Set(urls).size}.`);
  }
  if (rules.freshness) {
    const { path, maxAgeSeconds, maxFutureSeconds = 3600 } = rules.freshness;
    const vals = getPath(data, path);
    if (!vals.length) err(path, 'freshness', `missing timestamp at ${path}.`);
    for (const v of vals) {
      const t = parseTime(v);
      if (t === null) { err(path, 'freshness', `unparseable timestamp at ${path}.`); continue; }
      if (nowSeconds - t > maxAgeSeconds) err(path, 'freshness', `stale: ${Math.floor(nowSeconds - t)}s old, max ${maxAgeSeconds}s.`);
      if (t - nowSeconds > maxFutureSeconds) err(path, 'freshness', `timestamp is ${Math.floor(t - nowSeconds)}s in the future.`);
    }
  }
  for (const r of rules.numericRanges ?? []) {
    const vals = getPath(data, r.path);
    if (!vals.length) { err(r.path, 'numericRange', `missing value at ${r.path}.`); continue; }
    for (const v of vals) {
      if (!isNum(v)) { err(r.path, 'numericRange', `not a number at ${r.path}.`); continue; }
      if (r.min !== undefined && v < r.min) err(r.path, 'numericRange', `${v} below min ${r.min}.`);
      if (r.max !== undefined && v > r.max) err(r.path, 'numericRange', `${v} above max ${r.max}.`);
    }
  }
  for (const r of rules.crossField ?? []) {
    const tol = isNum(r.tolerance) ? r.tolerance : 0;
    const nums = r.type === 'sumEquals'
      ? r.paths.flatMap((p: string) => getPath(data, p))
      : r.paths.map((p: string) => getPath(data, p)[0]);
    if (!nums.every(isNum)) { err(r.paths.join(','), 'crossField', 'cross-field paths must all resolve to numbers.'); continue; }
    if (r.type === 'sumEquals') {
      const target = getPath(data, r.target)[0];
      const sum = nums.reduce((a: number, b: number) => a + b, 0);
      if (!isNum(target) || Math.abs(sum - target) > tol) err(r.target, 'crossField', `sum ${sum} != ${r.target} ${String(target)} (tolerance ${tol}).`);
    } else if (r.type === 'lte' && !(nums[0] <= nums[1] + tol)) err(r.paths[0], 'crossField', `${r.paths[0]} (${nums[0]}) must be <= ${r.paths[1]} (${nums[1]}).`);
    else if (r.type === 'gte' && !(nums[0] >= nums[1] - tol)) err(r.paths[0], 'crossField', `${r.paths[0]} (${nums[0]}) must be >= ${r.paths[1]} (${nums[1]}).`);
    else if (r.type === 'equals' && Math.abs(nums[0] - nums[1]) > tol) err(r.paths[0], 'crossField', `${r.paths[0]} (${nums[0]}) != ${r.paths[1]} (${nums[1]}).`);
  }
  for (const r of rules.minLength ?? []) {
    const vals = getPath(data, r.path);
    if (!vals.length) { err(r.path, 'minLength', `missing value at ${r.path}.`); continue; }
    for (const v of vals) {
      if (r.minItems !== undefined && (!Array.isArray(v) || v.length < r.minItems)) err(r.path, 'minLength', `requires at least ${r.minItems} items.`);
      if (r.minChars !== undefined && (typeof v !== 'string' || v.trim().length < r.minChars)) err(r.path, 'minLength', `requires at least ${r.minChars} characters.`);
      if (r.minWords !== undefined && (typeof v !== 'string' || v.trim().split(/\s+/).filter(Boolean).length < r.minWords)) err(r.path, 'minLength', `requires at least ${r.minWords} words.`);
    }
  }
  for (const r of rules.requiredTerms ?? []) {
    const vals = getPath(data, r.path);
    const hay = vals.filter((v) => typeof v === 'string').join('\n').toLowerCase();
    for (const term of r.terms) if (!hay.includes(term.toLowerCase())) err(r.path, 'requiredTerms', `missing required term "${term}".`);
  }
  return errs;
}

export const SEMANTIC_EXAMPLE = {
  citations: { path: '$.sources', min: 3, requireUrl: true, minDistinctDomains: 2 },
  freshness: { path: '$.asOf', maxAgeSeconds: 604800 },
  numericRanges: [{ path: '$.confidence', min: 0, max: 1 }],
  crossField: [{ type: 'sumEquals', paths: ['$.parts[*]'], target: '$.total', tolerance: 0.01 }],
  minLength: [{ path: '$.summary', minWords: 50 }],
  requiredTerms: [{ path: '$.summary', terms: ['risks'] }]
};
