// Regression cases from code review. Each failed before its fix.
import { expect, test } from 'bun:test';
import { flattenTables, htmlTableToLines, mdTablesToLines, repeatedLines, safeFilename, decodeText } from './server.ts';

test('<th> row labels in the body stay data rows', () => {
  const html = '<table><tr><th>Color</th><th>Code</th></tr><tr><th>Red</th><td>R1</td></tr><tr><th>Blue</th><td>B2</td></tr></table>';
  expect(htmlTableToLines(html)).toBe('- Color: Red; Code: R1\n- Color: Blue; Code: B2');
});

test('rowspan keeps later cells under their own columns', () => {
  const html = '<table><tr><th>Series</th><th>Function</th><th>Code</th></tr>'
    + '<tr><td rowspan="2">AX</td><td>Alpha</td><td>10</td></tr><tr><td>Beta</td><td>40</td></tr></table>';
  expect(htmlTableToLines(html)).toBe('- Series: AX; Function: Alpha; Code: 10\n- Series: AX; Function: Beta; Code: 40');
});

test('a short row uses up a rowspan so it never leaks into a later row', () => {
  const html = '<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td>1</td><td>2</td><td rowspan="2">X</td></tr>'
    + '<tr><td>3</td></tr><tr><td>5</td><td>6</td><td>7</td></tr></table>';
  expect(htmlTableToLines(html)).toBe('- A: 1; B: 2; C: X\n- A: 3; C: X\n- A: 5; B: 6; C: 7');
});

test('entities inside HTML cells are decoded exactly once', () => {
  const html = '<table><tr><th>Note</th></tr><tr><td>&amp;lt;5 mm &amp; up</td></tr></table>';
  expect(flattenTables(html).trim()).toBe('- Note: &lt;5 mm & up');
});

test('a bare < and > in cell text is kept, not stripped as a tag', () => {
  const html = '<table><tr><th>Note</th></tr><tr><td>thickness < 5 mm, > 8 mm <b>ok</b></td></tr></table>';
  expect(htmlTableToLines(html)).toBe('- Note: thickness < 5 mm, > 8 mm ok');
});

test('a <td> header row of 3+ labels names the columns; 2-column key/value tables are left alone', () => {
  expect(htmlTableToLines('<table><tr><td>Color</td><td>Code</td><td>Notes</td></tr><tr><td>Red</td><td>R1</td><td>x</td></tr></table>'))
    .toBe('- Color: Red; Code: R1; Notes: x');
  expect(htmlTableToLines('<table><tr><td>Weight</td><td>Heavy</td></tr><tr><td>Size</td><td>36</td></tr></table>'))
    .toBe('- Weight; Heavy\n- Size; 36');
});

test('a full-width section row labels the rows below it; rows above the header get no column names', () => {
  const html = '<table><tr><td>pre</td><td>x</td></tr><tr><th>Color</th><th>Code</th></tr>'
    + '<tr><th colspan="2">Gizmos</th></tr><tr><td>Red</td><td>R1</td></tr>'
    + '<tr><th colspan="2">Widgets</th></tr><tr><td>Blue</td><td>B2</td></tr></table>';
  expect(htmlTableToLines(html)).toBe('- pre; x\n- Gizmos; Color: Red; Code: R1\n- Widgets; Color: Blue; Code: B2');
});

test('an escaped pipe stays inside its markdown cell', () => {
  expect(mdTablesToLines('| Model | Desc |\n|---|---|\n| 4024 | a \\| b |')).toBe('- Model: 4024; Desc: a | b');
});

test('a first body row of plain values after a colspan header is not swallowed', () => {
  const html = '<table><tr><th></th><th colspan="2">Color</th></tr><tr><td></td><td>Red</td><td>Blue</td></tr></table>';
  expect(htmlTableToLines(html)).toContain('Red');
});

test('per-page part-number lines are not treated as a repeated footer', () => {
  const layer = new Map([1, 2, 3, 4].map(n => [n, `Model 78${40 + n} gadget unit\nProduct Guide 2024 page ${11 + n}`] as [number, string]));
  const rep = repeatedLines(layer);
  expect([...rep.keys()].some(k => k.startsWith('model'))).toBe(false);
  expect([...rep.keys()].some(k => k.startsWith('product guide'))).toBe(true);
});

test('a filename with a bare % does not throw', () => {
  expect(safeFilename('2f1c9d0e-1111-2222-3333-444455556666_Rebate 50% off.pdf')).toBe('Rebate 50% off.pdf');
  expect(safeFilename('Spec%20Sheet.pdf')).toBe('Spec Sheet.pdf');
});

test('cp1252 and UTF-16 text files decode', () => {
  expect(decodeText(new Uint8Array([0x33, 0x2f, 0x34, 0xb0, 0x20, 0x63, 0x61, 0x66, 0xe9]))).toBe('3/4° café');
  expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41, 0x00, 0xe9, 0x00]))).toBe('Aé');
  expect(decodeText(new TextEncoder().encode('plain ✓'))).toBe('plain ✓');
});
