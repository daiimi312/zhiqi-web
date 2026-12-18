import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { z } from 'zod';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-account-redesign-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;
const { query, closeStore, saveWorkspace, withOwner, teamWorkspaceScope } =
  await import('../lib/store.ts');
const { contactHash, seal, decodeStored } = await import('../lib/crypto.ts');
const { studentNameHash } = await import('../lib/account-schema.ts');
const { hashPassword, verifyLoginCredentials, handleAuth, currentUser, createUserSession } =
  await import('../lib/auth.ts');
const { handleAccountTeams, teacherRoster } = await import('../lib/account-teams.ts');
const { handleCompetitionRequest } = await import('../lib/competition.ts');
const { handleTeacherWorkspaceRequest } = await import('../lib/teacher-workbench.ts');
const { handleAccountApi, handleAccountAdmin } = await import('../lib/account-api.ts');
const {
  AccountError,
  identityView,
  storeIdentity,
  publicOrganizations,
  requireCompleteIdentity,
  requireAccountActive,
  accountErrorResponse,
  databaseTime,
  annotationAuthor,
} = await import('../lib/account-identity.ts');
const { handleDeletion, flushDeletionMail, sweepAccountDeletions } =
  await import('../lib/account-deletion.ts');
const { mobileRouteAllowed } = await import('../lib/mobile.ts');
const { writeSiteSetting } = await import('../lib/site-settings.ts');
const { newWorkspace } = await import('../lib/workspace.ts');
const { createPack, submitPack } = await import('../lib/p1.ts');

const credentials = 'fixture-a';
const otherCredentials = 'fixture-b';
let sharedHash: string;
let secondHash: string;
const admin = randomUUID();
let index = 0;
let schoolId: string,
  departmentId: string,
  classId: string,
  otherClassId: string,
  otherDepartmentId: string,
  outsideSchoolId: string,
  outsideDepartmentId: string,
  outsideClassId: string;
function request(method: string, body?: unknown, cookie?: string, search = '') {
  return new Request('http://localhost/api/test' + search, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function addUser(
  options: {
    id?: string;
    password?: string;
    teacher?: 'pending' | 'verified';
    username?: string;
  } = {},
) {
  const id = options.id ?? randomUUID();
  const username = options.username ?? 'fixture_' + ++index;
  const email = 'fixture-' + randomUUID() + '@example.invalid';
  await query(
    'INSERT INTO users (id,username,password,contact_hash,contact,contact_verified,created_at) VALUES (?,?,?,?,?,1,?)',
    [id, username, options.password ?? sharedHash, contactHash(email), seal(email), Date.now()],
  );
  if (options.teacher)
    await query(
      'INSERT INTO teacher_applications (user_id,teacher_status,profile,review_deadline) VALUES (?,?,?,?)',
      [id, options.teacher, seal(JSON.stringify({ realName: '教师甲乙' })), Date.now() + 86400000],
    );
  return id;
}

async function adminRequest(parts: string[], method = 'GET', body?: unknown) {
  return handleAccountAdmin(request(method, body), ['admin', ...parts], admin);
}
async function node(kind: string, name: string, parentId?: string) {
  const response = await adminRequest(['organizations'], 'POST', { kind, name, parentId });
  assert.equal(response?.status, 201);
  return (await response!.json()).node.id as string;
}
function studentData(studentNumber: string, overrides: Record<string, unknown> = {}) {
  return {
    realName: '学生甲乙',
    gender: '女',
    schoolId,
    departmentId,
    classId,
    studentNumber,
    ...overrides,
  };
}
async function student(number: string, overrides: Record<string, unknown> = {}, password?: string) {
  const id = await addUser({ password });
  await storeIdentity(id, studentData(number, overrides));
  return id;
}
async function teacher(status: 'pending' | 'verified' = 'verified') {
  const id = await addUser({ teacher: status });
  await storeIdentity(id, { schoolId, departmentId });
  return id;
}
async function api(userId: string, parts: string[], method = 'GET', body?: unknown) {
  try {
    const req = request(method, body);
    const response =
      (await handleAccountApi(req, parts, userId)) ??
      (await handleAccountTeams(req, parts, userId)) ??
      (await handleCompetitionRequest(req, parts, userId));
    assert.ok(response);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    if (error instanceof AccountError) {
      const response = accountErrorResponse(error);
      return { status: response.status, body: await response.json() };
    }
    if (error instanceof z.ZodError) return { status: 400, body: { code: 'INVALID_INPUT' } };
    throw error;
  }
}
async function competition(owner: string, name: string, allowMultipleTeams = false) {
  const response = await api(owner, ['competitions'], 'POST', { name, allowMultipleTeams });
  assert.equal(response.status, 201);
  return response.body.competition.id as string;
}
async function createTeams(
  actor: string,
  competitionId: string,
  groups: ({ studentNumbers: string[] } | { classId: string } | null)[],
  memberLimit = 6,
) {
  return api(actor, ['competitions', competitionId, 'teams'], 'POST', {
    teamCount: groups.length,
    memberLimit,
    groups,
  });
}
const code = (expected: string) => (error: unknown) =>
  error instanceof AccountError && error.code === expected;

before(async () => {
  [sharedHash, secondHash] = await Promise.all([
    hashPassword(credentials),
    hashPassword(otherCredentials),
  ]);
  await addUser({ id: admin });
  await writeSiteSetting('installation', { ownerId: admin, completedAt: Date.now() });
  assert.deepEqual(await publicOrganizations(), { schools: [], configured: false });
  schoolId = await node('school', '测试学校一');
  departmentId = await node('department', '测试系一', schoolId);
  classId = await node('class', '测试班一', departmentId);
  otherClassId = await node('class', '测试班二', departmentId);
  otherDepartmentId = await node('department', '测试系二', schoolId);
  outsideSchoolId = await node('school', '测试学校二');
  outsideDepartmentId = await node('department', '测试系一', outsideSchoolId);
  outsideClassId = await node('class', '测试班一', outsideDepartmentId);
});
after(async () => {
  await closeStore();
  await rm(directory, { recursive: true, force: true });
});

test('identity validates the organization chain, encrypts fields, and records administrator correction', async () => {
  const user = await addUser();
  assert.equal((await identityView(user)).missing.length, 6);
  await assert.rejects(requireCompleteIdentity(request('GET'), user), code('IDENTITY_REQUIRED'));
  await assert.rejects(
    storeIdentity(user, studentData('ID001', { departmentId: outsideDepartmentId })),
    code('INVALID_ORGANIZATION'),
  );
  await assert.rejects(storeIdentity(user, studentData('ID001', { gender: '不填写' })), z.ZodError);
  await storeIdentity(user, studentData('ID001', { realName: ' 模 拟 甲 ' }));
  await assert.rejects(storeIdentity(user, studentData('ID002')), code('IDENTITY_LOCKED'));
  await assert.rejects(student('ID001'), code('STUDENT_NUMBER_TAKEN'));
  const [row] = await query('SELECT * FROM account_identities WHERE user_id=?', [user]);
  assert.ok(!JSON.stringify(row).includes('ID001') && !JSON.stringify(row).includes('模拟甲'));
  assert.notEqual(row.school_hash, schoolId);
  const result = await adminRequest(['users', user, 'identity'], 'PUT', {
    ...studentData('ID002'),
    reason: 'fixture correction',
  });
  assert.equal((await result!.json()).identity.profile.studentNumber, 'ID002');
  const [audit] = await query(
    'SELECT actor_id,action,body FROM account_identity_audits WHERE user_id=?',
    [user],
  );
  assert.equal(audit.actor_id, admin);
  assert.equal(audit.action, 'identity_corrected');
  assert.equal(decodeStored<{ reason: string }>(audit.body).reason, 'fixture correction');
  await assert.rejects(
    adminRequest(['organizations', classId], 'DELETE'),
    code('ORGANIZATION_IN_USE'),
  );
  const dictionary = await publicOrganizations();
  assert.equal(dictionary.configured, true);
  assert.equal(dictionary.schools.length, 2);
});

test('names resolve only one student password match and never override a username', async () => {
  const realName = '模拟重名';
  const first = await student('NAME01', { realName });
  const second = await student('NAME02', { realName }, secondHash);
  const teacherId = await teacher();
  const [teacherRow] = await query('SELECT profile FROM teacher_applications WHERE user_id=?', [
    teacherId,
  ]);
  await query('UPDATE teacher_applications SET profile=? WHERE user_id=?', [
    seal(JSON.stringify({ ...decodeStored<object>(teacherRow.profile), realName })),
    teacherId,
  ]);
  assert.equal(
    (await verifyLoginCredentials({ identifier: realName, password: credentials }, false, true)).id,
    first,
  );
  assert.equal(
    (
      await verifyLoginCredentials(
        { identifier: realName, password: otherCredentials },
        false,
        true,
      )
    ).id,
    second,
  );
  await student('NAME03', { realName });
  await assert.rejects(
    verifyLoginCredentials({ identifier: realName, password: credentials }, false, true),
    /账号或密码不正确/,
  );
  const owner = await addUser({ username: 'fixturealias', password: secondHash });
  await student('NAME04', { realName: 'fixturealias' });
  assert.equal(
    (
      await verifyLoginCredentials(
        { identifier: 'FiXtUrEaLiAs', password: otherCredentials },
        false,
        true,
      )
    ).id,
    owner,
  );
  await assert.rejects(
    verifyLoginCredentials({ identifier: 'fixturealias', password: credentials }, false, true),
    /账号或密码不正确/,
  );
  const nameOnlyTeacher = await teacher();
  const [teacherOnly] = await query('SELECT profile FROM teacher_applications WHERE user_id=?', [
    nameOnlyTeacher,
  ]);
  const name = decodeStored<{ realName: string }>(teacherOnly.profile).realName;
  await assert.rejects(
    verifyLoginCredentials({ identifier: name, password: credentials }, false, true),
    /账号或密码不正确/,
  );
  const legacyAdminName = '管理员示例';
  await query('INSERT INTO account_identities (user_id,body,complete,name_hash) VALUES (?,?,0,?)', [
    admin,
    seal(JSON.stringify({ realName: legacyAdminName })),
    studentNameHash(legacyAdminName),
  ]);
  await assert.rejects(
    verifyLoginCredentials({ identifier: legacyAdminName, password: credentials }, false, true),
    /账号或密码不正确/,
  );
});

test('case-insensitive username uniqueness, password checking, and 30-day cooldown are enforced', async () => {
  const user = await addUser();
  await addUser({ username: 'Fixture_Taken' });
  assert.equal(
    (
      await api(user, ['account', 'username'], 'POST', {
        username: 'fixture_taken',
        password: credentials,
      })
    ).body.code,
    'USERNAME_TAKEN',
  );
  assert.equal(
    (await api(user, ['account', 'username'], 'POST', { username: 'root', password: credentials }))
      .status,
    400,
  );
  assert.equal(
    (
      await api(user, ['account', 'username'], 'POST', {
        username: 'fixture_rename',
        password: 'wrong',
      })
    ).status,
    401,
  );
  const changed = await api(user, ['account', 'username'], 'POST', {
    username: 'Fixture_Rename',
    password: credentials,
  });
  assert.equal(changed.body.username, 'fixture_rename');
  assert.ok(changed.body.nextChangeAt > Date.now());
  assert.equal(
    (
      await api(user, ['account', 'username'], 'POST', {
        username: 'fixture_next',
        password: credentials,
      })
    ).body.code,
    'USERNAME_COOLDOWN',
  );
  await query('UPDATE username_changes SET changed_at=? WHERE user_id=?', [
    Date.now() - 31 * 86400000,
    user,
  ]);
  assert.equal(
    (
      await api(user, ['account', 'username'], 'POST', {
        username: 'fixture_next',
        password: credentials,
      })
    ).status,
    200,
  );
});

test('verified roster is same-school and same-department except exact numbers, pending teachers use own competitions', async () => {
  const teacherId = await teacher();
  const pending = await teacher('pending');
  const local = await student('ROSTER01', { realName: '名册同名' });
  const second = await student('ROSTER02', { realName: '名册同名' });
  const third = await student('ROSTER03', { realName: '名册同名', classId: otherClassId });
  const outside = await student('ROSTER04', {
    schoolId: outsideSchoolId,
    departmentId: outsideDepartmentId,
    classId: outsideClassId,
  });
  const sibling = await node('class', '测试跨系班', otherDepartmentId);
  const outsideDept = await student('ROSTER05', {
    departmentId: otherDepartmentId,
    classId: sibling,
  });
  const roster = await teacherRoster(teacherId, new URLSearchParams());
  assert.ok(roster.students.some((row) => row.userId === local));
  assert.ok(
    roster.students.some((row) => row.userId === second && row.displayName.includes('（女）')),
  );
  assert.ok(roster.students.some((row) => row.userId === third && row.displayName.includes(' · ')));
  assert.ok(!roster.students.some((row) => row.userId === outside || row.userId === outsideDept));
  assert.deepEqual(
    (await teacherRoster(teacherId, new URLSearchParams('studentNumber=ROSTER04'))).students,
    [],
  );
  assert.equal(
    (await teacherRoster(teacherId, new URLSearchParams('studentNumber=ROSTER05'))).students[0]
      .userId,
    outsideDept,
  );
  assert.ok(!Object.hasOwn(roster.students[0], 'contact'));
  await assert.rejects(
    teacherRoster(pending, new URLSearchParams('studentNumber=ROSTER01')),
    code('FORBIDDEN'),
  );
  const id = await competition(pending, '待审测试赛');
  assert.equal(
    (
      await api(pending, ['competitions', id, 'teams', 'preview'], 'POST', {
        selection: { classId },
      })
    ).status,
    403,
  );
  const preview = await api(pending, ['competitions', id, 'teams', 'preview'], 'POST', {
    selection: { studentNumbers: ['ROSTER01', 'missing', 'ROSTER01', 'ROSTER04'] },
  });
  assert.equal(preview.body.students.length, 1);
  assert.equal(preview.body.notFound.length, 2);
  assert.equal(preview.body.conflicts[0].code, 'ALREADY_MEMBER');
  assert.equal((await createTeams(pending, id, [{ studentNumbers: ['ROSTER01'] }])).status, 201);
});

test('teacher teams enforce counts, duplicate name, multi-team changes, transfer, and notification reads', async () => {
  const teacherId = await teacher();
  const first = await student('TEAM01');
  const second = await student('TEAM02');
  const third = await student('TEAM03');
  const id = await competition(teacherId, '分队测试赛');
  const conflict = await createTeams(teacherId, id, [
    { studentNumbers: ['TEAM01'] },
    { studentNumbers: ['TEAM01'] },
  ]);
  assert.equal(conflict.body.code, 'MULTIPLE_TEAMS_DISABLED');
  assert.equal(
    (await query('SELECT id FROM competition_teams WHERE competition_id=?', [id])).length,
    0,
  );
  const created = await createTeams(
    teacherId,
    id,
    [{ studentNumbers: ['TEAM01'] }, { studentNumbers: ['TEAM02'] }],
    2,
  );
  assert.equal(created.status, 201);
  const [one, two] = created.body.teams;
  assert.equal(one.name, '分队测试赛-1队');
  assert.equal(one.leader, null);
  assert.equal((await createTeams(teacherId, id, [null])).body.code, 'TEAM_NAME_TAKEN');
  assert.equal(
    (await api(first, ['teams', one.id, 'apply-leader'], 'POST', {})).body.code,
    'CONFIRMATION_REQUIRED',
  );
  const teamPath = ['competitions', id, 'teams', one.id];
  const add = await api(teacherId, [...teamPath, 'members'], 'POST', {
    selection: { studentNumbers: ['TEAM03'] },
  });
  assert.equal(add.status, 200);
  assert.equal(
    (
      await api(teacherId, [...teamPath, 'members'], 'POST', {
        selection: { studentNumbers: ['TEAM02'] },
      })
    ).body.code,
    'TEAM_FULL',
  );
  const claims = await Promise.all(
    [first, third].map((user) =>
      api(user, ['teams', one.id, 'apply-leader'], 'POST', { confirmed: true }),
    ),
  );
  assert.deepEqual(claims.map((item) => item.status).sort(), [200, 409]);
  assert.equal(claims.find((item) => item.status === 409)?.body.code, 'LEADER_EXISTS');
  const assigned = await api(teacherId, [...teamPath, 'leader'], 'PUT', {
    memberId: one.members[0].id,
  });
  assert.equal(assigned.body.team.leader.userId, first);
  const move = await api(teacherId, [...teamPath, 'move-member'], 'POST', {
    memberId: one.members[0].id,
    targetTeamId: two.id,
  });
  assert.equal(move.status, 200);
  assert.equal(move.body.team.leader, null);
  assert.equal(move.body.targetTeam.memberCount, 2);
  const notifications = await api(first, ['account', 'notifications']);
  assert.ok(
    notifications.body.notifications.some((item: { type: string }) => item.type === 'team_moved'),
  );
  assert.ok(notifications.body.unreadCount >= 3);
  assert.equal(
    (await api(first, ['account', 'notifications', 'read'], 'POST', {})).body.unreadCount,
    0,
  );
  await api(teacherId, ['competitions', id], 'PATCH', { allowMultipleTeams: true });
  assert.equal(
    (
      await api(teacherId, [...teamPath, 'members'], 'POST', {
        selection: { studentNumbers: ['TEAM01'] },
      })
    ).status,
    200,
  );
  assert.equal(
    (await api(teacherId, ['competitions', id], 'PATCH', { allowMultipleTeams: false })).body.code,
    'MULTIPLE_TEAMS_DISABLED',
  );
  assert.equal((await api(second, ['teams', two.id, 'leave'], 'DELETE')).status, 200);
  const removed = await api(teacherId, ['competitions', id, 'teams', two.id], 'DELETE');
  assert.equal(removed.body.archived, false);
});

async function advisedTeam(captain: string, adviser: string, name: string) {
  const created = await api(captain, ['teams'], 'POST', { name });
  assert.equal(created.status, 201);
  const id = created.body.team.id as string;
  assert.equal(
    (await api(captain, ['teams', id, 'teachers'], 'POST', { teacherUuid: adviser })).status,
    201,
  );
  return id;
}

async function teamInvite(captain: string, teamId: string) {
  const response = await api(captain, ['teams', teamId, 'invitations'], 'POST', { maxUses: 5 });
  assert.equal(response.status, 201);
  return response.body.invitation.code as string;
}

async function sharedItem(captain: string, teamId: string, title: string) {
  const workspace = newWorkspace(title);
  workspace.documents.push({
    id: randomUUID(),
    name: '赛事资料.txt',
    path: '',
    mime: 'text/plain',
    mode: 'text',
    pages: ['请准备项目申报材料。'],
    createdAt: new Date().toISOString(),
  });
  await withOwner(captain, () => saveWorkspace(workspace, teamId));
  return workspace;
}

test('automatic sync rejects new overlaps until explicitly enabled and keeps advisor workspaces visible', async () => {
  const adviser = await teacher();
  const unrelated = await teacher();
  const firstCaptain = await student('AUTO01');
  const secondCaptain = await student('AUTO02');
  const thirdCaptain = await student('AUTO03');
  const sharedStudent = await student('AUTO04');
  const joiningStudent = await student('AUTO06');
  const outside = await student('AUTO05', {
    schoolId: outsideSchoolId,
    departmentId: outsideDepartmentId,
    classId: outsideClassId,
  });
  const title = '自动共享默认关闭';
  const first = await advisedTeam(firstCaptain, adviser, '现有指导队');
  const second = await advisedTeam(secondCaptain, adviser, '待同步指导队');
  const third = await advisedTeam(thirdCaptain, adviser, '同校指导队');
  const newInvite = await teamInvite(thirdCaptain, third);
  for (const [captain, id] of [
    [firstCaptain, first],
    [secondCaptain, second],
  ]) {
    const code = await teamInvite(captain, id);
    assert.equal((await api(sharedStudent, ['teams', 'join'], 'POST', { code })).status, 201);
  }
  assert.equal(
    (
      await api(joiningStudent, ['teams', 'join'], 'POST', {
        code: await teamInvite(firstCaptain, first),
      })
    ).status,
    201,
  );
  await sharedItem(firstCaptain, first, title);
  await sharedItem(thirdCaptain, third, title);
  const find = async () => {
    const response = await api(adviser, ['teacher', 'context']);
    assert.equal(response.status, 200);
    const item = response.body.competitions.find((item: { name: string }) => item.name === title);
    assert.equal(item.automatic, true);
    return item;
  };
  const { id } = await find();
  const source = await sharedItem(secondCaptain, second, title);
  const before = (
    await query('SELECT body,owner_id FROM user_workspaces WHERE id=?', [source.id])
  )[0];
  const defaultRule = await find();
  assert.equal(defaultRule.allowMultipleTeams, false);
  assert.equal(defaultRule.teamCount, 2);
  assert.deepEqual(
    (
      await query('SELECT team_id FROM competition_teams WHERE competition_id=? ORDER BY team_id', [
        id,
      ])
    ).map((row) => row.team_id),
    [first, third].sort(),
  );
  const catalog = ['teacher', 'teams'];
  assert.equal(
    (await handleTeacherWorkspaceRequest(request('GET'), catalog, adviser))?.status,
    200,
  );
  const file = [
    'teacher',
    'teams',
    second,
    'workspaces',
    source.id,
    'files',
    source.documents[0].id,
  ];
  assert.equal(
    await (await handleTeacherWorkspaceRequest(request('GET'), file, adviser))?.text(),
    '请准备项目申报材料。',
  );
  await assert.rejects(() => handleTeacherWorkspaceRequest(request('GET'), file, unrelated), {
    status: 404,
  });

  const path = ['competitions', id];
  const addToThird = [...path, 'teams', third, 'members'];
  const selection = { selection: { studentNumbers: ['AUTO04'] } };
  assert.equal(
    (await api(sharedStudent, ['teams', 'join'], 'POST', { code: newInvite })).body.code,
    'MULTIPLE_TEAMS_DISABLED',
  );
  assert.equal(
    (await api(adviser, addToThird, 'POST', selection)).body.code,
    'MULTIPLE_TEAMS_DISABLED',
  );
  assert.equal((await api(unrelated, addToThird, 'POST', selection)).status, 404);
  assert.equal(
    (await api(adviser, [...path, 'teams', second, 'members'], 'POST', selection)).status,
    404,
  );
  assert.equal((await api(unrelated, path, 'PATCH', { allowMultipleTeams: true })).status, 404);
  assert.equal(
    (await api(adviser, path, 'PATCH', { description: '更新说明' })).body.competition
      .allowMultipleTeams,
    false,
  );
  assert.equal((await api(adviser, path, 'PATCH', { allowMultipleTeams: false })).status, 200);
  assert.equal(
    (await api(adviser, path, 'PATCH', { allowMultipleTeams: true })).body.competition
      .allowMultipleTeams,
    true,
  );
  assert.equal((await find()).teamCount, 3);
  assert.equal((await api(adviser, addToThird, 'POST', selection)).status, 200);
  assert.equal(
    (await api(joiningStudent, ['teams', 'join'], 'POST', { code: newInvite })).status,
    201,
  );
  const acrossSchool = await api(outside, ['teams', 'join'], 'POST', { code: newInvite });
  assert.equal(acrossSchool.status, 403);
  assert.equal(acrossSchool.body.code, 'CROSS_SCHOOL');
  assert.equal(
    (
      await api(adviser, addToThird, 'POST', {
        selection: { studentNumbers: ['AUTO05'] },
      })
    ).body.code,
    'STUDENT_NOT_FOUND',
  );
  assert.deepEqual(
    (await query('SELECT body,owner_id FROM user_workspaces WHERE id=?', [source.id]))[0],
    before,
  );

  const foreignTeam = await api(outside, ['teams'], 'POST', { name: '跨校历史指导队' });
  assert.equal(foreignTeam.status, 201);
  const foreignId = foreignTeam.body.team.id as string;
  assert.equal(
    (
      await api(outside, ['teams', foreignId, 'teachers'], 'POST', {
        teacherUuid: adviser,
      })
    ).body.code,
    'CROSS_SCHOOL',
  );
  // A pre-upgrade advising relationship can predate the school check.
  await query(
    'INSERT INTO team_teachers (team_id,teacher_user_id,added_by,added_at) VALUES (?,?,?,?)',
    [foreignId, adviser, outside, Date.now()],
  );
  await sharedItem(outside, foreignId, title);
  assert.equal((await find()).teamCount, 3);
  assert.deepEqual(
    await query('SELECT id FROM competition_teams WHERE team_id=?', [foreignId]),
    [],
  );
});

test('automatic teams keep pre-upgrade overlaps and allow authorised roster adjustments before closing', async () => {
  const adviser = await teacher();
  const firstCaptain = await student('OLD-AUTO01');
  const secondCaptain = await student('OLD-AUTO02');
  const thirdCaptain = await student('OLD-AUTO03');
  const overlap = await student('OLD-AUTO04');
  const moving = await student('OLD-AUTO05');
  const title = '自动共享存量关系';
  const first = await advisedTeam(firstCaptain, adviser, '存量指导甲队');
  const second = await advisedTeam(secondCaptain, adviser, '存量指导乙队');
  const third = await advisedTeam(thirdCaptain, adviser, '存量指导丙队');
  const firstInvite = await teamInvite(firstCaptain, first);
  const secondInvite = await teamInvite(secondCaptain, second);
  const joins = [];
  for (const [userId, code] of [
    [overlap, firstInvite],
    [overlap, secondInvite],
    [moving, secondInvite],
  ]) {
    const response = await api(userId, ['teams', 'join'], 'POST', { code });
    assert.equal(response.status, 201);
    joins.push(response.body.membership.id as string);
  }
  await sharedItem(firstCaptain, first, title);
  await sharedItem(thirdCaptain, third, title);
  const response = await api(adviser, ['competitions']);
  const { id } = response.body.competitions.find((item: { name: string }) => item.name === title);
  await sharedItem(secondCaptain, second, title);
  await query(
    "INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,'active',?)",
    [randomUUID(), id, second, Date.now()],
  );
  const check = await api(adviser, ['competitions']);
  const item = check.body.competitions.find((item: { id: string }) => item.id === id);
  assert.equal(item.teamCount, 3);
  assert.equal(item.allowMultipleTeams, false);
  const mine = await api(overlap, ['competitions', 'mine']);
  assert.deepEqual(
    mine.body.competitions
      .filter((item: { id: string }) => item.id === id)
      .map((item: { teamId: string }) => item.teamId)
      .sort(),
    [first, second].sort(),
  );
  const path = ['competitions', id];
  const roster = [...path, 'teams', second];
  const close = () => api(adviser, path, 'PATCH', { allowMultipleTeams: false });
  assert.equal((await close()).body.error, '已有学生参加多支队伍，请先调队');
  assert.equal(
    (
      await api(adviser, [...roster, 'move-member'], 'POST', {
        memberId: joins[1],
        targetTeamId: third,
      })
    ).body.code,
    'MULTIPLE_TEAMS_DISABLED',
  );
  assert.equal(
    (
      await api(adviser, [...roster, 'move-member'], 'POST', {
        memberId: joins[2],
        targetTeamId: third,
      })
    ).status,
    200,
  );
  assert.equal((await api(adviser, [...roster, 'members', joins[1]], 'DELETE')).status, 200);
  assert.equal((await close()).body.competition.allowMultipleTeams, false);
  assert.equal((await api(adviser, path)).body.competition.teamCount, 3);

  // A left link with a now-overlapping roster must pass the same check again.
  await query("UPDATE competition_teams SET status='left' WHERE competition_id=? AND team_id=?", [
    id,
    second,
  ]);
  assert.equal((await api(overlap, ['teams', 'join'], 'POST', { code: secondInvite })).status, 201);
  assert.equal(
    (await api(adviser, ['competitions'])).body.competitions.find(
      (item: { id: string }) => item.id === id,
    ).teamCount,
    2,
  );
  assert.equal(
    (
      await query('SELECT status FROM competition_teams WHERE competition_id=? AND team_id=?', [
        id,
        second,
      ])
    )[0].status,
    'left',
  );
});

test('teacher invitations use current school, membership limit, and legacy team conflicts', async () => {
  const teacherId = await teacher();
  const first = await student('JOIN01');
  const second = await student('JOIN02');
  const third = await student('JOIN03');
  const outside = await student('JOIN04', {
    schoolId: outsideSchoolId,
    departmentId: outsideDepartmentId,
    classId: outsideClassId,
  });
  const legacy = await api(first, ['teams'], 'POST', { name: '旧队列' });
  assert.equal(legacy.status, 201);
  const id = await competition(teacherId, '邀请码测试赛');
  const created = await createTeams(teacherId, id, [{ studentNumbers: ['JOIN01'] }], 2);
  const team = created.body.teams[0];
  const invite = await api(teacherId, ['teams', team.id, 'invitations'], 'POST', { maxUses: 10 });
  assert.equal(invite.status, 201);
  const inviteCode = invite.body.invitation.code;
  assert.equal(
    (await api(outside, ['teams', 'join'], 'POST', { code: inviteCode })).body.code,
    'CROSS_SCHOOL',
  );
  const joins = await Promise.all(
    [second, third].map((user) => api(user, ['teams', 'join'], 'POST', { code: inviteCode })),
  );
  assert.deepEqual(joins.map((item) => item.status).sort(), [201, 409]);
  assert.equal(joins.find((item) => item.status === 409)?.body.code, 'TEAM_FULL');
  const listing = await api(teacherId, ['teams', team.id, 'invitations']);
  assert.equal(listing.body.invitations[0].id, invite.body.invitation.id);
  assert.ok(!Object.hasOwn(listing.body.invitations[0], 'code'));
  assert.equal(
    (await api(teacherId, ['teams', team.id, 'invitations', invite.body.invitation.id], 'DELETE'))
      .body.revoked,
    true,
  );
  assert.deepEqual((await api(teacherId, ['teams', team.id, 'invitations'])).body.invitations, []);
  const oldInvite = await api(teacherId, ['competitions', id, 'invitations'], 'POST', {
    role: 'team',
  });
  assert.equal(
    (
      await api(first, ['competitions', 'join'], 'POST', {
        teamId: legacy.body.team.id,
        code: oldInvite.body.invitation.code,
      })
    ).body.code,
    'MULTIPLE_TEAMS_DISABLED',
  );
});

test('withdrawal uses a separate one-time code and revokes other devices', async () => {
  const user = await student('WITHDRAW');
  const cookie = (await createUserSession(user, request('GET'))).split(';')[0];
  const other = (await createUserSession(user, request('GET'))).split(';')[0];
  let verificationCode = '';
  const sent: string[] = [];
  const mail = async (_address: string, message: string) => {
    sent.push(message);
    verificationCode = /\b\d{6}\b/.exec(message)?.[0] ?? verificationCode;
  };
  const initial = await handleDeletion(
    request('POST', { action: 'apply' }, cookie),
    user,
    'code',
    mail,
  );
  const { challengeId } = await initial.json();
  const data = {
    password: credentials,
    challengeId,
    code: verificationCode,
    confirmed: true,
    confirmedAgain: true,
    acknowledgeRetainedDocuments: true,
  };
  await assert.rejects(
    handleDeletion(
      request('POST', { ...data, confirmedAgain: false }, cookie),
      user,
      'apply',
      mail,
    ),
    code('CONFIRMATION_REQUIRED'),
  );
  await assert.rejects(
    handleDeletion(
      request('POST', { ...data, password: otherCredentials }, cookie),
      user,
      'apply',
      mail,
    ),
    code('INVALID_CREDENTIALS'),
  );
  const applied = await handleDeletion(request('POST', data, cookie), user, 'apply', mail);
  const status = (await applied.json()).deletion;
  assert.equal(status.deleteAt - status.requestedAt, 72 * 3600000);
  assert.equal(await currentUser(request('GET', undefined, other)), null);
  assert.ok(await currentUser(request('GET', undefined, cookie)));
  await assert.rejects(requireAccountActive(user), code('ACCOUNT_DELETION_PENDING'));
  assert.equal(
    (await teacherRoster(await teacher(), new URLSearchParams('studentNumber=WITHDRAW'))).students
      .length,
    0,
  );
  await assert.rejects(
    handleDeletion(request('POST', data, cookie), user, 'cancel', mail),
    code('INVALID_CODE'),
  );
  await query('DELETE FROM rate_limits');
  const cancelChallenge = await handleDeletion(
    request('POST', { action: 'cancel' }, cookie),
    user,
    'code',
    mail,
  );
  const canceled = await handleDeletion(
    request(
      'POST',
      { ...data, challengeId: (await cancelChallenge.json()).challengeId, code: verificationCode },
      cookie,
    ),
    user,
    'cancel',
    mail,
  );
  assert.deepEqual(await canceled.json(), { deletion: null });
  await requireAccountActive(user);
  await flushDeletionMail(mail);
  assert.ok(sent.some((text) => text.includes('已撤销')));
  await assert.rejects(handleDeletion(request('GET'), admin, undefined, mail), code('FORBIDDEN'));
});

test('logout expiry survives a store restart, removes private files, releases identifiers and retains anonymized records', async () => {
  const teacherId = await teacher();
  const reviewer = await teacher();
  const member = await student('REMOVE01');
  const peer = await student('REMOVE02');
  const id = await competition(teacherId, '注销留档测试赛');
  const squad = (await createTeams(teacherId, id, [{ studentNumbers: ['REMOVE01', 'REMOVE02'] }]))
    .body.teams[0];
  const worksheet = newWorkspace('共享测试事项');
  worksheet.messages.push({ id: randomUUID(), role: 'user', text: '应删除的问答' });
  const personal = newWorkspace('个人测试事项');
  const file = randomUUID() + '.bin';
  personal.documents.push({
    id: randomUUID(),
    name: 'fixture',
    mime: 'text/plain',
    path: file,
    createdAt: new Date().toISOString(),
    mode: 'text',
    pages: ['private fixture'],
  });
  await writeFile(path.join(directory, 'uploads', file), seal('private fixture'));
  await withOwner(member, () => saveWorkspace(worksheet, squad.id));
  await withOwner(member, () => saveWorkspace(personal));
  const packId = randomUUID();
  const now = await databaseTime();
  const body = seal(JSON.stringify({ title: '保留提交', sections: [], status: 'reviewed' }));
  await query(
    "INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,1,'reviewed',?,?,?)",
    [packId, worksheet.id, member, body, member, now],
  );
  await query(
    "INSERT INTO pack_annotations (id,pack_id,workspace_id,owner_id,version,author_id,author_role,body,created_at) VALUES (?,?,?,?,1,?,'teacher',?,?)",
    [
      randomUUID(),
      packId,
      worksheet.id,
      member,
      reviewer,
      seal(JSON.stringify({ body: '保留批注' })),
      now,
    ],
  );
  const [account] = await query('SELECT username,contact_hash FROM users WHERE id=?', [member]);
  for (const user of [member, reviewer, teacherId])
    await query('INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)', [
      user,
      now - 72 * 3600000,
      now,
    ]);
  await closeStore();
  const messages: string[] = [];
  const mail = async (_address: string, message: string) => {
    messages.push(message);
  };
  assert.equal(await sweepAccountDeletions(mail), 3);
  assert.equal(await sweepAccountDeletions(mail), 0);
  await assert.rejects(access(path.join(directory, 'uploads', file)));
  assert.equal(
    (
      await query('SELECT id FROM users WHERE username=? OR contact_hash=?', [
        String(account.username),
        String(account.contact_hash),
      ])
    ).length,
    0,
  );
  await student('REMOVE01');
  const [work] = await query('SELECT owner_id,body FROM user_workspaces WHERE id=?', [
    worksheet.id,
  ]);
  assert.notEqual(work.owner_id, member);
  assert.deepEqual(decodeStored<{ messages: unknown[] }>(work.body).messages, []);
  assert.equal((await query('SELECT id FROM user_workspaces WHERE id=?', [personal.id])).length, 0);
  const [version] = await query('SELECT actor_id,body FROM pack_versions WHERE pack_id=?', [
    packId,
  ]);
  assert.equal(version.body, body);
  assert.equal(await annotationAuthor(String(version.actor_id)), '已注销学生');
  const [annotation] = await query('SELECT author_id FROM pack_annotations WHERE pack_id=?', [
    packId,
  ]);
  assert.equal(await annotationAuthor(String(annotation.author_id)), '已注销教师');
  assert.equal(Number((await teamWorkspaceScope(worksheet.id, peer))?.active), 0);
  assert.ok(
    !(await api(peer, ['competitions', 'mine'])).body.competitions.some(
      (row: { id: string }) => row.id === id,
    ),
  );
  const archive = await adminRequest(['archived-competitions', id]);
  assert.equal((await archive!.json()).submissions[0].annotations[0].authorName, '已注销教师');
  assert.equal(messages.filter((message) => message.includes('已完成注销')).length, 3);
});

test('archived teams retain submissions and their former members lose workspace access', async () => {
  const actor = await teacher();
  const member = await student('ARCHIVE01');
  const id = await competition(actor, '删队归档测试赛');
  const squad = (await createTeams(actor, id, [{ studentNumbers: ['ARCHIVE01'] }])).body.teams[0];
  const workspace = newWorkspace('归档测试事项');
  await withOwner(member, () => saveWorkspace(workspace, squad.id));
  const draft = await createPack(workspace.id, {}, member);
  await assert.rejects(
    submitPack(workspace.id, draft.id, { version: draft.version, confirmed: true }, member),
    code('LEADER_REQUIRED'),
  );
  await query(
    "INSERT INTO pack_versions (pack_id,workspace_id,owner_id,version,state,body,actor_id,created_at) VALUES (?,?,?,1,'submitted',?,?,?)",
    [
      randomUUID(),
      workspace.id,
      member,
      seal(JSON.stringify({ title: 'fixture', sections: [] })),
      member,
      Date.now(),
    ],
  );
  const removed = await api(actor, ['competitions', id, 'teams', squad.id], 'DELETE');
  assert.equal(removed.body.archived, true);
  assert.equal((await api(member, ['teams', squad.id])).status, 404);
  assert.equal(Number((await teamWorkspaceScope(workspace.id, member))?.active), 0);
  const archive = await adminRequest(['archived-competitions', id]);
  assert.equal((await archive!.json()).submissions.length, 1);
});

test('legacy identity migration is idempotent and can skip an unreadable snapshot', async () => {
  const member = await addUser();
  const missing = await addUser();
  const team = randomUUID();
  const created = Date.now();
  await query('INSERT INTO teams (id,name,created_by,created_at) VALUES (?,?,?,?)', [
    team,
    '迁移测试队',
    member,
    created,
  ]);
  for (const [id, name, number] of [
    [member, seal('迁移甲乙'), seal('BACK01')],
    [missing, 'unreadable', null],
  ])
    await query(
      "INSERT INTO team_members (id,team_id,user_id,role,real_name,student_number,joined_at) VALUES (?,?,?,'member',?,?,?)",
      [randomUUID(), team, id, name, number, created],
    );
  await query("DELETE FROM schema_migrations WHERE id='account-identity-v1'");
  await closeStore();
  const identity = await identityView(member!);
  assert.equal(identity.profile.realName, '迁移甲乙');
  assert.equal(identity.profile.studentNumber, 'BACK01');
  assert.equal(identity.complete, false);
  assert.equal((await identityView(missing!)).profile.realName, undefined);
  await closeStore();
  assert.equal((await identityView(member!)).profile.studentNumber, 'BACK01');
});

test('deletion refuses active leaders and expiry cannot be canceled at the deadline', async () => {
  const member = await student('STOP01');
  const teacherId = await teacher();
  const id = await competition(teacherId, '注销限制测试赛');
  const squad = (await createTeams(teacherId, id, [{ studentNumbers: ['STOP01'] }])).body.teams[0];
  await api(member, ['teams', squad.id, 'apply-leader'], 'POST', { confirmed: true });
  const cookie = (await createUserSession(member, request('GET'))).split(';')[0];
  let pin = '';
  const mail = async (_address: string, message: string) => {
    pin = /\b\d{6}\b/.exec(message)?.[0] ?? pin;
  };
  const challenge = await handleDeletion(
    request('POST', { action: 'apply' }, cookie),
    member,
    'code',
    mail,
  );
  const input = {
    password: credentials,
    challengeId: (await challenge.json()).challengeId,
    code: pin,
    confirmed: true,
    confirmedAgain: true,
    acknowledgeRetainedDocuments: true,
  };
  await assert.rejects(
    handleDeletion(request('POST', input, cookie), member, 'apply', mail),
    code('DELETION_BLOCKED'),
  );
  await api(teacherId, ['competitions', id, 'teams', squad.id, 'leader'], 'PUT', {
    memberId: null,
  });
  await handleDeletion(request('POST', input, cookie), member, 'apply', mail);
  const now = await databaseTime();
  await query('UPDATE account_deletions SET delete_at=? WHERE user_id=?', [now, member]);
  await assert.rejects(
    handleDeletion(request('POST', input, cookie), member, 'cancel', mail),
    code('DELETION_EXPIRED'),
  );
  assert.equal(await sweepAccountDeletions(mail), 1);
});

test('filesystem cleanup is retried after the account transaction commits', async () => {
  const storageName = randomUUID();
  const user = await student('FILE01');
  const workspace = newWorkspace('文件重试测试事项');
  const file = path.join(directory, 'uploads', storageName);
  workspace.documents.push({
    id: randomUUID(),
    name: 'fixture',
    path: storageName,
    mime: 'text/plain',
    mode: 'text',
    createdAt: new Date().toISOString(),
    pages: ['fixture'],
  });
  await withOwner(user, () => saveWorkspace(workspace));
  await mkdir(file);
  const now = await databaseTime();
  await query('INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)', [
    user,
    now - 72 * 3600000,
    now,
  ]);
  const send = async () => {};
  try {
    assert.equal(await sweepAccountDeletions(send), 1);
    assert.equal((await query('SELECT id FROM users WHERE id=?', [user])).length, 0);
    assert.equal(
      (
        await query('SELECT storage_name FROM account_cleanup_files WHERE storage_name=?', [
          storageName,
        ])
      ).length,
      1,
    );
  } finally {
    await rmdir(file);
  }
  await writeFile(file, seal('fixture'));
  assert.equal(await sweepAccountDeletions(send), 0);
  await assert.rejects(access(file));
  assert.equal(
    (
      await query('SELECT storage_name FROM account_cleanup_files WHERE storage_name=?', [
        storageName,
      ])
    ).length,
    0,
  );
});

test('teacher reminders and owner transfer are scoped to the same competition and school', async () => {
  const owner = await teacher();
  const collaborator = await teacher();
  const member = await student('REMIND01');
  const id = await competition(owner, '移交测试赛');
  const team = (await createTeams(owner, id, [{ studentNumbers: ['REMIND01'] }])).body.teams[0];
  const path = ['competitions', id, 'teams', team.id, 'remind-leader'];
  assert.equal((await api(collaborator, path, 'POST', {})).status, 404);
  const [denied, successful] = [
    await api(owner, ['competitions', id, 'transfer-owner'], 'POST', { userId: collaborator }),
    await api(owner, path, 'POST', {}),
  ];
  assert.equal(denied.status, 404);
  assert.equal(successful.body.notified, 1);
  assert.ok((await api(member, ['account', 'notifications'])).body.unreadCount >= 2);
  await query(
    'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
    [id, collaborator, owner, Date.now()],
  );
  assert.equal(
    (await api(owner, ['competitions', id, 'transfer-owner'], 'POST', { userId: collaborator }))
      .status,
    200,
  );
  assert.equal(
    (await query('SELECT owner_id FROM competitions WHERE id=?', [id]))[0].owner_id,
    collaborator,
  );
});

test('the mobile allowlist admits only the documented account and team methods', () => {
  assert.ok(mobileRouteAllowed(['account', 'identity'], 'PUT'));
  assert.ok(mobileRouteAllowed(['competitions', 'id', 'teams', 'team', 'leader'], 'PUT'));
  assert.ok(mobileRouteAllowed(['account', 'deletion', 'cancel'], 'POST'));
  assert.ok(mobileRouteAllowed(['teacher', 'roster'], 'GET'));
  assert.ok(!mobileRouteAllowed(['account', 'deletion', 'cancel'], 'GET'));
  assert.ok(!mobileRouteAllowed(['teacher', 'roster', 'extra'], 'GET'));
  assert.ok(!mobileRouteAllowed(['admin', 'archived-competitions'], 'GET'));
});

test('latest registration consumes a verified email challenge and persists identity atomically', async () => {
  const challengeId = randomUUID();
  const email = 'fixture-' + randomUUID() + '@example.invalid';
  const pin = '685291';
  await query(
    "INSERT INTO challenges (id,contact_hash,purpose,code_hash,expires) VALUES (?,?,'register',?,?)",
    [challengeId, contactHash(email), contactHash(challengeId + ':' + pin), Date.now() + 10000],
  );
  const response = await handleAuth(
    request('POST', {
      ...studentData('REG01'),
      contact: email,
      challengeId,
      code: pin,
      username: 'fixture_registered',
      password: credentials,
    }),
    'register',
  );
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const user = await currentUser(request('GET', undefined, cookie));
  assert.ok(user);
  assert.equal((await identityView(user.id)).complete, true);
  assert.equal((await query('SELECT id FROM challenges WHERE id=?', [challengeId])).length, 0);
});
