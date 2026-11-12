// 对已保存的验收结果计算覆盖率，输出报告摘要；不读取服务端密钥或用户账号文件。
import { readFile, writeFile } from 'node:fs/promises';
const [resultsFile, outputFile] = process.argv.slice(2);
if (!resultsFile || !outputFile)
  throw new Error('用法：node scripts/evaluate-acceptance.mjs 结果.json 输出.json');
const results = JSON.parse(await readFile(resultsFile, 'utf8'));
const gold = JSON.parse(
  await readFile(new URL('../docs/acceptance-20261112/gold.json', import.meta.url), 'utf8'),
);
const compact = (value) => String(value).replace(/\s/g, '').toLowerCase();
const summaries = [],
  citations = [];
let matched = 0,
  total = 0,
  located = 0,
  supported = 0;
for (const sample of results.samples.filter((sample) => gold.samples[sample.id])) {
  const workspace = sample.workspace;
  const expected = gold.samples[sample.id];
  const checks = expected.map(([type, terms]) => {
    const found = workspace.fields.find(
      (field) =>
        field.type === type && terms.every((term) => compact(field.value).includes(compact(term))),
    );
    total++;
    if (found) matched++;
    return { type, terms, covered: Boolean(found) };
  });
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
  for (const field of picked.slice(0, 3)) {
    const page = workspace.documents.find((doc) => doc.id === field.source.documentId)?.pages[
      field.source.page - 1
    ];
    const correctPage = Boolean(page && compact(page).includes(compact(field.source.quote)));
    const supportsValue = compact(field.source.quote).includes(compact(field.value));
    if (correctPage) located++;
    if (correctPage && supportsValue) supported++;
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
await writeFile(outputFile, JSON.stringify(summary, null, 2) + '\n');
console.log(
  JSON.stringify(
    { gold: summary.gold, citations: summary.citations, qualifications: summary.qualifications },
    null,
    2,
  ),
);
