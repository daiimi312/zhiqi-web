import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictingDates, isEligibilityText, dateDisplayLabel } from '../lib/notice-rules.ts';
import { extractRules } from '../lib/core.ts';
import { emptyProfile, evaluateEligibility } from '../lib/eligibility.ts';
import type { Field, NoticeDocument } from '../lib/types.ts';

const document = (pages: string[]): NoticeDocument => ({
  id: 'scope-fixture',
  name: '条件核对样本',
  mime: 'text/plain',
  path: '',
  pages,
  mode: 'text',
  createdAt: '',
});
const date = (id: string, label: string, value: string, quote = label): Field => ({
  id,
  label,
  date: value,
  value,
  type: 'date',
  confirmed: false,
  source: { documentId: 'scope-fixture', name: '通知', page: 1, quote },
});

test('资格识别排除标题、课程、教学目标、评委说明和作品形态，保留实际参赛限制', () => {
  const noise = [
    '1. 参赛对象',
    '组别 适用对象 报名规则',
    '6.获奖资格核心要求：',
    '本赛项对应的专业分类如下：',
    '专业大类 专业类 专业名称 核心课程',
    '面向对象建模与设计',
    '本赛项将前沿技术与开发实践结合，为计算机相关专业的教学改革提供实践载体。',
    '每一项评分都会有专门的评审组进行打分，评审组由专业设计师和相关领域学者组成。',
    '全国高校开发挑战赛面向全国在校学生，旨在培养具备工程能力的新一代开发者。',
    '参赛选手不得携带手机和移动存储设备进入赛场。',
    '参赛作品须以前端Web应用为主要呈现形态。',
  ];
  for (const text of noise) assert.equal(isEligibilityText(text), false, text);
  for (const text of [
    '参赛对象为全日制在校学生。',
    '每支参赛队伍不超过4人。',
    '指导教师不超过2名，指导教师须为本校专任教师。',
    '不得跨校组队。',
    '凡获得世界职业院校技能大赛争夺赛金奖的学生，不再参加对应赛道自治区相关赛项的比赛。',
  ])
    assert.equal(isEligibilityText(text), true, text);
  const fields = extractRules(document(noise));
  assert.equal(fields.filter((field) => field.type === 'eligibility').length, 0);
});

test('PDF 视觉换行不截断组队条件，来源仍是原页连续文字', () => {
  const page =
    '参赛队伍以学校为单位组队，不得跨校组队，每支参赛队\n伍不超过 4 人，每支参赛队伍指导教师不超过 2 名，指导教师\n须为本校专任教师。';
  const doc = document([page]);
  const fields = extractRules(doc).filter((field) => field.type === 'eligibility');
  assert.equal(fields.length, 1);
  assert.match(fields[0].value, /4 人/);
  assert.match(fields[0].value, /2 名/);
  assert.ok(page.includes(fields[0].source.quote));
});

test('同段的队员和教师人数分别核对，不能借用另一主体的数字', () => {
  const quote = '每队不超过4人，每队指导教师不超过2名。';
  const doc = document([quote]);
  const person = { ...emptyProfile(), advisorCount: 2 };
  const run = (count: number) =>
    evaluateEligibility(
      {
        groups: [
          {
            label: '参赛队',
            conditions: [
              {
                dimension: 'advisorCount',
                label: '指导教师人数',
                operator: 'max',
                values: [count],
                documentId: doc.id,
                page: 1,
                quote,
              },
            ],
          },
        ],
      },
      { documents: [doc], fields: [] },
      person,
    );
  assert.equal(run(2).status, 'match');
  assert.equal(run(4).status, 'review');
});

test('教师身份、既往金奖与院校地区缺少证明时不被遗漏，也不凭学校名误判', () => {
  const teacher = '指导教师须为本校专任教师。';
  const award = '凡获得世界职业院校技能大赛争夺赛金奖的学生，不再参加对应赛道比赛。';
  const region = '参赛选手为自治区高职院校全日制在籍学生。';
  const quote = '不得跨校组队。';
  const doc = document([teacher + award + region + quote]);
  const fields: Field[] = [teacher, award, region].map((value, i) => ({
    id: String(i),
    type: 'eligibility',
    label: '参与条件',
    value,
    confirmed: false,
    source: { documentId: doc.id, name: doc.name, page: 1, quote: value },
  }));
  const person = { ...emptyProfile(), sameSchool: true, school: '某学校' };
  const result = evaluateEligibility(
    {
      groups: [
        {
          label: '参赛选手',
          conditions: [
            {
              label: '同校',
              dimension: 'sameSchool',
              operator: 'equals',
              values: [true],
              documentId: doc.id,
              page: 1,
              quote,
            },
          ],
        },
      ],
    },
    { documents: [doc], fields },
    person,
  );
  for (const label of ['指导教师身份', '既往金奖获奖经历', '院校范围']) {
    assert.ok(
      result.groups[0].checks.some((check) => check.label === label && check.status === 'review'),
      label,
    );
  }
  const school = evaluateEligibility(
    {
      groups: [
        {
          label: '参赛选手',
          conditions: [
            {
              label: '地区院校',
              dimension: 'school',
              operator: 'equals',
              values: ['自治区高职院校'],
              documentId: doc.id,
              page: 1,
              quote: region,
            },
          ],
        },
      ],
    },
    { documents: [doc], fields: [] },
    person,
  );
  assert.equal(school.status, 'review');
});

test('不同人工条款即使文案同为按原文确认，也不能被去重合并', () => {
  const clauses = [
    '指导教师须为本校专任教师。',
    '获得争夺赛金奖的学生不再参加比赛。',
    '参赛学校不得以往年获奖项目参加比赛。',
  ];
  const doc = document([clauses.join('')]);
  const result = evaluateEligibility(
    {
      groups: [
        {
          label: '参赛选手',
          conditions: clauses.map((quote, i) => ({
            label: `独立限制${i}`,
            dimension: 'other',
            operator: 'review',
            values: [],
            documentId: doc.id,
            page: 1,
            quote,
          })),
        },
      ],
    },
    { documents: [doc], fields: [] },
    emptyProfile(),
  );
  assert.equal(result.groups[0].checks.length, 3);
  assert.equal(new Set(result.groups[0].checks.map((check) => check.source.quote)).size, 3);
});

test('时间冲突区分赛段、开始与截止、泛化事件和日期精度，并保留真实冲突', () => {
  assert.equal(
    conflictingDates([
      date('a', '材料提交截止', '2026-12-01', '省赛作品提交截止'),
      date('b', '材料提交截止', '2027-01-01', '国赛作品提交截止'),
      date('c', '报名开始', '2026-11-01'),
      date('d', '报名截止', '2026-12-01'),
      date('e', '活动时间', '2026-12-02'),
      date('f', '活动时间', '2026-12-03'),
      date('g', '省赛 · 材料提交截止', '2026-12-01T18:00:00+08:00'),
    ]).length,
    0,
  );
  const genuine = conflictingDates([
    date('a', '省赛 · 材料提交截止', '2026-12-01'),
    date('b', '材料提交截止', '2026-12-02', '省赛作品提交截止'),
  ]);
  assert.deepEqual(
    genuine.map((field) => field.id),
    ['a', 'b'],
  );
});

test('省赛和国赛日期按原文标题区分，已保存的无赛段标签也不会误报冲突', () => {
  const doc = document([
    '省赛安排\n\n作品提交截止：2026年11月18日。\n\n作品指导提交截止：2026年11月10日。\n\n晋级国赛后另行提交。',
    '国赛安排\n\n作品提交截止：2026年12月27日。',
  ]);
  const fields = extractRules(doc);
  assert.equal(conflictingDates(fields, [doc]).length, 0);
  const labels = fields
    .filter((field) => field.type === 'date')
    .map((field) => dateDisplayLabel(field, [doc]));
  assert.ok(labels.includes('省赛 · 材料提交截止'));
  assert.ok(labels.includes('省赛 · 作品指导提交截止'));
  assert.ok(labels.includes('国赛 · 材料提交截止'));
  // 同一赛段确实延期时，另一份通知仍应触发冲突，不能因为不同文件就忽略。
  const supplement = {
    ...document(['省赛安排\n\n作品提交截止：2026年11月19日。']),
    id: 'supplement',
  };
  const all = [...fields, ...extractRules(supplement)];
  const conflicting = conflictingDates(all, [doc, supplement]);
  assert.equal(conflicting.length, 2);
  assert.ok(conflicting.every((field) => /省赛/.test(dateDisplayLabel(field, [doc, supplement]))));
});

test('赛段标题跨页保留，重复引文跨赛段时不会任选一个范围', () => {
  const doc = document(['省赛安排', '作品提交截止：2026年11月18日。']);
  const [field] = extractRules(doc);
  assert.equal(dateDisplayLabel(field, [doc]), '省赛 · 材料提交截止');
  const repeated = document([
    '省赛安排\n\n作品提交截止：2026年11月18日。\n\n国赛安排\n\n作品提交截止：2026年11月18日。',
  ]);
  const other = date('later', '材料提交截止', '2026-12-01', '作品提交截止：2026年12月1日。');
  assert.equal(conflictingDates([...extractRules(repeated), other], [repeated]).length, 0);
});

test('五年制高职年级只用于对应学制；未知学制提示补充，不擅自推断', () => {
  const quote = '五年制高职学生四至五年级在籍学生';
  const sameSchool = '参赛队伍以学校为单位组队，不得跨校组队';
  const doc = document([quote + '。' + sameSchool + '。']);
  const workspace = { documents: [doc], fields: [] };
  const condition = (dimension: string, values: unknown[], source: string) => ({
    label: dimension,
    dimension,
    operator: 'one_of',
    values,
    documentId: doc.id,
    page: 1,
    quote: source,
  });
  const raw = {
    groups: [
      {
        label: '参赛选手',
        conditions: [
          condition('grade', ['四年级', '五年级'], quote),
          condition('sameSchool', [true], sameSchool),
          condition('school', ['学校'], sameSchool),
        ],
      },
    ],
  };
  const person = {
    ...emptyProfile(),
    education: '专科',
    grade: '大二',
    sameSchool: true,
  };
  const unknown = evaluateEligibility(raw, workspace, person);
  assert.equal(unknown.groups[0].checks[0].field, '学制');
  assert.equal(unknown.groups[0].checks[0].status, 'missing');
  assert.equal(
    unknown.groups[0].checks.find((check) => check.field === '队员是否同校')?.status,
    'match',
  );
  assert.ok(!unknown.groups[0].checks.some((check) => check.field === '学校'));
  const threeYear = evaluateEligibility(raw, workspace, {
    ...person,
    programLength: '三年制',
  });
  assert.ok(
    !threeYear.groups[0].checks.some((check) => check.field === '年级' || check.field === '学制'),
  );
  assert.equal(threeYear.status, 'match');
  const fiveYear = evaluateEligibility(raw, workspace, {
    ...person,
    programLength: '五年制',
  });
  assert.equal(fiveYear.groups[0].checks[0].status, 'mismatch');
  const senior = evaluateEligibility(raw, workspace, {
    ...person,
    programLength: '五年制',
    grade: '大四',
  });
  assert.equal(senior.status, 'match');
  // 引用只含年级时也要根据同句上下文恢复五年制限定，不能直接和普通专科年级比较。
  const short = {
    groups: [
      {
        label: '参赛选手',
        conditions: [
          condition('grade', ['四年级', '五年级'], '四至五年级'),
          condition('sameSchool', [true], sameSchool),
        ],
      },
    ],
  };
  assert.equal(evaluateEligibility(short, workspace, person).groups[0].checks[0].field, '学制');
  assert.equal(
    evaluateEligibility(short, workspace, {
      ...person,
      programLength: '三年制',
    }).status,
    'match',
  );
});
