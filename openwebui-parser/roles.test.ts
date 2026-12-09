import { expect, test } from 'bun:test';
import { llamaForRole } from './server';

test('only listed roles go to LlamaParse', () => {
  const roles = new Set(['admin']);
  expect(llamaForRole('admin', roles)).toBe(true);
  expect(llamaForRole('user', roles)).toBe(false);
  expect(llamaForRole('', roles)).toBe(false);
});

test('"*" sends every upload to LlamaParse, even without the role header', () => {
  const roles = new Set(['*']);
  expect(llamaForRole('user', roles)).toBe(true);
  expect(llamaForRole('pending', roles)).toBe(true);
  expect(llamaForRole('', roles)).toBe(true);
});

test('a trailing comma in LLAMA_ROLES does not send header-less uploads to LlamaParse', () => {
  const roles = new Set(['admin', '']);
  expect(llamaForRole('', roles)).toBe(false);
});
