// 对已保存的验收结果计算覆盖率，输出报告摘要；不读取服务端密钥或用户账号文件。
import { readFile, writeFile } from 'node:fs/promises';
// 结果、报告路径和人工标注均由调用方指定，不依赖仓库中的历史验收文档。
const [resultsFile, outputFile, goldFile] = process.argv.slice(2);
if (!resultsFile || !outputFile || !goldFile)
  throw new Error('用法：node scripts/evaluate-acceptance.mjs 结果.json 输出.json 标注.json');
// 只读取指定结果文件，不连接正式站数据库。
const results = JSON.parse(await readFile(resultsFile, 'utf8'));
// 人工标注的关键事实作为覆盖检查基准。
const gold = JSON.parse(await readFile(goldFile, 'utf8'));
// 比较时忽略排版空白和英文大小写。
const compact = (value) => String(value).replace(/\s/g, '').toLowerCase();
// 分别收集样本概况和引用抽检记录。
const summaries = [],
  citations = [];
// 累计关键事实数、命中数、可定位引用数和能支持结论的引用数。
let matched = 0,
  total = 0,
  located = 0,
  supported = 0;
// 只评估存在人工标注的样本，不能把未标注数据算作通过。
for (const sample of results.samples.filter((sample) => gold.samples[sample.id])) {
  // 读取这份样本实际保存的事项和提取字段。
  const workspace = sample.workspace;
  // 按样本 ID 取对应人工关键事实。
  const expected = gold.samples[sample.id];
  // 每个关键事实同时要求类别一致和全部关键词出现。
  const checks = expected.map(([type, terms]) => {
    // 在实际提取字段中寻找满足人工标注的项。
    const found = workspace.fields.find(
      (field) =>
        field.type === type && terms.every((term) => compact(field.value).includes(compact(term))),
    );
    // 每条人工事实都计入总数，未命中不能忽略。
    total++;
    // 满足完整检查条件才计入命中数。
    if (found) matched++;
    // 保留每项检查结果，报告可回溯具体遗漏。
    return { type, terms, covered: Boolean(found) };
  });
  // 保存输入、处理方式、页数、字段数与警告，方便评估结果解释。
  summaries.push({
    id: sample.id,
    url: sample.url,
    input: sample.input,
    mode: workspace.extractionMode,
    pageCount: workspace.documents[0].pages.length,
    fieldCount: workspace.fields.length,
    warning: workspace.analysisWarning || null,
    checks,
  });
  // 按固定顺序抽样，每份通知三条，不为提高结果而挑选引用。
  const picked = ['eligibility', 'date', 'material']
    .map((type) => workspace.fields.find((field) => field.type === type))
    .filter(Boolean);
  for (const field of workspace.fields)
    if (picked.length < 3 && !picked.includes(field)) picked.push(field);
  // 每份通知最多抽三条引用，抽样顺序固定。
  for (const field of picked.slice(0, 3)) {
    const page = workspace.documents.find((doc) => doc.id === field.source.documentId)?.pages[
      field.source.page - 1
    ];
    // 引文必须能在声明的文档页中定位。
    const correctPage = Boolean(page && compact(page).includes(compact(field.source.quote)));
    // 能定位还不够，引文必须实际包含字段所声称的要求。
    const supportsValue = compact(field.source.quote).includes(compact(field.value));
    // 统计来源位置正确的引用。
    if (correctPage) located++;
    // 来源位置和内容支持同时通过才算有依据。
    if (correctPage && supportsValue) supported++;
    // 保留抽检摘要和判定依据，不只输出一个总分。
    citations.push({
      sample: sample.id,
      type: field.type,
      label: field.label,
      value: field.value.slice(0, 90),
      sourcePage: field.source.page,
      quote: field.source.quote.slice(0, 90),
      correctPage,
      supportsValue,
    });
  }
}
// 覆盖率、引用核验和资格案例分别汇总，不能混称为整体准确率。
const summary = {
  checkedAt: results.finalChecked || results.rechecked,
  gold: {
    total,
    matched,
    coverage: matched / total,
    definition: '人工标注关键事实的字段覆盖率；不等同于全量问答准确率',
  },
  citations: { total: citations.length, located, supported },
  qualifications: results.qualifications.map((item) => ({
    label: item.label,
    expected: item.expected,
    actual: item.result.status,
    passed: item.expected === item.result.status,
  })),
  checks: results.checks,
  stream: results.stream
    ? {
        deltas: results.stream.deltas,
        mode: results.stream.message.mode,
        steps: [...new Set(results.stream.steps.map((event) => event.step.label))],
      }
    : null,
  samples: summaries,
  citationReview: citations,
};
// 报告以可阅读的 JSON 写入指定文件。
await writeFile(outputFile, JSON.stringify(summary, null, 2) + '\n');
console.log(
  JSON.stringify(
    {
      gold: summary.gold,
      citations: summary.citations,
      qualifications: summary.qualifications,
    },
    null,
    2,
  ),
);
