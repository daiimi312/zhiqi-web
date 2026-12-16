import { test } from 'node:test';
import assert from 'node:assert/strict';

test('中文时刻与24点保留精度，日期和时间区间留待确认', () => {
  assert.equal(normalizeDate('提交：2025年9月26日上午9点'), '2025-09-26T09:00:00+08:00');
  assert.equal(normalizeDate('提交：2025年9月26日下午5时30分'), '2025-09-26T17:30:00+08:00');
  assert.equal(normalizeDate('提交：2025年9月26日下午17:00'), '2025-09-26T17:00:00+08:00');
  assert.equal(normalizeDate('报名：2026年10月28日24：00'), '2026-10-29T00:00:00+08:00');
  assert.equal(normalizeDate('2025 年 10 月 15 日（周三）12 点'), '2025-10-15T12:00:00+08:00');
  assert.equal(normalizeDate('2026年7月1日一9月10日'), undefined);
  assert.equal(normalizeDate('2026 年9月10 日（周四）18 时至9 月13 日（周日）20 时'), undefined);
  for (const value of [
    '2026年11月17日-12月16日',
    '2026年9月10日18时至9月13日20时',
    '2025年11月12日上午9：30-11：00',
    '明天17:00前',
    '2026年10月28日24:01',
  ])
    assert.equal(normalizeDate(value), undefined, value);
});
import {
  normalizeDate,
  extractRules,
  draftTasks,
  calendar,
  rankChunks,
  splitChunks,
} from '../lib/core.ts';
import type { NoticeDocument, Task } from '../lib/types.ts';

const document: NoticeDocument = {
  id: 'doc-1',
  name: '通知.txt',
  mime: 'text/plain',
  path: '',
  createdAt: '',
  mode: 'text',
  pages: [
    '参赛对象：本校全日制在校生。\n报名截止：2026年11月18日。\n作品提交截止：2026年11月18日18:00。\n视频材料：MP4格式，5—8分钟。',
    '材料提交截止：11月20日。\n发布日期未说明年份，需核对。',
  ],
};

test('dates preserve precision and reject unsupported or ambiguous dates', () => {
  assert.equal(normalizeDate('截止：2026年11月18日'), '2026-11-18');
  assert.equal(normalizeDate('截止：2026年11月18日18:00'), '2026-11-18T18:00:00+08:00');
  assert.equal(normalizeDate('2026年2月29日'), undefined);
  assert.equal(normalizeDate('2028年2月29日'), '2028-02-29');
  assert.equal(normalizeDate('11月18日'), undefined);
  assert.equal(normalizeDate('2026年11月18日25:00'), undefined);
  assert.equal(normalizeDate('2026年11月18日至2026年11月20日'), undefined);
});
test('fields keep source pages, separate deadline types and preserve unknown years', () => {
  const fields = extractRules(document);
  const dates = fields.filter((field) => field.type === 'date');
  assert.equal(dates.length, 3);
  assert.equal(dates[0].label, '报名截止');
  assert.equal(dates[1].label, '材料提交截止');
  assert.equal(dates[2].date, undefined);
  assert.equal(dates[2].source.page, 2);
  for (const field of fields)
    assert.ok(document.pages[field.source.page - 1].includes(field.source.quote));
});
test('generating tasks twice retains existing state and avoids duplicating known fields', () => {
  const fields = extractRules(document);
  const first = draftTasks(fields, []);
  first[0].status = 'done';
  assert.equal(draftTasks(fields, first).length, 0);
  assert.equal(first[0].status, 'done');
  assert.ok(first.every((task) => !task.confirmed));
});
test('calendar exports only confirmed dates, converts China time and closes all-day ranges', () => {
  const task: Task = {
    id: 'one',
    title: '报名\nBEGIN:VEVENT',
    status: 'todo',
    date: '2026-11-18',
    confirmed: true,
    suggested: false,
  };
  const timed = { ...task, id: 'two', date: '2026-11-18T18:00:00+08:00' };
  const result = calendar([task, timed, { ...task, id: 'draft', confirmed: false }], '通知');
  assert.ok(result.includes('DTSTART;VALUE=DATE:20261118\r\nDTEND;VALUE=DATE:20261119'));
  assert.ok(result.includes('DTSTART:20261118T100000Z'));
  assert.ok(result.includes('SUMMARY:报名\\nBEGIN:VEVENT'));
  assert.equal((result.match(/\r\nBEGIN:VEVENT\r\n/g) || []).length, 2);
  assert.ok(!result.includes('draft@zhiqi'));
});
test('calendar folds Chinese text within UTF-8 line limits and rejects invalid dates', () => {
  const task: Task = {
    id: 'one',
    title: '这是中文任务标题'.repeat(20),
    status: 'todo',
    date: '2026-11-18',
    confirmed: true,
    suggested: false,
  };
  const result = calendar([task], '通知');
  for (const line of result.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.throws(() => calendar([{ ...task, date: '2026-02-30' }], '通知'));
  assert.throws(() => calendar([{ ...task, date: '2026-11-18\r\nBEGIN:VEVENT' }], '通知'));
});
test('retrieval is grounded in stored chunks and returns no result for unrelated input', () => {
  const chunks = splitChunks(document);
  const results = rankChunks('视频有什么要求', chunks);
  assert.ok(results.length > 0);
  assert.ok(results[0].text.includes('MP4'));
  assert.equal(rankChunks('宇宙飞船燃料', chunks).length, 0);
});

test('video questions exclude generic scoring requirements while retaining real video evidence', () => {
  const notice: NoticeDocument = {
    ...document,
    pages: [
      '商业模式创新、用户体验创新六个维度说明作品特色，具体要求请核对评分。',
      '提交材料建议包含源代码、功能演示视频、作品说明文档。',
    ],
  };
  const results = rankChunks('视频有什么具体要求？', splitChunks(notice));
  assert.equal(results.length, 1);
  assert.equal(results[0].page, 2);
  assert.ok(results[0].text.includes('功能演示视频'));
  // 原文未提及时不能因“要求”这类通用词返回评分段落充作视频依据。
  assert.equal(
    rankChunks('视频有什么具体要求？', splitChunks({ ...notice, pages: [notice.pages[0]] })).length,
    0,
  );
  // 混合问题不能因为含有“视频”就丢弃另一份文档中的源码要求。
  const combined = rankChunks(
    '视频和源代码分别有什么要求？',
    splitChunks({
      ...notice,
      pages: [...notice.pages, '源代码要求：提供完整仓库链接。'],
    }),
  );
  assert.ok(combined.some((chunk) => chunk.text.includes('功能演示视频')));
  assert.ok(combined.some((chunk) => chunk.text.includes('完整仓库链接')));
});
