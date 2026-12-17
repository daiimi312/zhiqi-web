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
      assert.doesNotMatch(requestBody, /研发一队|个人问答|已被收回字段|范围外/);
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
      history: [{ role: 'assistant', text: '已被收回字段' }],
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
