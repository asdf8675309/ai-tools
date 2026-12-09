import { expect, test } from 'bun:test';
import { backfill } from './server.ts';
const foot = 'Email sales@google.com Phone 555-0142';
const layer = new Map([1, 2, 3].map(n => [n, `Widget ${n}\n4 1/2"\n85\n${foot}\nProduct Guide 2024 page ${11 + n}`]));
const docs = [1, 2, 3].map(n => ({ page_content: `# Widget ${n}\ndrawing: dimension drawing`, metadata: { page: n - 1 } }));
test('footer kept once, dimensions kept on every page', () => {
  const out = backfill(docs, layer).docs.map(d => d.page_content);
  expect(out[0]).toContain('555-0142'); expect(out[0]).toContain('Product Guide 2024 page 12');
  for (const p of out.slice(1)) { expect(p).not.toContain('555-0142'); expect(p).not.toContain('Product Guide'); }
  for (const p of out) { expect(p).toContain('4 1/2"'); expect(p).toContain('85'); }
});
test('a line on 1 of 3 pages is not treated as repeated', () => {
  const l = new Map(layer); l.set(2, l.get(2) + '\nPart 7721-SPECIAL');
  expect(backfill(docs, l).docs[1].page_content).toContain('7721-SPECIAL');
});
test('per-page model and part numbers are backfilled on every page, not dropped as a footer', () => {
  const l = new Map([1, 2, 3].map(n => [n, `Model 51${n} Gadget Unit\nPart 0${n}-${n}45`] as [number, string]));
  const d = [1, 2, 3].map(n => ({ page_content: '# Gadget unit', metadata: { page: n - 1 } }));
  const out = backfill(d, l).docs.map(x => x.page_content);
  for (const n of [1, 2, 3]) { expect(out[n - 1]).toContain(`Model 51${n}`); expect(out[n - 1]).toContain(`0${n}-${n}45`); }
});
test('a footer glued to its page number on alternating sides is kept once, codes on the page survive', () => {
  const f = 'Price List A7 ACME www.google.com • Phone: (555) 010-2407 • Fax: (555) 010-1030';
  const l = new Map([2, 3, 4, 5, 6].map(n => [n, `Model 21${n} Widget Assembly 4 1/2"\n${n % 2 ? `${f.slice(18)} Price List A7 ACME ${n}` : `${n} ${f}`}`] as [number, string]));
  const d = [2, 3, 4, 5, 6].map(n => ({ page_content: '# Widget assembly\ndrawing: dimension drawing', metadata: { page: n - 1 } }));
  const out = backfill(d, l).docs.map(x => x.page_content);
  expect(out[0]).toContain('010-2407');
  for (const p of out.slice(1)) { expect(p).not.toContain('010-2407'); expect(p).not.toContain('Price List'); expect(p).not.toMatch(/\n\d{1,4}$/m); }
  out.forEach((p, i) => { expect(p).toContain(`Model 21${i + 2}`); expect(p).toContain('4 1/2"'); });
});
test('one lost part code is backfilled on its own once the footer no longer pads the count', () => {
  const f = 'www.google.com • Phone: (555) 010-2407 • Fax: (555) 010-1030';
  const l = new Map([1, 2, 3].map(n => [n, `${n} ${f}\nExample: AB1X22210${n}CD × R9`] as [number, string]));
  const d = [1, 2, 3].map(n => ({ page_content: '# How to order\nColor R9', metadata: { page: n - 1 } }));
  const out = backfill(d, l).docs.map(x => x.page_content);
  out.forEach((p, i) => expect(p).toContain(`AB1X22210${i + 1}CD`));
  for (const p of out.slice(1)) expect(p).not.toContain('010-2407');
});

test('a certification line on every page stays on every page of the text-layer lines', async () => {
  const { pageLines } = await import('./server.ts');
  const layer = new Map([1, 2, 3, 4].map(n => [n, `UL Listed 3 Hour Rated widget housing\nPart Q${n}00-ZZ`]));
  for (const lines of pageLines(layer).values()) expect(lines).toContain('UL Listed 3 Hour Rated widget housing');
});
