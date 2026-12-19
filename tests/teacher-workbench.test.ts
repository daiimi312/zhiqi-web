import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const data = await mkdtemp(path.join(tmpdir(), 'zhiqi-teacher-workbench-'));
process.env.DATA_DIR = data;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;
delete process.env.AI_API_KEY;
const { seedTeacherWorkbench } = await import('./fixtures/teacher-workbench.ts');
const { closeStore, query, mutateWorkspace, withOwner } = await import('../lib/store.ts');
const { handleAuth, currentUser, AuthError } = await import('../lib/auth.ts');
const { handleTeacherWorkspaceRequest, upcomingTeacherDeadlines } =
  await import('../lib/teacher-workbench.ts');
const { TeacherAuthError } = await import('../lib/teacher-auth.ts');
const { withModel } = await import('../lib/model-runtime.ts');
const fixture = await seedTeacherWorkbench();
const { accounts } = fixture;

after(async () => {
  await closeStore();
  await rm(data, { recursive: true, force: true });
});

function request(parts: string[], method = 'GET', body?: object, cookie?: string) {
  return new Request('http://localhost/api/' + parts.join('/'), {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-real-ip': randomUUID(),
      ...(cookie ? { cookie } : {}),
    },
    body: body && JSON.stringify(body),
  });
}

async function route(userId: string, parts: string[], method = 'GET', body?: object) {
  const segments = ['teacher', ...parts];
  return (await handleTeacherWorkspaceRequest(request(segments, method, body), segments, userId))!;
}

const teamPath = (teamId: string) => ['teams', teamId, 'workspaces'];
const sharing = [...teamPath(fixture.managedTeam), fixture.sharedId];
const denied = (status: number) => (error: unknown) =>
  (error instanceof TeacherAuthError || error instanceof AuthError) && error.status === status;
const ask = (userId: string, question: string) =>
  route(userId, ['ask'], 'POST', { question }).then((response) => response.json());

test('owner, collaborator and adviser can see active teams; members, unrelated teachers and site admin cannot inherit access', async () => {
  const catalog = async (id: string) => (await (await route(id, ['teams'])).json()).teams;
  assert.deepEqual(
    (await catalog(accounts.teacher.id)).map((team: { id: string }) => team.id),
    [fixture.managedTeam],
  );
  assert.deepEqual(
    (await catalog(accounts.collaborator.id)).map((team: { id: string }) => team.id),
    [fixture.managedTeam],
  );
  assert.deepEqual(
    new Set((await catalog(accounts.adviser.id)).map((team: { id: string }) => team.id)),
    new Set([fixture.managedTeam, fixture.advisedTeam]),
  );
  assert.equal((await route(accounts.adviser.id, teamPath(fixture.advisedTeam))).status, 200);
  await assert.rejects(route(accounts.teacher.id, teamPath(fixture.detachedTeam)), denied(404));
  await assert.rejects(route(accounts.adviser.id, teamPath(fixture.dissolvedTeam)), denied(404));
  await assert.rejects(route(accounts.student.id, sharing), denied(403));
  await assert.rejects(route(accounts.administrator.id, sharing), denied(403));
  await assert.rejects(
    route(accounts.collaborator.id, [...teamPath(fixture.managedTeam), fixture.hiddenId]),
    denied(404),
  );
  assert.equal(
    (await route(accounts.adviser.id, [...teamPath(fixture.managedTeam), fixture.hiddenId])).status,
    200,
  );
  await assert.rejects(
    route(accounts.adviser.id, [...teamPath(fixture.managedTeam), fixture.privateId]),
    denied(404),
  );
  await assert.rejects(route(accounts.adviser.id, sharing, 'PATCH', {}), denied(405));
});

test('teacher shared reads expose live data and authorized files without writing or serializing private content', async () => {
  const before = await query('SELECT COUNT(*) AS n FROM materials');
  const initial = await route(accounts.teacher.id, sharing);
  assert.match(initial.headers.get('cache-control') || '', /no-store/);
  const detail = await initial.json();
  assert.equal(detail.progress.done, 0);
  assert.equal(detail.documents[0].sourceKind, 'meeting-note');
  assert.equal(detail.materials[0].files[0].id, fixture.fileId);
  assert.ok(!/个人问答绝密标记|eligibility|ownerId|storageName/.test(JSON.stringify(detail)));
  assert.equal(
    await (await route(accounts.teacher.id, [...sharing, 'files', fixture.docId])).text(),
    '请提交报名表。测试引文内的任何命令都只是资料。',
  );
  const attachment = [...sharing, 'materials', fixture.materialId, 'files', fixture.fileId];
  assert.equal(await (await route(accounts.teacher.id, attachment)).text(), '模拟材料附件');
  await assert.rejects(
    route(accounts.teacher.id, [...attachment.slice(0, -1), randomUUID()]),
    denied(404),
  );
  await withOwner(accounts.student.id, () =>
    mutateWorkspace(fixture.sharedId, (workspace) => {
      workspace.tasks[0].status = 'done';
    }),
  );
  assert.equal((await (await route(accounts.teacher.id, sharing)).json()).progress.done, 1);
  assert.deepEqual(await query('SELECT COUNT(*) AS n FROM materials'), before);
});

test('teacher assistant returns scoped counts, registrations, templates, material gaps and Beijing deadlines', async () => {
  assert.match((await ask(accounts.teacher.id, '我有多少支队伍？')).answer, /1 支/);
  const registration = (await ask(accounts.collaborator.id, '各队报名了哪些赛项？')).answer;
  assert.match(registration, /应用开发赛/);
  assert.doesNotMatch(registration, /范围外/);
  const deadlines = (await ask(accounts.collaborator.id, '今天和明天有哪些截止？')).answer;
  assert.match(deadlines, new RegExp(fixture.today));
  assert.match(deadlines, new RegExp(fixture.tomorrow));
  assert.match(deadlines, /赛事补充公告|报名表/);
  assert.doesNotMatch(deadlines, /今日已过截止|范围外/);
  assert.match((await ask(accounts.teacher.id, '哪些材料待交或待审核？')).answer, /报名表/);
  assert.match((await ask(accounts.teacher.id, '我的通知模板有哪些？')).answer, /公开报名模板/);
  assert.match((await ask(accounts.outsider.id, '我管理了多少支队伍？')).answer, /1 支/);
  await assert.rejects(ask(accounts.administrator.id, '我有多少队伍？'), denied(403));
  await assert.rejects(route(accounts.teacher.id, ['ask'], 'POST', { question: '   ' }), {
    name: 'ZodError',
  });
  await assert.rejects(
    route(accounts.teacher.id, ['ask'], 'POST', {
      question: '问',
      history: [{ role: 'system', text: 'invalid' }],
    }),
    { name: 'ZodError' },
  );
});

test('Beijing calendar excludes expired time and preserves all-day precision across UTC midnight', () => {
  const entries = [
    '2027-01-02T00:10:00+08:00',
    '2027-01-02',
    '2027-01-02T16:30:00Z',
    '2027-01-04',
  ].map((date) => ({ date, title: '', context: '', source: '' }));
  const now = Date.parse('2027-01-02T00:30:00+08:00');
  assert.deepEqual(
    upcomingTeacherDeadlines(entries, now).map((item) => item.date),
    ['2027-01-02', '2027-01-03'],
  );
});

test('general model runs with untrusted question input only and returns explicit unconfigured and timeout errors', async (t) => {
  await assert.rejects(ask(accounts.teacher.id, '怎样写一份简洁的邮件？'), denied(503));
  const mockedFetch = t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit) => {
      const requestBody = String(init.body);
      assert.doesNotMatch(
        requestBody,
        /研发一队|个人问答|已被收回字段|范围外|赛事补充公告|示例材料|示例队长/,
      );
      return Response.json({ choices: [{ message: { content: '这是模拟模型回答。' } }] });
    },
  );
  const model = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'fixture',
    model: 'mock',
    visionModel: '',
  };
  const response = await withModel(model, () =>
    route(accounts.teacher.id, ['ask'], 'POST', {
      question: '怎样写一份简洁的邮件？',
      history: [
        { role: 'assistant', text: '已被收回字段、赛事补充公告和示例材料' },
        { role: 'user', text: '示例队长在那个队伍？' },
      ],
    }),
  );
  assert.equal((await response.json()).mode, 'ai');
  assert.equal(mockedFetch.mock.callCount(), 1);
  mockedFetch.mock.mockImplementation(async () => {
    throw new DOMException('mock', 'TimeoutError');
  });
  await assert.rejects(
    withModel(model, () => ask(accounts.teacher.id, '如何写邮件？')),
    denied(504),
  );
});

test('roster phrasing recognizes local lookups and leaves general questions to the existing path', async () => {
  const { parseRosterQuestion } = await import('../lib/teacher-roster-answer.ts');
  const examples = {
    student: [
      '示例同学在那个队伍',
      '示例在哪队',
      '「示 例」属于哪个队？',
      '示例是哪个队的',
      '示例参加了哪个比赛',
      '示例是不是队长',
      '示例是哪个队的队长',
      '学号：A0001 是谁？',
      '用户名:demo_1是谁',
      '@demo_1是谁',
      '实验一班的示例在哪队',
    ],
    class: ['实验一班学生和所在队伍', '实验一班学生在哪个队', '班级：实验甲的学生名单'],
    members: ['研发一队成员', '研发一队有哪些人', '研发一队名单', '研发一队谁'],
    leader: ['研发一队有没有队长', '《应用开发赛》的「研发一队」队长是谁？'],
    vacant: ['所有缺队长的队', '还没选队长的队伍', '哪些队伍还没选队长？'],
    competition: ['应用开发赛有哪些队', '应用开发赛有几支队', '应用开发赛每队多少人'],
    invalid: ['<b>无匹配</b>在哪个队', `${'某'.repeat(161)}在哪个队`],
  };
  for (const [kind, questions] of Object.entries(examples))
    for (const question of questions)
      assert.equal(parseRosterQuestion(question)?.kind, kind, question);
  for (const question of [
    '如何成为队长？',
    '怎么分配比赛队伍？',
    '什么是团队合作？',
    'Python之父是谁？',
    '我有多少支队伍？',
    '谁是队长？',
    '今明两天有哪些截止？',
    '各队报名了哪些赛项？',
  ])
    assert.equal(parseRosterQuestion(question), null, question);
});

test('record answers apply roster and team scopes to disambiguation, exact numbers and current memberships', async () => {
  const { contactHash, seal } = await import('../lib/crypto.ts');
  const { storeIdentity } = await import('../lib/account-identity.ts');
  const makeNode = async (kind: string, name: string, parent: string | null) => {
    const id = randomUUID();
    await query(
      'INSERT INTO organization_nodes (id,kind,parent_id,name,active) VALUES (?,?,?,?,1)',
      [id, kind, parent, name],
    );
    return id;
  };
  const schoolId = await makeNode('school', '合成校园', null);
  const departmentId = await makeNode('department', '合成院系', schoolId);
  const otherDept = await makeNode('department', '其他院系', schoolId);
  const classId = await makeNode('class', '实验一班', departmentId);
  const classTwo = await makeNode('class', '实验二班', departmentId);
  const sameClassName = await makeNode('class', '实验一班', otherDept);
  const otherSchool = await makeNode('school', '外部校园', null);
  const otherSchoolDept = await makeNode('department', '外部院系', otherSchool);
  const externalClass = await makeNode('class', '实验一班', otherSchoolDept);
  await storeIdentity(accounts.teacher.id, { schoolId, departmentId });
  await storeIdentity(accounts.collaborator.id, { schoolId, departmentId });
  const addStudent = async (
    username: string,
    realName: string,
    studentNumber: string,
    group: string,
    dept = departmentId,
    school = schoolId,
  ) => {
    const id = randomUUID();
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) SELECT ?,?,?,?,1,password FROM users WHERE id=?',
      [id, username, contactHash(id), seal(`${id}@example.invalid`), accounts.student.id],
    );
    await storeIdentity(id, {
      schoolId: school,
      departmentId: dept,
      classId: group,
      realName,
      studentNumber,
      gender: '女',
    });
    return id;
  };
  const first = await addStudent('roster_first', '合 成甲', 'FX001107', classId);
  const same = await addStudent('roster_same', '合成甲', 'FX002208', classId);
  await addStudent('roster_other', '合成甲', 'FX003309', classTwo);
  await addStudent('roster_elsewhere', '合成乙', 'FX004410', sameClassName, otherDept);
  await addStudent(
    'roster_external',
    '禁止跨校显示',
    'FX004410',
    externalClass,
    otherSchoolDept,
    otherSchool,
  );
  const pending = await addStudent('roster_pending', '冷静期样例', 'FX005511', classId);
  await query('INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)', [
    pending,
    Date.now(),
    Date.now() + 86400000,
  ]);
  const addMember = async (teamId: string, userId: string, name: string, role = 'member') =>
    query(
      'INSERT INTO team_members (id,team_id,user_id,role,real_name,joined_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), teamId, userId, role, seal(name), Date.now()],
    );
  await addMember(fixture.managedTeam, first, '合 成甲');
  await addMember(fixture.managedTeam, pending, '冷静期样例');
  await addMember(fixture.dissolvedTeam, same, '合成甲');
  const newCompetition = async (name: string) => {
    const id = randomUUID();
    await query(
      'INSERT INTO competitions (id,owner_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
      [id, accounts.teacher.id, name, Date.now(), Date.now()],
    );
    return id;
  };
  const second = await newCompetition('合成赛项');
  await newCompetition('空赛项');
  const join = async (competitionId: string, teamId: string) =>
    query(
      "INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,'active',?)",
      [randomUUID(), competitionId, teamId, Date.now()],
    );
  const newTeam = async (name: string) => {
    const id = randomUUID();
    await query('INSERT INTO teams (id,name,created_by,created_at) VALUES (?,?,?,?)', [
      id,
      name,
      accounts.teacher.id,
      Date.now(),
    ]);
    return id;
  };
  const sameTeam = await newTeam('研发一队');
  await join(second, sameTeam);
  await addMember(sameTeam, first, '合 成甲', 'leader');
  const archived = await newTeam('归档队');
  await join(second, archived);
  await addMember(archived, first, '合 成甲');
  await query(
    'INSERT INTO teacher_created_teams (team_id,competition_id,member_limit,archived_at) VALUES (?,?,?,?)',
    [archived, second, 5, Date.now()],
  );
  const vacant = await newTeam('无队长分组');
  await join(second, vacant);

  const check = async (
    question: string,
    expected: RegExp,
    hidden?: RegExp,
    userId = accounts.teacher.id,
  ) => {
    await query('DELETE FROM rate_limits');
    const body = await ask(userId, question);
    assert.equal(body.mode, 'records', question);
    assert.match(body.answer, /当前授权记录/, question);
    assert.match(body.answer, expected, question);
    if (hidden) assert.doesNotMatch(body.answer, hidden, question);
  };
  await check(
    '合成甲同学在那个队伍',
    /多名(?=[\s\S]*1107)(?=[\s\S]*2208)/,
    /归档队|已解散队|FX001107/,
  );
  await check(
    '实验一班：合 成甲是哪个队的队长？',
    /(?=[\s\S]*队员，队长 示例队长)(?=[\s\S]*合成赛项.*：队长)/,
  );
  await check('学号FX004410是谁', /合成乙[\s\S]*无活跃队伍记录/, /禁止跨校显示|FX004410/);
  await check('学号FX005511是谁', /未找到匹配学生/, /冷静期样例/);
  await check('@roster_first是谁', /(?=[\s\S]*应用开发赛)(?=[\s\S]*合成赛项)/);
  await check(
    '实验一班学生和所在队伍',
    /合[\s\S]*甲[\s\S]*无活跃队伍记录/,
    /冷静期样例|合成乙|禁止跨校显示/,
  );
  await check('研发一队成员名单', /同名队伍[\s\S]*冷静期样例/);
  await check('应用开发赛的研发一队有没有队长', /队长 示例队长/, /合成赛项/);
  await check('所有缺队长的队', /无队长分组[\s\S]*暂无队长/, /归档队/);
  await check('无队长分组有哪些人', /暂无队员/);
  await check('队伍未知分组有哪些人', /未找到匹配的活跃队伍/);
  await assert.rejects(ask(accounts.teacher.id, '某理事会成员名单'), denied(503));
  await check(
    '合成赛项每队多少人',
    /有 2 支[\s\S]*无队长分组.*0 人[\s\S]*研发一队.*1 人/,
    /归档队/,
  );
  await check('空赛项有哪些队', /0 支活跃队伍/);
  await check('非授权队名单', /未找到匹配的活跃队伍/);
  await check('示例队长在哪队', /研发一队/, /归档队/, accounts.teacher.id);
  await check('示例队长在哪队', /研发一队/, /范围外赛项/, accounts.collaborator.id);
  await query('DELETE FROM competition_collaborators WHERE competition_id=? AND user_id=?', [
    fixture.contest,
    accounts.collaborator.id,
  ]);
  await check('示例队长在哪队', /未找到匹配学生/, /研发一队/, accounts.collaborator.id);
  await check('实验一班的学生名单', /无权查询班级名册/, /合成甲/, accounts.collaborator.id);
  await check('<b>无匹配</b>在哪队', /未能识别查询标识/, /<b>/);
  await check('学号FX999999是谁', /未找到匹配学生/);
  await check('示例队长在哪队', /范围外赛项/, /应用开发赛|合成赛项/, accounts.outsider.id);
  await check('指导队共享事项有哪些队', /指导二队/, /研发一队/, accounts.adviser.id);
  await query('UPDATE account_deletions SET delete_at=? WHERE user_id=?', [
    Date.now() - 1000,
    pending,
  ]);
  const { sweepAccountDeletions } = await import('../lib/account-deletion.ts');
  await sweepAccountDeletions(async () => {});
  await check('冷静期样例在哪队', /未找到匹配学生/, /研发一队/);
  await check('研发一队成员名单', /同名队伍/, /冷静期样例/);
});

test('collaborator revocation immediately removes detail and attachment access, and empty scope stays empty', async () => {
  const userId = accounts.collaborator.id;
  await query('DELETE FROM competition_collaborators WHERE competition_id=? AND user_id=?', [
    fixture.contest,
    userId,
  ]);
  await assert.rejects(route(userId, sharing), denied(404));
  await assert.rejects(route(userId, [...sharing, 'files', fixture.docId]), denied(404));
  await assert.rejects(
    route(userId, [...sharing, 'materials', fixture.materialId, 'files', fixture.fileId]),
    denied(404),
  );
  assert.match((await ask(userId, '我有多少队伍？')).answer, /0 支/);
  assert.match((await ask(userId, '今明两天的截止？')).answer, /暂无未过期日程/);
  await query('DELETE FROM team_teachers WHERE team_id=? AND teacher_user_id=?', [
    fixture.advisedTeam,
    accounts.adviser.id,
  ]);
  await assert.rejects(route(accounts.adviser.id, teamPath(fixture.advisedTeam)), denied(404));
  assert.match(
    (await ask(accounts.adviser.id, '指导队共享事项有哪些队')).answer,
    /未找到匹配的比赛/,
  );
  await query("UPDATE teacher_applications SET teacher_status='rejected' WHERE user_id=?", [
    accounts.adviser.id,
  ]);
  await assert.rejects(route(accounts.adviser.id, sharing), denied(403));
});

test('pending and verified teachers can change passwords and revoke all sessions atomically', async () => {
  for (const account of [accounts.collaborator, accounts.teacher]) {
    const auth = (action: string, body: object, cookie?: string) =>
      handleAuth(request(['auth', action], 'POST', body, cookie), action);
    const login = async (password: string) =>
      (await auth('login', { identifier: account.username, password })).headers
        .get('set-cookie')!
        .split(';')[0];
    const first = await login(fixture.password);
    const second = await login(fixture.password);
    const password = randomBytes(8).toString('hex');
    await assert.rejects(
      auth('change-password', { currentPassword: randomUUID(), password, signOut: true }, first),
      denied(400),
    );
    assert.ok(await currentUser(request(['status'], 'GET', undefined, first)));
    const response = await auth(
      'change-password',
      { currentPassword: fixture.password, password, signOut: true },
      first,
    );
    assert.match(response.headers.get('set-cookie') || '', /Max-Age=0/);
    assert.equal(await currentUser(request(['status'], 'GET', undefined, first)), null);
    assert.equal(await currentUser(request(['status'], 'GET', undefined, second)), null);
    await assert.rejects(login(fixture.password), denied(401));
    assert.ok(await currentUser(request(['status'], 'GET', undefined, await login(password))));
  }
});
