import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reconcileFields } from '../lib/reconcile.ts';
import type { Field } from '../lib/types.ts';
const field: Field = {
  id: 'old',
  type: 'eligibility',
  label: '参赛对象',
  value: '已确认内容',
  confirmed: true,
  source: {
    documentId: 'doc',
    page: 1,
    name: '通知',
    quote: '全日制在校本科生',
  },
};
test('重新整理保留人工确认，仅在标签和来源一致时复用旧 ID', () => {
  const extracted = ['学历', '学习形式', '学籍状态'].map((label, i) => ({
    ...field,
    id: `new-${i}`,
    label,
    confirmed: false,
    value: label,
  }));
  const result = reconcileFields([field], extracted);
  assert.equal(new Set(result.map((f) => f.id)).size, result.length);
  assert.equal(result.length, 4);
  assert.deepEqual(result.at(-1), field);
  assert.deepEqual(reconcileFields(result, extracted), result);
  const same = reconcileFields(
    [field],
    [{ ...field, id: 'new', value: '模型重写内容', confirmed: false }],
  );
  assert.deepEqual(same, [field]);
});
test('旧数据含重复 ID 时不会把已确认字段再追加多次', () => {
  assert.deepEqual(reconcileFields([field, field, field], []), [field]);
});
