import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-advised-competitions-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
if (process.env.TEST_MYSQL_URL) {
  assert.ok(new URL(process.env.TEST_MYSQL_URL).pathname.endsWith('_test'));
  process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
} else delete process.env.DATABASE_URL;

const { seal, contactHash } = await import('../lib/crypto.ts');
const { query, saveWorkspace, withOwner, closeStore } = await import('../lib/store.ts');
const { handleCompetitionRequest } = await import('../lib/competition.ts');
const { handleTeacherWorkspaceRequest } = await import('../lib/teacher-workbench.ts');
const { newWorkspace } = await import('../lib/workspace.ts');

const users = new Set<string>();
const teams = new Set<string>();
const competitions = new Set<string>();
const workspaces = new Set<string>();
const notices = new Set<string>();
after(async () => {
  try {
    for (const id of teams) {
      for (const table of [
        'competition_teams',
        'team_notice_claims',
        'team_members',
        'team_teachers',
        'team_workspaces',
      ])
        await query(`DELETE FROM ${table} WHERE team_id=?`, [id]);
      await query('DELETE FROM teams WHERE id=?', [id]);
    }
    for (const id of competitions) {
      await query('DELETE FROM advised_competitions WHERE competition_id=?', [id]);
      await query('DELETE FROM competition_collaborators WHERE competition_id=?', [id]);
      await query('DELETE FROM competitions WHERE id=?', [id]);
    }
    for (const id of notices) {
      await query('DELETE FROM competition_notices WHERE notice_id=?', [id]);
      await query('DELETE FROM competition_notice_bodies WHERE notice_id=?', [id]);
    }
    for (const id of workspaces) {
      await query('DELETE FROM workspace_members WHERE workspace_id=?', [id]);
      await query('DELETE FROM user_workspaces WHERE id=?', [id]);
    }
    for (const id of users) {
      await query('DELETE FROM teacher_applications WHERE user_id=?', [id]);
      await query('DELETE FROM users WHERE id=?', [id]);
    }
  } finally {
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  }
});

async function account(teacher: boolean) {
  const id = randomUUID();
  users.add(id);
  await query(
    'INSERT INTO users (id,username,contact_hash,contact,password,created_at) VALUES (?,?,?,?,?,?)',
    [id, `sync_${id.slice(0, 18)}`, contactHash(id), seal(''), 'unused', Date.now()],
  );
  if (teacher)
    await query("INSERT INTO teacher_applications (user_id,teacher_status) VALUES (?,'verified')", [
      id,
    ]);
  return id;
}

function request(parts: string[], method: string, body?: object) {
  return new Request(`http://localhost/api/${parts.join('/')}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function call(userId: string, parts: string[], status = 200, method = 'GET', body?: object) {
  const response = await withOwner(userId, () =>
    handleCompetitionRequest(request(parts, method, body), parts, userId),
  );
  assert.equal(response?.status, status, `${method} /${parts[0]}`);
  return response!.json();
}

async function team(captain: string, name: string, advisors: string[]) {
  const { team } = await call(captain, ['teams'], 201, 'POST', {
    name,
    realName: '模拟队长',
    studentNumber: name,
  });
  teams.add(team.id);
  for (const teacherUuid of advisors)
    await call(captain, ['teams', team.id, 'teachers'], 201, 'POST', { teacherUuid });
  return String(team.id);
}

async function shared(captain: string, title: string, teamId: string | null) {
  const workspace = newWorkspace(title);
  workspaces.add(workspace.id);
  return withOwner(captain, () => saveWorkspace(workspace, teamId));
}

const context = (id: string) => call(id, ['teacher', 'context']);
const dashboard = (id: string, competitionId: string, status = 200) =>
  call(id, ['teacher', 'competitions', competitionId, 'dashboard'], status);

test('shared titles merge only identical advisor scopes, and revocation, reuse and deletion preserve formal relations', async () => {
  const [a, b, c, captain, otherCaptain] = await Promise.all([
    account(true),
    account(true),
    account(true),
    account(false),
    account(false),
  ]);
  const [team1, team2, team3] = [
    await team(captain, '模拟队伍一', [a, b]),
    await team(otherCaptain, '模拟队伍二', [b, a]),
    await team(captain, '模拟队伍三', [b, c]),
  ];
  const one = await shared(captain, '  共享\t   开发赛 ', team1);
  await shared(captain, '共享 开发赛', team1);
  await shared(otherCaptain, '共享 开发赛', team2);
  await shared(captain, '共享 开发赛', team3);
  await shared(captain, '不同标题', team1);
  await shared(captain, '不得读取的私人事项', null);
  const broken = await shared(captain, '损坏事项', team1);
  await query('UPDATE user_workspaces SET body=? WHERE id=?', ['corrupt', broken.id]);
  const sourceBefore = (await query('SELECT body FROM user_workspaces WHERE id=?', [one.id]))[0]
    .body;

  const { competition: authorized } = await call(a, ['competitions'], 201, 'POST', {
    name: '同名正式赛',
  });
  const { competition: unrelated } = await call(c, ['competitions'], 201, 'POST', {
    name: '共享 开发赛',
  });
  competitions.add(authorized.id);
  competitions.add(unrelated.id);
  const { invitation: collaboratorCode } = await call(
    a,
    ['competitions', authorized.id, 'invitations'],
    201,
    'POST',
    { role: 'teacher' },
  );
  await call(b, ['competitions', 'join'], 201, 'POST', { code: collaboratorCode.code });
  const { invitation: teamCode } = await call(
    a,
    ['competitions', authorized.id, 'invitations'],
    201,
    'POST',
    { role: 'team' },
  );
  await call(captain, ['competitions', 'join'], 201, 'POST', {
    code: teamCode.code,
    teamId: team1,
  });
  const { invitation: unrelatedCode } = await call(
    c,
    ['competitions', unrelated.id, 'invitations'],
    201,
    'POST',
    { role: 'team' },
  );
  await call(captain, ['competitions', 'join'], 201, 'POST', {
    code: unrelatedCode.code,
    teamId: team1,
  });
  await shared(captain, '同名正式赛', team1);
  const claim = await shared(captain, '正式认领事项的自定义标题', team1);
  const notice = randomUUID();
  notices.add(notice);
  await query(
    'INSERT INTO competition_notices (notice_id,competition_id,title,created_at) VALUES (?,?,?,?)',
    [notice, authorized.id, '正式通知', Date.now()],
  );
  await query(
    'INSERT INTO team_notice_claims (notice_id,team_id,workspace_id,claimed_by,claimed_at) VALUES (?,?,?,?,?)',
    [notice, team1, claim.id, captain, Date.now()],
  );

  const [first, second] = await Promise.all([context(a), context(b)]);
  const third = await call(c, ['competitions']);
  for (const result of [first, second, third]) {
    for (const competition of result.competitions) competitions.add(competition.id);
  }
  const own = first.competitions.find(
    (competition: { name: string }) => competition.name === '共享 开发赛',
  );
  const other = third.competitions.find(
    (competition: { automatic?: boolean }) => competition.automatic,
  );
  assert.equal(own.automatic, true);
  assert.equal(own.allowMultipleTeams, false);
  assert.notEqual(own.id, other.id);
  assert.equal(own.teamCount, 2);
  assert.equal(other.teamCount, 1);
  assert.equal(
    second.competitions.filter(
      (competition: { name: string }) => competition.name === '共享 开发赛',
    ).length,
    2,
  );
  assert.deepEqual(
    first.competitions.map((competition: { name: string }) => competition.name).sort(),
    ['不同标题', '共享 开发赛', '同名正式赛'],
  );
  assert.equal(
    first.advisedTeams
      .find((team: { id: string }) => team.id === team1)
      .competitions.some((entry: { id: string }) => entry.id === own.id),
    true,
  );
  assert.equal(
    (await context(a)).competitions.find((entry: { id: string }) => entry.id === own.id).teamCount,
    2,
  );
  assert.equal((await dashboard(a, own.id)).summary.teamCount, 2);
  await dashboard(c, own.id, 404);
  await dashboard(a, other.id, 404);
  await dashboard(a, unrelated.id, 404);
  await call(a, ['competitions', own.id, 'invitations'], 409, 'POST', { role: 'teacher' });
  await call(captain, ['competitions', own.id, 'teams', team1], 409, 'DELETE');
  const adviserList = await call(b, ['competitions', own.id, 'teachers']);
  assert.deepEqual(
    new Set(adviserList.teachers.map((teacher: { userId: string }) => teacher.userId)),
    new Set([a, b]),
  );

  const draft = newWorkspace('指导比赛发布样例');
  workspaces.add(draft.id);
  draft.documents.push({
    id: randomUUID(),
    name: '模拟通知.txt',
    path: '',
    mime: 'text/plain',
    mode: 'text',
    pages: ['请准备项目说明。'],
    createdAt: new Date().toISOString(),
  });
  await withOwner(b, () => saveWorkspace(draft, null));
  const published = await call(b, ['teacher', 'notices'], 201, 'POST', {
    competitionId: own.id,
    workspaceId: draft.id,
  });
  notices.add(published.notice.id);
  await call(c, ['teacher', 'notices', published.notice.id], 404);

  await call(captain, ['teams', team1, 'teachers', a], 200, 'DELETE');
  assert.equal((await dashboard(a, own.id)).summary.teamCount, 1);
  const syncRoute = ['teacher', 'teams'];
  const catalog = await handleTeacherWorkspaceRequest(request(syncRoute, 'GET'), syncRoute, b);
  assert.equal(catalog?.status, 200);
  const afterRevoke = await context(b);
  for (const competition of afterRevoke.competitions) competitions.add(competition.id);
  const derived = afterRevoke.advisedTeams
    .find((team: { id: string }) => team.id === team1)
    .competitions.find(
      (entry: { id: string; name: string }) =>
        entry.name === '共享 开发赛' && entry.id !== unrelated.id,
    );
  assert.ok(derived && derived.id !== own.id);
  await dashboard(a, derived.id, 404);
  await call(otherCaptain, ['teams', team2, 'teachers', a], 200, 'DELETE');
  await dashboard(a, own.id, 404);
  await dashboard(b, own.id, 404);
  await call(b, ['teacher', 'notices', published.notice.id], 404);
  assert.equal((await call(b, ['competitions', authorized.id])).competition.role, 'collaborator');
  assert.equal(
    (
      await query(
        "SELECT id FROM competition_teams WHERE team_id=? AND competition_id=? AND status='active'",
        [team1, authorized.id],
      )
    ).length,
    1,
  );
  await call(b, ['competitions', derived.id], 200, 'DELETE');
  const teamAfterDelete = (await context(b)).advisedTeams.find(
    (team: { id: string }) => team.id === team1,
  );
  assert.deepEqual(
    teamAfterDelete.competitions
      .filter((entry: { name: string }) => entry.name === '共享 开发赛')
      .map((entry: { id: string }) => entry.id),
    [unrelated.id],
  );
  assert.equal(
    (await query('SELECT body FROM user_workspaces WHERE id=?', [one.id]))[0].body,
    sourceBefore,
  );
});
