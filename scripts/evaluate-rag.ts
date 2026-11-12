// 使用公开赛道正文检查检索覆盖；结果仅用于回归，不代表真实用户问答准确率。
import { readFile } from 'node:fs/promises';
import { splitChunks } from '../lib/core.ts';
import { retrieve } from '../lib/retrieval.ts';
import type { Chunk } from '../lib/types.ts';

if (!process.argv[2])
  throw new Error('用法：node --experimental-strip-types scripts/evaluate-rag.ts 正文文件');
const text = await readFile(process.argv[2], 'utf8');
const chunks = splitChunks({
  id: 'public-10038',
  name: '公开赛道通知',
  mime: 'text/plain',
  path: '',
  pages: [text],
  mode: 'web',
  createdAt: '',
});
const cases: { question: string; expected?: RegExp }[] = [
  { question: '一个队可以有多少名学生？', expected: /1-3名/ },
  { question: '指导老师最多几名？', expected: /2名指导/ },
  { question: '985本科生可以选择什么组？', expected: /只能报名A组/ },
  { question: '小程序要结合哪些微信生态能力？', expected: /订阅消息|微信云开发/ },
  { question: '作品需要交哪些材料？', expected: /功能演示视频/ },
  { question: '什么时候能看到省赛评审意见？', expected: /2027年1月底/ },
  { question: '省赛作品在哪里提交？', expected: /个人中心所报赛项|个人中心赛段/ },
  { question: '可以做校园服务相关选题吗？', expected: /AI赋能校园生活|校园服务/ },
  { question: '演示视频需要提供吗？', expected: /功能演示视频/ },
  { question: '宇宙飞船燃料型号是什么？' },
];
function baseline(question: string, data: Chunk[]) {
  const clean = question.replace(/[\s，。？！、,.?!]/g, '').toLowerCase();
  const tokens = new Set(
    Array.from({ length: Math.max(0, clean.length - 1) }, (_, i) => clean.slice(i, i + 2)),
  );
  return data
    .map((chunk) => ({
      ...chunk,
      score: [...tokens].filter((token) => chunk.text.toLowerCase().includes(token)).length,
    }))
    .filter((chunk) => chunk.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}
const results = cases.map((item) => {
  const before = baseline(item.question, chunks);
  const after = retrieve(item.question, chunks, 3);
  const hit = (selected: Chunk[]) =>
    item.expected
      ? selected.some((chunk) => item.expected!.test(chunk.text))
      : selected.length === 0;
  return {
    question: item.question,
    baseline: hit(before),
    bm25: hit(after),
    retrieved: after.map((chunk) => chunk.id),
  };
});
console.log(
  JSON.stringify(
    {
      source: 'https://www.boxuegu.com/matchTrack/detail/?id=10038',
      cases: cases.length,
      chunks: chunks.length,
      baselineHitAt3: results.filter((row) => row.baseline).length / cases.length,
      bm25HitAt3: results.filter((row) => row.bm25).length / cases.length,
      results,
    },
    null,
    2,
  ),
);
