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

test('服务遗漏共同在读条件时仍用真实原文补齐，不能只凭学历就判定资格', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const quote = '每队不超过3人。';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: [
                {
                  type: 'eligibility',
                  label: '队伍人数',
                  value: quote,
                  page: 1,
                  quote,
                },
              ],
            }),
          },
        },
      ],
    }),
  );
  const result = await analyze(doc(['参赛对象为全日制在校学生。\n' + quote]));
  assert.ok(
    result.fields.some(
      (field) => field.type === 'eligibility' && /全日制在校学生/.test(field.value),
    ),
  );
  assert.ok(result.fields.some((field) => /不超过3人/.test(field.value)));
});

test('承办方设备表跨列引用不能伪造为学生材料，恢复原页而不是保留拼接内容', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const pages = [
    '竞赛所需硬件、软件和辅助工具由承办院校统一提供。\n（四）设备与技术环境',
    '序号 设备名称 配置及版本要求 数量\n3 路由器 WAN口数量：1个 1台/每队\nLAN口数量：5个及以上',
  ];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: [
                {
                  type: 'material',
                  label: '路由器配置',
                  value: 'WAN口数量：1个；LAN口数量：5个及以上',
                  quote: 'WAN口数量：1个；LAN口数量：5个及以上',
                  page: 2,
                },
              ],
            }),
          },
        },
      ],
    }),
  );
  const result = await analyze(doc(pages));
  assert.equal(result.warning, undefined);
  assert.ok(result.fields.length > 0);
  assert.ok(result.fields.every((field) => field.type === 'other'));
  assert.ok(
    result.fields.every((field) => pages[field.source.page - 1].includes(field.source.quote)),
  );
  assert.ok(result.fields.some((field) => /5个及以上/.test(field.value)));
});

test('单批超过60条或单条超过600字时仍保留完整、有真实来源的要求', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const quotes = Array.from({ length: 70 }, (_, i) => `材料要求：提交第${i + 1}项文件。`);
  const long = '材料要求：' + '请按通知提供完整的项目介绍与说明材料。'.repeat(60);
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: [...quotes, long].map((quote, i) => ({
                type: 'material',
                label: `材料${i + 1}`,
                value: quote,
                page: 1,
                quote,
              })),
            }),
          },
        },
      ],
    }),
  );
  const page = [...quotes, long].join('\n');
  const result = await analyze(doc([page]));
  assert.equal(result.mode, 'ai');
  assert.equal(result.warning, undefined);
  assert.ok(result.fields.length > 71);
  assert.ok(
    result.fields.every((field) => field.value.length <= 600 && page.includes(field.source.quote)),
  );
  assert.equal(
    result.fields
      .filter((field) => field.label === '材料71')
      .map((field) => field.value)
      .join(''),
    long,
  );
  assert.ok(result.fields.some((field) => field.value === quotes[69]));
});

test('某个批次服务失败时保留其他批次成功结果，仅对失败片段回退并保留原始页码', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'unit-test-only';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const pages = Array.from({ length: 7 }, (_, i) => `材料要求：第${i + 1}页测试材料。`);
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    const batch = JSON.parse(request.messages[1].content) as {
      page: number;
      text: string;
    }[];
    if (batch.some((part) => part.page === 7)) return new Response('', { status: 503 });
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              fields: batch.map((part) => ({
                type: 'material',
                label: '已核验材料',
                value: part.text,
                quote: part.text,
                page: part.page,
              })),
            }),
          },
        },
      ],
    });
  });
  const result = await analyze(doc(pages));
  assert.equal(result.mode, 'ai');
  assert.match(result.warning!, /1 个片段/);
  assert.equal(result.fields.length, 7);
  assert.equal(result.fields.filter((field) => field.label === '已核验材料').length, 6);
  assert.ok(result.fields.some((field) => field.source.page === 7));
  for (const field of result.fields)
    assert.ok(pages[field.source.page - 1].includes(field.source.quote));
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
    const batch = JSON.parse(request.messages[1].content) as {
      page: number;
      text: string;
    }[];
    const fields = batch.flatMap((part) => {
      requested.push(part.page);
      const quote = part.text.match(/材料要求：第\d+页测试材料。/)?.[0];
      return quote
        ? [
            {
              type: 'material',
              label: '材料要求',
              value: quote,
              page: part.page,
              quote,
            },
          ]
        : [];
    });
    return Response.json({
      choices: [{ message: { content: JSON.stringify({ fields }) } }],
    });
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
          message: {
            content: JSON.stringify({
              answer: '视频为三分钟 MP4。[1]',
              citations: [1],
            }),
          },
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
  const result = await answer('视频要求', [], [document], {
    fields: [],
    tasks: [],
  });
  assert.equal(result.mode, '原文摘录');
  assert.ok(result.sources[0].quote.includes('三分钟'));
  assert.ok(result.steps);
  assert.ok(result.steps.some((step) => step.status === 'done'));
  assert.ok(!result.steps.some((step) => step.detail?.includes('来源校验')));
});

test('connection timeouts preserve completed workflow steps and do not pretend citations failed', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-timeout-test';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    if (request.tools)
      return Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'search',
                  type: 'function',
                  function: {
                    name: 'search_notices',
                    arguments: '{"query":"视频要求"}',
                  },
                },
              ],
            },
          },
        ],
      });
    // 模拟 TCP 多地址连接超时，不把底层错误正文或配置值放入返回内容。
    throw new TypeError('fetch failed', {
      cause: new AggregateError([
        Object.assign(new Error('private transport detail'), {
          code: 'ETIMEDOUT',
        }),
      ]),
    });
  });
  const document = doc([
    '商业模式创新、用户体验创新六个维度说明作品特色。\n视频要求：MP4格式，三分钟。\n评审标准按创新性评分。',
  ]);
  const result = await answer('视频有什么具体要求？', [], [document], {
    fields: [],
    tasks: [],
    onEvent: () => {},
  });
  assert.match(result.text, /连接超时/);
  assert.ok(result.steps);
  assert.ok(!result.text.includes('商业模式'));
  assert.ok(!result.text.includes('评审标准'));
  assert.ok(result.steps.some((step) => step.id === 'tool-1' && step.status === 'done'));
  assert.ok(result.steps.some((step) => step.id === 'generation' && step.status === 'error'));
  assert.ok(!result.steps.some((step) => step.status === 'running'));
  assert.ok(!JSON.stringify(result).includes('来源校验'));
  assert.ok(!JSON.stringify(result).includes('private transport detail'));
  assert.ok(
    result.sources.every((source) => document.pages[source.page - 1].includes(source.quote)),
  );
});
