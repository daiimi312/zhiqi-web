import type { Chunk } from './types.ts';

const stop = new Set([
  '什么',
  '怎么',
  '是否',
  '这个',
  '那个',
  '请问',
  '一下',
  '哪些',
  '可以',
  '我们',
  '你们',
  'the',
  'what',
  'which',
  'is',
  'are',
  'a',
  'an',
  'of',
  'to',
  'for',
]);
function tokens(input: string) {
  const text = input.normalize('NFKC').toLowerCase();
  const result: string[] = text.match(/[a-z0-9]+/g) || [];
  for (const match of text.matchAll(/[\p{Script=Han}]+/gu)) {
    for (let i = 0; i < match[0].length - 1; i++) result.push(match[0].slice(i, i + 2));
  }
  return result.filter((token) => !stop.has(token));
}
/**
 * 使用中文双字词、英文词与低权重同义词进行 BM25 排序。
 * 调用者负责先限定用户和事项范围；没有词项命中时返回空数组，不把任意片段当成答案依据。
 */
export function retrieve(question: string, chunks: Chunk[], limit = 6) {
  // 中文双字词与英文单词共同索引；领域同义词以较低权重补充，不覆盖原问题。
  if (!chunks.length) return [];
  const weights = new Map(tokens(question).map((term) => [term, 1.5]));
  const domains: [RegExp, string][] = [
    [/视频|演示|录屏|video/i, '视频 MP4 分钟 分辨率 1080 格式'],
    [/材料|准备|交什么|文档|material/i, '材料 文档 视频 仓库 申请表 证明 PDF README'],
    [/截止|几号|哪天|何时|什么时候|几点|时间|日期|deadline|when|due/i, '截止 报名 提交 日期 评审'],
    [/代码|源码|仓库|github|gitee|repo/i, '代码 源码 仓库 github gitee readme'],
    [/资格|组队|团队|参与|条件|eligible/i, '对象 资格 全日制 在校 同校 组队 人数 年级 专业'],
  ];
  for (const [pattern, expansion] of domains)
    if (pattern.test(question))
      for (const term of tokens(expansion)) if (!weights.has(term)) weights.set(term, 0.4);
  const documents = chunks.map((chunk) => {
    const terms = tokens(chunk.text);
    const frequency = new Map<string, number>();
    for (const term of terms) frequency.set(term, (frequency.get(term) || 0) + 1);
    return { chunk, frequency, length: terms.length || 1 };
  });
  const average = documents.reduce((sum, document) => sum + document.length, 0) / documents.length;
  const frequency = new Map<string, number>();
  for (const term of weights.keys())
    frequency.set(term, documents.filter((document) => document.frequency.has(term)).length);
  return documents
    .map((document) => {
      let score = 0;
      for (const [term, weight] of weights) {
        const tf = document.frequency.get(term) || 0;
        if (!tf) continue;
        // BM25 同时考虑词频、文档频率和片段长度，避免长片段仅靠重复词占优。
        const df = frequency.get(term)!;
        const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
        score +=
          (weight * idf * (tf * 2.2)) / (tf + 1.2 * (0.25 + (0.75 * document.length) / average));
      }
      return { ...document.chunk, score };
    })
    .filter((document) => document.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
