import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkEligibility,
  emptyProfile,
  eligibilityFingerprint,
  evaluateEligibility,
  profileSchema,
} from '../lib/eligibility.ts';
import type { Field, NoticeDocument, PersonalProfile } from '../lib/types.ts';

const document: NoticeDocument = {
  id: 'notice',
  name: '资格核对测试',
  mime: 'text/plain',
  path: '',
  createdAt: '',
  mode: 'text',
  pages: ['参赛对象为全日制在校本科生。每队不超过3人。指导教师至少1名。专业为计算机科学与技术。'],
};
const condition = (dimension: string, values: unknown[], quote: string, operator = 'one_of') => ({
  label: dimension,
  dimension,
  operator,
  values,
  documentId: document.id,
  page: 1,
  quote,
});
const fields: Field[] = [
  {
    id: 'q',
    type: 'eligibility',
    label: '参赛对象',
    value: '全日制在校本科生',
    confirmed: false,
    source: {
      documentId: document.id,
      name: document.name,
      page: 1,
      quote: '参赛对象为全日制在校本科生。',
    },
  },
];
const workspace = { documents: [document], fields };
const profile: PersonalProfile = {
  ...emptyProfile(),
  education: '本科',
  studyMode: '全日制',
  enrollment: '在校',
  teamSize: 3,
  advisorCount: 1,
};
const core = [
  condition('education', ['本科'], fields[0].source.quote),
  condition('studyMode', ['全日制'], fields[0].source.quote),
  condition('enrollment', ['在校'], fields[0].source.quote),
];
const run = (conditions = core, person = profile) =>
  evaluateEligibility({ groups: [{ label: '本科组', conditions }] }, workspace, person);

test('允许跨校不等于必须跨校，明确的同校限制和附带条件仍须核对', () => {
  for (const quote of ['可跨校组队', '允许跨校参赛。', '可以跨校报名']) {
    const notice = { documents: [{ ...document, pages: [quote] }], fields: [] };
    for (const sameSchool of [null, true, false]) {
      const result = evaluateEligibility(
        {
          groups: [
            {
              label: '资格要求',
              conditions: [condition('sameSchool', [false], quote)],
            },
          ],
        },
        notice,
        { ...emptyProfile(), sameSchool },
      );
      assert.equal(result.status, 'match');
      assert.equal(result.groups[0].checks[0].expected, '同校或跨校均可');
    }
  }
  for (const quote of ['不得跨校组队', '不可跨校组队', '必须来自同一所学校']) {
    const result = evaluateEligibility(
      {
        groups: [
          {
            label: '资格要求',
            conditions: [condition('sameSchool', [true], quote)],
          },
        ],
      },
      { documents: [{ ...document, pages: [quote] }], fields: [] },
      { ...emptyProfile(), sameSchool: false },
    );
    assert.equal(result.status, 'mismatch');
  }
  const permission = '可跨校组队';
  const withoutRestriction = evaluateEligibility(
    { groups: [{ label: '资格要求', conditions: core }] },
    {
      documents: [{ ...document, pages: [document.pages[0] + permission] }],
      fields: [
        ...fields,
        {
          ...fields[0],
          value: permission,
          source: { ...fields[0].source, quote: permission },
        },
      ],
    },
    profile,
  );
  assert.equal(withoutRestriction.status, 'match');
  const quote = '允许跨校组队，但仅限省内学校';
  const conditional = evaluateEligibility(
    {
      groups: [
        {
          label: '资格要求',
          conditions: [condition('sameSchool', [false], quote, 'review')],
        },
      ],
    },
    { documents: [{ ...document, pages: [quote] }], fields: [] },
    emptyProfile(),
  );
  assert.equal(conditional.status, 'review');
  assert.throws(
    () =>
      evaluateEligibility(
        {
          groups: [
            {
              label: '资格要求',
              conditions: [condition('sameSchool', [false], '可跨校组队')],
            },
          ],
        },
        workspace,
        emptyProfile(),
      ),
    /原文/,
  );
});

test('资格核对区分全部符合、条件不符与缺少信息，不把空值补成默认条件', () => {
  assert.equal(run().status, 'match');
  assert.equal(run(core, { ...profile, education: '专科' }).status, 'mismatch');
  assert.equal(run(core, emptyProfile()).status, 'missing');
  assert.equal(
    run([...core, condition('teamSize', [3], '每队不超过3人。', 'max')]).status,
    'match',
  );
  assert.equal(
    run([...core, condition('teamSize', ['3'], '每队不超过3人。', 'max')]).status,
    'match',
  );
  assert.equal(
    run([...core, condition('teamSize', [3], '每队不超过3人。', 'max')], {
      ...profile,
      teamSize: 4,
    }).status,
    'mismatch',
  );
  assert.equal(
    run([...core, condition('advisorCount', [1], '指导教师至少1名。', 'min')], {
      ...profile,
      advisorCount: 0,
    }).status,
    'mismatch',
  );
});

test('真实引用仍须校验枚举与比较方向，漏掉资格子条件不能给出整体符合', () => {
  assert.equal(run([core[0]]).status, 'review', '不能仅核对本科而漏掉全日制与在校');
  assert.equal(
    run([...core, condition('teamSize', [3], '每队不超过3人。', 'min')]).status,
    'review',
  );
  assert.equal(
    run([...core, condition('teamSize', [5], '每队不超过3人。', 'max')]).status,
    'review',
  );
  assert.equal(
    run([condition('education', ['硕士'], fields[0].source.quote), ...core.slice(1)]).status,
    'review',
  );
  assert.equal(
    run([...core, condition('major', ['计算机'], '专业为计算机科学与技术。', 'contains_any')], {
      ...profile,
      major: '计算机科学与技术',
    }).status,
    'match',
  );
});

test('不同组别独立比较；本校、相关专业与例外条件保留人工核对', () => {
  const page = '本科组仅本科生。专科组仅专科生。参赛者原则上为本校计算机相关专业学生。';
  const w = { documents: [{ ...document, pages: [page] }], fields: [] };
  const result = evaluateEligibility(
    {
      groups: [
        {
          label: '本科组',
          conditions: [condition('education', ['本科'], '本科组仅本科生。')],
        },
        {
          label: '专科组',
          conditions: [condition('education', ['专科'], '专科组仅专科生。')],
        },
      ],
    },
    w,
    { ...profile, education: '专科' },
  );
  assert.equal(result.status, 'match');
  assert.deepEqual(
    result.groups.map((group) => group.label),
    ['专科组'],
  );
  assert.equal(result.selection?.label, '专科组');
  const ambiguous = evaluateEligibility(
    {
      groups: [
        {
          label: '资格',
          conditions: [
            condition(
              'major',
              ['计算机'],
              '参赛者原则上为本校计算机相关专业学生。',
              'contains_any',
            ),
          ],
        },
      ],
    },
    w,
    { ...profile, major: '计算机科学与技术' },
  );
  assert.equal(ambiguous.status, 'review');
});

test('按个人学历自动匹配高职组，排除本科专属条件并保留共有要求', () => {
  const bachelor = '本科组仅限本科生，每队最多3人。',
    college = '高职组仅限专科生，每队最多4人。',
    common = '参赛者须为全日制在校学生。';
  const w = {
    documents: [{ ...document, pages: [[bachelor, college, common].join('\n')] }],
    fields: [bachelor, college, common].map((quote, i) => ({
      ...fields[0],
      id: String(i),
      value: quote,
      source: { ...fields[0].source, quote },
    })),
  };
  const raw = {
    groups: [
      {
        label: '本科组',
        conditions: [
          condition('education', ['本科'], bachelor),
          condition('teamSize', [3], bachelor, 'max'),
          condition('studyMode', ['全日制'], common),
          condition('enrollment', ['在校'], common),
        ],
      },
      {
        label: '高职组',
        conditions: [
          condition('education', ['专科'], college),
          condition('teamSize', [4], college, 'max'),
          condition('studyMode', ['全日制'], common),
          condition('enrollment', ['在校'], common),
        ],
      },
    ],
  };
  const result = evaluateEligibility(raw, w, {
    ...profile,
    education: '专科',
    teamSize: 4,
  });
  assert.equal(result.status, 'match');
  assert.equal(result.groups.length, 1);
  assert.equal(result.selection?.label, '高职组');
  assert.ok(result.groups[0].checks.every((check) => !check.source.quote.includes('本科组')));
  const missing = evaluateEligibility(raw, w, { ...profile, education: '' });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.groups.length, 0);
  assert.deepEqual(missing.selection?.missing, ['学历层次']);
  const none = evaluateEligibility(raw, w, { ...profile, education: '硕士' });
  assert.equal(none.status, 'mismatch');
  assert.equal(none.groups.length, 0);
  assert.equal(none.selection?.state, 'none');
});

test('组别按专业自动匹配；多条路径仍可能适用时不会任意挑一组', () => {
  const cs = '计算机组仅限计算机科学与技术专业。',
    finance = '金融组仅限金融学专业。';
  const w = { documents: [{ ...document, pages: [cs + finance] }], fields: [] };
  const raw = {
    groups: [
      {
        label: '计算机组',
        selectors: [condition('major', ['计算机科学与技术'], cs)],
        conditions: [condition('major', ['计算机科学与技术'], cs)],
      },
      {
        label: '金融组',
        selectors: [condition('major', ['金融学'], finance)],
        conditions: [condition('major', ['金融学'], finance)],
      },
    ],
  };
  const result = evaluateEligibility(raw, w, { ...profile, major: '金融学' });
  assert.equal(result.status, 'match');
  assert.equal(result.groups[0].label, '金融组');
  const ambiguous = evaluateEligibility(
    {
      groups: [
        { label: '甲路径', conditions: [core[0]] },
        { label: '乙路径', conditions: [core[0]] },
      ],
    },
    {
      ...workspace,
      documents: [{ ...document, pages: ['甲路径、乙路径均适用。' + document.pages[0]] }],
    },
    profile,
  );
  assert.equal(ambiguous.selection?.state, 'ambiguous');
  assert.equal(ambiguous.status, 'review');
  assert.deepEqual(ambiguous.groups, []);
  assert.throws(
    () =>
      evaluateEligibility(
        {
          groups: raw.groups.map((group) => ({
            ...group,
            selectors: group.selectors.map((selector) => ({
              ...selector,
              documentId: 'foreign',
            })),
          })),
        },
        w,
        profile,
      ),
    /原文/,
  );
});

test('分组表漏提取时仍从原文读取 A/B/C，并按默认适用对象匹配 C 组', async (t) => {
  const graduate = '研究生组 研究生 只能报名研究生组。',
    undergraduate = 'B组 普通本科生 可报名B组或更高组别。',
    college = 'C组 高职高专院校学生 可报名C组或任意更高组别。';
  const notice =
    '赛事组别\n组别 适用对象 报名规则\n' + [graduate, undergraduate, college].join('\n');
  const w = {
    documents: [{ ...document, pages: [notice] }],
    fields: [
      {
        ...fields[0],
        source: { ...fields[0].source, quote: graduate },
        value: graduate,
      },
    ],
  };
  const raw = {
    groups: [
      {
        label: '研究生组',
        selectors: [condition('education', ['硕士', '博士'], graduate)],
        conditions: [condition('education', ['硕士', '博士'], graduate)],
      },
      {
        label: 'B组',
        selectors: [condition('education', ['本科'], undergraduate)],
        conditions: [condition('education', ['本科'], undergraduate)],
      },
      {
        label: 'C组',
        selectors: [condition('education', ['专科'], college)],
        conditions: [condition('education', ['专科'], college)],
      },
    ],
  };
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    assert.ok(String(options.body).includes('高职高专院校学生'), '完整分组表必须发送给提取器');
    return Response.json({
      choices: [{ message: { content: JSON.stringify(raw) } }],
    });
  });
  const result = await checkEligibility(w, { ...profile, education: '专科' });
  assert.equal(result.mode, 'ai');
  assert.equal(result.selection?.label, 'C组');
  assert.equal(result.status, 'match');
  assert.equal(result.groups.length, 1);
  assert.ok(result.groups[0].checks.every((check) => check.source.quote === college));
  assert.throws(
    () =>
      evaluateEligibility(
        {
          groups: [
            { ...raw.groups[1], label: '本科组' },
            { ...raw.groups[2], label: '高职组' },
          ],
        },
        w,
        profile,
      ),
    /分组名称/,
  );
  const common = '面向全国所有全日制高等院校（含高职高专）在校学生开放报名。',
    team = '每支参赛队由1-3名来自同一所学校的学生组成。',
    advisor = '每队可配备不超过2名指导老师。';
  const complete = {
    documents: [
      {
        ...document,
        pages: [notice + '\n' + [common, team, advisor].join('\n')],
      },
    ],
    fields: [
      ...w.fields,
      ...[common, team, advisor].map((quote) => ({
        ...fields[0],
        value: quote,
        source: { ...fields[0].source, quote },
      })),
    ],
  };
  const completeRaw = structuredClone(raw);
  completeRaw.groups[2].conditions.push(
    condition('studyMode', ['全日制'], common),
    condition('enrollment', ['在校'], common),
    condition('teamSize', [1], team, 'min'),
    condition('teamSize', [3], team, 'max'),
    condition('sameSchool', ['true'], team),
    condition('advisorCount', [2], advisor, 'max'),
  );
  const checked = evaluateEligibility(completeRaw, complete, {
    ...profile,
    education: '专科',
    sameSchool: true,
  });
  assert.equal(checked.status, 'match');
  assert.ok(checked.groups[0].checks.every((check) => check.status === 'match'));
});

test('拒绝伪造来源、跨文档与注入参数，资料和通知变更使旧结论失效', () => {
  assert.throws(() => run([{ ...core[0], documentId: 'foreign-user-document' }]), /原文/);
  assert.throws(() => run([{ ...core[0], page: 2 }]), /原文/);
  assert.throws(() => run([{ ...core[0], quote: '原文未给出的新条件' }]), /原文/);
  assert.throws(() => profileSchema.parse({ ...profile, updatedAt: '', ownerId: 'foreign' }));
  assert.throws(() => profileSchema.parse({ teamSize: -1 }));
  const original = eligibilityFingerprint(workspace, profile);
  assert.notEqual(original, eligibilityFingerprint(workspace, { ...profile, grade: '大三' }));
  assert.notEqual(
    original,
    eligibilityFingerprint(
      { ...workspace, documents: [{ ...document, pages: ['已修改通知'] }] },
      profile,
    ),
  );
  assert.equal(
    original,
    eligibilityFingerprint(structuredClone(workspace), structuredClone(profile)),
  );
});

test('模型失败、结构或引用不合法时仅保留待人工核对的原文', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              groups: [
                {
                  label: '伪造',
                  conditions: [{ ...core[0], quote: '伪造内容' }],
                },
              ],
            }),
          },
        },
      ],
    }),
  );
  const result = await checkEligibility(workspace, profile);
  assert.equal(result.mode, 'rules');
  assert.equal(result.status, 'review');
  assert.equal(result.groups[0].checks[0].source.quote, fields[0].source.quote);
});

test('通知仅完成部分提取时，即使已知条件符合也不能宣称整体符合', async (t) => {
  const previous = process.env.AI_API_KEY;
  process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => {
    if (previous === undefined) delete process.env.AI_API_KEY;
    else process.env.AI_API_KEY = previous;
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              groups: [{ label: '本科组', conditions: core }],
            }),
          },
        },
      ],
    }),
  );
  const result = await checkEligibility(
    { ...workspace, analysisWarning: '一条结果引用失败' },
    profile,
  );
  assert.equal(result.status, 'review');
  assert.ok(result.warning);
  assert.notEqual(result.fingerprint, eligibilityFingerprint(workspace, profile));
});
