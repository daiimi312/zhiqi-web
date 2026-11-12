import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile } from '../lib/parse.ts';

test('long UTF-8 text files retain their final requirements instead of silently truncating', async () => {
  // 模拟用户上传较长 TXT，关键截止时间和材料放在原 80000 字限制之后。
  const ending = '\n最后一项材料要求：提交完整的源代码。最终截止日期：2026年12月31日。';
  const text = '这是一段需要保留的通知正文。\n'.repeat(7000) + ending;
  assert.ok(text.length > 80000);
  const result = await parseFile(Buffer.from(text, 'utf8'), 'text/plain');
  // 不仅核对末尾标记，还核对整份正文，防止任何中间段落被替换或漏掉。
  assert.equal(result.mode, 'text');
  assert.deepEqual(result.pages, [text]);
  assert.ok(result.pages[0].endsWith(ending));
});
