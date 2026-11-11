import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractionBatches } from '../lib/extraction.ts';
import { analyze } from '../lib/ai.ts';
import { extractRules } from '../lib/core.ts';
import type { NoticeDocument } from '../lib/types.ts';

const doc = (pages: string[]): NoticeDocument => ({ id: 'long-doc', name: '测试.pdf', mime: 'application/pdf', path: '', createdAt: '', mode: 'text', pages });

test('model batches cover every page and split long pages with overlap, retaining original page numbers', () => {
  const long = Array.from({ length: 3000 }, (_, i) => `Line ${i}: original text.\n`).join('');
  const pages = ['First page', '', long, 'Final page'];
  const batches = extractionBatches(pages);
  assert.ok(batches.length > 2);
  for (const batch of batches) assert.ok(batch.reduce((sum, part) => sum + part.text.length + 40, 0) <= 12000);
  const parts = batches.flat();
  assert.equal(parts.at(-1)?.page, 4);
  for (const part of parts) assert.ok(pages[part.page - 1].includes(part.text));
  for (let i = 0; i < 3000; i++) assert.ok(parts.some(part => part.page === 3 && part.text.includes(`Line ${i}: original text.`)));
});

test('AI extraction processes beyond 80000 characters and 60 fields with grounded final-page references', async t => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => { if (previous === undefined) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = previous; });
  const requested: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    const batch = JSON.parse(request.messages[1].content) as { page: number; text: string }[];
    const fields = batch.flatMap(part => {
      requested.push(part.page);
      const quote = part.text.match(/材料要求：第\d+页测试材料。/)?.[0];
      return quote ? [{ type: 'material', label: '材料要求', value: quote, page: part.page, quote }] : [];
    });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ fields }) } }] });
  });
  const document = doc(Array.from({ length: 70 }, (_, i) => `材料要求：第${i + 1}页测试材料。\n${'说明文字。'.repeat(300)}`));
  const result = await analyze(document);
  assert.equal(result.mode, 'ai');
  assert.equal(new Set(requested).size, 70);
  assert.equal(result.fields.length, 70);
  assert.ok(result.fields.some(field => field.source.page === 70 && field.source.quote.includes('第70页')));
  assert.ok(result.chunks.some(chunk => chunk.page === 70));
});

test('rule extraction also retains requirements after the first 60 results', () => {
  const fields = extractRules(doc(Array.from({ length: 80 }, (_, i) => `材料要求：第${i + 1}页测试材料。`)));
  assert.equal(fields.length, 80);
  assert.equal(fields.at(-1)?.source.page, 80);
});
