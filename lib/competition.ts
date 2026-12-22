import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contactHash, decodeStored, digest, seal, unseal } from './crypto.ts';
import {
  canUseWorkspaceOwnerOperations,
  currentOwnerId,
  getWorkspace,
  insertChunks,
  query,
  saveWorkspace,
  linkTeamWorkspace,
  linkUnassignedWorkspaces,
  refreshWorkspaceRostersForTeam,
  unlinkDissolvedTeamWorkspaces,
  teamWorkspaceScope,
  transaction,
  withOwner,
} from './store.ts';
import { draftTasks, splitChunks } from './core.ts';
import type { Workspace } from './types.ts';
import { readMaterialStatuses } from './remind.ts';
import { isSiteAdministrator } from './installation.ts';
import { requireTeacher, teacherStatusFor, TeacherAuthError } from './teacher-auth.ts';
import { addTeamTeacher, advisedTeams, teamTeachers } from './team-teachers.ts';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';
import {
  competitionManagerParams,
  detachAdvisedCompetitions,
  managesCompetition,
  syncAdvisedCompetitions,
} from './advised-competitions.ts';
import { getTeacherContext, listNoticeTemplates, listTeacherNotices } from './p1.ts';
import {
  AccountError,
  accountChange,
  accountErrorResponse,
  annotationAuthor,
  databaseTime,
  requireAccountActive,
  studentTeamIdentity,
} from './account-identity.ts';
import {
  archiveCompetition,
  checkExistingTeamEntry,
  checkSchools,
  checkTeamEntry,
  competitionRule,
  legacyTeamMemberLimit,
  leaderRequired,
  notifyLeaderChange,
  notifyTeamMemberRemoval,
  removeTeacherTeam,
  setCompetitionRule,
  teacherManagesTeam,
  teamMembers,
  teamRule,
} from './account-teams.ts';

class CompetitionError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const now = () => Date.now();
const iso = (value: unknown) => new Date(Number(value)).toISOString();
const decode = decodeStored;
const legacyTeacherClasses = async (userId: string) => (await getTeacherContext(userId)).classes;
const rowLock = () => (process.env.DATABASE_URL ? ' FOR UPDATE' : '');
const nameInput = z.string().trim().min(1).max(120);
const descriptionInput = z.string().trim().max(2000);
const noticeView = (row: Awaited<ReturnType<typeof query>>[number]) => ({
  id: String(row.notice_id),
  competitionId: String(row.competition_id),
  title: String(row.title),
  dueAt: row.due_at == null ? null : iso(row.due_at),
  requirePack: Boolean(row.require_pack),
  createdAt: iso(row.created_at),
});

async function competitionNoticeAuthor(noticeId: string, competitionId: string) {
  const [row] = await query(
    `SELECT COALESCE(a.user_id,c.owner_id) AS author_id FROM competitions c
    LEFT JOIN competition_notice_authors a ON a.notice_id=? WHERE c.id=?`,
    [noticeId, competitionId],
  );
  return row ? annotationAuthor(String(row.author_id)) : '';
}

async function competitionAccess(id: string, userId: string) {
  const [row] = await query(
    `SELECT c.*, ac.competition_id AS advised_id, COALESCE(ac.owner_id,c.owner_id) AS manager_id FROM competitions c
     LEFT JOIN advised_competitions ac ON ac.competition_id=c.id
     WHERE c.id=? AND ${managesCompetition('c')}`,
    [id, ...competitionManagerParams(userId)],
  );
  if (!row) throw new CompetitionError('比赛不存在或无权访问', 404);
  return {
    row,
    role: String(row.manager_id) === userId ? 'owner' : 'collaborator',
    automatic: Boolean(row.advised_id),
  };
}

async function teamRole(teamId: string, userId: string) {
  const [row] = await query(
    'SELECT m.id,m.team_id,m.user_id,m.role,m.real_name,m.student_number,m.joined_at FROM team_members m INNER JOIN teams t ON t.id=m.team_id WHERE m.team_id=? AND m.user_id=? AND t.dissolved_at IS NULL',
    [teamId, userId],
  );
  return row || null;
}

async function leaderAvailability(teamId: string, isMember: boolean) {
  const [leader] = await query("SELECT id FROM team_members WHERE team_id=? AND role='leader'", [
    teamId,
  ]);
  return {
    hasLeader: Boolean(leader),
    canApplyLeader: !leader && isMember && Boolean(await teamRule(teamId)),
  };
}

async function lockTeam(teamId: string) {
  const [team] = await query(
    `SELECT id,name FROM teams WHERE id=? AND dissolved_at IS NULL${rowLock()}`,
    [teamId],
  );
  if (!team) throw new CompetitionError('队伍不存在或无权访问', 404);
  return team;
}

async function activeParticipation(competitionId: string, teamId: string, userId: string) {
  const member = await teamRole(teamId, userId);
  const [entry] = await query(
    "SELECT id FROM competition_teams WHERE competition_id=? AND team_id=? AND status='active'",
    [competitionId, teamId],
  );
  if (!member || !entry) throw new CompetitionError('比赛或通知不存在', 404);
  return member;
}

async function removeTeamMember(teamId: string, userId: string, targetId?: string) {
  await accountChange(async () => {
    await requireAccountActive(userId);
    await lockTeam(teamId);
    const actor = await teamRole(teamId, userId);
    if (!actor) throw new CompetitionError('队伍不存在或无权访问', 404);
    const [target] = targetId
      ? await query('SELECT id,user_id,role FROM team_members WHERE id=? AND team_id=?', [
          targetId,
          teamId,
        ])
      : [actor];
    if (!target || (target.user_id !== userId && actor.role !== 'leader'))
      throw new CompetitionError('队伍成员不存在', 404);
    if (target.role === 'leader') throw new CompetitionError('队长需先转让队长或解散队伍', 409);
    await query('DELETE FROM team_members WHERE id=? AND team_id=?', [String(target.id), teamId]);
    await notifyTeamMemberRemoval(teamId, String(target.user_id), userId);
    await refreshWorkspaceRostersForTeam(teamId);
  });
}

async function createCompetition(input: unknown, userId: string) {
  const value = z
    .object({
      name: z.string().trim().min(1).max(120),
      description: z.string().trim().max(2000).optional(),
      allowMultipleTeams: z.boolean().optional(),
    })
    .strict()
    .parse(input);
  const id = randomUUID();
  const timestamp = now();
  await accountChange(async () => {
    await requireAccountActive(userId);
    await query(
      'INSERT INTO competitions (id,owner_id,name,description,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      [id, userId, value.name, value.description || '', timestamp, timestamp],
    );
    if (value.allowMultipleTeams) await setCompetitionRule(id, true);
  });
  return {
    id,
    name: value.name,
    description: value.description || '',
    allowMultipleTeams: value.allowMultipleTeams ?? false,
    role: 'owner',
    teamCount: 0,
    noticeCount: 0,
    pendingReviewCount: 0,
    createdAt: iso(timestamp),
  };
}

async function listCompetitions(userId: string) {
  const rows = await query(
    `SELECT c.*, ac.competition_id AS advised_id, COALESCE(ac.owner_id,c.owner_id) AS manager_id FROM competitions c
     LEFT JOIN advised_competitions ac ON ac.competition_id=c.id
     WHERE ${managesCompetition('c')} ORDER BY c.created_at DESC,c.id`,
    competitionManagerParams(userId),
  );
  const items = [];
  for (const row of rows) {
    const id = String(row.id);
    const [teams] = await query(
      'SELECT COUNT(*) AS n FROM competition_teams WHERE competition_id=? AND status=?',
      [id, 'active'],
    );
    const [notices] = await query(
      'SELECT COUNT(*) AS n FROM competition_notices WHERE competition_id=?',
      [id],
    );
    const [pending] = await query(
      `SELECT COUNT(*) AS n FROM pack_versions v
        INNER JOIN user_workspaces w ON w.id=v.workspace_id AND w.owner_id=v.owner_id
        INNER JOIN team_notice_claims cl ON cl.workspace_id=w.id
        INNER JOIN competition_notices n ON n.notice_id=cl.notice_id
        INNER JOIN competition_teams ct ON ct.competition_id=n.competition_id AND ct.team_id=cl.team_id AND ct.status='active'
        WHERE n.competition_id=? AND v.state='submitted' AND ${latestSubmission}`,
      [id],
    );
    items.push({
      id,
      name: String(row.name),
      description: String(row.description || ''),
      allowMultipleTeams: (await competitionRule(id)).allowMultipleTeams,
      role: String(row.manager_id) === userId ? 'owner' : 'collaborator',
      ...(row.advised_id ? { automatic: true } : {}),
      teamCount: Number(teams?.n || 0),
      noticeCount: Number(notices?.n || 0),
      pendingReviewCount: Number(pending?.n || 0),
      createdAt: iso(row.created_at),
    });
  }
  return items;
}

async function createTeam(input: unknown, userId: string) {
  const value = z
    .object({
      name: z.string().trim().min(1).max(120),
      realName: z.string().trim().min(1).max(120).optional(),
      studentNumber: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .parse(input);
  const id = randomUUID();
  const memberId = randomUUID();
  const timestamp = now();
  const identity = await accountChange(async () => {
    const identity = await studentTeamIdentity(userId, value);
    await query(
      'INSERT INTO teams (id,name,created_by,created_at,dissolved_at) VALUES (?,?,?,?,?)',
      [id, value.name, userId, timestamp, null],
    );
    await query(
      'INSERT INTO team_members (id,team_id,user_id,role,real_name,student_number,student_number_hash,joined_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        memberId,
        id,
        userId,
        'leader',
        seal(identity.realName),
        seal(identity.studentNumber),
        contactHash(identity.studentNumber),
        timestamp,
      ],
    );
    await linkUnassignedWorkspaces(userId);
    await refreshWorkspaceRostersForTeam(id);
    return identity;
  });
  return {
    team: {
      id,
      name: value.name,
      myRole: 'leader',
      memberCount: 1,
      createdAt: iso(timestamp),
    },
    membership: {
      id: memberId,
      role: 'leader',
      ...identity,
      joinedAt: iso(timestamp),
    },
  };
}

async function issueInvitation(
  scopeType: 'competition' | 'team',
  scopeId: string,
  userId: string,
  body: unknown,
  role = scopeType === 'team' ? 'member' : 'team',
) {
  const opts = z
    .object({
      expiresInHours: z.number().int().min(1).max(720).optional(),
      maxUses: z.number().int().min(1).max(100).optional(),
    })
    .strict()
    .parse(body);
  const code = randomBytes(24).toString('base64url');
  const id = randomUUID();
  const created = now();
  const expires = created + (opts.expiresInHours ?? 72) * 3600000;
  await query(
    'INSERT INTO invitations (id,scope_type,scope_id,role,code_hash,created_by,expires_at,max_uses,uses,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [id, scopeType, scopeId, role, digest(code), userId, expires, opts.maxUses ?? 1, 0, created],
  );
  return { id, code, expiresAt: iso(expires), maxUses: opts.maxUses ?? 1 };
}

async function joinTeam(input: unknown, userId: string) {
  const value = z
    .object({
      code: z.string().min(24).max(128),
      realName: z.string().trim().min(1).max(120).optional(),
      studentNumber: z.string().trim().min(1).max(80).optional(),
    })
    .strict()
    .parse(input);
  return accountChange(async () => {
    const identity = await studentTeamIdentity(userId, value);
    const [invite] = await query(
      `SELECT * FROM invitations WHERE code_hash=? AND scope_type='team'${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [digest(value.code)],
    );
    if (
      !invite ||
      Number(invite.expires_at) <= now() ||
      Number(invite.uses) >= Number(invite.max_uses)
    )
      throw new CompetitionError('邀请码无效、过期或已用完', 409);
    const teamId = String(invite.scope_id);
    const team = await lockTeam(teamId);
    await checkTeamEntry(teamId, userId);
    const numberHash = contactHash(identity.studentNumber);
    const [duplicate] = await query(
      'SELECT id FROM team_members WHERE team_id=? AND student_number_hash=?',
      [teamId, numberHash],
    );
    if (duplicate) throw new CompetitionError('该学号已加入此队伍', 409);
    const id = randomUUID();
    const joinedAt = now();
    await query(
      'INSERT INTO team_members (id,team_id,user_id,role,real_name,student_number,student_number_hash,joined_at) VALUES (?,?,?,?,?,?,?,?)',
      [
        id,
        teamId,
        userId,
        'member',
        seal(identity.realName),
        seal(identity.studentNumber),
        numberHash,
        joinedAt,
      ],
    );
    const [captain] = await query(
      "SELECT user_id FROM team_members WHERE team_id=? AND role='leader'",
      [teamId],
    );
    if (captain) await linkUnassignedWorkspaces(String(captain.user_id));
    await query('UPDATE invitations SET uses=uses+1 WHERE id=?', [String(invite.id)]);
    await refreshWorkspaceRostersForTeam(teamId);
    return {
      id,
      teamId,
      teamName: String(team.name),
      role: 'member',
      ...identity,
      joinedAt: iso(joinedAt),
    };
  });
}

async function joinCompetition(input: unknown, userId: string) {
  const value = z
    .object({
      code: z.string().min(24).max(128),
      teamId: z.string().uuid().optional(),
    })
    .strict()
    .parse(input);
  return accountChange(async () => {
    await requireAccountActive(userId);
    const [invite] = await query(
      `SELECT * FROM invitations WHERE code_hash=? AND scope_type='competition'${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
      [digest(value.code)],
    );
    if (
      !invite ||
      Number(invite.expires_at) <= now() ||
      Number(invite.uses) >= Number(invite.max_uses)
    )
      throw new CompetitionError('邀请码无效、过期或已用完', 409);
    const competitionId = String(invite.scope_id);
    const [competition] = await query(
      'SELECT id,name,description,created_at,owner_id FROM competitions WHERE id=?',
      [competitionId],
    );
    if (!competition) throw new CompetitionError('比赛不存在', 404);
    const access = await competitionAccess(competitionId, String(invite.created_by));
    if (access.automatic) throw new CompetitionError('指导比赛由共享事项同步入赛', 409);
    if (String(invite.role) === 'teacher') {
      await requireTeacher(userId);
      await requireTeacher(String(invite.created_by));
      await checkSchools(String(competition.owner_id), userId);
      if (value.teamId) throw new CompetitionError('协作教师邀请不接受队伍 ID');
      const [existing] = await query(
        'SELECT user_id FROM competition_collaborators WHERE competition_id=? AND user_id=?',
        [competitionId, userId],
      );
      if (existing || String(invite.created_by) === userId)
        throw new CompetitionError('已具备该比赛的教师权限', 409);
      await query(
        'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
        [competitionId, userId, String(invite.created_by), now()],
      );
      await query('UPDATE invitations SET uses=uses+1 WHERE id=?', [String(invite.id)]);
      return {
        competition: { id: competitionId, name: String(competition.name) },
        role: 'teacher',
        joinedAt: iso(now()),
      };
    }
    if (!value.teamId) throw new CompetitionError('加入比赛需要队伍 ID');
    const team = await lockTeam(value.teamId);
    const member = await teamRole(value.teamId, userId);
    if (!member || String(member.role) !== 'leader')
      throw new CompetitionError('队伍不存在或无权加入比赛', 404);
    const [existing] = await query(
      'SELECT id,status FROM competition_teams WHERE competition_id=? AND team_id=?',
      [competitionId, value.teamId],
    );
    if (existing?.status === 'active') throw new CompetitionError('该队伍已参加此比赛', 409);
    await checkExistingTeamEntry(competitionId, String(competition.owner_id), value.teamId);
    if (!existing)
      await query(
        'INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,?,?)',
        [randomUUID(), competitionId, value.teamId, 'active', now()],
      );
    else {
      await query("UPDATE competition_teams SET status='active',joined_at=? WHERE id=?", [
        now(),
        String(existing.id),
      ]);
      const claims = await query(
        'SELECT c.workspace_id,w.owner_id FROM team_notice_claims c INNER JOIN competition_notices n ON n.notice_id=c.notice_id INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.team_id=? AND n.competition_id=?',
        [value.teamId, competitionId],
      );
      const members = await query(
        'SELECT user_id,real_name,role FROM team_members WHERE team_id=?',
        [value.teamId],
      );
      for (const claim of claims)
        for (const roster of members) {
          const [linked] = await query(
            'SELECT id FROM workspace_members WHERE workspace_id=? AND user_id=?',
            [String(claim.workspace_id), String(roster.user_id)],
          );
          if (!linked)
            await query(
              'INSERT INTO workspace_members (id,workspace_id,owner_id,user_id,role,display_name,joined_at) VALUES (?,?,?,?,?,?,?)',
              [
                randomUUID(),
                String(claim.workspace_id),
                String(claim.owner_id),
                String(roster.user_id),
                String(roster.role),
                String(roster.real_name),
                now(),
              ],
            );
        }
    }
    await query('UPDATE invitations SET uses=uses+1 WHERE id=?', [String(invite.id)]);
    return {
      competition: { id: competitionId, name: String(competition.name) },
      team: { id: value.teamId, name: String(team.name) },
      role: 'team',
      joinedAt: iso(now()),
    };
  });
}

const publication = z
  .object({
    competitionId: z.string().uuid(),
    workspaceId: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(200).optional(),
    dueAt: z.string().datetime().nullable().optional(),
    requirePack: z.boolean().optional(),
    createTemplate: z.boolean().optional(),
    createTaskTemplate: z.boolean().optional(),
    templateId: z.string().uuid().optional(),
  })
  .strict();

async function sourceSnapshot(workspaceId: string, userId: string) {
  const [source] = await query('SELECT owner_id FROM user_workspaces WHERE id=?', [workspaceId]);
  if (!source || String(source.owner_id) !== userId)
    throw new CompetitionError('通知源稿不存在或无权发布', 404);
  const scope = await teamWorkspaceScope(workspaceId, userId);
  if (scope?.notice_id || !canUseWorkspaceOwnerOperations(scope, userId))
    throw new CompetitionError('请使用本人创建的通知源稿', 404);
  const workspace = await withOwner(userId, () => getWorkspace(workspaceId));
  if (workspace.documents.some((document) => document.sourceKind === 'meeting-note'))
    throw new CompetitionError('请使用只含官方通知的事项发布，会议速记仅用于补充事项要求', 422);
  if (
    !workspace.documents.length ||
    workspace.documents.some((document) => !document.pages.some((page) => page.trim()))
  )
    throw new CompetitionError('请先导入并解析通知原文', 422);
  return {
    title: workspace.title,
    fields: workspace.fields,
    extractionMode: workspace.extractionMode,
    documents: workspace.documents.map(({ path: _path, ...document }) => ({
      ...document,
      path: '',
    })),
    tasks: workspace.tasks.map(({ assigneeMemberId: _assignee, ...task }) => ({
      ...task,
      status: 'todo' as const,
      confirmed: false,
    })),
  };
}

async function publishCompetitionNotice(input: unknown, userId: string, fromTemplate = false) {
  const value = publication.parse(input);
  await competitionAccess(value.competitionId, userId);
  if (fromTemplate && !value.templateId) throw new CompetitionError('请选择通知模板');
  if (!value.workspaceId && !value.templateId) throw new CompetitionError('请选择通知源稿');
  let saved:
    | (Awaited<ReturnType<typeof sourceSnapshot>> & {
        dueAt?: string | null;
        requirePack?: boolean;
      })
    | undefined;
  if (value.templateId) {
    const [template] = await query(
      'SELECT body FROM competition_notice_templates WHERE id=? AND competition_id=?',
      [value.templateId, value.competitionId],
    );
    if (!template) throw new CompetitionError('模板不存在或无权使用', 404);
    saved = decode(template.body);
  }
  const source = value.workspaceId ? await sourceSnapshot(value.workspaceId, userId) : saved!;
  const id = randomUUID();
  const createdAt = now();
  const title = value.title ?? source.title;
  const dueAt = value.dueAt === undefined ? (saved?.dueAt ?? null) : value.dueAt;
  const requirePack = value.requirePack ?? saved?.requirePack ?? false;
  const tasks =
    value.createTaskTemplate === false
      ? []
      : source.tasks.length
        ? source.tasks
        : saved?.tasks?.length
          ? saved.tasks
          : draftTasks(source.fields, []);
  const snapshot = { ...source, title, dueAt, requirePack, tasks };
  await accountChange(async () => {
    await requireAccountActive(userId);
    await competitionAccess(value.competitionId, userId);
    await query(
      'INSERT INTO competition_notices (notice_id,competition_id,title,due_at,require_pack,created_at) VALUES (?,?,?,?,?,?)',
      [
        id,
        value.competitionId,
        title,
        dueAt ? Date.parse(dueAt) : null,
        requirePack ? 1 : 0,
        createdAt,
      ],
    );
    await query('INSERT INTO competition_notice_bodies (notice_id,body) VALUES (?,?)', [
      id,
      seal(JSON.stringify(snapshot)),
    ]);
    await query('INSERT INTO competition_notice_authors (notice_id,user_id) VALUES (?,?)', [
      id,
      userId,
    ]);
    if (value.createTemplate)
      await query(
        'INSERT INTO competition_notice_templates (id,competition_id,name,body,created_by,created_at) VALUES (?,?,?,?,?,?)',
        [
          randomUUID(),
          value.competitionId,
          title.slice(0, 160),
          seal(JSON.stringify(snapshot)),
          userId,
          createdAt,
        ],
      );
  });
  return {
    id,
    competitionId: value.competitionId,
    workspaceId: value.workspaceId ?? null,
    title,
    dueAt,
    requirePack,
    createdAt: iso(createdAt),
    authorName: await annotationAuthor(userId),
  };
}

async function listCompetitionNotices(competitionId: string, userId: string, teamId?: string) {
  const teams = await query(
    'SELECT tm.team_id,tm.role FROM team_members tm INNER JOIN competition_teams ct ON ct.team_id=tm.team_id AND ct.status=? WHERE tm.user_id=? AND ct.competition_id=?',
    ['active', userId, competitionId],
  );
  const visibleTeams = teams.filter((row) => !teamId || row.team_id === teamId);
  if (!visibleTeams.length) throw new CompetitionError('比赛或参赛队伍不存在', 404);
  const notices = await query(
    'SELECT notice_id,title,due_at,require_pack,created_at FROM competition_notices WHERE competition_id=? ORDER BY created_at DESC',
    [competitionId],
  );
  const result = [];
  for (const notice of notices) {
    const teamStates = [];
    for (const team of visibleTeams) {
      const [claim] = await query(
        'SELECT c.workspace_id,c.claimed_at FROM team_notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.notice_id=? AND c.team_id=?',
        [String(notice.notice_id), String(team.team_id)],
      );
      const [receipt] = await query(
        'SELECT confirmed_at FROM team_notice_receipts WHERE notice_id=? AND team_id=? AND user_id=?',
        [String(notice.notice_id), String(team.team_id), userId],
      );
      teamStates.push({
        teamId: String(team.team_id),
        claimed: Boolean(claim),
        workspaceId: claim ? String(claim.workspace_id) : null,
        claimedAt: claim ? iso(claim.claimed_at) : null,
        confirmedAt: receipt?.confirmed_at ? iso(receipt.confirmed_at) : null,
        canClaim: !claim && String(team.role) === 'leader',
      });
    }
    result.push({
      id: String(notice.notice_id),
      title: String(notice.title),
      dueAt: notice.due_at ? iso(notice.due_at) : null,
      requirePack: Boolean(notice.require_pack),
      authorName: await competitionNoticeAuthor(String(notice.notice_id), competitionId),
      createdAt: iso(notice.created_at),
      ...(teamStates.length === 1 ? teamStates[0] : {}),
      teams: teamStates,
    });
  }
  return result;
}

async function claimCompetitionNotice(noticeId: string, input: unknown, userId: string) {
  const { teamId } = z.object({ teamId: z.string().uuid() }).strict().parse(input);
  return accountChange(async () => {
    await requireAccountActive(userId);
    await lockTeam(teamId);
    const member = await teamRole(teamId, userId);
    if (member && member.role !== 'leader' && (await teamRule(teamId))) {
      const [leader] = await query(
        "SELECT id FROM team_members WHERE team_id=? AND role='leader'",
        [teamId],
      );
      if (!leader) throw leaderRequired();
    }
    if (!member || String(member.role) !== 'leader')
      throw new CompetitionError('通知不存在或无权领取', 404);
    const [notice] = await query(
      'SELECT n.competition_id,n.title,n.require_pack,b.body FROM competition_notices n INNER JOIN competition_notice_bodies b ON b.notice_id=n.notice_id WHERE n.notice_id=?',
      [noticeId],
    );
    if (!notice) throw new CompetitionError('通知不存在', 404);
    const [entry] = await query(
      'SELECT id FROM competition_teams WHERE competition_id=? AND team_id=? AND status=?',
      [String(notice.competition_id), teamId, 'active'],
    );
    if (!entry) throw new CompetitionError('队伍未加入该比赛', 404);
    const [already] = await query(
      'SELECT c.workspace_id FROM team_notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.notice_id=? AND c.team_id=?',
      [noticeId, teamId],
    );
    if (already)
      return {
        workspaceId: String(already.workspace_id),
        teamId,
        membershipRole: 'leader',
        created: false,
      };
    await query('DELETE FROM team_notice_claims WHERE notice_id=? AND team_id=?', [
      noticeId,
      teamId,
    ]);
    const snapshot = decode<Omit<Workspace, 'id' | 'createdAt' | 'updatedAt'>>(notice.body);
    const workspace: Workspace = {
      id: randomUUID(),
      title: String(notice.title),
      category: '校园比赛',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      messages: [],
      documents: snapshot.documents,
      fields: snapshot.fields,
      tasks: snapshot.tasks,
      extractionMode: snapshot.extractionMode || 'rules',
    };
    await withOwner(userId, async () => {
      await saveWorkspace(workspace, null);
      await insertChunks(
        workspace.id,
        workspace.documents.flatMap((document) => splitChunks(document)),
      );
    });
    await query(
      'INSERT INTO team_notice_claims (notice_id,team_id,workspace_id,claimed_by,claimed_at) VALUES (?,?,?,?,?)',
      [noticeId, teamId, workspace.id, userId, now()],
    );
    await linkTeamWorkspace(teamId, workspace.id, userId);
    const members = await query('SELECT user_id,real_name,role FROM team_members WHERE team_id=?', [
      teamId,
    ]);
    for (const item of members)
      await query(
        'INSERT INTO workspace_members (id,workspace_id,owner_id,user_id,role,display_name,joined_at) VALUES (?,?,?,?,?,?,?)',
        [
          randomUUID(),
          workspace.id,
          userId,
          String(item.user_id),
          String(item.role),
          String(item.real_name),
          now(),
        ],
      );
    await recordReceipt(noticeId, teamId, userId, false);
    return {
      workspaceId: workspace.id,
      teamId,
      membershipRole: 'leader',
      created: true,
    };
  });
}

async function recordReceipt(noticeId: string, teamId: string, userId: string, confirm: boolean) {
  const timestamp = now();
  const keys = [noticeId, teamId, userId];
  const [receipt] = await query(
    'SELECT read_at,confirmed_at FROM team_notice_receipts WHERE notice_id=? AND team_id=? AND user_id=?',
    keys,
  );
  const readAt = receipt?.read_at ? Number(receipt.read_at) : timestamp;
  const confirmedAt = receipt?.confirmed_at
    ? Number(receipt.confirmed_at)
    : confirm
      ? timestamp
      : null;
  if (receipt)
    await query(
      'UPDATE team_notice_receipts SET read_at=?,confirmed_at=? WHERE notice_id=? AND team_id=? AND user_id=?',
      [readAt, confirmedAt, ...keys],
    );
  else
    await query(
      'INSERT INTO team_notice_receipts (notice_id,team_id,user_id,read_at,confirmed_at) VALUES (?,?,?,?,?)',
      [...keys, readAt, confirmedAt],
    );
  return {
    readAt: iso(readAt),
    confirmedAt: confirmedAt === null ? null : iso(confirmedAt),
  };
}

const latestSubmission = `v.version=(SELECT MAX(v2.version) FROM pack_versions v2
  WHERE v2.pack_id=v.pack_id AND v2.workspace_id=v.workspace_id AND v2.owner_id=v.owner_id AND v2.state IN ('submitted','reviewed'))`;

function pagination(search: URLSearchParams) {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(search.get('limit') ?? 50);
  return { limit, cursor: search.get('cursor') };
}

export async function submissionVersions(workspaceId: string) {
  const rows = await query(
    `SELECT v.pack_id,v.state,v.version,v.created_at,
    (SELECT COUNT(*) FROM pack_annotations a WHERE a.pack_id=v.pack_id AND a.version=v.version) AS annotation_count,
    (SELECT MAX(a.created_at) FROM pack_annotations a WHERE a.pack_id=v.pack_id AND a.version=v.version AND a.author_role='teacher') AS reviewed_at
    FROM pack_versions v INNER JOIN user_workspaces w ON w.id=v.workspace_id AND w.owner_id=v.owner_id
    WHERE v.workspace_id=? AND ${latestSubmission} ORDER BY v.created_at DESC,v.pack_id`,
    [workspaceId],
  );
  return rows.map((row) => ({
    workspaceId,
    packId: String(row.pack_id),
    status: String(row.state),
    version: Number(row.version),
    submittedAt: iso(row.created_at),
    reviewedAt: row.reviewed_at == null ? null : iso(row.reviewed_at),
    annotationCount: Number(row.annotation_count),
  }));
}

async function competitionDashboard(
  competitionId: string,
  search: URLSearchParams,
  userId: string,
) {
  const { row } = await competitionAccess(competitionId, userId);
  const noticeId = search.get('noticeId');
  if (noticeId) {
    const [allowed] = await query(
      'SELECT notice_id FROM competition_notices WHERE notice_id=? AND competition_id=?',
      [noticeId, competitionId],
    );
    if (!allowed) throw new CompetitionError('通知不存在或无权访问', 404);
  }
  const notices = await query(
    'SELECT notice_id,title,due_at,require_pack,created_at FROM competition_notices WHERE competition_id=? ORDER BY created_at DESC',
    [competitionId],
  );
  const selected = noticeId ? notices.find((n) => String(n.notice_id) === noticeId) : notices[0];
  const [teamCountRow] = await query(
    "SELECT COUNT(*) AS n FROM competition_teams WHERE competition_id=? AND status='active'",
    [competitionId],
  );
  const [memberCountRow] = await query(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT tm.user_id) AS unique_students FROM team_members tm INNER JOIN competition_teams ct ON ct.team_id=tm.team_id WHERE ct.competition_id=? AND ct.status=?',
    [competitionId, 'active'],
  );
  const summary = {
    teamCount: Number(teamCountRow?.n || 0),
    memberCount: Number(memberCountRow?.n || 0),
    uniqueStudentCount: Number(memberCountRow?.unique_students || 0),
    readCount: 0,
    readRate: 0,
    confirmedCount: 0,
    confirmedRate: 0,
    gapTeamCount: 0,
    gapRate: 0,
    packSubmissions: { submitted: 0, reviewed: 0, pending: 0 },
  };
  const materials = new Map<
    string,
    {
      materialId: string;
      materialKey: string;
      name: string;
      label: string;
      required: boolean;
      teamCount: number;
      uploadedCount: number;
      gapCount: number;
      overdueCount: number;
      uploadedTeams: number;
      gapTeams: number;
      revisionsNeededTeams: number;
    }
  >();
  const stats = new Map<string, unknown>();
  for (const notice of notices) {
    const currentNoticeId = String(notice.notice_id);
    const isSelected = notice === selected;
    const claims = await query(
      "SELECT c.team_id,c.workspace_id FROM team_notice_claims c INNER JOIN competition_teams ct ON ct.team_id=c.team_id AND ct.competition_id=? AND ct.status='active' INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.notice_id=?",
      [competitionId, currentNoticeId],
    );
    const [counts] = await query(
      "SELECT COUNT(r.read_at) AS read_count, COUNT(r.confirmed_at) AS confirmations FROM team_notice_receipts r INNER JOIN team_members tm ON tm.team_id=r.team_id AND tm.user_id=r.user_id INNER JOIN competition_teams ct ON ct.team_id=r.team_id AND ct.competition_id=? AND ct.status='active' WHERE r.notice_id=?",
      [competitionId, currentNoticeId],
    );
    const readCount = Number(counts?.read_count ?? 0);
    const confirmedCount = Number(counts?.confirmations ?? 0);
    const memberCount = summary.memberCount;
    const packs = { submitted: 0, reviewed: 0, pending: 0 };
    let teamsWithGap = 0;
    for (const claim of claims) {
      const workspaceId = String(claim.workspace_id);
      const [workspaceOwner] = await query('SELECT owner_id FROM user_workspaces WHERE id=?', [
        workspaceId,
      ]);
      if (!workspaceOwner) continue;
      const items = await withOwner(String(workspaceOwner.owner_id), async () =>
        readMaterialStatuses(await getWorkspace(workspaceId)),
      );
      let teamGap = false;
      for (const item of items) {
        if (item.gapReasons.length) teamGap = true;
        if (!isSelected) continue;
        const current = materials.get(item.fieldId) || {
          materialId: item.fieldId,
          materialKey: item.fieldId,
          name: item.name,
          label: item.name,
          required: item.required,
          teamCount: 0,
          uploadedCount: 0,
          gapCount: 0,
          overdueCount: 0,
          uploadedTeams: 0,
          gapTeams: 0,
          revisionsNeededTeams: 0,
        };
        current.teamCount += 1;
        if (item.status === 'uploaded') current.uploadedTeams += 1;
        if (item.gapReasons.length) current.gapTeams += 1;
        if (item.gapReasons.includes('overdue')) current.overdueCount += 1;
        if (item.status === 'revisions_needed') current.revisionsNeededTeams += 1;
        current.uploadedCount = current.uploadedTeams;
        current.gapCount = current.gapTeams;
        materials.set(item.fieldId, current);
      }
      if (teamGap) teamsWithGap += 1;
      const submissions = await submissionVersions(workspaceId);
      packs.submitted += submissions.length;
      packs.reviewed += submissions.filter((pack) => pack.status === 'reviewed').length;
    }
    packs.pending = packs.submitted - packs.reviewed;
    const metric = {
      teamCount: summary.teamCount,
      claimedTeamCount: claims.length,
      memberCount,
      readCount,
      readRate: memberCount ? readCount / memberCount : 0,
      confirmedCount,
      confirmedRate: memberCount ? confirmedCount / memberCount : 0,
      gapTeamCount: teamsWithGap,
      gapRate: claims.length ? teamsWithGap / claims.length : 0,
      packSubmissions: packs,
    };
    stats.set(currentNoticeId, metric);
    if (isSelected) Object.assign(summary, metric);
  }
  return {
    competition: {
      id: competitionId,
      name: String(row.name),
      description: String(row.description || ''),
      allowMultipleTeams: (await competitionRule(competitionId)).allowMultipleTeams,
    },
    notices: await Promise.all(
      notices.map(async (n) => ({
        ...noticeView({ ...n, competition_id: competitionId }),
        authorName: await competitionNoticeAuthor(String(n.notice_id), competitionId),
        stats: stats.get(String(n.notice_id)),
      })),
    ),
    selectedNoticeId: selected ? String(selected.notice_id) : null,
    summary,
    materialsMatrix: [...materials.values()],
  };
}

async function competitionTeams(competitionId: string, search: URLSearchParams, userId: string) {
  await competitionAccess(competitionId, userId);
  const latest = (
    await query(
      'SELECT notice_id FROM competition_notices WHERE competition_id=? ORDER BY created_at DESC,notice_id LIMIT 1',
      [competitionId],
    )
  )[0];
  const noticeId = search.get('noticeId') ?? (latest ? String(latest.notice_id) : null);
  const materialId = search.get('materialId');
  const status = z
    .enum([
      'all',
      'claimed',
      'unclaimed',
      'gap',
      'not_started',
      'preparing',
      'uploaded',
      'revisions_needed',
      'pending',
      'reviewed',
      'submitted',
    ])
    .parse(search.get('status') ?? 'all');
  if (noticeId) {
    const [n] = await query(
      'SELECT notice_id FROM competition_notices WHERE notice_id=? AND competition_id=?',
      [noticeId, competitionId],
    );
    if (!n) throw new CompetitionError('通知不存在或无权访问', 404);
  }
  const { limit, cursor } = pagination(search);
  const rows = await query(
    "SELECT t.id,t.name,ct.joined_at FROM teams t INNER JOIN competition_teams ct ON ct.team_id=t.id WHERE ct.competition_id=? AND ct.status='active' AND t.dissolved_at IS NULL ORDER BY t.id",
    [competitionId],
  );
  const start = cursor ? rows.findIndex((row) => String(row.id) === cursor) + 1 : 0;
  if (cursor && !start) throw new CompetitionError('分页游标无效');
  const teams = [];
  for (const row of rows.slice(start)) {
    const teamId = String(row.id);
    const members = await teamMembers(teamId, userId);
    const leader = members.find((m) => String(m.role) === 'leader');
    const claim = noticeId
      ? (
          await query(
            'SELECT c.workspace_id,c.claimed_at FROM team_notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.notice_id=? AND c.team_id=?',
            [noticeId, teamId],
          )
        )[0]
      : undefined;
    if ((status === 'claimed' && !claim) || (status === 'unclaimed' && claim)) continue;
    const materialRows = [];
    const submissionRows = [];
    if (claim) {
      const owner = (
        await query('SELECT owner_id FROM user_workspaces WHERE id=?', [String(claim.workspace_id)])
      )[0];
      if (owner) {
        const items = await withOwner(String(owner.owner_id), async () =>
          readMaterialStatuses(await getWorkspace(String(claim.workspace_id))),
        );
        materialRows.push(
          ...items
            .filter((item) => !materialId || item.fieldId === materialId)
            .map((item) => ({
              materialId: item.fieldId,
              label: item.name,
              status: item.status,
              gapReasons: item.gapReasons,
              updatedAt: item.updatedAt,
            })),
        );
        submissionRows.push(...(await submissionVersions(String(claim.workspace_id))));
      }
    }
    if (materialId && !materialRows.length) continue;
    if (status === 'gap' && !materialRows.some((item) => item.gapReasons.length)) continue;
    if (
      ['not_started', 'preparing', 'uploaded', 'revisions_needed'].includes(status) &&
      !materialRows.some((item) => item.status === status)
    )
      continue;
    if (
      (status === 'pending' || status === 'reviewed') &&
      !submissionRows.some(
        (item) => item.status === (status === 'pending' ? 'submitted' : 'reviewed'),
      )
    )
      continue;
    if (status === 'submitted' && submissionRows.length === 0) continue;
    const roster = [];
    for (const member of members) {
      const receipt = noticeId
        ? (
            await query(
              'SELECT read_at,confirmed_at FROM team_notice_receipts WHERE notice_id=? AND team_id=? AND user_id=?',
              [noticeId, teamId, member.userId],
            )
          )[0]
        : undefined;
      roster.push({
        ...member,
        studentNumber: member.studentNumber ?? '',
        readAt: receipt?.read_at ? iso(receipt.read_at) : null,
        confirmedAt: receipt?.confirmed_at ? iso(receipt.confirmed_at) : null,
      });
    }
    const leaderView = roster.find((member) => member.memberId === String(leader?.id));
    const leaderInfo = leaderView
      ? {
          memberId: leaderView.memberId,
          userId: leaderView.userId,
          realName: leaderView.realName,
          avatarUrl: leaderView.avatarUrl,
          studentNumber: leaderView.studentNumber,
        }
      : null;
    teams.push({
      id: teamId,
      teamId,
      name: String(row.name),
      teamName: String(row.name),
      leader: leaderInfo,
      leaderName: leaderInfo?.realName ?? '',
      leaderStudentNumber: leaderInfo?.studentNumber ?? '',
      memberCount: roster.length,
      memberLimit: (await teamRule(teamId))?.memberLimit ?? legacyTeamMemberLimit,
      hasLeader: Boolean(leaderInfo),
      canApplyLeader: false,
      status: 'active',
      joinedAt: iso(row.joined_at),
      claimStatus: claim ? 'claimed' : 'unclaimed',
      members: roster,
      materials: materialRows,
      latestSubmission: submissionRows[0] ?? null,
      packSubmissions: submissionRows,
      claimedAt: claim ? iso(claim.claimed_at) : null,
    });
    if (teams.length > limit) break;
  }
  return {
    teams: teams.slice(0, limit),
    nextCursor: teams.length > limit ? teams[limit - 1].teamId : null,
  };
}

async function competitionReviewQueue(
  competitionId: string,
  search: URLSearchParams,
  userId: string,
) {
  await competitionAccess(competitionId, userId);
  const status = search.get('status') || 'pending';
  if (!['pending', 'reviewed', 'all'].includes(status))
    throw new CompetitionError('审核状态筛选无效');
  const { limit, cursor } = pagination(search);
  const rows = await query(
    `SELECT v.pack_id,v.workspace_id,v.state AS status,v.version AS submitted_version,v.created_at AS submitted_at,v.body,
    c.notice_id,c.team_id,t.name AS team_name,n.title AS notice_title,leader.real_name AS leader_name,
    ${approvedAvatarIdFor('leader.user_id', true)} AS leader_avatar_id
    FROM pack_versions v INNER JOIN user_workspaces w ON w.id=v.workspace_id AND w.owner_id=v.owner_id
    INNER JOIN team_notice_claims c ON c.workspace_id=v.workspace_id
    INNER JOIN competition_notices n ON n.notice_id=c.notice_id
    INNER JOIN competition_teams ct ON ct.competition_id=n.competition_id AND ct.team_id=c.team_id AND ct.status='active'
    INNER JOIN teams t ON t.id=c.team_id AND t.dissolved_at IS NULL
    LEFT JOIN team_members leader ON leader.team_id=t.id AND leader.role='leader'
    WHERE n.competition_id=? AND ${latestSubmission} ORDER BY v.created_at DESC,v.pack_id`,
    [userId, competitionId],
  );
  const filtered = rows.filter(
    (r) =>
      status === 'all' ||
      (status === 'reviewed' ? String(r.status) === 'reviewed' : String(r.status) === 'submitted'),
  );
  const index = cursor ? filtered.findIndex((r) => String(r.pack_id) === cursor) + 1 : 0;
  if (cursor && !index) throw new CompetitionError('分页游标无效');
  const page = filtered.slice(Math.max(0, index), Math.max(0, index) + limit + 1);
  const submissions = [];
  for (const row of page.slice(0, limit)) {
    const [annotation] = await query(
      "SELECT COUNT(*) AS n,MAX(created_at) AS latest,MAX(CASE WHEN author_role='teacher' THEN created_at END) AS reviewed_at FROM pack_annotations WHERE pack_id=? AND version=?",
      [String(row.pack_id), Number(row.submitted_version)],
    );
    submissions.push({
      workspaceId: String(row.workspace_id),
      packId: String(row.pack_id),
      packTitle: decode<{ title: string }>(row.body).title,
      version: Number(row.submitted_version),
      teamId: String(row.team_id),
      teamName: String(row.team_name),
      leaderName: row.leader_name ? unseal(String(row.leader_name)).toString() : '',
      leaderAvatarUrl: avatarUrl(row.leader_avatar_id),
      noticeId: String(row.notice_id),
      noticeTitle: String(row.notice_title),
      submittedAt: iso(row.submitted_at),
      status: String(row.status) === 'reviewed' ? 'reviewed' : 'pending',
      annotationCount: Number(annotation?.n || 0),
      latestAnnotationAt: annotation?.latest ? iso(annotation.latest) : null,
      reviewedAt: annotation?.reviewed_at ? iso(annotation.reviewed_at) : null,
    });
  }
  return {
    submissions,
    pendingCount: rows.filter((row) => row.status === 'submitted').length,
    reviewedCount: rows.filter((row) => row.status === 'reviewed').length,
    nextCursor: page.length > limit ? String(page[limit - 1].pack_id) : null,
  };
}

export async function handleCompetitionRequest(
  request: Request,
  parts: string[],
  userId = currentOwnerId(),
): Promise<Response | null> {
  const [resource, id, action, target] = parts;
  const method = request.method;
  const body = async () => {
    try {
      return await request.clone().json();
    } catch {
      throw new CompetitionError('请求正文无效');
    }
  };
  const search = new URL(request.url).searchParams;
  try {
    const teacherCompetition =
      resource === 'competitions' &&
      id !== 'mine' &&
      id !== 'join' &&
      action !== 'notices' &&
      !(action === 'teams' && target && method === 'DELETE');
    if ((resource === 'teacher' && id !== 'apply') || teacherCompetition)
      await requireTeacher(userId);
    const maxParts = (
      { competitions: 4, teams: 4, notices: 3, teacher: 4 } as Record<string, number>
    )[resource];
    if (
      maxParts &&
      (parts.length > maxParts ||
        (target &&
          !(
            (resource === 'teacher' && id === 'competitions') ||
            (resource === 'teams' && ['members', 'teachers', 'invitations'].includes(action)) ||
            (resource === 'competitions' && ['teachers', 'teams'].includes(action))
          )))
    )
      return null;
    if (resource === 'competitions' && !id && method === 'GET') {
      await syncAdvisedCompetitions(userId);
      return json({ competitions: await listCompetitions(userId) });
    }
    if (resource === 'competitions' && !id && method === 'POST')
      return json({ competition: await createCompetition(await body(), userId) }, 201);
    if (resource === 'competitions' && id === 'mine' && method === 'GET') {
      const rows = await query(
        'SELECT c.id,c.name,ct.team_id,tm.name AS team_name,roster.role FROM competition_teams ct INNER JOIN competitions c ON c.id=ct.competition_id INNER JOIN team_members roster ON roster.team_id=ct.team_id AND roster.user_id=? INNER JOIN teams tm ON tm.id=ct.team_id WHERE ct.status=? ORDER BY ct.joined_at DESC',
        [userId, 'active'],
      );
      return json({
        competitions: await Promise.all(
          rows.map(async (row) => ({
            id: String(row.id),
            name: String(row.name),
            teamId: String(row.team_id),
            teamName: String(row.team_name),
            myRole: String(row.role),
            notices: await listCompetitionNotices(String(row.id), userId, String(row.team_id)),
          })),
        ),
      });
    }
    if (resource === 'teacher' && id === 'context' && method === 'GET') {
      await syncAdvisedCompetitions(userId);
      const competitions = await listCompetitions(userId);
      const [user] = await query(
        `SELECT username,${approvedAvatarIdFor('u.id')} AS avatar_id FROM users u WHERE id=?`,
        [userId],
      );
      const classes = await legacyTeacherClasses(userId);
      return json({
        user: {
          id: userId,
          username: String(user?.username || ''),
          avatarUrl: avatarUrl(user?.avatar_id),
          isAdmin: await isSiteAdministrator(userId),
          ...(await teacherStatusFor(userId)),
        },
        capabilities: {
          canCreateCompetition: true,
          canCreateClass: true,
          canPublish: competitions.length > 0 || classes.length > 0,
        },
        competitions,
        advisedTeams: await advisedTeams(userId),
        classes,
      });
    }
    if (
      resource === 'teacher' &&
      id === 'competitions' &&
      action &&
      target === 'dashboard' &&
      method === 'GET'
    )
      return json(await competitionDashboard(action, new URL(request.url).searchParams, userId));
    if (
      resource === 'teacher' &&
      id === 'competitions' &&
      action &&
      target === 'teams' &&
      method === 'GET'
    )
      return json(await competitionTeams(action, new URL(request.url).searchParams, userId));
    if (
      resource === 'teacher' &&
      id === 'competitions' &&
      action &&
      target === 'review-queue' &&
      method === 'GET'
    )
      return json(await competitionReviewQueue(action, new URL(request.url).searchParams, userId));
    if (resource === 'competitions' && id === 'join' && method === 'POST')
      return json(await joinCompetition(await body(), userId), 201);
    if (resource === 'competitions' && id && action === 'notices' && method === 'GET')
      return json({
        notices: await listCompetitionNotices(id, userId, search.get('teamId') ?? undefined),
      });
    if (resource === 'notices' && id) {
      const [notice] = await query('SELECT * FROM competition_notices WHERE notice_id=?', [id]);
      if (notice && action === 'claim' && method === 'POST') {
        const claimed = await claimCompetitionNotice(id, await body(), userId);
        return json(claimed, claimed.created ? 201 : 200);
      }
      if (
        notice &&
        ((!action && method === 'GET') || (action === 'confirm' && method === 'POST'))
      ) {
        const confirm = method === 'POST';
        const input = confirm
          ? z
              .object({
                teamId: z.string().uuid().optional(),
                workspaceId: z.string().uuid().optional(),
              })
              .strict()
              .parse(await body())
          : { teamId: search.get('teamId') ?? undefined };
        const teamId =
          input.teamId ??
          (input.workspaceId
            ? (
                await query(
                  'SELECT team_id FROM team_notice_claims WHERE notice_id=? AND workspace_id=?',
                  [id, input.workspaceId],
                )
              )[0]?.team_id
            : null) ??
          (
            await query(
              "SELECT ct.team_id FROM competition_teams ct INNER JOIN team_members m ON m.team_id=ct.team_id AND m.user_id=? WHERE ct.competition_id=? AND ct.status='active' ORDER BY ct.joined_at,ct.team_id",
              [userId, String(notice.competition_id)],
            )
          )[0]?.team_id;
        if (!teamId) throw new CompetitionError('通知不存在或无权访问', 404);
        return await transaction(async () => {
          await lockTeam(String(teamId));
          await activeParticipation(String(notice.competition_id), String(teamId), userId);
          const [claim] = await query(
            'SELECT c.workspace_id FROM team_notice_claims c INNER JOIN user_workspaces w ON w.id=c.workspace_id WHERE c.notice_id=? AND c.team_id=?',
            [id, String(teamId)],
          );
          if (
            confirm &&
            (!claim || (input.workspaceId && input.workspaceId !== claim.workspace_id))
          )
            throw new CompetitionError('通知不存在或未领取', 404);
          const receipt = await recordReceipt(id, String(teamId), userId, confirm);
          if (confirm)
            return json({
              ...receipt,
              workspaceId: String(claim.workspace_id),
            });
          const [row] = await query(
            'SELECT body FROM competition_notice_bodies WHERE notice_id=?',
            [id],
          );
          if (!row) throw new CompetitionError('通知不存在', 404);
          const snapshot = decode<Awaited<ReturnType<typeof sourceSnapshot>>>(row.body);
          const documents = snapshot.documents.map(({ path: _path, ...document }) => document);
          return json({
            notice: {
              ...noticeView(notice),
              authorName: await competitionNoticeAuthor(id, String(notice.competition_id)),
            },
            fields: snapshot.fields,
            documents,
            tasks: snapshot.tasks,
            ...receipt,
          });
        });
      }
    }
    if (resource === 'teacher' && id === 'notices' && !action && method === 'POST') {
      const input = await body();
      if (input?.classId && !input.competitionId) return null;
      return json({ notice: await publishCompetitionNotice(input, userId) }, 201);
    }
    if (resource === 'teacher' && id === 'notices' && !action && method === 'GET') {
      if (search.has('classId')) return null;
      const competitionId = search.get('competitionId');
      if (competitionId) await competitionAccess(competitionId, userId);
      const rows = competitionId
        ? await query(
            'SELECT * FROM competition_notices WHERE competition_id=? ORDER BY created_at DESC',
            [competitionId],
          )
        : await query(
            `SELECT n.* FROM competition_notices n INNER JOIN competitions c ON c.id=n.competition_id WHERE ${managesCompetition('c')} ORDER BY n.created_at DESC`,
            competitionManagerParams(userId),
          );
      return json({
        notices: [
          ...rows.map(noticeView),
          ...(competitionId ? [] : await listTeacherNotices(undefined, userId)),
        ],
      });
    }
    if (resource === 'teacher' && id === 'templates' && !action && method === 'GET') {
      if (search.has('classId')) return null;
      const competitionId = search.get('competitionId');
      if (competitionId) await competitionAccess(competitionId, userId);
      const rows = competitionId
        ? await query(
            'SELECT * FROM competition_notice_templates WHERE competition_id=? ORDER BY created_at DESC',
            [competitionId],
          )
        : await query(
            `SELECT t.* FROM competition_notice_templates t INNER JOIN competitions c ON c.id=t.competition_id WHERE ${managesCompetition('c')} ORDER BY t.created_at DESC`,
            competitionManagerParams(userId),
          );
      return json({
        templates: [
          ...rows.map((row) => ({
            id: String(row.id),
            competitionId: String(row.competition_id),
            name: String(row.name),
            createdAt: iso(row.created_at),
          })),
          ...(competitionId ? [] : await listNoticeTemplates(undefined, userId)),
        ],
      });
    }
    if (resource === 'teacher' && id === 'templates' && !action && method === 'POST') {
      const payload = await body();
      if (payload?.classId && !payload.competitionId) return null;
      const input = z
        .object({
          competitionId: z.string().uuid(),
          workspaceId: z.string().uuid(),
          name: z.string().trim().min(1).max(160),
        })
        .strict()
        .parse(payload);
      await competitionAccess(input.competitionId, userId);
      const snapshot = await sourceSnapshot(input.workspaceId, userId);
      const id = randomUUID();
      const created = now();
      await query(
        'INSERT INTO competition_notice_templates (id,competition_id,name,body,created_by,created_at) VALUES (?,?,?,?,?,?)',
        [id, input.competitionId, input.name, seal(JSON.stringify(snapshot)), userId, created],
      );
      return json(
        {
          template: {
            id,
            competitionId: input.competitionId,
            name: input.name,
            createdAt: iso(created),
          },
        },
        201,
      );
    }
    if (
      resource === 'teacher' &&
      id === 'templates' &&
      action &&
      parts.length === 3 &&
      method === 'PATCH'
    ) {
      const [existing] = await query(
        'SELECT competition_id,name,body,created_at FROM competition_notice_templates WHERE id=?',
        [action],
      );
      if (!existing) throw new CompetitionError('模板不存在或无权访问', 404);
      await competitionAccess(String(existing.competition_id), userId);
      const input = z
        .object({
          name: z.string().trim().min(1).max(160).optional(),
          workspaceId: z.string().uuid().optional(),
        })
        .strict()
        .parse(await body());
      const snapshot = input.workspaceId
        ? seal(JSON.stringify(await sourceSnapshot(input.workspaceId, userId)))
        : String(existing.body);
      const name = input.name ?? String(existing.name);
      await query('UPDATE competition_notice_templates SET name=?,body=? WHERE id=?', [
        name,
        snapshot,
        action,
      ]);
      return json({
        template: {
          id: action,
          competitionId: String(existing.competition_id),
          name,
          createdAt: iso(existing.created_at),
        },
      });
    }
    if (
      resource === 'teacher' &&
      id === 'templates' &&
      action &&
      parts.length === 3 &&
      method === 'DELETE'
    ) {
      const [existing] = await query(
        'SELECT competition_id FROM competition_notice_templates WHERE id=?',
        [action],
      );
      if (!existing) throw new CompetitionError('模板不存在或无权访问', 404);
      await competitionAccess(String(existing.competition_id), userId);
      await query('DELETE FROM competition_notice_templates WHERE id=?', [action]);
      return json({ deleted: true });
    }
    if (
      resource === 'teacher' &&
      id === 'notices' &&
      action === 'from-template' &&
      method === 'POST'
    )
      return json({ notice: await publishCompetitionNotice(await body(), userId, true) }, 201);
    if (
      resource === 'teacher' &&
      id === 'notices' &&
      action &&
      parts.length === 3 &&
      ['GET', 'PATCH', 'DELETE'].includes(method)
    ) {
      const [notice] = await query('SELECT * FROM competition_notices WHERE notice_id=?', [action]);
      if (!notice) throw new CompetitionError('通知不存在或无权访问', 404);
      await competitionAccess(String(notice.competition_id), userId);
      const authorName = await competitionNoticeAuthor(action, String(notice.competition_id));
      if (method === 'GET') return json({ notice: { ...noticeView(notice), authorName } });
      if (method === 'PATCH') {
        const patch = publication
          .pick({ title: true, dueAt: true, requirePack: true })
          .parse(await body());
        const updated = noticeView(notice);
        Object.assign(updated, patch);
        await query(
          'UPDATE competition_notices SET title=?,due_at=?,require_pack=? WHERE notice_id=?',
          [
            updated.title,
            updated.dueAt ? Date.parse(updated.dueAt) : null,
            updated.requirePack ? 1 : 0,
            action,
          ],
        );
        return json({ notice: { ...updated, authorName } });
      }
      await transaction(async () => {
        await query('DELETE FROM competition_notice_bodies WHERE notice_id=?', [action]);
        await query('DELETE FROM competition_notice_authors WHERE notice_id=?', [action]);
        await query('DELETE FROM competition_notices WHERE notice_id=?', [action]);
      });
      return json({ deleted: true });
    }
    if (resource === 'competitions' && id && action === 'invitations' && method === 'POST') {
      const access = await competitionAccess(id, userId);
      if (access.automatic) throw new CompetitionError('指导比赛由共享事项同步入赛和协管', 409);
      const input = z
        .object({
          role: z.enum(['team', 'teacher']),
          expiresInHours: z.number().int().min(1).max(720).optional(),
          maxUses: z.number().int().min(1).max(100).optional(),
        })
        .strict()
        .parse(await body());
      return json(
        {
          invitation: await issueInvitation(
            'competition',
            id,
            userId,
            { expiresInHours: input.expiresInHours, maxUses: input.maxUses },
            input.role,
          ),
        },
        201,
      );
    }
    if (resource === 'competitions' && id && action === 'teachers') {
      const access = await competitionAccess(id, userId);
      if (!target && method === 'GET') {
        const ownerId = String(access.row.manager_id);
        const teachers = access.automatic
          ? await query(
              `SELECT tt.teacher_user_id AS user_id,MIN(tt.added_at) AS joined_at,u.username
               FROM competition_teams ct INNER JOIN teams t ON t.id=ct.team_id AND t.dissolved_at IS NULL
               INNER JOIN team_teachers tt ON tt.team_id=t.id INNER JOIN users u ON u.id=tt.teacher_user_id
               WHERE ct.competition_id=? AND ct.status='active' AND tt.teacher_user_id<>?
               GROUP BY tt.teacher_user_id,u.username ORDER BY joined_at,tt.teacher_user_id`,
              [id, ownerId],
            )
          : await query(
              'SELECT cc.user_id,cc.joined_at,u.username FROM competition_collaborators cc LEFT JOIN users u ON u.id=cc.user_id WHERE cc.competition_id=? ORDER BY cc.joined_at',
              [id],
            );
        const [owner] = await query('SELECT username FROM users WHERE id=?', [ownerId]);
        return json({
          teachers: [
            {
              userId: ownerId,
              username: String(owner?.username ?? ''),
              role: 'owner',
              joinedAt: iso(access.row.created_at),
            },
            ...teachers.map((item) => ({
              userId: String(item.user_id),
              username: String(item.username ?? ''),
              role: 'collaborator',
              joinedAt: iso(item.joined_at),
            })),
          ],
        });
      }
      if (target && method === 'DELETE' && access.role === 'owner') {
        if (access.automatic) throw new CompetitionError('请在队伍中调整指导教师关系', 409);
        await transaction(async () => {
          const [teacher] = await query(
            'SELECT user_id FROM competition_collaborators WHERE competition_id=? AND user_id=?',
            [id, target],
          );
          if (!teacher) throw new CompetitionError('协作教师不存在', 404);
          await query(
            'DELETE FROM invitations WHERE scope_type=? AND scope_id=? AND created_by=?',
            ['competition', id, target],
          );
          await query(
            'DELETE FROM competition_collaborators WHERE competition_id=? AND user_id=?',
            [id, target],
          );
        });
        return json({ removed: true });
      }
      throw new CompetitionError('接口不存在或无权访问', 404);
    }
    if (resource === 'competitions' && id && action === 'teams') {
      if (!target && method === 'GET') return json(await competitionTeams(id, search, userId));
      if (target && method === 'DELETE') {
        if ((await teamRule(target))?.competitionId === id)
          return json(await removeTeacherTeam(id, target, userId));
        await accountChange(async () => {
          await requireAccountActive(userId);
          await lockTeam(target);
          const membership = await teamRole(target, userId);
          if (membership?.role !== 'leader') {
            await requireTeacher(userId);
            await competitionAccess(id, userId);
          }
          const [entry] = await query(
            `SELECT ct.id,ac.competition_id AS advised_id FROM competition_teams ct
             LEFT JOIN advised_competitions ac ON ac.competition_id=ct.competition_id
             WHERE ct.competition_id=? AND ct.team_id=? AND ct.status='active'`,
            [id, target],
          );
          if (!entry) throw new CompetitionError('参赛队伍不存在', 404);
          if (entry.advised_id) throw new CompetitionError('指导比赛的参赛关系由共享事项同步', 409);
          await query("UPDATE competition_teams SET status='left' WHERE id=?", [String(entry.id)]);
          await refreshWorkspaceRostersForTeam(target);
        });
        return json({ removed: true });
      }
    }
    if (resource === 'competitions' && id && !action && parts.length === 2) {
      const access = await competitionAccess(id, userId);
      if (method === 'GET')
        return json({
          competition: (await listCompetitions(userId)).find((item) => item.id === id),
        });
      if (method === 'PATCH') {
        const input = z
          .object({
            name: nameInput.optional(),
            description: descriptionInput.optional(),
            allowMultipleTeams: z.boolean().optional(),
          })
          .strict()
          .parse(await body());
        if (access.automatic && input.name && input.name !== access.row.name)
          throw new CompetitionError('比赛名称由共享事项标题同步', 409);
        await accountChange(async () => {
          await requireAccountActive(userId);
          const current = await competitionAccess(id, userId);
          if (input.allowMultipleTeams !== undefined)
            await setCompetitionRule(id, input.allowMultipleTeams);
          await query('UPDATE competitions SET name=?,description=?,updated_at=? WHERE id=?', [
            input.name ?? String(current.row.name),
            input.description ?? String(current.row.description ?? ''),
            now(),
            id,
          ]);
        });
        return json({
          competition: (await listCompetitions(userId)).find((item) => item.id === id),
        });
      }
      if (method === 'DELETE' && access.role === 'owner') {
        const archived = await accountChange(async () => {
          await requireAccountActive(userId);
          const current = await competitionAccess(id, userId);
          if (current.role !== 'owner') throw new CompetitionError('比赛不存在或无权访问', 404);
          if (current.automatic)
            await query('UPDATE advised_competitions SET dismissed=1 WHERE competition_id=?', [id]);
          const [retained] = await query(
            `SELECT ct.id FROM competition_teams ct
            WHERE ct.competition_id=? AND (ct.status='archived'
            OR EXISTS(SELECT 1 FROM teacher_created_teams tt WHERE tt.team_id=ct.team_id)
            OR EXISTS(SELECT 1 FROM team_workspaces w JOIN pack_versions v ON v.workspace_id=w.workspace_id
              WHERE w.team_id=ct.team_id AND v.state IN ('submitted','reviewed'))) LIMIT 1`,
            [id],
          );
          if (retained) {
            await archiveCompetition(id, await databaseTime());
            return true;
          }
          await query("UPDATE competition_teams SET status='left' WHERE competition_id=?", [id]);
          await query('DELETE FROM competition_collaborators WHERE competition_id=?', [id]);
          await query('DELETE FROM invitations WHERE scope_type=? AND scope_id=?', [
            'competition',
            id,
          ]);
          await query('DELETE FROM competitions WHERE id=?', [id]);
          await query('DELETE FROM competition_account_rules WHERE competition_id=?', [id]);
          return false;
        });
        return json({ deleted: true, ...(archived ? { archived: true } : {}) });
      }
      throw new CompetitionError('接口不存在或无权访问', 404);
    }
    if (resource === 'teams' && !id && method === 'POST')
      return json(await createTeam(await body(), userId), 201);
    if (resource === 'teams' && !id && method === 'GET') {
      const rows = await query(
        'SELECT t.id,t.name,m.role,m.joined_at FROM team_members m INNER JOIN teams t ON t.id=m.team_id WHERE m.user_id=? AND t.dissolved_at IS NULL ORDER BY m.joined_at DESC',
        [userId],
      );
      const teams = [];
      for (const row of rows) {
        const competitions = await query(
          'SELECT c.id,c.name,ct.status,ct.joined_at FROM competition_teams ct INNER JOIN competitions c ON c.id=ct.competition_id WHERE ct.team_id=? AND ct.status=?',
          [String(row.id), 'active'],
        );
        const count = await query('SELECT COUNT(*) AS n FROM team_members WHERE team_id=?', [
          String(row.id),
        ]);
        teams.push({
          id: String(row.id),
          name: String(row.name),
          myRole: String(row.role),
          memberCount: Number(count[0]?.n || 0),
          memberLimit: (await teamRule(String(row.id)))?.memberLimit ?? legacyTeamMemberLimit,
          ...(await leaderAvailability(String(row.id), true)),
          competitions: competitions.map((item) => ({
            id: String(item.id),
            name: String(item.name),
            status: String(item.status),
            joinedAt: iso(item.joined_at),
          })),
        });
      }
      return json({ teams });
    }
    if (resource === 'teams' && id === 'join' && method === 'POST')
      return json({ membership: await joinTeam(await body(), userId) }, 201);
    if (
      resource === 'teams' &&
      id &&
      action === 'invitations' &&
      ((!target && ['GET', 'POST'].includes(method)) || (target && method === 'DELETE'))
    ) {
      const input = method === 'POST' ? await body() : null;
      return await accountChange(async () => {
        await requireAccountActive(userId);
        await lockTeam(id);
        const membership = await teamRole(id, userId);
        if (membership?.role !== 'leader' && !(await teacherManagesTeam(id, userId))) {
          if (membership && (await leaderAvailability(id, true)).canApplyLeader)
            throw leaderRequired();
          throw new CompetitionError('队伍不存在或无权访问', 404);
        }
        if (method === 'POST')
          return json({ invitation: await issueInvitation('team', id, userId, input) }, 201);
        if (method === 'GET') {
          const invitations = await query(
            `SELECT id,expires_at,max_uses,uses,created_at FROM invitations
            WHERE scope_type='team' AND scope_id=? AND expires_at>? AND uses<max_uses
            ORDER BY created_at DESC,id LIMIT 100`,
            [id, now()],
          );
          return json({
            invitations: invitations.map((row) => ({
              id: String(row.id),
              expiresAt: iso(row.expires_at),
              maxUses: Number(row.max_uses),
              uses: Number(row.uses),
              createdAt: iso(row.created_at),
            })),
          });
        }
        const [invitation] = await query(
          "SELECT id FROM invitations WHERE id=? AND scope_type='team' AND scope_id=?",
          [target, id],
        );
        if (!invitation) throw new CompetitionError('邀请码不存在或无权访问', 404);
        await query("DELETE FROM invitations WHERE id=? AND scope_type='team' AND scope_id=?", [
          target,
          id,
        ]);
        return json({ revoked: true });
      });
    }
    if (resource === 'teams' && id && action === 'transfer-leader' && method === 'POST') {
      const { memberId } = z
        .object({ memberId: z.string().uuid() })
        .strict()
        .parse(await body());
      await accountChange(async () => {
        await requireAccountActive(userId);
        await lockTeam(id);
        const membership = await teamRole(id, userId);
        if (membership?.role !== 'leader') throw new CompetitionError('队伍不存在或无权访问', 404);
        const [next] = await query('SELECT user_id FROM team_members WHERE id=? AND team_id=?', [
          memberId,
          id,
        ]);
        if (!next) throw new CompetitionError('队伍成员不存在', 404);
        await requireAccountActive(String(next.user_id));
        await query("UPDATE team_members SET role='member' WHERE team_id=? AND user_id=?", [
          id,
          userId,
        ]);
        await query("UPDATE team_members SET role='leader' WHERE team_id=? AND id=?", [
          id,
          memberId,
        ]);
        await linkUnassignedWorkspaces(String(next.user_id));
        await refreshWorkspaceRostersForTeam(id);
        await notifyLeaderChange(id, userId, userId, String(next.user_id));
        await query(
          "DELETE FROM invitations WHERE scope_type='team' AND scope_id=? AND created_by=?",
          [id, userId],
        );
      });
      return json({ teamId: id, leaderMemberId: memberId });
    }
    if (resource === 'teams' && id && !action && method === 'GET') {
      const mine = await teamRole(id, userId);
      if (!mine) throw new CompetitionError('队伍不存在或无权访问', 404);
      const [team] = await query(
        'SELECT id,name,created_at FROM teams WHERE id=? AND dissolved_at IS NULL',
        [id],
      );
      if (!team) throw new CompetitionError('队伍不存在或已解散', 404);
      const members = await teamMembers(id, userId);
      const leader = members.find((member) => member.role === 'leader') ?? null;
      return json({
        team: {
          id,
          name: String(team.name),
          myRole: String(mine.role),
          memberCount: members.length,
          memberLimit: (await teamRule(id))?.memberLimit ?? legacyTeamMemberLimit,
          leader,
          ...(await leaderAvailability(id, true)),
          createdAt: iso(team.created_at),
          teachers: await teamTeachers(id, userId),
          members: members.map((member) => ({
            ...member,
            displayName: member.username
              ? `${member.realName}（@${member.username}）`
              : member.displayName,
          })),
        },
      });
    }
    if (resource === 'teams' && id && action === 'teachers' && !target && method === 'POST') {
      const input = await body();
      return json(
        await accountChange(async () => {
          await requireAccountActive(userId);
          await lockTeam(id);
          if ((await teamRole(id, userId))?.role !== 'leader')
            throw new CompetitionError('队伍不存在或无权管理指导教师', 404);
          return addTeamTeacher(id, userId, input);
        }),
        201,
      );
    }
    if (resource === 'teams' && id && action === 'teachers' && target && method === 'DELETE') {
      await accountChange(async () => {
        await requireAccountActive(userId);
        await lockTeam(id);
        const teacherId = target === 'me' ? userId : z.uuid().parse(target);
        if (target !== 'me' && (await teamRole(id, userId))?.role !== 'leader')
          throw new CompetitionError('队伍不存在或无权管理指导教师', 404);
        const [relation] = await query(
          'SELECT teacher_user_id FROM team_teachers WHERE team_id=? AND teacher_user_id=?',
          [id, teacherId],
        );
        if (!relation) throw new CompetitionError('指导关系不存在', 404);
        await query('DELETE FROM team_teachers WHERE team_id=? AND teacher_user_id=?', [
          id,
          teacherId,
        ]);
        await detachAdvisedCompetitions(id);
      });
      return json({ removed: true });
    }
    if (resource === 'teams' && id && !action && method === 'PATCH') {
      const { name } = z
        .object({ name: nameInput })
        .strict()
        .parse(await body());
      await transaction(async () => {
        await lockTeam(id);
        const membership = await teamRole(id, userId);
        if (membership?.role !== 'leader') throw new CompetitionError('队伍不存在或无权访问', 404);
        if (await teamRule(id)) throw new AccountError('教师创建的队伍不可改名', 403, 'FORBIDDEN');
        await query('UPDATE teams SET name=? WHERE id=?', [name, id]);
      });
      return json({ team: { id, name, myRole: 'leader' } });
    }
    if (resource === 'teams' && id && action === 'members' && target && method === 'DELETE') {
      await removeTeamMember(id, userId, target);
      return json({ removed: true });
    }
    if (resource === 'teams' && id && action === 'leave' && method === 'DELETE') {
      await removeTeamMember(id, userId);
      return json({ left: true });
    }
    if (resource === 'teams' && id && !action && method === 'DELETE') {
      const rule = await teamRule(id);
      if (rule) {
        const { archived } = await removeTeacherTeam(rule.competitionId, id, userId, true);
        return json({ dissolved: true, archived });
      }
      await accountChange(async () => {
        await requireAccountActive(userId);
        await lockTeam(id);
        const membership = await teamRole(id, userId);
        if (membership?.role !== 'leader') throw new CompetitionError('队伍不存在或无权访问', 404);
        await query('UPDATE teams SET dissolved_at=? WHERE id=?', [now(), id]);
        await query("UPDATE competition_teams SET status='left' WHERE team_id=?", [id]);
        await refreshWorkspaceRostersForTeam(id);
        await unlinkDissolvedTeamWorkspaces(id);
        await query("DELETE FROM invitations WHERE scope_type='team' AND scope_id=?", [id]);
      });
      return json({ dissolved: true });
    }
    return null;
  } catch (error) {
    if (error instanceof AccountError) return accountErrorResponse(error);
    if (error instanceof CompetitionError || error instanceof TeacherAuthError)
      return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return json({ error: '请求字段无效' }, 400);
    throw error;
  }
}
