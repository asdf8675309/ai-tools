// Open WebUI "External" content extraction engine: PUT /process with the raw file bytes.
// Admin uploads (curated knowledge, re-ingests) go to LlamaParse; everyone else's go to LiteParse
// on this host, so routine chat attachments never cost credits. Plain-text formats are decoded here.
import { access, constants, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LLAMA_KEY = process.env.LLAMA_CLOUD_API_KEY ?? '';
const API_KEY = process.env.PARSER_API_KEY ?? '';
const TIER = process.env.LLAMA_TIER ?? 'cost_effective';
const VERSION = process.env.LLAMA_VERSION ?? 'latest';
const LLAMA_ROLES = new Set((process.env.LLAMA_ROLES ?? 'admin').split(',').map(s => s.trim().toLowerCase()));
// "*" sends every upload to LlamaParse, including ones that arrive without the role header.
export const llamaForRole = (role: string, roles: Set<string> = LLAMA_ROLES) => roles.has('*') || (role !== '' && roles.has(role));
// A bad number (NaN, 0) would leave every request waiting for a slot that never frees.
const posInt = (name: string, dflt: number) => {
  const n = Number(process.env[name] ?? dflt);
  if (Number.isInteger(n) && n > 0) return n;
  console.log(JSON.stringify({ badSetting: name, value: process.env[name], using: dflt }));
  return dflt;
};
const JOB_LIMIT_MS = posInt('JOB_LIMIT_MS', 20 * 60_000);
const LLAMA_SLOTS = posInt('LLAMA_SLOTS', 8);
const LOCAL_SLOTS = posInt('LOCAL_SLOTS', 3);
const LLAMA = 'https://api.cloud.llamaindex.ai/api/v2/parse';
const LIT = join(import.meta.dir, 'node_modules/.bin/lit');

const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'xml', 'yaml', 'yml', 'log', 'ini', 'toml', 'sql', 'py', 'ts', 'js', 'sh', 'ps1', 'bat', 'cfg', 'conf']);

type Doc = { page_content: string; metadata: Record<string, unknown> };
const log = (o: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...o }));

// Bulk uploads arrive as many simultaneous PUTs; these keep LlamaParse jobs and local CPU work bounded.
class Slots {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--; else await new Promise<void>(r => this.waiting.push(r));
    try { return await fn(); } finally { const next = this.waiting.shift(); if (next) next(); else this.free++; }
  }
  get queued() { return this.waiting.length; }
}
const llamaSlots = new Slots(LLAMA_SLOTS);
const localSlots = new Slots(LOCAL_SLOTS);

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const retryable = (e: unknown) => !(e instanceof HttpError) || e.status === 408 || e.status === 429 || e.status >= 500;
// Creating a job is billed once accepted. A timeout, dropped connection or 500 may mean it was accepted, and a retry
// would pay twice and orphan the first job at the vendor, so only answers that mean "not taken" are retried.
const createRetryable = (e: unknown) => e instanceof HttpError && [429, 502, 503, 504].includes(e.status);

// LlamaParse sends no Retry-After, so 429s, 5xx and network errors back off exponentially with full jitter.
async function withBackoff<T>(what: string, fn: () => Promise<T>, attempts = 6, canRetry = retryable): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i + 1 >= attempts || !canRetry(e)) throw e;
      const ms = Math.random() * Math.min(60_000, 1000 * 2 ** i);
      log({ retry: what, attempt: i + 1, waitMs: Math.round(ms), error: String(e).slice(0, 200) });
      await Bun.sleep(ms);
    }
  }
}

async function call(url: string, init: RequestInit, timeoutMs = 60_000): Promise<Response> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new HttpError(r.status, `${init.method ?? 'GET'} ${new URL(url).pathname} ${r.status} ${(await r.text()).slice(0, 300)}`);
  return r;
}

// Only real tag shapes are stripped, so "thickness < 5 mm, > 8 mm" survives. Entities are left for
// unescapeEntities, which runs once over the whole page, so "&amp;lt;" is never decoded twice.
const decode = (s: string) => s
  .replace(/<br\s*\/?>/gi, ' ').replace(/<\/?[a-z][a-z0-9]*(\s[^<>]*)?\/?>/gi, '')
  .replace(/\s+/g, ' ').trim();

const rowLines = (header: string[], rows: string[][], prefix: string[] = []) => rows
  .map((r, i) => [...(prefix[i] ? [prefix[i]] : []), ...r.map((c, j) => (c ? (header[j] ? `${header[j]}: ${c}` : c) : '')).filter(Boolean)])
  .filter(c => c.length).map(c => `- ${c.join('; ')}`).join('\n');

// A group header ("Options" spanning A, B, C) over a row of column names: without merging them,
// option-matrix marks (●) lose the name of the option they mark.
const mergeHeaders = (heads: string[][]) => {
  const width = Math.max(0, ...heads.map(h => h.length));
  return Array.from({ length: width }, (_, j) => [...new Set(heads.map(h => h[j] ?? '').filter(Boolean))].join(' '));
};
const fillRight = (h: string[]) => { let last = ''; return h.map((c, j) => (c ? (last = c) : j > 0 ? last : '')); };
// A sub-header row: no row label in the first column and every other cell a short label, not a mark.
const isSubHeader = (r: string[]) => !r[0] && r.slice(1).filter(Boolean).length >= 2
  && r.slice(1).every(c => !c || (/[A-Za-z]/.test(c) && c.length <= 24));

// A table split across chunks loses its header row, so every row is written with its own column names.
type Cell = { th: boolean; span: number; text: string; group: string };
// Cells laid onto a grid: colspan fills columns to the right, rowspan carries a cell down into the rows below,
// so every value lands under its own column.
function tableGrid(html: string): Cell[][] {
  const carry: { cell: Cell; left: number }[] = [];
  return [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(r => {
    const out: Cell[] = [];
    const takeCarried = () => { while (carry[out.length]?.left > 0) { carry[out.length].left--; out.push(carry[out.length].cell); } };
    for (const c of r[1].matchAll(/<t([hd])([^>]*)>([\s\S]*?)<\/t[hd]>/gi)) {
      takeCarried();
      const span = Number(/colspan="?(\d+)/i.exec(c[2])?.[1] ?? 1), down = Number(/rowspan="?(\d+)/i.exec(c[2])?.[1] ?? 1);
      const text = decode(c[3]), th = c[1].toLowerCase() === 'h';
      for (let i = 0; i < span; i++) {
        const cell = { th, span, text: i === 0 ? text : '', group: text };
        if (down > 1) carry[out.length] = { cell, left: down - 1 };
        out.push(cell);
      }
    }
    takeCarried();
    // A short row still uses up the carried cells to its right, padded, so they never leak into a later row.
    for (let j = out.length; j < carry.length; j++) if (carry[j]?.left > 0) {
      while (out.length < j) out.push({ th: false, span: 1, text: '', group: '' });
      carry[j].left--; out.push(carry[j].cell);
    }
    return out;
  });
}

// A <td> first row counts as the header only when it clearly is one: 3+ columns, every cell a short label with no digits.
// Two-column key/value tables ("Size | 2-5") are left alone.
const looksLikeHeader = (r: string[]) => r.length >= 3 && r.every(c => c && c.length <= 32 && /[A-Za-z]/.test(c) && !/\d/.test(c));

export function htmlTableToLines(html: string): string {
  const rows = tableGrid(html);
  if (!rows.length) return decode(html);
  const texts = rows.map(r => r.map(c => c.text));
  // A header row is all <th>; a body row may still use <th> for its row label.
  const allHeader = (r: Cell[]) => r.some(c => c.th) && r.every(c => c.th || !c.text);
  // A full-width all-<th> row with one label below the column names is a section heading ("Gizmos", "Widgets"):
  // it is carried onto the rows below it instead of being merged into the header or read as data.
  const isSection = (i: number) => allHeader(rows[i]) && new Set(texts[i].filter(Boolean)).size === 1 && texts[i].filter(Boolean).length === 1;
  let hi = rows.findIndex(allHeader), end = hi + 1;
  if (hi < 0) {
    if (rows.length < 2 || !looksLikeHeader(texts[0])) return rowLines([], texts);
    hi = 0; end = 1;
  }
  while (end < rows.length && ((allHeader(rows[end]) && !isSection(end))
    || (end + 1 < rows.length && rows[end - 1].some(c => c.span > 1) && isSubHeader(texts[end])))) end++;
  const header = mergeHeaders(rows.slice(hi, end).map(r => r.map(c => (c.span > 1 ? c.group : c.text))));
  // Rows above the header get no column names.
  const body: string[][] = [], prefix: string[] = [];
  let section = '';
  for (let i = end; i < rows.length; i++) {
    if (isSection(i)) { section = texts[i].find(Boolean)!; continue; }
    body.push(texts[i]); prefix.push(section);
  }
  return [rowLines([], texts.slice(0, hi)), rowLines(header, body, prefix)].filter(Boolean).join('\n');
}

export function mdTablesToLines(md: string): string {
  const lines = md.split('\n'), out: string[] = [];
  const cells = (l: string) => l.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\|/.test(lines[i]) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
      let header = cells(lines[i]); const rows: string[][] = [];
      for (i += 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) rows.push(cells(lines[i]));
      if (rows.length > 1 && header.some(c => !c) && isSubHeader(rows[0])) header = mergeHeaders([fillRight(header), rows.shift()!]);
      i--; out.push(rowLines(header, rows));
    } else out.push(lines[i]);
  }
  return out.join('\n');
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
// One pass, so "&amp;lt;" becomes "&lt;" and is not decoded twice.
export const unescapeEntities = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e: string) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const hex = e[1].toLowerCase() === 'x', n = parseInt(e.slice(hex ? 2 : 1), hex ? 16 : 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

export const flattenTables = (md: string) => unescapeEntities(mdTablesToLines(md.replace(/<table[\s\S]*?<\/table>/gi, t => `\n${htmlTableToLines(t)}\n`)));

type LlamaPage = { page_number?: number; markdown?: string };
const pagesToDocs = (pages: LlamaPage[]) => pages
  .map(p => ({ page_content: flattenTables(p.markdown ?? '').trim(), metadata: { page: (p.page_number ?? 1) - 1, page_label: String(p.page_number ?? ''), parser: `llamaparse-${TIER}` } }))
  .filter(d => d.page_content);

// Raw LlamaParse pages are kept by file hash, so a change to the local cleanup steps (or a re-upload
// of the same file) never pays for the same parse twice. Empty CACHE_DIR turns this off.
const cacheDir = () => process.env.CACHE_DIR ?? '';
const cachePath = (bytes: Uint8Array) =>
  join(cacheDir(), `${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')}.${TIER}.${VERSION}.json`);

export async function llamaParse(bytes: Uint8Array, filename: string): Promise<Doc[]> {
  const cached = cacheDir() ? Bun.file(cachePath(bytes)) : null;
  if (cached && await cached.exists()) {
    try {
      const docs = pagesToDocs((await cached.json()).pages ?? []);
      log({ parser: 'llamaparse', tier: TIER, cache: 'hit', pages: docs.length });
      if (docs.length) return docs;
    } catch (e) { log({ cacheReadFailed: String(e).slice(0, 200) }); }
  }
  const auth = { Authorization: `Bearer ${LLAMA_KEY}` };
  const config = JSON.stringify({ tier: TIER, version: VERSION, disable_cache: true });
  const created: any = await withBackoff('create', async () => {
    const fd = new FormData();
    fd.append('file', new Blob([bytes]), filename);
    fd.append('configuration', config);
    return (await call(`${LLAMA}/upload`, { method: 'POST', headers: auth, body: fd }, 300_000)).json();
  }, 6, createRetryable);
  const id: string = created.id;
  if (!id) throw new Error(`llamaparse create returned no id`);
  const t0 = Date.now();
  try {
    for (;;) {
      if (Date.now() - t0 > JOB_LIMIT_MS) throw new Error(`llamaparse job ${id} over ${JOB_LIMIT_MS / 60000} min`);
      // The completion route holds the request open until the job ends (or 25 s pass).
      const asked = Date.now();
      const r = await withBackoff('completion', () => call(`${LLAMA}/${id}/completion?timeout_seconds=25&expand=markdown,usage`, { headers: auth }, 40_000));
      const outcome = r.headers.get('x-wait-outcome');
      const j: any = await r.json();
      const s = j.job?.status;
      if (s === 'COMPLETED') {
        const pages: LlamaPage[] = (j.markdown?.pages ?? []).map((p: any) => ({ page_number: p.page_number, markdown: p.markdown }));
        log({ parser: 'llamaparse', tier: TIER, job: id, pages: pages.length, credits: j.job?.usage?.credits ?? null, ms: Date.now() - t0 });
        const docs = pagesToDocs(pages);
        if (!docs.length) throw new Error(`llamaparse job ${id} returned no text`);
        // Written to a temp name and renamed, so a reader never sees a half-written file.
        if (cached) {
          const tmp = `${cached.name}.${process.pid}.${Date.now()}.tmp`;
          await Bun.write(tmp, JSON.stringify({ filename, job: id, at: new Date().toISOString(), pages }))
            .then(() => rename(tmp, cached.name!))
            .catch(e => { log({ job: id, cacheWriteFailed: String(e).slice(0, 200) }); return rm(tmp, { force: true }); });
        }
        return docs;
      }
      if (s === 'FAILED' || s === 'CANCELLED') throw new Error(`llamaparse job ${id} ${s} ${j.job?.error_message ?? ''}`);
      // A wait that came back early without a finished job must not turn into a tight polling loop.
      if (outcome === 'skipped' || Date.now() - asked < 2000) await Bun.sleep(1500 + Math.random() * 1000);
    }
  } finally {
    // Source files and results otherwise sit at LlamaParse for up to 48 hours.
    await withBackoff('delete', () => call(`${LLAMA}/${id}`, { method: 'DELETE', headers: auth }), 4)
      .catch(e => log({ job: id, deleteFailed: String(e).slice(0, 200) }));
  }
}

async function liteParse(bytes: Uint8Array, filename: string): Promise<Doc[]> {
  const dir = await mkdtemp(join(tmpdir(), 'lit-'));
  try {
    const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')) : '';
    const src = join(dir, `in${ext}`), out = join(dir, 'out.md');
    await Bun.write(src, bytes);
    const p = Bun.spawn(['bun', LIT, 'parse', src, '--ocr-backend', 'tesseract', '--format', 'markdown', '--image-mode', 'off', '-o', out], { stdout: 'ignore', stderr: 'pipe' });
    // stderr is drained while the child runs; an unread pipe that fills up blocks the child until the kill timer.
    const stderr = new Response(p.stderr).text();
    const timer = setTimeout(() => p.kill(), 10 * 60_000);
    const code = await p.exited; clearTimeout(timer);
    const md = (await Bun.file(out).exists()) ? await Bun.file(out).text() : '';
    if (code !== 0 || !md.trim()) throw new Error(`liteparse exit ${code} ${(await stderr).slice(-300)}`);
    log({ parser: 'liteparse', chars: md.length });
    return [{ page_content: flattenTables(md).trim(), metadata: { parser: 'liteparse' } }];
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Codes, part numbers and dimensions: tokens that contain a digit, separators dropped so "11/32" and "1132" match.
export const codeTokens = (s: string) => new Set((s.toUpperCase().match(/[A-Z0-9][A-Z0-9.\-\/]*[A-Z0-9]|[0-9]/g) ?? [])
  .filter(w => /\d/.test(w) && w.length >= 2).map(w => w.replace(/[.\-\/]/g, '')));

// A positioned text fragment from LiteParse: y is measured from the top of the page, in points.
export type LayerItem = { text: string; y: number; height: number };
export type LayerPage = { text: string; height: number; items: LayerItem[] };
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

// The PDF's own text layer, per page (1-based), read locally with no OCR. Empty when the PDF has none.
async function textLayer(bytes: Uint8Array): Promise<Map<number, LayerPage>> {
  const dir = await mkdtemp(join(tmpdir(), 'tl-'));
  try {
    const src = join(dir, 'in.pdf'), out = join(dir, 'out.json');
    await Bun.write(src, bytes);
    const p = Bun.spawn(['bun', LIT, 'parse', src, '--no-ocr', '--keep-headers-footers', '--format', 'json', '-o', out], { stdout: 'ignore', stderr: 'ignore' });
    const timer = setTimeout(() => p.kill(), 3 * 60_000);
    await p.exited; clearTimeout(timer);
    if (!(await Bun.file(out).exists())) return new Map();
    const j: any = JSON.parse(await Bun.file(out).text());
    return new Map((Array.isArray(j.pages) ? j.pages : []).map((pg: any): [number, LayerPage] => [Number(pg.page), {
      text: String(pg.text ?? ''),
      height: num(pg.height),
      items: (Array.isArray(pg.text_items) ? pg.text_items : [])
        .map((i: any) => ({ text: String(i?.text ?? ''), y: num(i?.y), height: num(i?.height) }))
        .filter((i: LayerItem) => i.text.trim() && Number.isFinite(i.y) && Number.isFinite(i.height)),
    }]));
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// LlamaParse describes a dimension drawing ("drawing: widget dimension drawing") and drops the numbers printed on it.
// Any page where the text layer holds codes LlamaParse lost gets those text-layer lines appended, so search still finds them.
const clean = (l: string) => l.replace(/\s+/g, ' ').trim();
// Only page-number shapes are masked: "page 12", "Page 3 of 40", or a number set off by a separator at the start or end
// ("12 | Product Guide", "Product Guide · 12"). "Model 512" on one page and "Model 513" on the next stay distinct content.
// Lines without words (dimensions such as `85` or `4 1/2"`) never count as repeated: a size on every page is content.
const lineKey = (l: string) => l.toLowerCase()
  .replace(/\b(page|pg\.?|p\.)\s*\d{1,4}(\s*(of|\/)\s*\d{1,4})?\b/g, '$1 #')
  .replace(/^\d{1,4}(?=\s*[|·•–—]\s)/, '#')
  .replace(/(?<=\s[|·•–—]\s*)\d{1,4}$/, '#');
const hasWords = (l: string) => /[A-Za-z]{2}/.test(l);

// Running headers, footers and contact blocks: lines on at least 2 pages and at least half of them. Each one is kept
// on the first page it appears on and dropped from every later page, so "what is their phone number" still finds it once.
export function repeatedLines(layer: Map<number, string>): Map<string, number> {
  const pagesByKey = new Map<string, number[]>();
  for (const [n, raw] of layer) for (const k of new Set(raw.split('\n').map(clean).filter(hasWords).map(lineKey)))
    pagesByKey.set(k, [...(pagesByKey.get(k) ?? []), n]);
  const out = new Map<string, number>();
  for (const [k, ps] of pagesByKey) if (ps.length >= 2 && ps.length >= layer.size / 2) out.set(k, Math.min(...ps));
  return out;
}

// A footer glued to its page number ("2 Price List 7 www.google.com • Phone ..." then "www.google.com • Phone ... List 7 3")
// differs on every page, so a line made only of RUN-word runs found on at least half the pages, plus at most a bare
// page number, is dropped too, first page excepted. A line with anything else on it stays whole: "Model 213 Widget Assembly
// 4 1/2"" repeats "Widget Assembly 4 1/2"" on every page and is still content. Runs need a word: dimension rows are content.
const RUN = 4;
const runs = (w: string[]) => w.length < RUN ? [] : Array.from({ length: w.length - RUN + 1 }, (_, i) => w.slice(i, i + RUN).join(' ').toLowerCase());
export function pageLines(layer: Map<number, string>): Map<number, string[]> {
  const repeated = repeatedLines(layer);
  const pagesByRun = new Map<string, number[]>();
  for (const [n, raw] of layer) for (const r of new Set(raw.split('\n').map(clean).flatMap(l => runs(l.split(' '))).filter(hasWords)))
    pagesByRun.set(r, [...(pagesByRun.get(r) ?? []), n]);
  const firstPage = new Map<string, number>();
  for (const [r, ps] of pagesByRun) if (ps.length >= 2 && ps.length >= layer.size / 2) firstPage.set(r, Math.min(...ps));
  const out = new Map<number, string[]>();
  for (const [n, raw] of layer) out.set(n, raw.split('\n').map(clean).filter(Boolean).flatMap(l => {
    if (PROTECT.test(l)) return [l];
    const first = repeated.get(lineKey(l)); if (first !== undefined && first !== n) return [];
    const w = l.split(' '), cut = w.map(() => false);
    runs(w).forEach((r, i) => { const f = firstPage.get(r); if (f !== undefined && f !== n) for (let j = i; j < i + RUN; j++) cut[j] = true; });
    const rest = w.filter((_, i) => !cut[i]).join(' ');
    return cut.includes(true) && (rest === '' || /^\d{1,4}$/.test(rest)) ? [] : [l];
  }));
  return out;
}

export function backfill(docs: Doc[], layer: Map<number, string>): { docs: Doc[]; pages: number; tokens: number } {
  let pages = 0, tokens = 0;
  const seen = new Set<number>();
  const kept = pageLines(layer);
  const out = docs.map(d => {
    const n = Number(d.metadata.page ?? -1) + 1; seen.add(n);
    if (!layer.get(n)) return d;
    const have = codeTokens(d.page_content);
    const lines = (kept.get(n) ?? []).filter(l => [...codeTokens(l)].some(t => !have.has(t)));
    const missing = new Set(lines.flatMap(l => [...codeTokens(l)].filter(t => !have.has(t))));
    // One lost number alone is usually a page number; one lost part code (letters and digits, "AB1X222108CD") is not.
    if (missing.size < 2 && ![...missing].some(t => /[A-Z]/.test(t))) return d;
    pages++; tokens += missing.size;
    return { ...d, page_content: `${d.page_content}\n\n${BACKFILL_LABEL}\n${lines.join('\n')}`, metadata: { ...d.metadata, textLayerBackfill: missing.size } };
  });
  for (const [n] of layer) {
    const text = (kept.get(n) ?? []).join('\n');
    if (seen.has(n) || codeTokens(text).size < 2) continue;
    pages++; tokens += codeTokens(text).size;
    out.push({ page_content: text, metadata: { page: n - 1, page_label: String(n), parser: 'pdf-text-layer' } });
  }
  out.sort((a, b) => Number(a.metadata.page ?? 0) - Number(b.metadata.page ?? 0));
  return { docs: out, pages, tokens };
}

// Running headers and footers, found by position in the text layer. The rule is adapted from LiteParse's repetition
// detector (https://github.com/run-llama/liteparse, Apache-2.0), which LiteParse skips under --keep-headers-footers: a fragment in the top or bottom 12% of the page that repeats on at least half the
// pages (min 2), digits masked. Position alone is not enough (body text sits in the bands too) and repetition alone is
// not enough (a note on every page is content), so both must hold. Of those fragments, contact and legal chrome is
// removed from the parsed text after its first copy, and so is the printed page number. The rest are the document's
// title ("Price List A12"): they stay in the text and become metadata.title, which hybrid search adds to every chunk.
const BAND = 0.12;
// A band holding more than this many repeated lines on most pages is a letterhead or a repeated table head: content.
const LETTERHEAD_LINES = 3;
const PHONE = /\(?\b\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}\b/;
const fold = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[‐-―−]/g, '-').replace(/[‘’]/g, "'")
  .replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
const mask = (s: string) => s.replace(/\d+/g, '#');
const words = (s: string) => /\p{L}.*\p{L}/u.test(s);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const bounded = (src: string, flags = 'gu') => new RegExp(`(?<![\\p{L}\\p{N}])(?:${src})(?![\\p{L}\\p{N}])`, flags);
// A comma-separated list of words or phrases, each matched whole and case-insensitively. An empty list matches nothing.
export const termsRe = (list: string) => {
  const terms = list.split(',').map(s => s.trim()).filter(Boolean);
  return terms.length ? bounded(terms.map(esc).join('|'), 'iu') : /(?!)/;
};
// Words that keep a line whole: never removed, never made the title. Certification and rating marks are product facts
// ("UL listed"), and copyright and patent notices are left as the document printed them. PROTECT_WORDS replaces the list.
export const PROTECT_DEFAULT = 'ul,cul,ulus,culus,etl,intertek,listed,labeled,labelled,classified,certified,rated,rating,©,(c),copyright,all rights reserved,patent,patents,patented';
const PROTECT = termsRe(process.env.PROTECT_WORDS ?? PROTECT_DEFAULT);
// Words that mark a repeated band line as contact chrome, kept once. URLs, domains, emails and phone numbers always do.
// CHROME_WORDS replaces the list.
export const CHROME_DEFAULT = 'phone,tel,telephone,fax,toll free,toll-free';
const CHROME_WORDS = termsRe(process.env.CHROME_WORDS ?? CHROME_DEFAULT);
const CHROME = { test: (s: string) => /www\.|https?:\/\/|\b[a-z0-9-]+\.(com|net|org|us|ca|biz|info|io)\b|@/i.test(s) || CHROME_WORDS.test(s) };
// Pieces of one text item: LiteParse joins a footer's parts with bullets, bars or wide gaps.
const pieces = (s: string) => s.split(/\s+[•|·]\s+|\s{2,}/).map(p => p.replace(/^[\s|•·]+|[\s|•·]+$/g, '')).filter(Boolean);
const PAGE_ONLY = /^(?:(?:page|pg\.?|p\.)\s*)?(\d{1,4})(?:\s*(?:of|\/)\s*\d{1,4})?$/i;

// steady: exactly one spelling repeats, and it covers at least half the document's pages. A piece whose digits change page to page
// ("Chapter 3", "Chapter 4") is a section head, not the document's title.
export type ChromePiece = { kind: 'chrome' | 'title' | 'protect'; key: string; variants: string[]; display: string; pages: number; steady: boolean };
// pageNo: the printed number on each page. bare: pages where a line holding only that number may go, because the band
// prints it on its own and no item in the body is the same number (an exploded-view callout "34" on page 34 stays).
export type Chrome = { pieces: ChromePiece[]; pageNo: Map<number, string>; bare: Set<number>; title?: string };

// The printed page number: the one offset from the PDF page index that most pages carry in a band. None when under half.
function printedPageNumbers(bandTexts: Map<number, string[]>, total: number): Map<number, string> {
  const nums = new Map<number, Set<number>>();
  for (const [n, texts] of bandTexts) {
    const s = new Set<number>();
    for (const t of texts.flatMap(pieces).map(fold)) {
      const m = PAGE_ONLY.exec(t) ?? /^(\d{1,4})\s/.exec(t) ?? /\s(\d{1,4})$/.exec(t);
      if (m) s.add(Number(m[1]));
    }
    nums.set(n, s);
  }
  const byOffset = new Map<number, number>();
  for (const [n, s] of nums) for (const v of s) byOffset.set(v - n, (byOffset.get(v - n) ?? 0) + 1);
  const best = [...byOffset].sort((a, b) => b[1] - a[1])[0];
  const out = new Map<number, string>();
  if (!best || best[1] < 2 || best[1] < total / 2) return out;
  for (const [n, s] of nums) if (s.has(n + best[0])) out.set(n, String(n + best[0]));
  return out;
}

export function detectChrome(layer: Map<number, LayerPage>): Chrome {
  const total = layer.size;
  const empty: Chrome = { pieces: [], pageNo: new Map(), bare: new Set() };
  if (total < 2) return empty;
  type Band = 'top' | 'bottom';
  type Placed = { n: number; band: Band; y: number; h: number; texts: string[] };
  const placed: Placed[] = [];
  const bodyNumbers = new Map<number, Set<string>>();
  for (const [n, pg] of layer) {
    if (!(pg.height > 0)) continue;
    const body = new Set<string>();
    for (const it of pg.items) {
      const band: Band | '' = it.y < pg.height * BAND ? 'top' : it.y + it.height > pg.height * (1 - BAND) ? 'bottom' : '';
      if (band) placed.push({ n, band, y: it.y, h: it.height, texts: pieces(it.text) });
      else for (const w of it.text.split(/\s+/)) if (/^\d{1,4}$/.test(w)) body.add(String(Number(w)));
    }
    bodyNumbers.set(n, body);
  }
  const bandTexts = new Map<number, string[]>();
  for (const p of placed) bandTexts.set(p.n, [...(bandTexts.get(p.n) ?? []), p.texts.join('  ')]);
  const pageNo = printedPageNumbers(bandTexts, total);
  const bare = new Set([...pageNo].filter(([n, no]) => !bodyNumbers.get(n)?.has(no)
    && placed.some(p => p.n === n && p.texts.some(t => PAGE_ONLY.exec(fold(t))?.[1] === no))).map(([n]) => n));
  // Each piece loses the page's own printed number at either end ("4 Price List A7", "Price List A7 5").
  const keyed = placed.map(p => {
    const no = pageNo.get(p.n);
    const ps = p.texts.map(t => {
      if (!no) return t;
      const m = new RegExp(`^${no}\\s+(.+)$|^(.+?)\\s+${no}$`).exec(t);
      return m ? (m[1] ?? m[2]) : t;
    }).filter(t => words(t) && !PAGE_ONLY.test(t));
    return { ...p, ps: ps.map(t => ({ raw: t, folded: fold(t), key: mask(fold(t)) })) };
  });
  const count = (skip: Set<Band>) => {
    const pagesByKey = new Map<string, Set<number>>();
    for (const p of keyed) if (!skip.has(p.band)) for (const x of p.ps) pagesByKey.set(x.key, (pagesByKey.get(x.key) ?? new Set()).add(p.n));
    return new Set([...pagesByKey].filter(([, s]) => s.size >= 2 && s.size >= total / 2).map(([k]) => k));
  };
  let repeated = count(new Set());
  // Letterhead guard: per band, lines (items sharing a baseline) that hold a repeated piece, counted per page.
  const skip = new Set<Band>();
  for (const band of ['top', 'bottom'] as Band[]) {
    const perPage = new Map<number, number[]>();
    for (const p of keyed) if (p.band === band && p.ps.some(x => repeated.has(x.key))) perPage.set(p.n, [...(perPage.get(p.n) ?? []), p.y]);
    let heavy = 0;
    for (const ys of perPage.values()) {
      const sorted = ys.sort((a, b) => a - b);
      const lines = sorted.filter((y, i) => i === 0 || y - sorted[i - 1] > 2).length;
      if (lines > LETTERHEAD_LINES) heavy++;
    }
    if (perPage.size && heavy * 2 > perPage.size) skip.add(band);
  }
  if (skip.size) repeated = count(skip);
  const info = new Map<string, { pages: Set<number>; variants: Map<string, number>; raws: Map<string, number> }>();
  for (const p of keyed) if (!skip.has(p.band)) for (const x of p.ps) if (repeated.has(x.key)) {
    const e = info.get(x.key) ?? { pages: new Set(), variants: new Map(), raws: new Map() };
    e.pages.add(p.n); e.variants.set(x.folded, (e.variants.get(x.folded) ?? 0) + 1); e.raws.set(x.raw, (e.raws.get(x.raw) ?? 0) + 1);
    info.set(x.key, e);
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1])[0][0];
  const list: ChromePiece[] = [...info].map(([key, e]) => {
    const display = top(e.raws);
    const kind = PROTECT.test(display) ? 'protect' : CHROME.test(display) || PHONE.test(display) ? 'chrome' : 'title';
    // Spellings seen once are dropped, so a piece whose words change on every page does not cost a regex per page.
    const variants = [...e.variants].filter(([, k]) => k >= 2).map(([v]) => v);
    const repeats = [...e.variants.values()].filter(k => k >= 2);
    const steady = repeats.length === 1 && repeats[0] >= Math.max(2, total / 2);
    return { kind, key, variants: variants.length ? variants : [top(e.variants)], display, pages: e.pages.size, steady };
  });
  // The title: the most widespread title pieces of two words or more (a lone "Color" or "Size" is a repeated table
  // head), a piece already inside a longer one dropped, at most 3. Under 4 pages, repetition is too thin to name it.
  const chosen: ChromePiece[] = [];
  const multiWord = (s: string) => s.split(/\s+/).filter(w => /\p{L}/u.test(w)).length >= 2;
  for (const t of list.filter(p => p.kind === 'title' && p.steady && multiWord(p.display) && total >= 4).sort((a, b) => b.pages - a.pages || b.display.length - a.display.length)) {
    const f = fold(t.display);
    if (chosen.some(c => bounded(esc(f), 'u').test(fold(c.display)))) continue;
    for (let i = chosen.length - 1; i >= 0; i--) if (bounded(esc(fold(chosen[i].display)), 'u').test(f)) chosen.splice(i, 1);
    if (chosen.length < 3) chosen.push(t);
  }
  const title = chosen.map(c => c.display).join(' | ').slice(0, 200) || undefined;
  return { pieces: list, pageNo, bare, title };
}

// Markdown and HTML markup LlamaParse adds around the same words: links, <u>, bold, headings, list bullets, escapes.
const plain = (l: string) => l
  .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/<\/?[a-z][a-z0-9]*(\s[^<>]*)?\/?>/gi, ' ')
  .replace(/\\([\\`*_{}[\]()#+\-.!|<>])/g, '$1')
  .replace(/https?:\/\//gi, '')
  .replace(/^\s*(#{1,6}\s+|>\s*|[-*+]\s+)/, '')
  .replace(/\*\*|__|[*`~]/g, '');

export const footerDetectOn = () => !['off', '0', 'false', 'no'].includes((process.env.FOOTER_DETECT ?? '').trim().toLowerCase());

// A line is chrome only when nothing is left once its band pieces, the page's own number and separators are taken out.
// The first copy of each contact or legal piece is kept; a later line made only of copies loses them, keeping any title
// pieces it held. A line with anything else on it, or with a certification word, is left whole.
export function stripChrome(docs: Doc[], c: Chrome): { docs: Doc[]; removed: number; lines: string[]; title?: string } {
  const live = c.pieces.filter(p => p.kind !== 'protect');
  if (!live.length && !c.pageNo.size && !c.title) return { docs, removed: 0, lines: [] };
  const pats = live.flatMap(p => p.variants.map(v => ({ p, v, re: bounded(esc(v)) }))).sort((a, b) => b.v.length - a.v.length);
  const seen = new Set<string>();
  const lines: string[] = [];
  const out = docs.map(d => {
    if (typeof d.page_content !== 'string') return d;
    const n = Number(d.metadata.page ?? -1) + 1, no = c.pageNo.get(n);
    const pageRe = no ? bounded(`(?:(?:page|pg\\.?|p\\.)\\s*)?${no}(?:\\s*(?:of|\\/)\\s*\\d{1,4})?`, 'giu') : null;
    const text = d.page_content.split('\n').flatMap(line => {
      const f = ` ${fold(plain(line))} `;
      let rest = f;
      const hits: { p: ChromePiece; at: number; v: string }[] = [];
      for (const { p, v, re } of pats) {
        const at = f.search(re);
        if (at < 0 || rest.search(re) < 0) continue;
        rest = rest.replace(re, ' ');
        if (!hits.some(h => h.p === p)) hits.push({ p, at, v });
      }
      const numbered = pageRe ? rest.search(pageRe) >= 0 : false;
      if (pageRe) rest = rest.replace(pageRe, ' ');
      if ((!hits.length && !(numbered && c.bare.has(n))) || /[\p{L}\p{N}]/u.test(rest) || PROTECT.test(line)) return [line];
      const chrome = hits.filter(h => h.p.kind === 'chrome');
      const fresh = chrome.filter(h => !seen.has(h.p.key));
      for (const h of chrome) seen.add(h.p.key);
      if (fresh.length || (!chrome.length && hits.length)) return [line];
      lines.push(line);
      const titleHits = hits.filter(h => h.p.kind === 'title').sort((a, b) => a.at - b.at);
      // The rewrite prints each piece's usual spelling, so a line holding another spelling ("Series 200" where most
      // pages say "Series 100") is left whole rather than rewritten to the wrong words.
      if (titleHits.some(h => h.v !== fold(h.p.display))) { lines.pop(); return [line]; }
      const titles = titleHits.map(h => h.p.display);
      return titles.length ? [`${/^\s{0,3}#{1,6}\s/.exec(line)?.[0] ?? ''}${titles.join(' | ')}`] : [];
    }).join('\n');
    const trimmed = text.endsWith(BACKFILL_LABEL) ? text.slice(0, -BACKFILL_LABEL.length).trimEnd() : text;
    const metadata = c.title ? { ...d.metadata, title: c.title } : d.metadata;
    return trimmed === d.page_content && metadata === d.metadata ? d : { ...d, page_content: trimmed, metadata };
  });
  return { docs: out, removed: lines.length, lines, title: c.title };
}

// A parse result; chrome is the text layer's header/footer map, applied after the patterns file so its hand-made
// removals see the same text as before the detector existed.
type Parsed = { docs: Doc[]; chrome?: Chrome };

export async function llamaWithBackfill(bytes: Uint8Array, filename: string, ext: string): Promise<Parsed> {
  const layerP = ext === 'pdf'
    ? localSlots.run(() => textLayer(bytes)).catch(e => { log({ textLayerFailed: String(e).slice(0, 200) }); return new Map<number, LayerPage>(); })
    : Promise.resolve(new Map<number, LayerPage>());
  const docs = await llamaSlots.run(() => llamaParse(bytes, filename));
  const layer = await layerP;
  const b = backfill(docs, new Map([...layer].map(([n, p]) => [n, p.text])));
  if (b.pages) log({ backfill: filename.slice(0, 80), pages: b.pages, tokens: b.tokens });
  return { docs: b.docs, chrome: footerDetectOn() ? detectChrome(layer) : undefined };
}

// The patterns file first, then the detector (LlamaParse PDFs only).
export function cleanup(parsed: Parsed, patterns: RegExp[], filename: string): Doc[] {
  const p = dropPatterns(parsed.docs, patterns);
  if (p.removed) log({ patterns: filename.slice(0, 80), removed: p.removed });
  if (!parsed.chrome) return p.docs;
  const c = stripChrome(p.docs, parsed.chrome);
  if (c.removed || c.title) log({ footers: filename.slice(0, 80), removed: c.removed, title: c.title ?? null });
  return c.docs;
}

// Open WebUI sends "<file id>_<original name>", usually percent-encoded; a bare "%" in a name stays as-is.
export function safeFilename(header: string): string {
  let name = header;
  try { name = decodeURIComponent(header); } catch {}
  return name.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_/i, '');
}

// Spreadsheet and text exports are often UTF-16 ("Unicode text") or Windows-1252 (Excel CSV), not UTF-8.
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); }
  catch { return new TextDecoder('windows-1252').decode(bytes); }
}

// Boilerplate patterns: one regular expression per line in PATTERNS_FILE, "#" starts a comment, case is ignored.
// Each pattern's first match in a document is kept and every later match is removed, so a logo caption or a footer the
// automatic filter misses is kept once. Read on every upload, so an edit applies to the next upload without a restart.
const PATTERNS_FILE = process.env.PATTERNS_FILE ?? '/config/patterns.txt';
const BACKFILL_LABEL = 'Text printed on this page (drawings, dimensions, labels):';
export const parsePatterns = (text: string) => text.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).flatMap(l => {
  try { return [new RegExp(l, 'gi')]; } catch (e) { log({ badPattern: l.slice(0, 120), error: String(e).slice(0, 120) }); return []; }
});
const loadPatterns = async () => { const f = Bun.file(PATTERNS_FILE); return (await f.exists()) ? parsePatterns(await f.text()) : []; };
export function dropPatterns(docs: Doc[], patterns: RegExp[]): { docs: Doc[]; removed: number } {
  if (!patterns.length) return { docs, removed: 0 };
  const seen = new Set<RegExp>();
  let removed = 0;
  const out = docs.map(d => {
    if (typeof d.page_content !== 'string') return d;
    const text = d.page_content.split('\n').flatMap(line => {
      let l = line;
      for (const p of patterns) l = l.replace(p, m => { if (!m || !seen.has(p)) { seen.add(p); return m; } removed++; return ''; });
      if (l === line) return [line];
      l = l.replace(/[ \t]{2,}/g, ' ').trim();
      return l ? [l] : [];
    }).join('\n');
    const page_content = text.endsWith(BACKFILL_LABEL) ? text.slice(0, -BACKFILL_LABEL.length).trimEnd() : text;
    return page_content === d.page_content ? d : { ...d, page_content };
  });
  return { docs: out, removed };
}

// Admin uploads that fell back from LlamaParse (out of credits, bad key, outage) are counted here and marked in metadata.
const fallbacks = { count: 0, last: '' };

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname === '/health') return Response.json({ ok: true, tier: TIER, llama: !!LLAMA_KEY, llamaRoles: [...LLAMA_ROLES], queued: { llama: llamaSlots.queued, local: localSlots.queued }, llamaFallbacks: fallbacks });
  if (req.method !== 'PUT' || url.pathname !== '/process') return new Response('not found', { status: 404 });
  if (!API_KEY || req.headers.get('authorization') !== `Bearer ${API_KEY}`) return new Response('unauthorized', { status: 401 });
  const filename = safeFilename(req.headers.get('x-filename') ?? 'document');
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const ctype = req.headers.get('content-type') ?? '';
  const role = (req.headers.get('x-parse-role') ?? '').trim().toLowerCase();
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (TEXT_EXT.has(ext) || (ctype.startsWith('text/') && !ctype.includes('html'))) {
    return Response.json({ page_content: decodeText(bytes), metadata: { parser: 'text' } });
  }
  const useLlama = !!LLAMA_KEY && llamaForRole(role);
  const chain: [string, () => Promise<Parsed>][] = [
    ...(useLlama ? [['llamaparse', () => llamaWithBackfill(bytes, filename, ext)] as [string, () => Promise<Parsed>]] : []),
    ['liteparse', async () => ({ docs: await localSlots.run(() => liteParse(bytes, filename)) })],
  ];
  const errors: string[] = [];
  for (const [name, run] of chain) {
    try {
      const parsed = await run();
      if (errors.length && name === 'liteparse' && useLlama) {
        fallbacks.count++; fallbacks.last = `${new Date().toISOString()} ${errors[0]}`.slice(0, 300);
        for (const d of parsed.docs) d.metadata.fallback_from = 'llamaparse';
      }
      return Response.json(cleanup(parsed, await loadPatterns(), filename));
    } catch (e) {
      errors.push(`${name}: ${String(e).slice(0, 200)}`);
      log({ failed: name, ext, role, error: String(e).slice(0, 400) });
    }
  }
  return new Response(`parse failed: ${errors.join(' | ')}`, { status: 502 });
}

if (import.meta.main) {
  if (cacheDir()) await access(cacheDir(), constants.W_OK).catch(() => log({ cacheUnwritable: cacheDir() }));
  Bun.serve({ port: Number(process.env.PORT ?? 8080), idleTimeout: 0, maxRequestBodySize: 200 * 1024 * 1024, fetch: handle });
  log({ listening: true, tier: TIER, llamaRoles: [...LLAMA_ROLES], llamaSlots: LLAMA_SLOTS, localSlots: LOCAL_SLOTS });
}
