import { expect, test } from 'bun:test';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'parser-cache-'));
process.env.CACHE_DIR = dir;
process.env.LLAMA_CLOUD_API_KEY = 'invalid-key-so-any-network-call-fails';
const { llamaParse, unescapeEntities } = await import('./server.ts');

test('entities decode once, unknown ones stay', () => {
  expect(unescapeEntities('A&#x26;B &amp;lt; &#x3C;5 &apos;x&apos; &M; &#0;')).toBe("A&B &lt; <5 'x' &M; &#0;");
});

test('a cached parse is served without calling LlamaParse, with current cleanup applied', async () => {
  const bytes = new TextEncoder().encode('fake pdf bytes for cache test');
  const hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  await Bun.write(join(dir, `${hash}.${process.env.LLAMA_TIER ?? 'cost_effective'}.${process.env.LLAMA_VERSION ?? 'latest'}.json`),
    JSON.stringify({ pages: [{ page_number: 2, markdown: '| Color | Code |\n|---|---|\n| Red &#x26; Blue | R1 |' }] }));
  const docs = await llamaParse(bytes, 'x.pdf');
  expect(docs).toEqual([{ page_content: '- Color: Red & Blue; Code: R1', metadata: { page: 1, page_label: '2', parser: 'llamaparse-cost_effective' } }]);
});

test('a cache miss goes to LlamaParse (fails here on the bad key) and writes nothing', async () => {
  const before = (await readdir(dir)).length;
  await expect(llamaParse(new TextEncoder().encode('uncached'), 'y.pdf')).rejects.toThrow();
  expect((await readdir(dir)).length).toBe(before);
});
