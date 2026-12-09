// Position-aware header/footer detector. Synthetic pages, 612x792 points, y from the top.
import { expect, test } from 'bun:test';
import { cleanup, detectChrome, footerDetectOn, parsePatterns, stripChrome, type LayerItem, type LayerPage } from './server.ts';

const H = 792;
const item = (text: string, yPct: number): LayerItem => ({ text, y: (H * yPct) / 100, height: 9 });
const layerOf = (pages: LayerItem[][]) => new Map<number, LayerPage>(pages.map((items, i) => [i + 1, { text: items.map(x => x.text).join('\n'), height: H, items }]));
const docsOf = (pages: string[]) => pages.map((page_content, i) => ({ page_content, metadata: { page: i } as Record<string, unknown> }));
const contact = 'www.google.com • Phone: (555) 010-2407 • Fax: (555) 010-1030';
const footer = (n: number) => [item(String(n + 10), 96), item('Acme Widget Price List - A12', 96), item(contact, 96)];
const body = (n: number) => item(`Model 4${n}00 Widget`, 40);
const five = [1, 2, 3, 4, 5];

test('a band line on most pages is kept once; its contact parts go from later pages, the title stays', () => {
  const c = detectChrome(layerOf(five.map(n => [body(n), ...footer(n)])));
  const md = five.map(n => `# Model 4${n}00 Widget\n${n + 10} Acme Widget Price List - A12 ${contact}`);
  const out = stripChrome(docsOf(md), c).docs.map(d => d.page_content);
  expect(out[0]).toContain('Phone: (555) 010-2407');
  for (const p of out.slice(1)) {
    expect(p).not.toContain('010-2407');
    expect(p).not.toContain('google.com');
    expect(p).toContain('Acme Widget Price List - A12');
  }
  out.forEach((p, i) => expect(p).toContain(`Model 4${i + 1}00 Widget`));
});

test('body text in the band, or repeated outside it, is kept on every page', () => {
  const pages = five.map(n => [item('Call (555) 010-9999 for www.google.com support', 50), ...footer(n), ...(n === 3 ? [item('(See catalog for www.google.com color options)', 90)] : [])]);
  const c = detectChrome(layerOf(pages));
  const md = five.map(n => `Call (555) 010-9999 for www.google.com support${n === 3 ? '\n(See catalog for www.google.com color options)' : ''}\nPhone: (555) 010-2407`);
  const out = stripChrome(docsOf(md), c).docs.map(d => d.page_content);
  for (const p of out) expect(p).toContain('Call (555) 010-9999 for www.google.com support');
  expect(out[2]).toContain('(See catalog for www.google.com color options)');
  expect(out[0]).toContain('Phone: (555) 010-2407');
  for (const p of out.slice(1)) expect(p).not.toContain('010-2407');
});

test('a different phone number in the body is not taken for the footer one', () => {
  const c = detectChrome(layerOf(five.map(n => footer(n))));
  const out = stripChrome(docsOf(five.map(() => 'Fax: (555) 010-7777')), c).docs.map(d => d.page_content);
  for (const p of out) expect(p).toBe('Fax: (555) 010-7777');
});

test('title lines are never stripped and become metadata.title on every page', () => {
  const pages = five.map(n => [item('Acme Widget Price List - A12', 4), body(n), item(`Prices effective March 1, 2030 · ${n}`, 97)]);
  const c = detectChrome(layerOf(pages));
  expect(c.title).toContain('Acme Widget Price List - A12');
  expect(c.title).toContain('Prices effective March 1, 2030');
  const md = five.map(n => `**Acme Widget Price List - A12**\nModel 4${n}00\nPrices effective March 1, 2030 · ${n}`);
  const out = stripChrome(docsOf(md), c).docs;
  for (const d of out) {
    expect(d.page_content).toContain('Acme Widget Price List - A12');
    expect(d.page_content).toContain('Prices effective March 1, 2030');
    expect(d.metadata.title).toBe(c.title);
  }
});

test('a line with a certification mark is never removed', () => {
  const pages = five.map(n => [item('www.google.com • cULus Listed', 96), item('Phone: (555) 010-2407 UL', 3), body(n)]);
  const c = detectChrome(layerOf(pages));
  const md = five.map(() => 'www.google.com • cULus Listed\nPhone: (555) 010-2407 UL');
  const out = stripChrome(docsOf(md), c);
  expect(out.removed).toBe(0);
  for (const d of out.docs) { expect(d.page_content).toContain('cULus Listed'); expect(d.page_content).toContain('010-2407 UL'); }
});

test('letterhead guard: a band with more than 3 repeated lines is content', () => {
  const head = ['Acme Widget Co.', '100 Main Street', 'Springfield, ST 01010', 'Phone: (555) 010-2407', 'www.google.com'];
  const pages = five.map(n => [...head.map((t, i) => item(t, 1 + i * 2)), body(n)]);
  const c = detectChrome(layerOf(pages));
  expect(c.pieces).toHaveLength(0);
  const md = five.map(() => head.join('\n'));
  const out = stripChrome(docsOf(md), c);
  expect(out.removed).toBe(0);
  expect(out.docs.map(d => d.page_content)).toEqual(md);
});

test('matching tolerates LlamaParse markup and a footer broken over lines', () => {
  const c = detectChrome(layerOf(five.map(n => [body(n), ...footer(n)])));
  const shapes = [
    `${contact}`,
    '**www.google.com** • <u>Phone: (555) 010-2407</u> • Fax: (555) 010-1030',
    '[www.google.com](https://www.google.com) \\| Phone: (555) 010‑2407 \\| Fax: (555) 010-1030',
    '- www.google.com •\n  Phone: (555) 010-2407\n**Fax:** (555) 010-1030',
    '### 15 Acme Widget Price List - A12 www.google.com • Phone: (555) 010-2407 • Fax: (555) 010-1030',
  ];
  const out = stripChrome(docsOf(shapes.map((s, i) => `Model 4${i + 1}00\n${s}`)), c).docs.map(d => d.page_content);
  expect(out[0]).toContain('010-2407');
  for (const p of out.slice(1)) { expect(p).not.toContain('010-2407'); expect(p).not.toContain('google'); expect(p).not.toContain('Fax'); }
  expect(out[4]).toBe('Model 4500\n### Acme Widget Price List - A12');
});

test('the printed page number alone on a line goes; the same number inside content, or as a callout, stays', () => {
  // Page 4 (printed 14) also has an exploded-view callout "14" in its body.
  const c = detectChrome(layerOf(five.map(n => [body(n), ...footer(n), ...(n === 4 ? [item('14', 50)] : [])])));
  const out = stripChrome(docsOf(five.map(n => `Model 4${n}00\n${n === 4 ? '- ' : ''}${n + 10}\nWidth ${n + 10} in`)), c).docs.map(d => d.page_content);
  out.forEach((p, i) => { expect(p).toBe(i === 3 ? 'Model 4400\n- 14\nWidth 14 in' : `Model 4${i + 1}00\nWidth ${i + 11} in`); });
});

test('no title from a short PDF or from one-word table heads', () => {
  const three = [1, 2, 3].map(n => [body(n), item('Acme Widget Price List - A12', 96)]);
  expect(detectChrome(layerOf(three)).title).toBeUndefined();
  const heads = five.map(n => [item('Color', 5), item('Size', 5), body(n), item('Acme Widget Price List - A12', 96)]);
  expect(detectChrome(layerOf(heads)).title).toBe('Acme Widget Price List - A12');
});

test('the patterns file runs first and sees the text it saw before the detector', () => {
  const chrome = detectChrome(layerOf(five.map(n => [body(n), ...footer(n)])));
  const line = (n: number) => `${n + 10} Acme Widget Price List - A12 ${contact}`;
  const docs = docsOf(five.map(n => `Model 4${n}00\n${line(n)}`));
  const pats = parsePatterns('\\d+ acme widget price list - a12 www\\.google\\.com .*');
  const out = cleanup({ docs, chrome }, pats, 'x.pdf').map(d => d.page_content);
  expect(out[0]).toBe(`Model 4100\n${line(1)}`);
  out.slice(1).forEach((p, i) => expect(p).toBe(`Model 4${i + 2}00`));
});

test('FOOTER_DETECT=off switches the detector off', () => {
  const before = process.env.FOOTER_DETECT;
  try {
    process.env.FOOTER_DETECT = 'off'; expect(footerDetectOn()).toBe(false);
    process.env.FOOTER_DETECT = ''; expect(footerDetectOn()).toBe(true);
  } finally { if (before === undefined) delete process.env.FOOTER_DETECT; else process.env.FOOTER_DETECT = before; }
});

const six = [1, 2, 3, 4, 5, 6];

test('a band piece whose number changes is left whole, never rewritten to another page\'s spelling or made the title', () => {
  const series = (n: number) => (n <= 3 ? 'Series 100' : 'Series 200');
  const c = detectChrome(layerOf(six.map(n => [body(n), item(`${series(n)} | www.google.com`, 96)])));
  expect(c.title ?? '').not.toContain('Series');
  const out = stripChrome(docsOf(six.map(n => `Model 4${n}00 Widget\n${series(n)} www.google.com`)), c).docs.map(d => d.page_content);
  out.forEach((p, i) => expect(p).toContain(series(i + 1)));
  expect(out[4]).not.toContain('Series 100');
});

test('a section head that changes ("Part 3 Widget Care", "Part 4 Widget Care") is not the document title', () => {
  const c = detectChrome(layerOf(six.map(n => [item(`Part ${n <= 3 ? 3 : 4} Widget Care`, 4), body(n)])));
  expect(c.title).toBeUndefined();
});

test('word lists match whole words and phrases, symbols included, and an empty list matches nothing', async () => {
  const { termsRe } = await import('./server.ts');
  const re = termsRe('©, all rights reserved ,ul');
  expect(re.test('© 2030 Acme')).toBe(true);
  expect(re.test('Acme. All Rights Reserved.')).toBe(true);
  expect(re.test('UL listed')).toBe(true);
  expect(re.test('Ultra color')).toBe(false);
  expect(termsRe('').test('anything')).toBe(false);
  expect(termsRe(' , ').test('anything')).toBe(false);
});

test('by default a repeated copyright footer is left on every page and never made the title', () => {
  const notice = '© 2030 Acme Widget Co. All rights reserved.';
  const c = detectChrome(layerOf(five.map(n => [body(n), item(notice, 97)])));
  expect(c.title ?? '').not.toContain('Acme Widget Co');
  const out = stripChrome(docsOf(five.map(n => `Model 4${n}00 Widget\n${notice}`)), c).docs.map(d => d.page_content);
  for (const p of out) expect(p).toContain(notice);
});
