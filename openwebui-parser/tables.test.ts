import { expect, test } from 'bun:test';
import { htmlTableToLines, mdTablesToLines } from './server.ts';

const want4100 = '- 4100; Basic A1: ●; Basic A2: ●; Basic A3: ●; Basic A4: ●; Basic A6: ●; Advanced B1: ●; Advanced B2: ●';

for (const sub of ['th', 'td']) {
  test(`html group header + ${sub} sub-header keeps option names on marks`, () => {
    const html = `<table>
<tr><th></th><th colspan="7">Basic</th><th colspan="2">Advanced</th></tr>
<tr><${sub}></${sub}><${sub}>A1</${sub}><${sub}>A2</${sub}><${sub}>A3</${sub}><${sub}>A4</${sub}><${sub}>A5</${sub}><${sub}>A6</${sub}><${sub}>A7</${sub}><${sub}>B1</${sub}><${sub}>B2</${sub}></tr>
<tr><td>4100</td><td>●</td><td>●</td><td>●</td><td>●</td><td></td><td>●</td><td></td><td>●</td><td>●</td></tr>
</table>`;
    const out = htmlTableToLines(html);
    expect(out).toBe(want4100);
    expect(out).not.toContain('A5');
  });
}

test('md group header + sub-header row', () => {
  const md = `| | Basic | | | | | | | Advanced | |
|---|---|---|---|---|---|---|---|---|---|
| | A1 | A2 | A3 | A4 | A5 | A6 | A7 | B1 | B2 |
| 4100 | ● | ● | ● | ● | | ● | | ● | ● |`;
  expect(mdTablesToLines(md)).toBe(want4100);
});

test('three header levels (section > group > column) all reach the value', () => {
  const html = `<table>
<tr><th></th><th colspan="4">Sprockets</th></tr>
<tr><th></th><th colspan="2">Single</th><th colspan="2">Paired</th></tr>
<tr><th>Style</th><th>Small</th><th>Large</th><th>Small</th><th>Large</th></tr>
<tr><td>Plain cover</td><td>Q100</td><td>Q101</td><td>Q200</td><td>Q201</td></tr>
</table>`;
  expect(htmlTableToLines(html)).toBe('- Style: Plain cover; Sprockets Single Small: Q100; Sprockets Single Large: Q101; Sprockets Paired Small: Q200; Sprockets Paired Large: Q201');
});

test('plain tables are unchanged', () => {
  expect(htmlTableToLines('<table><tr><th>Color</th><th>Code</th></tr><tr><td>Red</td><td>R1</td></tr></table>'))
    .toBe('- Color: Red; Code: R1');
  expect(mdTablesToLines('| Color | Code |\n|---|---|\n| Red | R1 |\n| Blue | B2 |'))
    .toBe('- Color: Red; Code: R1\n- Color: Blue; Code: B2');
});

test('a first body row of data is not mistaken for a sub-header', () => {
  expect(mdTablesToLines('| Model | | Notes |\n|---|---|---|\n| | 4024 | 85 |\n| B | 4025 | x |'))
    .toBe('- 4024; Notes: 85\n- Model: B; 4025; Notes: x');
});
