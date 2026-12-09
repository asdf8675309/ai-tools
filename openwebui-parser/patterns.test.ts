import { expect, test } from 'bun:test';
import { dropPatterns, parsePatterns } from './server.ts';
const docs = (pages: string[]) => pages.map((page_content, n) => ({ page_content, metadata: { page: n } }));
const pats = parsePatterns('# logo captions\nlogo: *acme( group)?\\b\n\nacme group logo\nwww\\.google\\.com \\| Price List \\d{1,4}\n');

test('first match of each pattern is kept, later ones removed, case ignored', () => {
  const { docs: out, removed } = dropPatterns(docs(['logo: ACME Group\n# Widgets', 'logo: acme group\nModel 4100', 'ACME Group Logo\nModel 4200']), pats);
  expect(out[0].page_content).toBe('logo: ACME Group\n# Widgets');
  expect(out[1].page_content).toBe('Model 4100');
  expect(out[2].page_content).toBe('ACME Group Logo\nModel 4200');
  expect(removed).toBe(1);
});
test('a match inside a longer line is cut out and the rest of the line stays', () => {
  const out = dropPatterns(docs(['www.google.com | Price List 12', 'Widget 4100 www.google.com | Price List 13 logo: ACME']), pats).docs;
  expect(out[1].page_content).toBe('Widget 4100 logo: ACME');
});
test('a backfill section left empty loses its label too', () => {
  const label = 'Text printed on this page (drawings, dimensions, labels):';
  const out = dropPatterns(docs(['logo: ACME', `# Widgets\n\n${label}\nlogo: ACME`]), pats).docs;
  expect(out[1].page_content).toBe('# Widgets');
});
test('comments and blank lines are ignored, a bad pattern is skipped, no file means no change', () => {
  expect(parsePatterns('# x\n\n(unclosed\nok')).toHaveLength(1);
  const d = docs(['a', 'b']);
  expect(dropPatterns(d, []).docs).toBe(d);
});
