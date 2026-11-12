import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractionBatches } from '../lib/extraction.ts';
import { analyze, answer, completion } from '../lib/ai.ts';
import { extractRules } from '../lib/core.ts';
import type { NoticeDocument } from '../lib/types.ts';

const doc = (pages: string[]): NoticeDocument => ({
  id: 'long-doc',
  name: '测试.pdf',
  mime: 'application/pdf',
  path: '',
  createdAt: '',
  mode: 'text',
  pages,
});

test('model batches cover every page and split long pages with overlap, retaining original page numbers', () => {
  const long = Array.from({ length: 3000 }, (_, i) => `Line ${i}: original text.\n`).join('');
  const pages = ['First page', '', long, 'Final page'];
  const batches = extractionBatches(pages);
  assert.ok(batches.length > 2);
  for (const batch of batches)
    assert.ok(batch.reduce((sum, part) => sum + part.text.length + 40, 0) <= 12000);
  const parts = batches.flat();
  assert.equal(parts.at(-1)?.page, 4);
  for (const part of parts) assert.ok(pages[part.page - 1].includes(part.text));
  for (let i = 0; i < 3000; i++)
    assert.ok(
      parts.some((part) => part.page === 3 && part.text.includes(`Line ${i}: original text.`)),
    );
});

test('AI extraction processes beyond 80000 characters and 60 fields with grounded final-page references', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const requested: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    const batch = JSON.parse(request.messages[1].content) as { page: number; text: string }[];
    const fields = batch.flatMap((part) => {
      requested.push(part.page);
      const quote = part.text.match(/材料要求：第\d+页测试材料。/)?.[0];
      return quote
        ? [{ type: 'material', label: '材料要求', value: quote, page: part.page, quote }]
        : [];
    });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ fields }) } }] });
  });
  const document = doc(
    Array.from(
      { length: 70 },
      (_, i) => `材料要求：第${i + 1}页测试材料。\n${'说明文字。'.repeat(300)}`,
    ),
  );
  const result = await analyze(document);
  assert.equal(result.mode, 'ai');
  assert.equal(new Set(requested).size, 70);
  assert.equal(result.fields.length, 70);
  assert.ok(
    result.fields.some(
      (field) => field.source.page === 70 && field.source.quote.includes('第70页'),
    ),
  );
  assert.ok(result.chunks.some((chunk) => chunk.page === 70));
});

test('rule extraction also retains requirements after the first 60 results', () => {
  const fields = extractRules(
    doc(Array.from({ length: 80 }, (_, i) => `材料要求：第${i + 1}页测试材料。`)),
  );
  assert.equal(fields.length, 80);
  assert.equal(fields.at(-1)?.source.page, 80);
});

test('empty or truncated model output retries without exposing reasoning content', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    assert.equal(request.thinking.type, 'disabled');
    calls++;
    assert.equal(request.max_tokens, calls === 1 ? 8192 : 16384);
    return Response.json({
      choices: [
        {
          finish_reason: calls === 1 ? 'length' : 'stop',
          message: {
            content: calls === 1 ? '' : '{"fields":[]}',
            reasoning_content: 'internal reasoning must never be used as the answer',
          },
        },
      ],
    });
  });
  assert.equal(await completion([{ role: 'user', content: 'test' }], true), '{"fields":[]}');
  assert.equal(calls, 2);
});

test('provider failures preserve grounded rule extraction with an explicit warning', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  const result = await analyze(doc(['报名截止：2026年12月31日。']));
  assert.equal(result.mode, 'rules');
  assert.ok(result.warning);
  assert.ok(result.fields[0].source.quote.includes('2026年12月31日'));
  assert.ok(result.chunks.length);
});

test('short source quotations cannot substantiate extra material requirements invented in a value', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: [
                {
                  type: 'material',
                  label: '材料',
                  value: '报名表和身份证复印件',
                  page: 1,
                  quote: '提交报名表。',
                },
              ],
            }),
          },
        },
      ],
    }),
  );
  const result = await analyze(doc(['材料要求：提交报名表。']));
  assert.equal(result.fields[0].value, '提交报名表。');
  assert.ok(!JSON.stringify(result.fields).includes('身份证'));
});

test('引用重试后仍失败的字段被丢弃，其他真实字段保留并显示待核对提示', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: [
                {
                  type: 'material',
                  label: '报名表',
                  value: '提交报名表。',
                  page: 1,
                  quote: '提交报名表。',
                },
                {
                  type: 'material',
                  label: '不存在的材料',
                  value: '提交身份证。',
                  page: 2,
                  quote: '提交身份证。',
                },
              ],
            }),
          },
        },
      ],
    });
  });
  const result = await analyze(doc(['材料要求：提交报名表。']));
  assert.equal(calls, 2);
  assert.equal(result.mode, 'ai');
  assert.equal(result.fields.length, 1);
  assert.match(result.warning!, /1 条/);
  assert.ok(!JSON.stringify(result.fields).includes('身份证'));
});

test('questions rebuild a missing index and do not invent personal registration history', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const document = doc(['视频材料要求：MP4格式，三分钟。']);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: { content: JSON.stringify({ answer: '视频为三分钟 MP4。[1]', citations: [1] }) },
        },
      ],
    }),
  );
  const result = await answer('视频有什么要求？', [], [document]);
  assert.match(result.mode, /通知问答/);
  assert.equal(result.sources[0].page, 1);
  const history = await answer('我报名过什么比赛', [], [document]);
  assert.match(history.text, /尚无你的实际报名记录/);
  assert.equal(history.sources.length, 0);
});

test('a failed tool workflow returns clearly labeled source excerpts instead of an unverified answer', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 503 }));
  t.mock.method(console, 'error', () => undefined);
  const document = doc(['视频要求：MP4格式，三分钟。']);
  const result = await answer('视频要求', [], [document], { fields: [], tasks: [] });
  assert.equal(result.mode, '原文摘录');
  assert.ok(result.sources[0].quote.includes('三分钟'));
});
