import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Workspace } from '../lib/types.ts';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-v2-p1-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;

const {
  withOwner,
  saveWorkspace,
  getWorkspace,
  query,
  closeStore,
  mutateWorkspace,
  deleteWorkspace,
  teamWorkspaceScope,
  canUseWorkspaceOwnerOperations,
} = await import('../lib/store.ts');
const {
  P1Error,
  createClass,
  createClassInvitation,
  joinClass,
  listMyStudentClasses,
  publishNotice,
  listClassNotices,
  getStudentNotice,
  claimNotice,
  confirmStudentNotice,
  teacherDashboard,
  teacherDashboardStudents,
  createPack,
  getPack,
  updatePack,
  exportPack,
  submitPack,
  packAnnotations,
  inviteWorkspaceMember,
  joinWorkspace,
  listAccessibleWorkspaces,
  listWorkspaceMembers,
  claimWorkspaceTask,
  updateMemberTask,
  removeWorkspaceMember,
  workspaceAccess,
  ownedWorkspaceDto,
  handleP1Request,
} = await import('../lib/p1.ts');
const { getMaterialsPayload, updateMaterialStatus } = await import('../lib/remind.ts');
const { contactHash, dataDir, seal, unseal } = await import('../lib/crypto.ts');
const { mobileWorkspacePage } = await import('../lib/mobile-view.ts');
const { handleCompetitionRequest } = await import('../lib/competition.ts');
const { migrateLegacyClasses, completeLegacyCompetitionCutover } =
  await import('../lib/competition-migration.ts');

function fixtureWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const documentId = randomUUID();
  const quote = '提交 PDF 报名表';
  return {
    id: randomUUID(),
    title: '测试通知',
    category: '校园事项',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    documents: [
      {
        id: documentId,
        name: 'notice.txt',
        mime: 'text/plain',
        path: 'teacher-private-file',
        pages: [`主办方通知：${quote}。`],
        createdAt: new Date().toISOString(),
        mode: 'text',
      },
    ],
    fields: [
      {
        id: randomUUID(),
        type: 'material',
        label: '报名表',
        value: quote,
        source: { documentId, name: 'notice.txt', page: 1, quote },
        confirmed: true,
      },
    ],
    tasks: [
      {
        id: randomUUID(),
        title: '准备报名表',
        date: '',
        status: 'todo',
        suggested: true,
        confirmed: false,
      },
    ],
    messages: [{ id: 'private-chat', role: 'user', text: 'private message sentinel' }],
    eligibility: {
      fingerprint: 'secret-profile',
      checkedAt: new Date().toISOString(),
      mode: 'rules',
      status: 'review',
      groups: [],
    },
    extractionMode: 'rules',
    ...overrides,
  };
}

async function certifyTeacher(userId: string) {
  await query("INSERT INTO teacher_applications (user_id,teacher_status) VALUES (?,'verified')", [
    userId,
  ]);
}

async function fixtureUser(userId: string) {
  await query(
    'INSERT INTO users (id,username,contact_hash,contact,password,created_at) VALUES (?,?,?,?,?,?)',
    [
      userId,
      'fixture_' + userId.replaceAll('-', ''),
      contactHash(userId),
      seal(''),
      'fixture',
      Date.now(),
    ],
  );
}

test('competition and team invitations derive roles from stored scopes and keep roster ownership scoped', async () => {
  const teacherId = randomUUID();
  await certifyTeacher(teacherId);
  const leaderId = randomUUID();
  const memberId = randomUUID();
  const otherId = randomUUID();
  for (const userId of [teacherId, leaderId, memberId, otherId]) await fixtureUser(userId);
  const request = (parts: string[], method: string, body?: unknown) =>
    handleCompetitionRequest(
      new Request(`http://local/api/${parts.join('/')}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }),
      }),
      parts,
    );
  const competitionResponse = await withOwner(teacherId, () =>
    request(['competitions'], 'POST', { name: '软件创新赛' }),
  );
  assert.equal(competitionResponse?.status, 201);
  const competition = (await competitionResponse!.json()).competition;
  const inviteResponse = await withOwner(teacherId, () =>
    request(['competitions', competition.id, 'invitations'], 'POST', {
      role: 'team',
    }),
  );
  assert.equal(inviteResponse?.status, 201);
  const competitionInvite = (await inviteResponse!.json()).invitation;
  const teamResponse = await withOwner(leaderId, () =>
    request(['teams'], 'POST', {
      name: '星火队',
      realName: '李队长',
      studentNumber: 'T-001',
    }),
  );
  assert.equal(teamResponse?.status, 201);
  const team = (await teamResponse!.json()).team;
  const joinResponse = await withOwner(leaderId, () =>
    request(['competitions', 'join'], 'POST', {
      code: competitionInvite.code,
      teamId: team.id,
    }),
  );
  assert.equal(joinResponse?.status, 201);
  const rostered = await withOwner(leaderId, () => request(['competitions', 'mine'], 'GET'));
  assert.equal((await rostered!.json()).competitions[0].teamId, team.id);
  const teamInviteResponse = await withOwner(leaderId, () =>
    request(['teams', team.id, 'invitations'], 'POST', {}),
  );
  const teamInvite = (await teamInviteResponse!.json()).invitation;
  const memberJoin = await withOwner(memberId, () =>
    request(['teams', 'join'], 'POST', {
      code: teamInvite.code,
      realName: '王队员',
      studentNumber: 'T-002',
    }),
  );
  assert.equal(memberJoin?.status, 201);
  const denied = await withOwner(otherId, () =>
    request(['teams', team.id, 'invitations'], 'POST', {}),
  );
  assert.equal(denied?.status, 404);
});

test('competition notices are claimed once per team and confirmations are member-scoped', async () => {
  const teacherId = randomUUID();
  const leaderId = randomUUID();
  const memberId = randomUUID();
  const otherTeacher = randomUUID();
  const lateMember = randomUUID();
  for (const userId of [teacherId, leaderId, memberId, otherTeacher, lateMember])
    await fixtureUser(userId);
  await certifyTeacher(teacherId);
  await certifyTeacher(otherTeacher);
  const sourceWorkspace = fixtureWorkspace();
  await withOwner(teacherId, () => saveWorkspace(sourceWorkspace));
  const call = (userId: string, parts: string[], method: string, body?: unknown) =>
    withOwner(userId, () =>
      handleCompetitionRequest(
        new Request(`http://local/api/${parts.join('/')}`, {
          method,
          ...(body === undefined
            ? {}
            : {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              }),
        }),
        parts,
        userId,
      ),
    );
  const compRes = await call(teacherId, ['competitions'], 'POST', {
    name: '机器人赛',
  });
  const competition = (await compRes!.json()).competition;
  const inviteRes = await call(teacherId, ['competitions', competition.id, 'invitations'], 'POST', {
    role: 'team',
  });
  const teamInvite = (await inviteRes!.json()).invitation;
  const teamRes = await call(leaderId, ['teams'], 'POST', {
    name: '蓝鲸队',
    realName: '队长甲',
    studentNumber: 'B-01',
  });
  const team = (await teamRes!.json()).team;
  await call(leaderId, ['competitions', 'join'], 'POST', {
    code: teamInvite.code,
    teamId: team.id,
  });
  const noticeRes = await call(teacherId, ['teacher', 'notices'], 'POST', {
    competitionId: competition.id,
    workspaceId: sourceWorkspace.id,
    requirePack: true,
    dueAt: null,
  });
  assert.equal(noticeRes?.status, 201);
  const notice = (await noticeRes!.json()).notice;
  const templateRes = await call(teacherId, ['teacher', 'templates'], 'POST', {
    competitionId: competition.id,
    workspaceId: sourceWorkspace.id,
    name: '报名范本',
  });
  assert.equal(templateRes?.status, 201);
  const template = (await templateRes!.json()).template;
  assert.equal(
    (
      await call(otherTeacher, ['teacher', 'templates', template.id], 'PATCH', {
        name: '越权',
      })
    )?.status,
    404,
  );
  assert.equal(
    (
      await call(teacherId, ['teacher', 'templates', template.id], 'PATCH', {
        name: '报名模板',
      })
    )?.status,
    200,
  );
  const membersInviteRes = await call(leaderId, ['teams', team.id, 'invitations'], 'POST', {});
  const memberInvite = (await membersInviteRes!.json()).invitation;
  const joined = await call(memberId, ['teams', 'join'], 'POST', {
    code: memberInvite.code,
    realName: '队员乙',
    studentNumber: 'B-02',
  });
  const rosterMember = (await joined!.json()).membership;
  const list = await call(memberId, ['competitions', competition.id, 'notices'], 'GET');
  assert.equal((await list!.json()).notices[0].teams[0].canClaim, false);
  const claimRes = await call(leaderId, ['notices', notice.id, 'claim'], 'POST', {
    teamId: team.id,
  });
  assert.equal(claimRes?.status, 201);
  const claim = await claimRes!.json();
  const repeated = await call(leaderId, ['notices', notice.id, 'claim'], 'POST', {
    teamId: team.id,
  });
  assert.equal(repeated?.status, 200);
  assert.equal((await repeated!.json()).workspaceId, claim.workspaceId);
  assert.equal((await workspaceAccess(claim.workspaceId, memberId)).role, 'member');
  const lateInvite = (
    await (await call(leaderId, ['teams', team.id, 'invitations'], 'POST', {}))!.json()
  ).invitation;
  assert.equal(
    (
      await call(lateMember, ['teams', 'join'], 'POST', {
        code: lateInvite.code,
        realName: '队员丙',
        studentNumber: 'B-03',
      })
    )?.status,
    201,
  );
  assert.equal((await workspaceAccess(claim.workspaceId, lateMember)).role, 'member');
  assert.equal(
    (
      await call(
        leaderId,
        ['teams', team.id, 'members', await teamMemberId(lateMember, team.id)],
        'DELETE',
      )
    )?.status,
    200,
  );
  await assert.rejects(
    workspaceAccess(claim.workspaceId, lateMember),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const memberConfirm = await call(memberId, ['notices', notice.id, 'confirm'], 'POST', {
    teamId: team.id,
  });
  assert.equal(memberConfirm?.status, 200);
  assert.equal((await memberConfirm!.json()).workspaceId, claim.workspaceId);
  const dashboard = await call(
    teacherId,
    ['teacher', 'competitions', competition.id, 'dashboard'],
    'GET',
  );
  assert.equal((await dashboard!.json()).summary.teamCount, 1);
  assert.equal(
    (await call(otherTeacher, ['teacher', 'competitions', competition.id, 'dashboard'], 'GET'))
      ?.status,
    404,
  );
  const drilldown = await call(
    teacherId,
    ['teacher', 'competitions', competition.id, 'teams'],
    'GET',
  );
  const teamDto = (await drilldown!.json()).teams[0];
  assert.equal(teamDto.members.length, 2);
  assert.equal(JSON.stringify(teamDto).includes('private-chat'), false);
  const review = await call(
    teacherId,
    ['teacher', 'competitions', competition.id, 'review-queue'],
    'GET',
  );
  assert.equal((await review!.json()).submissions.length, 0);
  const copied = await call(teacherId, ['teacher', 'notices', 'from-template'], 'POST', {
    competitionId: competition.id,
    templateId: template.id,
    title: '模板通知',
  });
  assert.equal(copied?.status, 201);
  assert.equal((await copied!.json()).notice.title, '模板通知');
  assert.equal(
    (await call(teacherId, ['teacher', 'templates', template.id], 'DELETE'))?.status,
    200,
  );
  const { createImport, readImports, removeImport } = await import('../lib/import-jobs.ts');
  assert.deepEqual(await readImports(leaderId, claim.workspaceId), []);
  const planQuery = new URLSearchParams({
    status: 'submitted',
    noticeId: notice.id,
    limit: '1',
  });
  const listSubmittedTeams = async () => {
    const route = ['teacher', 'competitions', competition.id, 'teams'];
    const result = await handleCompetitionRequest(
      new Request('http://localhost/api/' + route.join('/') + '?' + planQuery),
      route,
      teacherId,
    );
    assert.equal(result?.status, 200);
    return result!.json();
  };
  assert.deepEqual((await listSubmittedTeams()).teams, []);
  const pack = await withOwner(leaderId, () => createPack(claim.workspaceId, {}));
  await assert.rejects(
    getPack(claim.workspaceId, pack.id, teacherId),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal(
    (
      await call(leaderId, ['teams', team.id, 'transfer-leader'], 'POST', {
        memberId: rosterMember.id,
      })
    )?.status,
    200,
  );
  assert.equal((await workspaceAccess(claim.workspaceId, memberId)).role, 'leader');
  assert.equal((await workspaceAccess(claim.workspaceId, leaderId)).role, 'member');
  const isForbidden = (error: { status?: number }) => error.status === 404;
  await assert.rejects(readImports(leaderId, claim.workspaceId), isForbidden);
  await assert.rejects(createImport(leaderId, claim.workspaceId, new FormData()), isForbidden);
  await assert.rejects(removeImport(leaderId, claim.workspaceId, 'missing'), isForbidden);
  assert.equal(
    canUseWorkspaceOwnerOperations(await teamWorkspaceScope(claim.workspaceId, leaderId), leaderId),
    false,
  );
  assert.equal(
    canUseWorkspaceOwnerOperations(await teamWorkspaceScope(claim.workspaceId, memberId), memberId),
    false,
  );
  const confirmPlan = ['workspaces', claim.workspaceId, 'confirm-tasks'];
  const confirmRequest = () =>
    new Request('http://localhost/api/' + confirmPlan.join('/'), {
      method: 'POST',
    });
  await assert.rejects(
    handleP1Request(confirmRequest(), confirmPlan, leaderId),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const confirmed = await (await handleP1Request(confirmRequest(), confirmPlan, memberId))!.json();
  assert.equal(confirmed.sharedWithTeam, true);
  assert.equal(confirmed.teamId, team.id);
  assert.equal(confirmed.membershipRole, 'leader');
  assert.equal(Object.hasOwn(confirmed, 'messages'), false);
  await assert.rejects(
    exportPack(claim.workspaceId, pack.id, { confirmed: true }, leaderId),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const exported = await exportPack(claim.workspaceId, pack.id, { confirmed: true }, memberId);
  const submitted = await submitPack(
    claim.workspaceId,
    pack.id,
    { confirmed: true, version: exported.export.version },
    memberId,
  );
  planQuery.set('materialId', sourceWorkspace.fields[0].id);
  const matched = await listSubmittedTeams();
  assert.equal(matched.teams[0].teamId, team.id);
  assert.equal(matched.teams[0].latestSubmission.status, 'submitted');
  assert.equal(matched.nextCursor, null);
  planQuery.set('cursor', team.id);
  assert.deepEqual((await listSubmittedTeams()).teams, []);
  planQuery.delete('cursor');

  const teacherInvite = (
    await (await call(teacherId, ['competitions', competition.id, 'invitations'], 'POST', {
      role: 'teacher',
    }))!.json()
  ).invitation;
  assert.equal(
    (
      await call(otherTeacher, ['competitions', 'join'], 'POST', {
        code: teacherInvite.code,
      })
    )?.status,
    201,
  );
  assert.equal(
    (await getPack(claim.workspaceId, pack.id, otherTeacher)).version,
    submitted.pack.version,
  );
  const reviewList = await call(
    otherTeacher,
    ['teacher', 'competitions', competition.id, 'review-queue'],
    'GET',
  );
  assert.equal((await reviewList!.json()).submissions[0].packId, pack.id);
  await packAnnotations(
    claim.workspaceId,
    pack.id,
    { sectionId: null, body: '已核对材料' },
    'POST',
    otherTeacher,
  );
  assert.equal((await getPack(claim.workspaceId, pack.id, teacherId)).status, 'reviewed');
  assert.equal((await listSubmittedTeams()).teams[0].latestSubmission.status, 'reviewed');
  assert.equal(
    (await call(teacherId, ['competitions', competition.id, 'teachers', otherTeacher], 'DELETE'))
      ?.status,
    200,
  );
  await assert.rejects(
    getPack(claim.workspaceId, pack.id, otherTeacher),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal((await call(leaderId, ['teams', team.id, 'leave'], 'DELETE'))?.status, 200);
  await assert.rejects(
    workspaceAccess(claim.workspaceId, leaderId),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal(
    (await call(memberId, ['competitions', competition.id, 'teams', team.id], 'DELETE'))?.status,
    200,
  );
  await assert.rejects(readImports(leaderId, claim.workspaceId), isForbidden);
  assert.equal((await call(memberId, ['teams', team.id], 'DELETE'))?.status, 200);
  await assert.rejects(readImports(leaderId, claim.workspaceId), isForbidden);
  await assert.rejects(
    workspaceAccess(claim.workspaceId, memberId),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    getPack(claim.workspaceId, pack.id, teacherId),
    (error) => error instanceof P1Error && error.status === 404,
  );
});

async function teamMemberId(userId: string, teamId: string) {
  const [member] = await query('SELECT id FROM team_members WHERE user_id=? AND team_id=?', [
    userId,
    teamId,
  ]);
  return String(member.id);
}

test('classes, scoped invitations and notice dashboards use allowlisted per-student fields', async () => {
  const teacherId = randomUUID();
  const studentId = randomUUID();
  const otherTeacherId = randomUUID();
  const workspace = fixtureWorkspace();
  await withOwner(teacherId, () => saveWorkspace(workspace));

  const classInfo = await withOwner(teacherId, () => createClass({ name: '一班' }));
  const invitation = await withOwner(teacherId, () =>
    createClassInvitation(classInfo.id, { role: 'student', maxUses: 3 }),
  );
  const membership = await withOwner(studentId, () =>
    joinClass({
      code: invitation.code,
      realName: '张同学',
      studentNumber: 'S-1001',
    }),
  );
  assert.equal(membership.role, 'student');
  assert.equal((await withOwner(studentId, listMyStudentClasses))[0].studentNumber, 'S-1001');
  await assert.rejects(
    () => withOwner(otherTeacherId, () => createClassInvitation(classInfo.id, { role: 'teacher' })),
    (error) => error instanceof P1Error && error.status === 404,
  );

  const notice = await withOwner(teacherId, () =>
    publishNotice({
      classId: classInfo.id,
      workspaceId: workspace.id,
      dueAt: null,
      requirePack: true,
      createTemplate: true,
    }),
  );
  assert.equal(
    (await withOwner(studentId, () => listClassNotices(classInfo.id)))[0].claimed,
    false,
  );
  await withOwner(studentId, () => getStudentNotice(notice.id));
  const claimed = await withOwner(studentId, () => claimNotice(notice.id));
  assert.equal(claimed.created, true);
  assert.equal(claimed.workspace.membershipRole, 'owner');
  assert.equal((claimed.workspace as Workspace & { noticeId?: string }).noticeId, notice.id);
  const studentWorkspaceId = claimed.workspace.id;
  const claimedDetailResponse = await withOwner(studentId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${studentWorkspaceId}`),
      ['workspaces', studentWorkspaceId],
      studentId,
    ),
  );
  const claimedDetail = await claimedDetailResponse!.json();
  assert.equal(claimedDetail.membershipRole, 'owner');
  assert.equal(claimedDetail.noticeId, notice.id);
  assert.equal(claimed.workspace.documents[0].path, '');
  await withOwner(studentId, () =>
    mutateWorkspace(studentWorkspaceId, (current) => {
      current.messages = [{ id: 'private-chat', role: 'user', text: 'private message sentinel' }];
      current.eligibility = {
        fingerprint: 'secret-profile',
        checkedAt: new Date().toISOString(),
        mode: 'rules',
        status: 'review',
        groups: [],
      };
    }),
  );
  const dashboard = await withOwner(teacherId, () => teacherDashboard(notice.id));
  assert.equal(dashboard.metrics.studentCount, 1);
  assert.equal(dashboard.metrics.readCount, 1);
  assert.equal(dashboard.metrics.confirmedCount, 0);
  const drilldown = await withOwner(teacherId, () =>
    teacherDashboardStudents(notice.id, new URLSearchParams()),
  );
  assert.equal(drilldown.students[0].realName, '张同学');
  assert.equal(drilldown.students[0].studentNumber, 'S-1001');
  assert.equal(drilldown.students[0].readAt !== null, true);
  assert.equal(drilldown.students[0].confirmedAt, null);
  const dto = JSON.stringify(drilldown);
  assert.equal(dto.includes('private message sentinel'), false);
  assert.equal(dto.includes('secret-profile'), false);
  assert.equal(dto.includes('teacher-private-file'), false);
  assert.equal(dto.includes('downloadUrl'), false);

  await withOwner(studentId, () => confirmStudentNotice(notice.id));
  assert.equal(
    (await withOwner(teacherId, () => teacherDashboard(notice.id))).metrics.confirmedCount,
    1,
  );
  await assert.rejects(
    () => withOwner(otherTeacherId, () => teacherDashboard(notice.id)),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await withOwner(studentId, () =>
    query('DELETE FROM user_workspaces WHERE id=? AND owner_id=?', [studentWorkspaceId, studentId]),
  );
  const staleDrilldown = await withOwner(teacherId, () =>
    teacherDashboardStudents(notice.id, new URLSearchParams()),
  );
  assert.deepEqual(staleDrilldown.students[0].materials, []);
  assert.doesNotThrow(() => JSON.stringify(staleDrilldown));
  await assert.doesNotReject(() => withOwner(teacherId, () => teacherDashboard(notice.id)));
  const [savedRoster] = await query(
    'SELECT real_name,student_number FROM class_members WHERE class_id=? AND role=?',
    [classInfo.id, 'student'],
  );
  assert.equal(unseal(String(savedRoster.real_name)).toString(), '张同学');
  assert.equal(unseal(String(savedRoster.student_number)).toString(), 'S-1001');
});

test('team membership scopes workspaces and task assignment; removal revokes access', async () => {
  const ownerId = randomUUID();
  const memberId = randomUUID();
  const secondMemberId = randomUUID();
  const routeJoinId = randomUUID();
  const workspace = fixtureWorkspace();
  await mkdir(path.join(dataDir, 'uploads'), { recursive: true });
  await writeFile(
    path.join(dataDir, 'uploads', workspace.documents[0].path),
    seal(Buffer.from('source bytes')),
  );
  await withOwner(ownerId, () => saveWorkspace(workspace));
  const invite = await withOwner(ownerId, () => inviteWorkspaceMember(workspace.id, {}));
  const joined = await withOwner(memberId, () =>
    joinWorkspace(workspace.id, {
      inviteCode: invite.code,
      displayName: '队员甲',
    }),
  );
  assert.equal(joined.role, 'member');
  const otherInvite = await withOwner(ownerId, () => inviteWorkspaceMember(workspace.id, {}));
  await withOwner(secondMemberId, () =>
    joinWorkspace(workspace.id, {
      inviteCode: otherInvite.code,
      displayName: '队员乙',
    }),
  );
  const routeInvite = await withOwner(ownerId, () => inviteWorkspaceMember(workspace.id, {}));
  const response = await withOwner(routeJoinId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}/members`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          inviteCode: routeInvite.code,
          displayName: '路由队员',
        }),
      }),
      ['workspaces', workspace.id, 'members'],
      routeJoinId,
    ),
  );
  assert.equal(response?.status, 201);
  assert.ok(
    (await withOwner(memberId, listAccessibleWorkspaces)).some(
      (item) => item.id === workspace.id && item.membershipRole === 'member',
    ),
  );
  const memberList = await withOwner(memberId, listAccessibleWorkspaces);
  const serializedMemberList = JSON.stringify(memberList.find((item) => item.id === workspace.id));
  assert.equal(serializedMemberList.includes('private message sentinel'), false);
  assert.equal(serializedMemberList.includes('secret-profile'), false);
  const workspaceResponse = await withOwner(memberId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}`),
      ['workspaces', workspace.id],
      memberId,
    ),
  );
  assert.ok(workspaceResponse);
  const memberWorkspace = await workspaceResponse!.json();
  assert.equal(memberWorkspace.membershipRole, 'member');
  assert.equal(Object.hasOwn(memberWorkspace, 'messages'), false);
  assert.equal(Object.hasOwn(memberWorkspace, 'eligibility'), false);
  assert.equal(memberWorkspace.documents[0].path, '');
  assert.equal(memberWorkspace.tasks[0].assigneeMemberId, null);
  const sourceResponse = await withOwner(memberId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}/files/${workspace.documents[0].id}`),
      ['workspaces', workspace.id, 'files', workspace.documents[0].id],
      memberId,
    ),
  );
  assert.equal(sourceResponse?.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(Buffer.from(await sourceResponse!.arrayBuffer()).toString(), 'source bytes');
  const mobilePage = await withOwner(memberId, () =>
    mobileWorkspacePage(workspace.id, workspace.documents[0].id, 1, memberId),
  );
  assert.equal(mobilePage.text, workspace.documents[0].pages[0]);
  assert.equal(Object.hasOwn(mobilePage.document, 'path'), false);
  assert.equal(JSON.stringify(mobilePage).includes('teacher-private-file'), false);
  const outsiderId = randomUUID();
  await assert.rejects(
    () =>
      withOwner(outsiderId, () =>
        mobileWorkspacePage(workspace.id, workspace.documents[0].id, 1, outsiderId),
      ),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal((await withOwner(memberId, () => listWorkspaceMembers(workspace.id))).length, 4);
  const materialsResponse = await withOwner(memberId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}/materials`),
      ['workspaces', workspace.id, 'materials'],
      memberId,
    ),
  );
  assert.equal(materialsResponse?.status, 200);
  const materialList = await materialsResponse!.json();
  assert.equal(materialList.items.length, 1);
  const materialId = materialList.items[0].id;
  const materialForm = new FormData();
  materialForm.set(
    'file',
    new File(['%PDF-1.4\nmember upload'], 'member.pdf', {
      type: 'application/pdf',
    }),
  );
  const uploadResponse = await withOwner(memberId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}/materials/${materialId}/files`, {
        method: 'POST',
        body: materialForm,
      }),
      ['workspaces', workspace.id, 'materials', materialId, 'files'],
      memberId,
    ),
  );
  assert.equal(uploadResponse?.status, 201);
  const uploadDto = await uploadResponse!.json();
  assert.equal(JSON.stringify(uploadDto).includes('storageName'), false);
  const statusResponse = await withOwner(memberId, () =>
    handleP1Request(
      new Request(`http://local/api/workspaces/${workspace.id}/materials/${materialId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'preparing' }),
      }),
      ['workspaces', workspace.id, 'materials', materialId],
      memberId,
    ),
  );
  assert.equal(statusResponse?.status, 200);
  assert.equal((await statusResponse!.json()).item.status, 'preparing');
  await assert.rejects(
    () =>
      withOwner(randomUUID(), () =>
        handleP1Request(
          new Request(`http://local/api/workspaces/${workspace.id}/materials`),
          ['workspaces', workspace.id, 'materials'],
          randomUUID(),
        ),
      ),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    () =>
      withOwner(memberId, () =>
        handleP1Request(
          new Request(`http://local/api/workspaces/${workspace.id}/materials`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          }),
          ['workspaces', workspace.id, 'materials'],
          memberId,
        ),
      ),
    (error) => error instanceof P1Error && error.status === 404,
  );

  const ownerMember = (await withOwner(ownerId, () => listWorkspaceMembers(workspace.id))).find(
    (member) => member.role === 'owner',
  )!;
  const ownMember = (await withOwner(memberId, () => listWorkspaceMembers(workspace.id))).find(
    (member) => member.userId === memberId,
  )!;
  const otherMember = (await withOwner(ownerId, () => listWorkspaceMembers(workspace.id))).find(
    (member) => member.userId === secondMemberId,
  )!;
  const taskId = workspace.tasks[0].id;
  const claimed = await withOwner(memberId, () => claimWorkspaceTask(workspace.id, taskId));
  assert.equal(claimed.tasks[0].assigneeMemberId, ownMember.memberId);
  await withOwner(memberId, () => updateMemberTask(workspace.id, taskId, { status: 'done' }));
  await assert.rejects(
    () =>
      withOwner(secondMemberId, () => updateMemberTask(workspace.id, taskId, { status: 'doing' })),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    () =>
      withOwner(ownerId, () =>
        updateMemberTask(workspace.id, taskId, {
          assigneeMemberId: randomUUID(),
        }),
      ),
    (error) => error instanceof P1Error && error.status === 400,
  );
  await withOwner(ownerId, () =>
    updateMemberTask(workspace.id, taskId, {
      assigneeMemberId: otherMember.memberId,
    }),
  );
  await withOwner(ownerId, () => removeWorkspaceMember(workspace.id, otherMember.memberId));
  assert.equal(
    (await withOwner(ownerId, () => getWorkspace(workspace.id))).tasks[0].assigneeMemberId,
    null,
  );
  await assert.rejects(
    () => withOwner(secondMemberId, () => workspaceAccess(workspace.id)),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await withOwner(memberId, () => removeWorkspaceMember(workspace.id, ownMember.memberId));
  await assert.rejects(
    () => withOwner(memberId, () => workspaceAccess(workspace.id)),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    () => withOwner(ownerId, () => removeWorkspaceMember(workspace.id, ownerMember.memberId)),
    (error) => error instanceof P1Error && error.status === 404,
  );
});

test('packs keep immutable revisions, require explicit export and submission, and bind teacher comments to submitted version', async () => {
  const teacherId = randomUUID();
  await certifyTeacher(teacherId);
  const studentId = randomUUID();
  const workspace = fixtureWorkspace();
  await withOwner(teacherId, () => saveWorkspace(workspace));
  const classInfo = await withOwner(teacherId, () => createClass({ name: '二班' }));
  const invite = await withOwner(teacherId, () =>
    createClassInvitation(classInfo.id, { role: 'student' }),
  );
  await withOwner(studentId, () =>
    joinClass({
      code: invite.code,
      realName: '李同学',
      studentNumber: 'S-2001',
    }),
  );
  const notice = await withOwner(teacherId, () =>
    publishNotice({
      classId: classInfo.id,
      workspaceId: workspace.id,
      dueAt: null,
      requirePack: true,
      createTemplate: false,
    }),
  );
  const claimed = await withOwner(studentId, () => claimNotice(notice.id));
  const studentWorkspaceId = claimed.workspace.id;
  const materials = await withOwner(studentId, () => getMaterialsPayload(claimed.workspace));
  assert.equal(materials.items.length, 1);
  const pack = await withOwner(studentId, () => createPack(studentWorkspaceId, {}));
  assert.equal(pack.version, 1);
  assert.equal(pack.sections[0].sourceRefs[0].quote, '提交 PDF 报名表');
  await assert.rejects(
    () =>
      withOwner(studentId, () =>
        packAnnotations(
          studentWorkspaceId,
          pack.id,
          { sectionId: randomUUID(), body: '跨章节评论' },
          'POST',
        ),
      ),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    () => withOwner(teacherId, () => getPack(studentWorkspaceId, pack.id)),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const exportResult = await withOwner(studentId, () =>
    exportPack(studentWorkspaceId, pack.id, { confirmed: true }),
  );
  assert.equal(exportResult.export.version, 2);
  const downloaded = await withOwner(studentId, () =>
    import('../lib/p1.ts').then(({ downloadPack }) => downloadPack(studentWorkspaceId, pack.id, 2)),
  );
  assert.equal(downloaded.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(Buffer.from(await downloaded.arrayBuffer()).readUInt32LE(0), 0x04034b50);
  const submitted = await withOwner(studentId, () =>
    submitPack(studentWorkspaceId, pack.id, { version: 2, confirmed: true }),
  );
  assert.equal(submitted.pack.version, 3);
  assert.equal(
    (await withOwner(teacherId, () => getPack(studentWorkspaceId, pack.id))).status,
    'submitted',
  );
  const comment = await withOwner(teacherId, () =>
    packAnnotations(
      studentWorkspaceId,
      pack.id,
      { sectionId: pack.sections[0].id, body: '请补充本人签名' },
      'POST',
    ),
  );
  assert.equal(comment.version, 3);
  assert.equal(
    (await withOwner(teacherId, () => getPack(studentWorkspaceId, pack.id))).status,
    'reviewed',
  );
  const studentComments = await withOwner(studentId, () =>
    packAnnotations(studentWorkspaceId, pack.id, undefined, 'GET'),
  );
  const comments = studentComments.annotations;
  assert.ok(comments);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].body, '请补充本人签名');
  await withOwner(studentId, () =>
    updateMaterialStatus(claimed.workspace, materials.items[0].id, 'uploaded'),
  );
  const roster = await withOwner(teacherId, () =>
    teacherDashboardStudents(notice.id, new URLSearchParams()),
  );
  assert.equal(roster.students[0].packSubmissions[0].workspaceId, studentWorkspaceId);
  const revised = await withOwner(studentId, () =>
    updatePack(studentWorkspaceId, pack.id, { title: '第二版草稿' }),
  );
  assert.equal(revised.status, 'draft');
  const previousSubmission = await withOwner(teacherId, () => getPack(studentWorkspaceId, pack.id));
  assert.equal(previousSubmission.status, 'reviewed');
  assert.equal(previousSubmission.title, pack.title);
  const retainedComments = await withOwner(teacherId, () =>
    packAnnotations(studentWorkspaceId, pack.id, undefined, 'GET'),
  );
  assert.ok(retainedComments.annotations);
  assert.equal(retainedComments.annotations[0].version, 3);
  await assert.rejects(
    () =>
      withOwner(teacherId, () =>
        packAnnotations(
          studentWorkspaceId,
          pack.id,
          { sectionId: pack.sections[0].id, body: '旧版不能再批' },
          'POST',
        ),
      ),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    () => withOwner(teacherId, () => exportPack(studentWorkspaceId, pack.id, { confirmed: true })),
    (error) => error instanceof P1Error && error.status === 404,
  );
});

test('legacy cutover maps each student separately and preserves the workspace and submitted pack', async () => {
  const teacher = randomUUID();
  await certifyTeacher(teacher);
  const student = randomUUID();
  const source = fixtureWorkspace();
  await withOwner(teacher, () => saveWorkspace(source));
  const legacy = await createClass({ name: '历史赛事' }, teacher);
  const invite = await createClassInvitation(legacy.id, { role: 'student', maxUses: 2 }, teacher);
  await joinClass({ code: invite.code, realName: '学生甲', studentNumber: 'M-01' }, student);
  await joinClass({ code: invite.code, realName: '学生乙', studentNumber: 'M-02' }, randomUUID());
  const notice = await withOwner(teacher, () =>
    publishNotice({
      classId: legacy.id,
      workspaceId: source.id,
      dueAt: null,
      requirePack: true,
      createTemplate: true,
    }),
  );
  const claimed = await claimNotice(notice.id, student);
  const workspaceId = claimed.workspace.id;
  const pack = await createPack(workspaceId, {}, student);
  const exported = await exportPack(workspaceId, pack.id, { confirmed: true }, student);
  const submitted = await submitPack(
    workspaceId,
    pack.id,
    { version: exported.export.version, confirmed: true },
    student,
  );
  await packAnnotations(
    workspaceId,
    pack.id,
    { sectionId: null, body: '历史评语' },
    'POST',
    teacher,
  );
  const first = await migrateLegacyClasses();
  assert.ok(first.migratedClasses > 0 && first.migratedClaims > 0);
  assert.deepEqual(await migrateLegacyClasses(), {
    migratedClasses: 0,
    migratedTeams: 0,
    migratedNotices: 0,
    migratedClaims: 0,
  });
  const mapped = await query(
    'SELECT competition_id,team_id FROM legacy_class_migrations WHERE class_id=?',
    [legacy.id],
  );
  assert.equal(mapped.length, 2);
  assert.notEqual(mapped[0].team_id, mapped[1].team_id);
  assert.notEqual(mapped[0].competition_id, legacy.id);
  assert.equal((await workspaceAccess(workspaceId, student)).workspace.id, workspaceId);
  const historical = await getPack(workspaceId, pack.id, teacher);
  assert.equal(historical.version, submitted.pack.version);
  const annotations = await packAnnotations(workspaceId, pack.id, undefined, 'GET', teacher);
  assert.equal(annotations.annotations?.[0].body, '历史评语');
  await completeLegacyCompetitionCutover();
  await assert.rejects(
    handleP1Request(
      new Request('http://local/api/teacher/classes', {
        method: 'POST',
        body: '{}',
      }),
      ['teacher', 'classes'],
      teacher,
    ),
    (error) => error instanceof P1Error && error.status === 404,
  );
});

test('captain workspaces backfill once, share synchronized dates, and revoke only departing members', async () => {
  const captain = randomUUID();
  const member = randomUUID();
  const otherMember = randomUUID();
  for (const userId of [captain, member, otherMember]) await fixtureUser(userId);
  const source = fixtureWorkspace();
  const rawFile = Buffer.from('%PDF-1.4\nseparately stored original test bytes');
  source.documents[0] = {
    ...source.documents[0],
    name: 'notice.pdf',
    mime: 'application/pdf',
    path: randomUUID(),
  };
  await mkdir(path.join(dataDir, 'uploads'), { recursive: true });
  await writeFile(path.join(dataDir, 'uploads', source.documents[0].path), seal(rawFile));
  const start = '2026-12-16T09:00:00+08:00';
  source.fields[0] = {
    ...source.fields[0],
    type: 'date',
    date: start,
    confirmed: false,
  };
  source.tasks[0] = {
    ...source.tasks[0],
    fieldId: source.fields[0].id,
    date: start,
  };
  await withOwner(captain, () => saveWorkspace(source, null));
  const call = (actor: string, parts: string[], method: string, body?: object) =>
    withOwner(actor, () =>
      handleCompetitionRequest(
        new Request('http://localhost/api/' + parts.join('/'), {
          method,
          body: body && JSON.stringify(body),
        }),
        parts,
        actor,
      ),
    );
  const makeTeam = async (name: string, studentNumber: string) =>
    (
      await (await call(captain, ['teams'], 'POST', {
        name,
        realName: '队长',
        studentNumber,
      }))!.json()
    ).team;
  const join = async (actor: string, teamId: string, studentNumber: string) => {
    const { invitation } = await (await call(
      captain,
      ['teams', teamId, 'invitations'],
      'POST',
      {},
    ))!.json();
    const { membership } = await (await call(actor, ['teams', 'join'], 'POST', {
      code: invitation.code,
      realName: '队员',
      studentNumber,
    }))!.json();
    return membership;
  };
  const first = await makeTeam('历史事项所在队伍', 'H001');
  const membership = await join(member, first.id, 'H002');
  const second = await makeTeam('另一支队伍', 'H003');
  await join(otherMember, second.id, 'H004');
  const explicit = fixtureWorkspace();
  await withOwner(captain, () => saveWorkspace(explicit, second.id));
  const shared = (await listAccessibleWorkspaces(member)).find((item) => item.id === source.id);
  assert.equal(shared?.teamId, first.id);
  assert.equal(shared?.sharedWithTeam, true);
  assert.equal(shared?.membershipRole, 'member');
  assert.equal(Object.hasOwn(shared!, 'messages'), false);
  assert.equal(shared?.documents[0].path, '');
  assert.equal(shared?.documents[0].hasOriginalFile, true);
  const ownerView = await ownedWorkspaceDto(
    await withOwner(captain, () => getWorkspace(source.id)),
    captain,
  );
  assert.equal(ownerView.membershipRole, 'leader');
  assert.equal(ownerView.teamId, first.id);
  assert.equal(ownerView.teamName, first.name);
  assert.equal(ownerView.sharedWithTeam, true);
  assert.equal(ownerView.canUsePrivateWorkspace, true);
  assert.equal(ownerView.documents[0].path, '');
  assert.equal(ownerView.documents[0].hasOriginalFile, true);
  assert.notEqual((await withOwner(captain, () => getWorkspace(source.id))).documents[0].path, '');
  const materialsPath = ['workspaces', source.id, 'materials'];
  const materialsRequest = () =>
    new Request('http://localhost/api/' + materialsPath.join('/'), {
      method: 'POST',
      body: '{}',
    });
  await assert.rejects(
    handleP1Request(materialsRequest(), materialsPath, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const materialField = fixtureWorkspace().fields[0];
  await withOwner(captain, () =>
    mutateWorkspace(source.id, (workspace) => {
      workspace.fields.push(materialField);
    }),
  );
  const createdMaterials = await handleP1Request(materialsRequest(), materialsPath, captain);
  assert.equal(createdMaterials?.status, 201);
  const { items } = await createdMaterials!.json();
  const materialPath = [...materialsPath, items[0].id];
  const dueAt = '2026-12-27T10:08:00.000Z';
  const existingMaterial = await handleP1Request(
    new Request('http://localhost/api/' + materialPath.join('/'), {
      method: 'PATCH',
      body: JSON.stringify({ dueAt }),
    }),
    materialPath,
    member,
  );
  assert.equal((await existingMaterial!.json()).item.dueAt, dueAt);

  const filePath = ['workspaces', source.id, 'files', source.documents[0].id];
  const fileRequest = () => new Request('http://localhost/api/' + filePath.join('/'));
  const fileResponse = await handleP1Request(fileRequest(), filePath, member);
  assert.equal(fileResponse?.headers.get('Content-Type'), 'application/pdf');
  assert.equal(fileResponse?.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(fileResponse?.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await fileResponse!.arrayBuffer()), rawFile);
  await assert.rejects(
    workspaceAccess(source.id, otherMember),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    workspaceAccess(explicit.id, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal((await workspaceAccess(explicit.id, otherMember)).role, 'member');
  assert.equal(
    (await query('SELECT team_id FROM team_workspaces WHERE workspace_id=?', [source.id])).length,
    1,
  );
  assert.equal((await listWorkspaceMembers(source.id, member)).length, 2);
  await assert.rejects(
    inviteWorkspaceMember(source.id, {}, captain),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const taskId = source.tasks[0].id;
  const claimPath = ['workspaces', source.id, 'tasks', taskId, 'claim'];
  const claimResponse = await handleP1Request(
    new Request('http://localhost/api/' + claimPath.join('/'), {
      method: 'POST',
      body: '{}',
    }),
    claimPath,
    member,
  );
  assert.equal(Object.hasOwn(await claimResponse!.json(), 'messages'), false);
  const changed = '2026-12-20T09:30:00+08:00';
  await updateMemberTask(
    source.id,
    taskId,
    { date: changed, confirmed: true, status: 'doing' },
    captain,
  );
  const { workspace } = await workspaceAccess(source.id, member);
  assert.equal(workspace.fields[0].date, changed);
  assert.equal(workspace.fields[0].confirmed, true);
  const calPath = ['workspaces', source.id, 'calendar'];
  const calendarRequest = () =>
    new Request('http://localhost/api/' + calPath.join('/') + '?task=' + taskId);
  const calResponse = await handleP1Request(calendarRequest(), calPath, member);
  assert.equal(calResponse?.headers.get('Content-Type'), 'text/calendar; charset=utf-8');
  assert.match(await calResponse!.text(), /DTSTART:20261220T013000Z/);
  await withOwner(captain, () =>
    mutateWorkspace(source.id, (stored) => {
      stored.tasks[0].confirmed = false;
      stored.tasks[0].date = start;
    }),
  );
  await updateMemberTask(source.id, taskId, { status: 'done' }, captain);
  const afterStatus = (await workspaceAccess(source.id, member)).workspace;
  assert.equal(afterStatus.fields[0].confirmed, true);
  assert.equal(afterStatus.fields[0].date, changed);

  const { updateTimelineFromField } = await import('../lib/task-timeline.ts');
  await withOwner(captain, () =>
    mutateWorkspace(source.id, (stored) => {
      stored.fields[0].date = start;
      stored.fields[0].confirmed = false;
      updateTimelineFromField(stored, stored.fields[0]);
    }),
  );
  assert.deepEqual(
    (await workspaceAccess(source.id, member)).workspace.tasks.map(({ date, confirmed }) => ({
      date,
      confirmed,
    })),
    [{ date: start, confirmed: false }],
  );
  assert.equal(
    (await call(captain, ['teams', first.id, 'members', membership.id], 'DELETE'))?.status,
    200,
  );
  await assert.rejects(
    workspaceAccess(source.id, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    handleP1Request(fileRequest(), filePath, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    handleP1Request(calendarRequest(), calPath, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal((await workspaceAccess(source.id, captain)).role, 'leader');
  assert.equal((await workspaceAccess(explicit.id, otherMember)).role, 'member');
  assert.ok((await claimWorkspaceTask(source.id, taskId, captain)).tasks[0].assigneeMemberId);
  const membershipBeforeDissolution = await join(member, first.id, 'H005');
  assert.equal((await workspaceAccess(source.id, member)).role, 'member');
  assert.ok(membershipBeforeDissolution.id);
  assert.equal((await call(captain, ['teams', first.id], 'DELETE'))?.status, 200);
  const personal = await workspaceAccess(source.id, captain);
  assert.equal(personal.role, 'owner');
  assert.equal(personal.workspace.teamId, undefined);
  assert.equal(
    (await listAccessibleWorkspaces(captain)).find((item) => item.id === source.id)?.membershipRole,
    'owner',
  );
  await assert.rejects(
    workspaceAccess(source.id, member),
    (error) => error instanceof P1Error && error.status === 404,
  );
  await assert.rejects(
    workspaceAccess(source.id, otherMember),
    (error) => error instanceof P1Error && error.status === 404,
  );
  assert.equal((await workspaceAccess(explicit.id, otherMember)).role, 'member');
  await withOwner(captain, () => deleteWorkspace(source.id));
  await assert.rejects(
    workspaceAccess(source.id, captain),
    (error) => error instanceof P1Error && error.status === 404,
  );
});

test('team advisors are verified, idempotent and separate from workspace permissions; admin data is scoped', async () => {
  const { writeSiteSetting } = await import('../lib/site-settings.ts');
  const { handleAdminApi } = await import('../lib/admin-api.ts');
  const { createUserSession, hashPassword } = await import('../lib/auth.ts');
  const password = 'isolated-test-pass';
  const account = async (username: string) => {
    const id = randomUUID();
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,password,created_at) VALUES (?,?,?,?,?,?)',
      [
        id,
        username,
        id.replaceAll('-', ''),
        seal(username + '@example.test'),
        username === 'redo_admin' ? await hashPassword(password) : 'unused',
        Date.now(),
      ],
    );
    return id;
  };
  const admin = await account('redo_admin');
  const captain = await account('redo_captain');
  const advisor = await account('redo_advisor');
  const student = await account('redo_student');
  await writeSiteSetting('installation', {
    ownerId: admin,
    completedAt: Date.now(),
  });
  const login = await handleAdminApi(
    new Request('http://localhost/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ identifier: 'redo_admin', password }),
    }),
    ['admin', 'login'],
  );
  assert.equal(login.status, 200);
  const adminCookie = login.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  const studentCookie = (await createUserSession(student, new Request('http://localhost/'))).split(
    ';',
    1,
  )[0];
  const call = (actor: string, parts: string[], method = 'GET', body?: object, search = '') =>
    withOwner(actor, () => {
      const cookie = actor === admin ? adminCookie : actor === student ? studentCookie : '';
      const request = new Request('http://localhost/api/' + parts.join('/') + search, {
        method,
        body: body && JSON.stringify(body),
        headers: { cookie },
      });
      return parts[0] === 'admin'
        ? handleAdminApi(request, parts)
        : handleCompetitionRequest(request, parts, actor);
    });
  const { team } = await (await call(captain, ['teams'], 'POST', {
    name: '指导教师测试队',
    realName: '队长',
    studentNumber: 'R01',
  }))!.json();
  const teamPath = ['teams', team.id, 'teachers'];
  const grantPath = ['admin', 'teachers', advisor, 'grant'];
  assert.equal((await call(student, ['admin', 'overview']))?.status, 401);
  const { teacherStatusFor } = await import('../lib/teacher-auth.ts');
  const teacherUpdate = (actor: string, target: string, action: 'grant' | 'revoke') =>
    call(actor, ['admin', 'teachers', target, action], 'POST', {});
  for (const [actor, target, operation, status, message] of [
    [admin, student, 'grant', 409, /未提交教师认证/],
    [admin, student, 'revoke', 409, /不是教师/],
    [admin, admin, 'revoke', 409, /站点管理员/],
    [student, advisor, 'grant', 401, /先登录管理员/],
  ] as const) {
    const response = await teacherUpdate(actor, target, operation);
    assert.equal(response?.status, status);
    assert.match((await response!.json()).error, message);
  }
  assert.equal((await teacherStatusFor(student)).teacherStatus, 'none');
  assert.deepEqual(
    await query('SELECT user_id FROM teacher_applications WHERE user_id=?', [student]),
    [],
  );
  assert.deepEqual(
    await query('SELECT id FROM audit_events WHERE scope_type=? AND scope_id=?', [
      'teacher_application',
      student,
    ]),
    [],
  );

  for (const status of ['rejected', 'expired']) {
    const applicant = await account('redo_' + status);
    const profile = seal(JSON.stringify({ realName: '已有教师申请' }));
    await query(
      'INSERT INTO teacher_applications (user_id,teacher_status,profile,review_deadline) VALUES (?,?,?,?)',
      [applicant, status, profile, Date.now() - 1000],
    );
    const response = await teacherUpdate(admin, applicant, 'grant');
    assert.equal(response?.status, 200);
    assert.equal((await response!.json()).teacherStatus, 'verified');
    const [updated] = await query(
      'SELECT teacher_status,profile,review_deadline FROM teacher_applications WHERE user_id=?',
      [applicant],
    );
    assert.equal(updated.teacher_status, 'verified');
    assert.equal(updated.profile, profile);
    assert.equal(updated.review_deadline, null);
  }
  for (const [actor, teacherUuid, status] of [
    [student, advisor, 404],
    [captain, advisor, 400],
    [captain, randomUUID(), 404],
  ] as const)
    assert.equal((await call(actor, teamPath, 'POST', { teacherUuid }))?.status, status);
  await query(
    "INSERT INTO teacher_applications (user_id,teacher_status,profile,review_deadline) VALUES (?,'pending',?,?)",
    [
      advisor,
      seal(JSON.stringify({ realName: '专用指导姓名', employeeNo: 'R-EMP-2026' })),
      Date.now() + 600_000,
    ],
  );
  const granted = await (await call(admin, grantPath, 'POST', {}))!.json();
  assert.equal(
    (await query('SELECT review_deadline FROM teacher_applications WHERE user_id=?', [advisor]))[0]
      .review_deadline,
    null,
  );
  assert.ok(
    (
      await (await call(admin, ['admin', 'users'], 'GET', undefined, '?q=R-EMP-2026'))!.json()
    ).users.some(({ id }: { id: string }) => id === advisor),
  );
  assert.equal(granted.teacherStatus, 'verified');
  assert.deepEqual(await (await teacherUpdate(admin, advisor, 'grant'))!.json(), granted);
  for (const teacherUuid of [advisor, advisor, admin])
    assert.equal((await call(captain, teamPath, 'POST', { teacherUuid }))?.status, 201);
  const details = await (await call(captain, ['teams', team.id]))!.json();
  assert.equal(details.team.teachers.length, 2);
  const { advisedTeams } = await (await call(advisor, ['teacher', 'context']))!.json();
  assert.ok(advisedTeams.some((item: { id: string }) => item.id === team.id));
  const workspace = fixtureWorkspace();
  await withOwner(captain, () => saveWorkspace(workspace));
  await assert.rejects(
    workspaceAccess(workspace.id, advisor),
    (error) => error instanceof P1Error && error.status === 404,
  );
  const membersPath = ['workspaces', workspace.id, 'members'];
  const teamMembers = await handleP1Request(
    new Request('http://localhost/api/' + membersPath.join('/')),
    membersPath,
    captain,
  );
  const teamMembersDto = await teamMembers!.json();
  assert.equal(teamMembersDto.teamId, team.id);
  assert.equal(teamMembersDto.teamName, team.name);
  assert.ok(teamMembersDto.teachers.some(({ userId }: { userId: string }) => userId === advisor));
  const overview = await (await call(admin, ['admin', 'overview']))!.json();
  assert.ok(overview.stats.users >= 4);
  assert.ok(overview.stats.teachersVerified >= 1);
  const first = await (await call(
    admin,
    ['admin', 'users'],
    'GET',
    undefined,
    '?q=redo_&limit=1',
  ))!.json();
  const second = await (await call(
    admin,
    ['admin', 'users'],
    'GET',
    undefined,
    '?q=redo_&limit=1&cursor=' + first.nextCursor,
  ))!.json();
  assert.notEqual(first.users[0].id, second.users[0].id);
  const roster = await (await call(
    admin,
    ['admin', 'teams'],
    'GET',
    undefined,
    '?q=指导教师测试队',
  ))!.json();
  assert.equal(roster.teams[0].leader.userId, captain);
  assert.equal(roster.teams[0].teachers.length, 2);
  for (const search of ['redo_captain', 'redo_advisor', '专用指导姓名', '队长']) {
    const matching = await (await call(
      admin,
      ['admin', 'teams'],
      'GET',
      undefined,
      '?q=' + encodeURIComponent(search),
    ))!.json();
    assert.ok(matching.teams.some(({ id }: { id: string }) => id === team.id));
  }
  await query('UPDATE teacher_applications SET profile=? WHERE user_id=?', ['corrupt', advisor]);
  await query('UPDATE users SET contact=? WHERE id=?', ['corrupt', student]);
  await query(
    'UPDATE team_members SET real_name=?,student_number=? WHERE team_id=? AND user_id=?',
    ['corrupt', 'corrupt', team.id, captain],
  );
  const searchCorruptUsers = await (await call(
    admin,
    ['admin', 'users'],
    'GET',
    undefined,
    '?q=redo_advisor',
  ))!.json();
  assert.equal(searchCorruptUsers.users[0].realName, '');
  assert.equal(
    (await (await call(admin, ['admin', 'users'], 'GET', undefined, '?q=missing'))!.json()).users
      .length,
    0,
  );
  const searchCorruptTeam = await (await call(
    admin,
    ['admin', 'teams'],
    'GET',
    undefined,
    '?q=redo_advisor',
  ))!.json();
  const corruptTeam = searchCorruptTeam.teams.find(({ id }: { id: string }) => id === team.id);
  assert.equal(corruptTeam.leader.realName, '');
  assert.equal(corruptTeam.leader.studentNumber, null);
  assert.ok(
    corruptTeam.teachers.some(
      ({ username, realName }: { username: string; realName: string }) =>
        username === 'redo_advisor' && realName === username,
    ),
  );
  assert.equal((await call(advisor, [...teamPath, 'me'], 'DELETE'))?.status, 200);
  assert.equal((await call(captain, [...teamPath, admin], 'DELETE'))?.status, 200);
  const revoked = await (await call(admin, ['admin', 'teachers', advisor, 'revoke'], 'POST', {
    reason: '撤销测试授权',
  }))!.json();
  assert.equal(revoked.teacherStatus, 'rejected');
  assert.equal(
    (await query('SELECT review_deadline FROM teacher_applications WHERE user_id=?', [advisor]))[0]
      .review_deadline,
    null,
  );
  assert.equal((await call(captain, ['teams', team.id], 'DELETE'))?.status, 200);
  const afterDissolve = await (await call(admin, ['admin', 'overview']))!.json();
  assert.equal(afterDissolve.stats.teams, overview.stats.teams - 1);
  assert.equal((await workspaceAccess(workspace.id, captain)).role, 'owner');
  const audit = await query(
    'SELECT action FROM audit_events WHERE scope_type=? AND scope_id=? ORDER BY action',
    ['teacher_application', advisor],
  );
  assert.deepEqual(
    audit.map((row) => row.action),
    ['teacher.grant', 'teacher.revoke'],
  );
});

test('registered dates are backfilled from existing workspaces without overwriting known dates', async () => {
  const accountId = randomUUID();
  const earliest = '2025-02-10T02:30:00.000Z';
  await query('INSERT INTO users (id,username,contact_hash,contact,password) VALUES (?,?,?,?,?)', [
    accountId,
    'redo_legacy',
    accountId.replaceAll('-', ''),
    seal('redo_legacy@example.test'),
    'unused',
  ]);
  await withOwner(accountId, () => saveWorkspace(fixtureWorkspace({ createdAt: earliest }), null));
  await closeStore();
  const [backfill] = await query('SELECT created_at FROM users WHERE id=?', [accountId]);
  assert.equal(Number(backfill.created_at), Date.parse(earliest));
  await closeStore();
  const [reopened] = await query('SELECT created_at FROM users WHERE id=?', [accountId]);
  assert.equal(Number(reopened.created_at), Date.parse(earliest));
});

test.after(async () => {
  await closeStore();
  await rm(directory, { recursive: true, force: true });
});
