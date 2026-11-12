import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkEligibility, emptyProfile, eligibilityFingerprint, evaluateEligibility, profileSchema } from '../lib/eligibility.ts';
import type { Field, NoticeDocument, PersonalProfile } from '../lib/types.ts';

const document: NoticeDocument = { id: 'notice', name: '资格核对测试', mime: 'text/plain', path: '', createdAt: '', mode: 'text', pages: ['参赛对象为全日制在校本科生。每队不超过3人。指导教师至少1名。专业为计算机科学与技术。'] };
const condition = (dimension: string, values: unknown[], quote: string, operator = 'one_of') => ({ label: dimension, dimension, operator, values, documentId: document.id, page: 1, quote });
const fields: Field[] = [{ id: 'q', type: 'eligibility', label: '参赛对象', value: '全日制在校本科生', confirmed: false, source: { documentId: document.id, name: document.name, page: 1, quote: '参赛对象为全日制在校本科生。' } }];
const workspace = { documents: [document], fields };
const profile: PersonalProfile = { ...emptyProfile(), education: '本科', studyMode: '全日制', enrollment: '在校', teamSize: 3, advisorCount: 1 };
const core = [condition('education', ['本科'], fields[0].source.quote), condition('studyMode', ['全日制'], fields[0].source.quote), condition('enrollment', ['在校'], fields[0].source.quote)];
const run = (conditions = core, person = profile) => evaluateEligibility({ groups: [{ label: '本科组', conditions }] }, workspace, person);

test('资格核对区分全部符合、条件不符与缺少信息，不把空值补成默认条件', () => {
  assert.equal(run().status, 'match');
  assert.equal(run(core, { ...profile, education: '专科' }).status, 'mismatch');
  assert.equal(run(core, emptyProfile()).status, 'missing');
  assert.equal(run([...core, condition('teamSize', [3], '每队不超过3人。', 'max')]).status, 'match');
  assert.equal(run([...core, condition('teamSize', ['3'], '每队不超过3人。', 'max')]).status, 'match');
  assert.equal(run([...core, condition('teamSize', [3], '每队不超过3人。', 'max')], { ...profile, teamSize: 4 }).status, 'mismatch');
  assert.equal(run([...core, condition('advisorCount', [1], '指导教师至少1名。', 'min')], { ...profile, advisorCount: 0 }).status, 'mismatch');
});

test('真实引用仍须校验枚举与比较方向，漏掉资格子条件不能给出整体符合', () => {
  assert.equal(run([core[0]]).status, 'review', '不能仅核对本科而漏掉全日制与在校');
  assert.equal(run([...core, condition('teamSize', [3], '每队不超过3人。', 'min')]).status, 'review');
  assert.equal(run([...core, condition('teamSize', [5], '每队不超过3人。', 'max')]).status, 'review');
  assert.equal(run([condition('education', ['硕士'], fields[0].source.quote), ...core.slice(1)]).status, 'review');
  assert.equal(run([...core, condition('major', ['计算机'], '专业为计算机科学与技术。', 'contains_any')], { ...profile, major: '计算机科学与技术' }).status, 'match');
});

test('不同组别独立比较；本校、相关专业与例外条件保留人工核对', () => {
  const page = '本科组仅本科生。专科组仅专科生。参赛者原则上为本校计算机相关专业学生。';
  const w = { documents: [{ ...document, pages: [page] }], fields: [] };
  const result = evaluateEligibility({ groups: [
    { label: '本科组', conditions: [condition('education', ['本科'], '本科组仅本科生。')] },
    { label: '专科组', conditions: [condition('education', ['专科'], '专科组仅专科生。')] },
  ] }, w, { ...profile, education: '专科' });
  assert.equal(result.status, 'match'); assert.deepEqual(result.groups.map(group => group.status), ['mismatch', 'match']);
  const ambiguous = evaluateEligibility({ groups: [{ label: '资格', conditions: [condition('major', ['计算机'], '参赛者原则上为本校计算机相关专业学生。', 'contains_any')] }] }, w, { ...profile, major: '计算机科学与技术' });
  assert.equal(ambiguous.status, 'review');
});

test('拒绝伪造来源、跨文档与注入参数，资料和通知变更使旧结论失效', () => {
  assert.throws(() => run([{ ...core[0], documentId: 'foreign-user-document' }]), /原文/);
  assert.throws(() => run([{ ...core[0], page: 2 }]), /原文/);
  assert.throws(() => run([{ ...core[0], quote: '原文未给出的新条件' }]), /原文/);
  assert.throws(() => profileSchema.parse({ ...profile, updatedAt: '', ownerId: 'foreign' }));
  assert.throws(() => profileSchema.parse({ teamSize: -1 }));
  const original = eligibilityFingerprint(workspace, profile);
  assert.notEqual(original, eligibilityFingerprint(workspace, { ...profile, grade: '大三' }));
  assert.notEqual(original, eligibilityFingerprint({ ...workspace, documents: [{ ...document, pages: ['已修改通知'] }] }, profile));
  assert.equal(original, eligibilityFingerprint(structuredClone(workspace), structuredClone(profile)));
});

test('模型失败、结构或引用不合法时仅保留待人工核对的原文', async t => {
  const previous = process.env.AI_API_KEY; process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => { if (previous === undefined) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = previous; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({ groups: [{ label: '伪造', conditions: [{ ...core[0], quote: '伪造内容' }] }] }) } }] }));
  const result = await checkEligibility(workspace, profile);
  assert.equal(result.mode, 'rules'); assert.equal(result.status, 'review');
  assert.equal(result.groups[0].checks[0].source.quote, fields[0].source.quote);
});

test('通知仅完成部分提取时，即使已知条件符合也不能宣称整体符合', async t => {
  const previous = process.env.AI_API_KEY; process.env.AI_API_KEY = 'synthetic-key';
  t.after(() => { if (previous === undefined) delete process.env.AI_API_KEY; else process.env.AI_API_KEY = previous; });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: JSON.stringify({ groups: [{ label: '本科组', conditions: core }] }) } }] }));
  const result = await checkEligibility({ ...workspace, analysisWarning: '一条结果引用失败' }, profile);
  assert.equal(result.status, 'review'); assert.ok(result.warning);
  assert.notEqual(result.fingerprint, eligibilityFingerprint(workspace, profile));
});
