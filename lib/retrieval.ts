import type { Chunk } from './types.ts';

// 这些常见问句词不作为检索线索，减少无关片段因通用词被命中。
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
  // 统一全角与半角形式，并把英文转成小写，减少书写形式造成的漏检。
  const text = input.normalize('NFKC').toLowerCase();
  // 英文和数字按连续词段收集。
  const result: string[] = text.match(/[a-z0-9]+/g) || [];
  // 找出每段连续中文，再用相邻两个字构成检索词。
  for (const match of text.matchAll(/[\p{Script=Han}]+/gu)) {
    // 双字滑动切分可以匹配报名、材料等中文词，不依赖外部分词服务。
    for (let i = 0; i < match[0].length - 1; i++) result.push(match[0].slice(i, i + 2));
  }
  // 删除停用词后返回可用于匹配的词项。
  return result.filter((token) => !stop.has(token));
}

// 只有单独询问视频时收窄主题；同时询问代码、日期等内容时保留跨条款检索能力。
export const videoOnlyQuestion = (question: string) =>
  /视频|录屏|\bvideo\b|\bmp4\b/i.test(question) &&
  !/代码|源码|文档|图片|资格|人数|组队|报名|日期|截止|评审|评分/.test(question);
/**
 * 使用中文双字词、英文词与低权重同义词进行 BM25 排序。
 * 调用者负责先限定用户和事项范围；没有词项命中时返回空数组，不把任意片段当成答案依据。
 */
export function retrieve(question: string, chunks: Chunk[], limit = 6) {
  // 中文双字词与英文单词共同索引；领域同义词以较低权重补充，不覆盖原问题。
  // 没有当前用户可用的原文片段时直接返回空结果。
  if (!chunks.length) return [];
  // 视频问题必须有视频或录屏相关依据；“具体要求”等通用词不能把评分、商业介绍混进结果。
  // 仅对明确的视频问题限定主题，普通材料问题仍可检索文档、代码等其他材料。
  const videoQuestion = videoOnlyQuestion(question);
  // 用户原问题中的词设置较高权重，优先保留直接匹配。
  const weights = new Map(tokens(question).map((term) => [term, 1.5]));
  // 为时间、材料、源码和资格类问题准备少量同义检索词。
  const domains: [RegExp, string][] = [
    [/视频|演示|录屏|video/i, '视频 MP4 分钟 分辨率 1080 格式'],
    [/材料|准备|交什么|文档|material/i, '材料 文档 视频 仓库 申请表 证明 PDF README'],
    [/截止|几号|哪天|何时|什么时候|几点|时间|日期|deadline|when|due/i, '截止 报名 提交 日期 评审'],
    [/代码|源码|仓库|github|gitee|repo/i, '代码 源码 仓库 github gitee readme'],
    [/资格|组队|团队|参与|条件|eligible/i, '对象 资格 全日制 在校 同校 组队 人数 年级 专业'],
  ];
  // 仅对匹配当前问题主题的类别扩词，不向所有问题添加全部关键词。
  for (const [pattern, expansion] of domains)
    if (pattern.test(question))
      for (const term of tokens(expansion)) if (!weights.has(term)) weights.set(term, 0.4);
  // 为每个授权原文片段建立词频表和长度记录。
  const documents = chunks.map((chunk) => {
    // 对通知片段使用与问题相同的分词方式。
    const terms = tokens(chunk.text);
    // 记录每个词的出现次数，问题词频与片段词频分别计算。
    const frequency = new Map<string, number>();
    // 逐词累计片段内出现次数。
    for (const term of terms) frequency.set(term, (frequency.get(term) || 0) + 1);
    // 片段最小长度按一计，避免评分时除以零。
    return { chunk, frequency, length: terms.length || 1 };
  });
  // 计算平均片段长度，用于抵消长段落天然含词较多的影响。
  const average = documents.reduce((sum, document) => sum + document.length, 0) / documents.length;
  // 记录每个词的出现次数，问题词频与片段词频分别计算。
  const frequency = new Map<string, number>();
  // 统计每个查询词命中了多少个片段，越常见的词区分度越低。
  for (const term of weights.keys())
    frequency.set(term, documents.filter((document) => document.frequency.has(term)).length);
  // 为每个片段计算分数，最后只返回有命中且排名靠前的片段。
  return documents
    .map((document) => {
      // 每个片段的相关性得分从零开始累加。
      let score = 0;
      for (const [term, weight] of weights) {
        // 取当前查询词在此片段中的出现次数。
        const tf = document.frequency.get(term) || 0;
        // 当前片段不含此词时跳过，不能凭空加分。
        if (!tf) continue;
        // BM25 同时考虑词频、文档频率和片段长度，避免长片段仅靠重复词占优。
        const df = frequency.get(term)!;
        // 只在少数片段出现的词获得更高区分权重。
        const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
        // 结合词权重、词频饱和度和长度归一化累加 BM25 分数。
        score +=
          (weight * idf * (tf * 2.2)) / (tf + 1.2 * (0.25 + (0.75 * document.length) / average));
      }
      // 保留原片段的文档 ID、页码和正文，同时附加相关性分数。
      return { ...document.chunk, score };
    })
    .filter(
      (document) =>
        document.score > 0 &&
        (!videoQuestion || /视频|录屏|\bvideo\b|\bmp4\b|\bmov\b/i.test(document.text)),
    )
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
