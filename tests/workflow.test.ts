import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workflowAnswer, type WorkflowEvent } from '../lib/workflow.ts';
import { extractRules, splitChunks } from '../lib/core.ts';
import { eventData, partialAnswer } from '../lib/events.ts';
import { answer } from '../lib/ai.ts';
import type { NoticeDocument } from '../lib/types.ts';
import { emptyProfile } from '../lib/eligibility.ts';

const documents: NoticeDocument[] = [
  {
    id: 'first',
    name: '首份通知',
    mime: 'text/plain',
    path: '',
    createdAt: '',
    mode: 'text',
    pages: ['报名截止：2026年11月18日。\n材料要求：提交项目文档和 MP4 视频。'],
  },
  {
    id: 'second',
    name: '补充通知',
    mime: 'text/plain',
    path: '',
    createdAt: '',
    mode: 'text',
    pages: ['报名截止：2026年11月20日。\n参赛对象：本校全日制在校学生。'],
  },
];
const chunks = documents.flatMap(splitChunks),
  fields = documents.flatMap(extractRules);
const call = (name: string, args: unknown, id: string) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

test('foreign document chunks never reach model requests or answer references', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const secret = 'FOREIGN_ACCOUNT_PRIVATE_MARKER';
  const foreign = {
    id: 'foreign-chunk',
    documentId: 'foreign-doc',
    page: 1,
    text: `报名截止：2027年1月1日。${secret}`,
  };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    requests++;
    assert.ok(
      !String(options.body).includes(secret),
      'Foreign content must be filtered before model transmission',
    );
    return Response.json({
      choices: [
        {
          message: {
            content: '{"answer":"报名时间请核对原文[1]。","citations":[1]}',
          },
        },
      ],
    });
  });
  const result = await answer('报名截止时间', [...chunks, foreign], documents);
  assert.equal(requests, 1);
  assert.ok(
    result.sources.every((source) =>
      documents.some((document) => document.id === source.documentId),
    ),
  );
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('model tool arguments cannot select another account or workspace', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            tool_calls: [
              call(
                'search_notices',
                {
                  query: '报名',
                  workspaceId: 'foreign-workspace',
                  ownerId: 'foreign-user',
                },
                'bad-scope',
              ),
            ],
          },
        },
      ],
    }),
  );
  await assert.rejects(
    workflowAnswer('报名材料', chunks, documents, [], { fields, tasks: [] }),
    /unrecognized_keys|Unrecognized key/,
  );
});

test('workflow uses real function-call messages, compares conflicts, grounds citations and only proposes tasks', async (t) => {
  let plans = 0;
  let compared = false;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    if (request.tools) {
      plans++;
      if (plans === 1) {
        assert.equal(request.tool_choice.function.name, 'search_notices');
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [call('search_notices', { query: '报名截止时间与材料要求' }, 'one')],
              },
            },
          ],
        });
      }
      assert.ok(request.messages.some((message: { role: string }) => message.role === 'tool'));
      return Response.json({
        choices: [
          {
            message: {
              tool_calls: [
                call('compare_deadlines', {}, 'two'),
                call('draft_action_plan', {}, 'three'),
              ],
            },
          },
        ],
      });
    }
    const input = JSON.parse(request.messages[1].content);
    const dates = input.tools.find(
      (item: { tool: string }) => item.tool === 'compare_deadlines',
    ).result;
    assert.equal(dates.conflicts.length, 1);
    compared = true;
    const first = input.references.find((source: { quote: string }) =>
      source.quote.includes('11月18'),
    );
    const second = input.references.find((source: { quote: string }) =>
      source.quote.includes('11月20'),
    );
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              answer: `日期分别为11月18日[${first.number}]和11月20日[${second.number}]，需要核对。清单尚未加入。`,
              citations: [first.number, second.number],
            }),
          },
        },
      ],
    });
  });
  const tasks: never[] = [];
  const result = await workflowAnswer('核对截止时间并生成准备计划', chunks, documents, [], {
    fields,
    tasks,
  });
  assert.equal(plans, 2);
  assert.ok(compared);
  assert.match(result.mode, /通知核对/);
  assert.equal(result.sources.length, 2);
  assert.ok(result.proposals?.length);
  assert.equal(tasks.length, 0);
  assert.ok(result.proposals!.every((task) => !task.confirmed));
  assert.ok(result.steps.some((step) => step.label === '核对日期与通知差异'));
  assert.ok(result.text.includes('[1]') && result.text.includes('[2]'));
});

test('workflow rejects tools outside the allowlist before executing anything', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [{ message: { tool_calls: [call('delete_workspace', {}, 'bad')] } }],
    }),
  );
  await assert.rejects(workflowAnswer('delete', chunks, documents, [], { fields, tasks: [] }));
});

test('sequential tool selection can complete date checks and task drafting in separate rounds', async (t) => {
  let plans = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    if (request.tools) {
      const choices = [
        call('search_notices', { query: '报名截止与材料' }, 's'),
        call('compare_deadlines', {}, 'd'),
        call('draft_action_plan', {}, 'p'),
      ];
      return Response.json({
        choices: [{ message: { tool_calls: [choices[plans++]] } }],
      });
    }
    return Response.json({
      choices: [
        {
          message: {
            content: '{"answer":"请核对报名日期[1]，草稿待确认。","citations":[1]}',
          },
        },
      ],
    });
  });
  const result = await workflowAnswer('核对日期并生成准备计划', chunks, documents, [], {
    fields,
    tasks: [],
  });
  assert.equal(plans, 3);
  assert.ok(result.proposals?.length);
});

test('stream decoder preserves split UTF-8 and JSON escapes without exposing model reasoning', async (t) => {
  const encoder = new TextEncoder();
  const text = '资料中的视频为 MP4。\n请核对。[1]';
  const json = JSON.stringify({ answer: text, citations: [1] });
  let plans = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    if (request.tools) {
      plans++;
      return Response.json({
        choices: [
          {
            message: {
              tool_calls:
                plans === 1 ? [call('search_notices', { query: '视频材料' }, 'search')] : [],
            },
          },
        ],
      });
    }
    assert.equal(request.stream, true);
    const events = [
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { reasoning_content: 'PRIVATE_REASONING' } }],
        }) +
        '\n\n',
    ];
    for (let offset = 0; offset < json.length; offset += 3)
      events.push(
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { content: json.slice(offset, offset + 3) } }],
          }) +
          '\n\n',
      );
    events.push(
      'data: ' +
        JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n',
    );
    const bytes = encoder.encode(events.join(''));
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          controller.close();
        },
      }),
    );
  });
  const updates: WorkflowEvent[] = [];
  const result = await workflowAnswer('视频要求', chunks, documents, [], {
    fields,
    tasks: [],
    onEvent: (event) => updates.push(event),
  });
  assert.equal(result.text, text);
  assert.ok(updates.filter((event) => event.type === 'delta').length > 3);
  assert.ok(!JSON.stringify(updates).includes('PRIVATE_REASONING'));
  assert.equal(partialAnswer('{"answer":"a\\n\\u4e'), 'a\n');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: one\r\ndata: two\r\n\r\n'));
      controller.close();
    },
  });
  const values: string[] = [];
  for await (const value of eventData(body)) values.push(value);
  assert.deepEqual(values, ['one\ntwo']);
});

test('unverifiable final citations are rejected rather than stored as trusted answers', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    return request.tools
      ? Response.json({ choices: [{ message: { tool_calls: [] } }] })
      : Response.json({
          choices: [
            {
              message: {
                content: '{"answer":"错误来源[99]","citations":[99]}',
              },
            },
          ],
        });
  });
  await assert.rejects(
    workflowAnswer('视频要求', chunks, documents, [], { fields, tasks: [] }),
    /引用/,
  );
});

test('eligibility questions always compare the server-owned profile, including providers ignoring forced tools', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  const profile = {
    ...emptyProfile(),
    school: 'PRIVATE_CURRENT_SCHOOL',
    education: '本科',
  };
  let checked = false;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    if (request.tools) return Response.json({ choices: [{ message: { tool_calls: [] } }] });
    const input = JSON.parse(request.messages[1].content);
    if (input.sources) {
      assert.ok(!JSON.stringify(input).includes(profile.school), '条件提取不需要发送个人资料');
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                groups: [
                  {
                    label: '资格',
                    conditions: [
                      {
                        label: '本校要求',
                        dimension: 'school',
                        operator: 'review',
                        values: [],
                        documentId: 'second',
                        page: 1,
                        quote: '参赛对象：本校全日制在校学生。',
                      },
                    ],
                  },
                ],
              }),
            },
          },
        ],
      });
    }
    assert.equal(input.personalProfile.school, profile.school);
    const result = input.tools.find(
      (item: { tool: string }) => item.tool === 'check_eligibility',
    ).result;
    assert.equal(result.status, 'review');
    checked = true;
    return Response.json({
      choices: [
        {
          message: {
            content: '{"answer":"本校与学籍条件仍需核对[1]，不能直接认定符合。","citations":[1]}',
          },
        },
      ],
    });
  });
  const result = await workflowAnswer('我能参加吗', chunks, documents, [], {
    fields,
    tasks: [],
    profile,
  });
  assert.ok(checked);
  assert.ok(result.steps.some((step) => step.id === 'local-eligibility'));
});

test('missing redundant citation arrays are recovered only from explicit valid inline references', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    const request = JSON.parse(String(options.body));
    return request.tools
      ? Response.json({ choices: [{ message: { tool_calls: [] } }] })
      : Response.json({
          choices: [{ message: { content: '{"answer":"视频材料见原文[1]。"}' } }],
        });
  });
  const result = await workflowAnswer('视频要求', chunks, documents, [], {
    fields,
    tasks: [],
  });
  assert.equal(result.sources.length, 1);
  assert.equal(result.text, '视频材料见原文[1]。');
});
