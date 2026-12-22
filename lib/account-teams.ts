import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contactHash, decodeStored, seal } from './crypto.ts';
import { organizationHash, studentNumberHash } from './account-schema.ts';
import {
  AccountError,
  accountChange,
  accountJson,
  databaseTime,
  disambiguate,
  forbidden,
  identityAudit,
  identityRequired,
  identityView,
  notFound,
  numberSchema,
  organizationNodes,
  requireAccountActive,
  visibleMember,
} from './account-identity.ts';
import { readJson } from './api-errors.ts';
import { competitionManagerParams, managesCompetition } from './advised-competitions.ts';
import { teacherStatusFor } from './teacher-auth.ts';
import { rateLimit } from './auth.ts';
import { query, refreshWorkspaceRostersForTeam } from './store.ts';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';

const conflict = (code: string, message: string, details?: unknown) =>
  new AccountError(message, 409, code, details);
const crossSchool = () => new AccountError('不能跨校查看或加入队伍', 403, 'CROSS_SCHOOL');
export const leaderRequired = () => new AccountError('需要先申请队长', 403, 'LEADER_REQUIRED');
const selectionSchema = z
  .object({
    classId: z.uuid().optional(),
    studentNumbers: z.array(numberSchema).max(300).optional(),
  })
  .strict()
  .refine((input) => Boolean(input.classId || input.studentNumbers?.length));
type Selection = z.infer<typeof selectionSchema>;
const limitSchema = z.number().int().min(1).max(100);
export const legacyTeamMemberLimit = 100;
type Student = Omit<Awaited<ReturnType<typeof visibleMember>>, 'studentNumber'> & {
  studentNumber: string;
  avatarUrl: string | null;
};
type TeamRule = { competitionId: string; memberLimit: number; archived: boolean };
type Notification =
  'team_added' | 'team_removed' | 'team_moved' | 'leader_assigned' | 'leader_changed';

export async function teamRule(teamId: string): Promise<TeamRule | null> {
  const [rule] = await query(
    'SELECT competition_id,member_limit,archived_at FROM teacher_created_teams WHERE team_id=?',
    [teamId],
  );
  return rule
    ? {
        competitionId: String(rule.competition_id),
        memberLimit: Number(rule.member_limit),
        archived: rule.archived_at != null,
      }
    : null;
}

export async function competitionRule(id: string) {
  const [row] = await query(
    'SELECT allow_multiple,archived_at FROM competition_account_rules WHERE competition_id=?',
    [id],
  );
  return {
    allowMultipleTeams: Number(row?.allow_multiple ?? 0) === 1,
    archived: row?.archived_at != null,
  };
}

export async function setCompetitionRule(id: string, allowMultipleTeams: boolean) {
  if (!allowMultipleTeams) {
    const [duplicate] = await query(
      `SELECT m.user_id FROM team_members m
      JOIN teams t ON t.id=m.team_id AND t.dissolved_at IS NULL
      JOIN competition_teams ct ON ct.team_id=m.team_id AND ct.status='active'
      WHERE ct.competition_id=? GROUP BY m.user_id HAVING COUNT(*)>1 LIMIT 1`,
      [id],
    );
    if (duplicate) throw conflict('MULTIPLE_TEAMS_DISABLED', '已有学生参加多支队伍，请先调队');
  }
  await query(
    (process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE') +
      ' INTO competition_account_rules (competition_id,allow_multiple) VALUES (?,?)',
    [id, Number(allowMultipleTeams)],
  );
  await query('UPDATE competition_account_rules SET allow_multiple=? WHERE competition_id=?', [
    Number(allowMultipleTeams),
    id,
  ]);
}

/** Call inside an account-change transaction. Archived teams keep their workspace links. */
export async function archiveCompetition(id: string, timestamp: number) {
  await query(
    (process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE') +
      ' INTO competition_account_rules (competition_id,allow_multiple) VALUES (?,0)',
    [id],
  );
  await query(
    'UPDATE competition_account_rules SET archived_at=COALESCE(archived_at,?) WHERE competition_id=?',
    [timestamp, id],
  );
  await query(
    "UPDATE competition_teams SET status='archived' WHERE competition_id=? AND status='active'",
    [id],
  );
  await query("DELETE FROM invitations WHERE scope_type='competition' AND scope_id=?", [id]);
  const teams = await query('SELECT team_id FROM teacher_created_teams WHERE competition_id=?', [
    id,
  ]);
  for (const row of teams) {
    const teamId = String(row.team_id);
    await query(
      'UPDATE teacher_created_teams SET archived_at=COALESCE(archived_at,?) WHERE team_id=?',
      [timestamp, teamId],
    );
    await query('UPDATE teams SET dissolved_at=? WHERE id=? AND dissolved_at IS NULL', [
      timestamp,
      teamId,
    ]);
    await query("DELETE FROM invitations WHERE scope_type='team' AND scope_id=?", [teamId]);
    await refreshWorkspaceRostersForTeam(teamId);
  }
}

export async function checkParticipation(
  competitionId: string,
  userId: string,
  teamId: string,
  ignoreTeamId?: string,
) {
  const { allowMultipleTeams, archived } = await competitionRule(competitionId);
  if (archived) throw notFound();
  if (allowMultipleTeams) return;
  const [existing] = await query(
    `SELECT ct.team_id FROM competition_teams ct
    JOIN teams t ON t.id=ct.team_id AND t.dissolved_at IS NULL
    JOIN team_members m ON m.team_id=ct.team_id WHERE ct.competition_id=? AND ct.status='active'
    AND m.user_id=? AND ct.team_id<>? AND ct.team_id<>?`,
    [competitionId, userId, teamId, ignoreTeamId ?? ''],
  );
  if (existing) throw conflict('MULTIPLE_TEAMS_DISABLED', '该学生已参加本比赛的其他队伍');
}

async function identitySchool(userId: string) {
  const [row] = await query('SELECT school_hash FROM account_identities WHERE user_id=?', [userId]);
  return String(row?.school_hash ?? '');
}

async function advisedSchoolHashes(competitionId: string, candidateTeamId: string) {
  const scopedTeams = `SELECT id FROM teams WHERE id=? AND dissolved_at IS NULL
    UNION
    SELECT t.id FROM competition_teams ct JOIN teams t ON t.id=ct.team_id
    WHERE ct.competition_id=? AND ct.status='active' AND t.dissolved_at IS NULL`;
  return query(
    `SELECT i.school_hash FROM (${scopedTeams}) t JOIN team_members m ON m.team_id=t.id
    JOIN account_identities i ON i.user_id=m.user_id WHERE i.school_hash IS NOT NULL
    UNION
    SELECT i.school_hash FROM (${scopedTeams}) t JOIN team_teachers tt ON tt.team_id=t.id
    JOIN account_identities i ON i.user_id=tt.teacher_user_id WHERE i.school_hash IS NOT NULL
    LIMIT 2`,
    [candidateTeamId, competitionId, candidateTeamId, competitionId],
  );
}

/** Validate a new or returning automatic link while holding the account-change lock. */
export async function canLinkAdvisedTeam(competitionId: string, teamId: string) {
  const { allowMultipleTeams, archived } = await competitionRule(competitionId);
  if (archived || (await advisedSchoolHashes(competitionId, teamId)).length > 1) return false;
  if (allowMultipleTeams) return true;
  const [duplicate] = await query(
    `SELECT 1 FROM competition_teams ct
    JOIN teams t ON t.id=ct.team_id AND t.dissolved_at IS NULL
    JOIN team_members m ON m.team_id=ct.team_id
    JOIN team_members candidate ON candidate.user_id=m.user_id AND candidate.team_id=?
    WHERE ct.competition_id=? AND ct.status='active' AND ct.team_id<>? LIMIT 1`,
    [teamId, competitionId, teamId],
  );
  return !duplicate;
}

export async function checkSchools(first: string, second: string, requireBoth = false) {
  const [schoolA, schoolB] = await Promise.all([identitySchool(first), identitySchool(second)]);
  if (requireBoth && (!schoolA || !schoolB)) throw identityRequired();
  if (schoolA && schoolB && schoolA !== schoolB) throw crossSchool();
}

async function checkTeamSchool(userId: string, teamId: string) {
  const school = await identitySchool(userId);
  const [other] = await query(
    `SELECT i.school_hash FROM team_members m
    JOIN account_identities i ON i.user_id=m.user_id
    WHERE m.team_id=? AND i.school_hash IS NOT NULL AND i.school_hash<>?
    UNION SELECT i.school_hash FROM team_teachers t
    JOIN account_identities i ON i.user_id=t.teacher_user_id
    WHERE t.team_id=? AND i.school_hash IS NOT NULL AND i.school_hash<>? LIMIT 1`,
    [teamId, school, teamId, school],
  );
  if (other && !school) throw identityRequired();
  if (other) throw crossSchool();
}

export async function checkTeamEntry(teamId: string, userId: string, ignoreTeamId?: string) {
  await requireAccountActive(userId);
  const [existing] = await query('SELECT id FROM team_members WHERE team_id=? AND user_id=?', [
    teamId,
    userId,
  ]);
  if (existing) throw conflict('ALREADY_MEMBER', '该学生已在此队伍');
  const config = await teamRule(teamId);
  if (config?.archived) throw notFound();
  if (config) {
    const identity = await identityView(userId);
    if (identity.role !== 'student') throw forbidden();
    if (!identity.complete) throw identityRequired();
  }
  const [count] = await query('SELECT COUNT(*) AS n FROM team_members WHERE team_id=?', [teamId]);
  if (Number(count.n) >= (config?.memberLimit ?? legacyTeamMemberLimit))
    throw conflict('TEAM_FULL', '队伍人数已满');
  await checkTeamSchool(userId, teamId);
  const competitions = await query(
    `SELECT c.id,c.owner_id,ac.competition_id AS advised_id FROM competition_teams ct
    JOIN competitions c ON c.id=ct.competition_id
    LEFT JOIN advised_competitions ac ON ac.competition_id=c.id
    WHERE ct.team_id=? AND ct.status='active'`,
    [teamId],
  );
  for (const competition of competitions) {
    if (competition.advised_id) {
      const school = await identitySchool(userId);
      const schools = await advisedSchoolHashes(String(competition.id), teamId);
      if (!school && schools.length) throw identityRequired();
      if (schools.some((row) => row.school_hash !== school)) throw crossSchool();
    } else await checkSchools(String(competition.owner_id), userId, Boolean(config));
    await checkParticipation(String(competition.id), userId, teamId, ignoreTeamId);
  }
}

export async function checkExistingTeamEntry(
  competitionId: string,
  ownerId: string,
  teamId: string,
) {
  const config = await teamRule(teamId);
  if (config && (config.archived || config.competitionId !== competitionId)) throw forbidden();
  const members = await query('SELECT user_id FROM team_members WHERE team_id=?', [teamId]);
  for (const member of members) {
    const userId = String(member.user_id);
    await requireAccountActive(userId);
    await checkSchools(ownerId, userId);
    await checkParticipation(competitionId, userId, teamId);
  }
}

async function managedCompetition(id: string, userId: string, allowAutomatic = false) {
  await requireAccountActive(userId);
  const [competition] = await query(
    `SELECT c.name,c.owner_id,ac.competition_id AS advised_id FROM competitions c
    LEFT JOIN advised_competitions ac ON ac.competition_id=c.id
    WHERE c.id=? AND ${managesCompetition('c')}`,
    [id, ...competitionManagerParams(userId)],
  );
  const automatic = Boolean(competition?.advised_id);
  if (!competition || (automatic && !allowAutomatic)) throw notFound();
  const status = (await teacherStatusFor(userId)).teacherStatus;
  if (
    status !== 'verified' &&
    (automatic || status !== 'pending' || competition.owner_id !== userId)
  )
    throw forbidden();
  if (!automatic) await checkSchools(String(competition.owner_id), userId, true);
  return {
    name: String(competition.name),
    status,
    ownerId: String(competition.owner_id),
    automatic,
  };
}

export async function teacherManagesTeam(id: string, userId: string) {
  const config = await teamRule(id);
  if (!config || config.archived) return false;
  try {
    await managedCompetition(config.competitionId, userId);
    return true;
  } catch (error) {
    if (error instanceof AccountError) return false;
    throw error;
  }
}

async function requireManagedTeam(competitionId: string, teamId: string, advisorId?: string) {
  const rule = await teamRule(teamId);
  const [team] = await query(
    `SELECT t.id FROM teams t JOIN competition_teams ct ON ct.team_id=t.id
    WHERE t.id=? AND t.dissolved_at IS NULL AND ct.competition_id=? AND ct.status='active'`,
    [teamId, competitionId],
  );
  if (!team) throw notFound();
  if (advisorId) {
    const [advisor] = await query(
      'SELECT 1 FROM team_teachers WHERE team_id=? AND teacher_user_id=?',
      [teamId, advisorId],
    );
    // Teacher-created teams keep their own competition's management permissions.
    if (!advisor || rule) throw notFound();
    return { competitionId, memberLimit: legacyTeamMemberLimit, archived: false };
  }
  if (!rule || rule.archived || rule.competitionId !== competitionId) throw notFound();
  return rule;
}

async function rosterContext(userId: string) {
  const identity = await identityView(userId);
  if (identity.role !== 'teacher') throw forbidden();
  if (!identity.complete || !identity.profile.schoolId || !identity.profile.departmentId)
    throw identityRequired();
  return { schoolId: identity.profile.schoolId, departmentId: identity.profile.departmentId };
}

async function rosterClasses(departmentId: string) {
  return (await organizationNodes())
    .filter((node) => node.kind === 'class' && node.active && node.parentId === departmentId)
    .map(({ id, name }) => ({ id, name }));
}

async function studentRows(where: string, params: string[], includePending = false) {
  const rows = await query(
    `SELECT i.user_id,i.complete,i.body,u.username,d.user_id AS pending_id,
      ${approvedAvatarIdFor('i.user_id')} AS avatar_id
    FROM account_identities i JOIN users u ON u.id=i.user_id
    LEFT JOIN teacher_applications a ON a.user_id=u.id LEFT JOIN account_deletions d ON d.user_id=u.id
    WHERE a.user_id IS NULL AND ${where}
    ${includePending ? '' : 'AND i.complete=1 AND d.user_id IS NULL'} ORDER BY i.user_id`,
    params,
  );
  return rows;
}

async function rosterStudent(row: Record<string, unknown>, showAvatar = true): Promise<Student> {
  const profile = decodeStored<{ studentNumber: string }>(row.body);
  return {
    ...(await visibleMember(row)),
    studentNumber: profile.studentNumber,
    avatarUrl: showAvatar ? avatarUrl(row.avatar_id) : null,
  };
}

export async function teacherRoster(userId: string, search: URLSearchParams) {
  await requireAccountActive(userId);
  if ((await teacherStatusFor(userId)).teacherStatus !== 'verified') throw forbidden();
  const context = await rosterContext(userId);
  const classes = await rosterClasses(context.departmentId);
  const number = search.get('studentNumber');
  const classId = search.get('classId');
  if (number && classId)
    throw new AccountError('请选择班级或输入单个完整学号', 400, 'INVALID_INPUT');
  if (classId && !classes.some((item) => item.id === classId)) throw notFound();
  const where = number ? 'i.number_hash=?' : classId ? 'i.class_hash=?' : 'i.department_hash=?';
  const hash = number
    ? studentNumberHash(context.schoolId, numberSchema.parse(number))
    : organizationHash(classId || context.departmentId);
  const rows = await studentRows('i.school_hash=? AND ' + where, [
    organizationHash(context.schoolId),
    hash,
  ]);
  return {
    classes,
    students: disambiguate(await Promise.all(rows.map((row) => rosterStudent(row)))),
  };
}

async function selectionPreview(
  competitionId: string,
  actorId: string,
  status: string,
  selection: Selection,
  teamId: string,
  limit: number,
) {
  const context = await rosterContext(actorId);
  if (selection.classId && status !== 'verified') throw forbidden();
  const classes = selection.classId ? await rosterClasses(context.departmentId) : [];
  if (selection.classId && !classes.some((node) => node.id === selection.classId)) throw notFound();
  const school = organizationHash(context.schoolId);
  const selected = new Map<string, Record<string, unknown>>();
  const notFoundNumbers: string[] = [];
  const conflicts: { studentNumber: string; code: string }[] = [];
  if (selection.classId)
    for (const row of await studentRows(
      'i.school_hash=? AND i.class_hash=?',
      [school, organizationHash(selection.classId)],
      true,
    ))
      selected.set(String(row.user_id), row);
  const numbers = new Set<string>();
  for (const number of selection.studentNumbers ?? []) {
    const key = number.toUpperCase();
    if (numbers.has(key)) {
      conflicts.push({ studentNumber: number, code: 'ALREADY_MEMBER' });
      continue;
    }
    numbers.add(key);
    const [row] = await studentRows(
      'i.school_hash=? AND i.number_hash=?',
      [school, studentNumberHash(context.schoolId, number)],
      true,
    );
    if (!row) notFoundNumbers.push(number);
    else if (selected.has(String(row.user_id)) && !row.pending_id)
      conflicts.push({ studentNumber: number, code: 'ALREADY_MEMBER' });
    else selected.set(String(row.user_id), row);
  }
  const [count] = await query('SELECT COUNT(*) AS n FROM team_members WHERE team_id=?', [teamId]);
  const students: Student[] = [];
  for (const [userId, row] of selected) {
    const profile = decodeStored<{ studentNumber?: string }>(row.body);
    // A pending account is deliberately indistinguishable from a missing number.
    if (row.pending_id) {
      if (profile.studentNumber && numbers.has(profile.studentNumber.toUpperCase()))
        notFoundNumbers.push(profile.studentNumber);
      continue;
    }
    try {
      if (!Number(row.complete)) throw identityRequired();
      if (Number(count.n) + students.length >= limit) throw conflict('TEAM_FULL', '队伍人数已满');
      if (teamId) {
        await checkTeamEntry(teamId, userId);
        await checkTeamStudentNumber(teamId, profile.studentNumber ?? '');
      } else await checkParticipation(competitionId, userId, teamId);
      students.push(await rosterStudent(row, status === 'verified'));
    } catch (error) {
      if (!(error instanceof AccountError)) throw error;
      conflicts.push({ studentNumber: profile.studentNumber ?? '', code: error.code });
    }
  }
  return { students: disambiguate(students), notFound: notFoundNumbers, conflicts };
}

async function notify(
  userId: string,
  competitionId: string,
  teamId: string,
  eventType: Notification,
  message: string,
) {
  await query(
    `INSERT INTO account_notifications (id,user_id,competition_id,team_id,event_type,message,created_at)
    VALUES (?,?,?,?,?,?,?)`,
    [randomUUID(), userId, competitionId, teamId, eventType, message, await databaseTime()],
  );
}

export async function notifyTeamMemberRemoval(
  teamId: string,
  userId: string,
  actorId: string,
  competitionId?: string,
) {
  const id = competitionId ?? (await teamRule(teamId))?.competitionId;
  if (!id || actorId === userId) return;
  const [team] = await query('SELECT name FROM teams WHERE id=?', [teamId]);
  await notify(userId, id, teamId, 'team_removed', `你已从「${team?.name}」移出。`);
}

export async function notifyLeaderChange(
  teamId: string,
  actorId: string,
  previous: string | undefined,
  next: string | undefined,
) {
  const rule = await teamRule(teamId);
  if (!rule || previous === next) return;
  const [team] = await query('SELECT name FROM teams WHERE id=?', [teamId]);
  await identityAudit(actorId, next ?? previous ?? actorId, 'team_leader_changed', {
    teamId,
    previous,
    next,
  });
  if (next)
    await notify(
      next,
      rule.competitionId,
      teamId,
      'leader_assigned',
      `你是「${team?.name}」的队长。`,
    );
  const members = await query('SELECT user_id FROM team_members WHERE team_id=?', [teamId]);
  for (const member of members) {
    const id = String(member.user_id);
    if (id !== next)
      await notify(
        id,
        rule.competitionId,
        teamId,
        'leader_changed',
        next ? `「${team?.name}」已更换队长。` : `「${team?.name}」当前暂无队长，点击申请队长。`,
      );
  }
}

async function checkTeamStudentNumber(teamId: string, studentNumber: string) {
  const [duplicate] = await query(
    'SELECT id FROM team_members WHERE team_id=? AND student_number_hash=?',
    [teamId, contactHash(studentNumber)],
  );
  if (duplicate) throw conflict('ALREADY_MEMBER', '该学号已加入此队伍');
}

async function insertMember(
  teamId: string,
  student: Pick<Student, 'userId' | 'realName' | 'studentNumber'>,
) {
  const id = randomUUID();
  await query(
    `INSERT INTO team_members (id,team_id,user_id,role,real_name,student_number,student_number_hash,joined_at)
    VALUES (?,?,?,'member',?,?,?,?)`,
    [
      id,
      teamId,
      student.userId,
      seal(student.realName),
      seal(student.studentNumber),
      contactHash(student.studentNumber),
      await databaseTime(),
    ],
  );
  return id;
}

export async function teamMembers(teamId: string, viewerId?: string) {
  const rows = await query(
    `SELECT m.id,m.user_id,m.role,m.real_name,m.student_number,m.joined_at,
    ${approvedAvatarIdFor('m.user_id', Boolean(viewerId))} AS avatar_id
    FROM team_members m WHERE m.team_id=? ORDER BY m.joined_at,m.id`,
    viewerId ? [viewerId, teamId] : [teamId],
  );
  return disambiguate(
    await Promise.all(
      rows.map(async (row) => ({
        ...(await visibleMember(row)),
        avatarUrl: avatarUrl(row.avatar_id),
        id: String(row.id),
        memberId: String(row.id),
        role: String(row.role),
        joinedAt: new Date(Number(row.joined_at)).toISOString(),
      })),
    ),
  );
}

async function teacherTeamView(teamId: string, viewerId: string, competitionId?: string) {
  const [team] = await query('SELECT id,name FROM teams WHERE id=?', [teamId]);
  const rule = await teamRule(teamId);
  const members = await teamMembers(teamId, viewerId);
  const leader = members.find((member) => member.role === 'leader') ?? null;
  return {
    id: teamId,
    name: String(team.name),
    memberLimit: rule?.memberLimit ?? (competitionId ? legacyTeamMemberLimit : null),
    competitionId: rule?.competitionId ?? competitionId ?? null,
    hasLeader: Boolean(leader),
    canApplyLeader: false,
    memberCount: members.length,
    leader,
    members,
  };
}

async function addSelection(
  competitionId: string,
  teamId: string,
  userId: string,
  status: string,
  selection: Selection,
  limit: number,
) {
  const view = await selectionPreview(competitionId, userId, status, selection, teamId, limit);
  if (view.notFound.length || view.conflicts.length)
    throw conflict(
      view.conflicts[0]?.code ?? 'STUDENT_NOT_FOUND',
      '名单有未找到的学号或冲突，请检查后重试',
      view,
    );
  const [team] = await query('SELECT name FROM teams WHERE id=?', [teamId]);
  const [leader] = await query("SELECT id FROM team_members WHERE team_id=? AND role='leader'", [
    teamId,
  ]);
  for (const student of view.students) {
    await insertMember(teamId, student);
    const hint = leader ? '' : '，当前暂无队长，点击申请队长';
    await notify(
      student.userId,
      competitionId,
      teamId,
      'team_added',
      `你已被老师加入「${team.name}」${hint}。`,
    );
  }
  await refreshWorkspaceRostersForTeam(teamId);
}

async function updateLeader(
  teamId: string,
  actorId: string,
  memberId: string | null,
  studentClaim: boolean,
) {
  const [previous] = await query(
    "SELECT user_id FROM team_members WHERE team_id=? AND role='leader'",
    [teamId],
  );
  if (studentClaim && previous) throw conflict('LEADER_EXISTS', '已有队长');
  const [next] = memberId
    ? await query('SELECT user_id FROM team_members WHERE team_id=? AND id=?', [teamId, memberId])
    : [];
  if (memberId && !next) throw notFound();
  if (next) await requireAccountActive(String(next.user_id));
  const previousId = previous && String(previous.user_id);
  const nextId = next && String(next.user_id);
  if (previousId === nextId) return teacherTeamView(teamId, actorId);
  await query("UPDATE team_members SET role='member' WHERE team_id=? AND role='leader'", [teamId]);
  if (nextId)
    await query("UPDATE team_members SET role='leader' WHERE team_id=? AND user_id=?", [
      teamId,
      nextId,
    ]);
  if (previousId)
    await query("DELETE FROM invitations WHERE scope_type='team' AND scope_id=? AND created_by=?", [
      teamId,
      previousId,
    ]);
  await refreshWorkspaceRostersForTeam(teamId);
  await notifyLeaderChange(teamId, actorId, previousId, nextId);
  return teacherTeamView(teamId, actorId);
}

export async function removeTeacherTeam(
  competitionId: string,
  teamId: string,
  actorId: string,
  asLeader = false,
) {
  return accountChange(async () => {
    if (asLeader) {
      await requireAccountActive(actorId);
      const [leader] = await query(
        "SELECT id FROM team_members WHERE team_id=? AND user_id=? AND role='leader'",
        [teamId, actorId],
      );
      if (!leader) throw notFound();
    } else await managedCompetition(competitionId, actorId);
    await requireManagedTeam(competitionId, teamId);
    const [hasArchive] = await query(
      `SELECT w.workspace_id FROM team_workspaces w
      WHERE w.team_id=? AND (EXISTS(SELECT 1 FROM pack_versions v WHERE v.workspace_id=w.workspace_id AND v.state IN ('submitted','reviewed'))
      OR EXISTS(SELECT 1 FROM pack_annotations a WHERE a.workspace_id=w.workspace_id AND a.author_role='teacher')) LIMIT 1`,
      [teamId],
    );
    const at = await databaseTime();
    const members = await query('SELECT user_id FROM team_members WHERE team_id=?', [teamId]);
    for (const member of members)
      await notifyTeamMemberRemoval(teamId, String(member.user_id), actorId);
    await query('UPDATE teams SET dissolved_at=? WHERE id=?', [at, teamId]);
    await query("DELETE FROM invitations WHERE scope_type='team' AND scope_id=?", [teamId]);
    await refreshWorkspaceRostersForTeam(teamId);
    if (hasArchive) {
      await query('UPDATE teacher_created_teams SET archived_at=? WHERE team_id=?', [at, teamId]);
      await query("UPDATE competition_teams SET status='archived' WHERE team_id=?", [teamId]);
    } else {
      await query('DELETE FROM competition_teams WHERE team_id=?', [teamId]);
      await query('DELETE FROM team_members WHERE team_id=?', [teamId]);
      // Keep a tombstone whenever shared content still points to the old squad.
      const [linked] = await query(
        'SELECT workspace_id FROM team_workspaces WHERE team_id=? LIMIT 1',
        [teamId],
      );
      if (!linked) {
        await query('DELETE FROM teacher_created_teams WHERE team_id=?', [teamId]);
        await query('DELETE FROM teams WHERE id=?', [teamId]);
      }
    }
    return { removed: true, archived: Boolean(hasArchive) };
  });
}

export async function handleAccountTeams(request: Request, parts: string[], userId: string) {
  const [resource, competitionId, action, teamId, operation, memberId] = parts;
  const method = request.method;
  if (
    resource === 'teacher' &&
    competitionId === 'roster' &&
    parts.length === 2 &&
    method === 'GET'
  ) {
    await rateLimit('teacher-roster:' + userId, 40, 60000);
    return accountJson(await teacherRoster(userId, new URL(request.url).searchParams));
  }
  if (
    resource === 'competitions' &&
    action === 'transfer-owner' &&
    parts.length === 3 &&
    method === 'POST'
  ) {
    const { userId: nextOwnerId } = z
      .object({ userId: z.uuid() })
      .strict()
      .parse(await readJson(request));
    return accountJson(
      await accountChange(async () => {
        const competition = await managedCompetition(competitionId, userId);
        if (competition.ownerId !== userId || nextOwnerId === userId) throw forbidden();
        await requireAccountActive(nextOwnerId);
        if ((await teacherStatusFor(nextOwnerId)).teacherStatus !== 'verified') throw forbidden();
        await checkSchools(userId, nextOwnerId, true);
        const [collaborator] = await query(
          'SELECT user_id FROM competition_collaborators WHERE competition_id=? AND user_id=?',
          [competitionId, nextOwnerId],
        );
        if (!collaborator) throw notFound();
        const now = await databaseTime();
        await query('UPDATE competitions SET owner_id=?,updated_at=? WHERE id=?', [
          nextOwnerId,
          now,
          competitionId,
        ]);
        await query('DELETE FROM competition_collaborators WHERE competition_id=? AND user_id=?', [
          competitionId,
          nextOwnerId,
        ]);
        await query(
          'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
          [competitionId, userId, nextOwnerId, now],
        );
        await identityAudit(userId, nextOwnerId, 'competition_owner_changed', {
          competitionId,
          previous: userId,
        });
        return { competitionId, ownerId: nextOwnerId };
      }),
    );
  }
  if (
    resource === 'teams' &&
    action === 'apply-leader' &&
    parts.length === 3 &&
    method === 'POST'
  ) {
    const input = z
      .object({ confirmed: z.boolean().optional() })
      .strict()
      .parse(await readJson(request));
    if (!input.confirmed)
      throw new AccountError('请二次确认申请队长', 400, 'CONFIRMATION_REQUIRED');
    return accountJson({
      team: await accountChange(async () => {
        await requireAccountActive(userId);
        const rule = await teamRule(competitionId);
        if (!rule) throw notFound();
        await requireManagedTeam(rule.competitionId, competitionId);
        const [member] = await query('SELECT id FROM team_members WHERE user_id=? AND team_id=?', [
          userId,
          competitionId,
        ]);
        if (!member) throw notFound();
        return updateLeader(competitionId, userId, String(member.id), true);
      }),
    });
  }
  if (resource !== 'competitions' || action !== 'teams') return null;
  const create = !teamId && method === 'POST';
  const preview = teamId === 'preview' && parts.length === 4 && method === 'POST';
  const add = operation === 'members' && parts.length === 5 && method === 'POST';
  const remove = operation === 'members' && parts.length === 6 && method === 'DELETE';
  const move = operation === 'move-member' && parts.length === 5 && method === 'POST';
  const leader = operation === 'leader' && parts.length === 5 && method === 'PUT';
  const remind = operation === 'remind-leader' && parts.length === 5 && method === 'POST';
  if (!(create || preview || add || remove || move || leader || remind)) return null;
  const body = method === 'DELETE' ? null : await readJson(request);
  if (preview || create || add) await rateLimit('teacher-team-selection:' + userId, 30, 60000);
  if (remind) {
    z.object({}).strict().parse(body);
    await rateLimit('team-leader-reminder:' + userId + ':' + teamId, 2, 3600000);
  }
  return accountChange(async () => {
    const competition = await managedCompetition(
      competitionId,
      userId,
      add || remove || move || preview,
    );
    const advisorId = competition.automatic ? userId : undefined;
    if (create) {
      const input = z
        .object({
          teamCount: z.number().int().min(1).max(30),
          memberLimit: limitSchema,
          groups: z.array(selectionSchema.nullable()).max(30).optional(),
        })
        .strict()
        .parse(body);
      if (input.groups && input.groups.length !== input.teamCount)
        throw new AccountError('分组数量必须与队数一致', 400, 'INVALID_INPUT');
      const teams = [];
      for (let i = 0; i < input.teamCount; i++) {
        const suffix = `-${i + 1}队`;
        const name = [...competition.name].slice(0, 120 - suffix.length).join('') + suffix;
        const [existing] = await query(
          `SELECT t.id FROM teams t JOIN competition_teams ct ON ct.team_id=t.id
          WHERE ct.competition_id=? AND t.dissolved_at IS NULL AND t.name=? AND ct.status='active'`,
          [competitionId, name],
        );
        if (existing)
          throw conflict('TEAM_NAME_TAKEN', '默认队名已存在，请修改比赛名或处理同名队', { name });
        const id = randomUUID();
        const now = await databaseTime();
        await query('INSERT INTO teams (id,name,created_by,created_at) VALUES (?,?,?,?)', [
          id,
          name,
          userId,
          now,
        ]);
        await query(
          "INSERT INTO competition_teams (id,competition_id,team_id,status,joined_at) VALUES (?,?,?,'active',?)",
          [randomUUID(), competitionId, id, now],
        );
        await query(
          'INSERT INTO teacher_created_teams (team_id,competition_id,member_limit) VALUES (?,?,?)',
          [id, competitionId, input.memberLimit],
        );
        const group = input.groups?.[i];
        if (group)
          await addSelection(
            competitionId,
            id,
            userId,
            competition.status,
            group,
            input.memberLimit,
          );
        teams.push(await teacherTeamView(id, userId));
      }
      return accountJson({ teams }, 201);
    }
    if (preview) {
      const input = z
        .object({
          selection: selectionSchema,
          teamId: z.uuid().optional(),
          memberLimit: limitSchema.optional(),
        })
        .strict()
        .parse(body);
      if (advisorId && !input.teamId) throw notFound();
      const rule = input.teamId
        ? await requireManagedTeam(competitionId, input.teamId, advisorId)
        : null;
      return accountJson(
        await selectionPreview(
          competitionId,
          userId,
          competition.status,
          input.selection,
          input.teamId ?? '',
          rule?.memberLimit ?? input.memberLimit ?? 100,
        ),
      );
    }
    const rule = await requireManagedTeam(competitionId, teamId, advisorId);
    if (add) {
      const { selection } = z.object({ selection: selectionSchema }).strict().parse(body);
      await addSelection(
        competitionId,
        teamId,
        userId,
        competition.status,
        selection,
        rule.memberLimit,
      );
      return accountJson({ team: await teacherTeamView(teamId, userId, competitionId) });
    }
    if (leader) {
      const input = z.object({ memberId: z.uuid().nullable() }).strict().parse(body);
      return accountJson({ team: await updateLeader(teamId, userId, input.memberId, false) });
    }
    if (remind) {
      const team = await teacherTeamView(teamId, userId);
      if (team.hasLeader) throw conflict('LEADER_EXISTS', '已有队长');
      let notified = 0;
      for (const member of team.members) {
        const [pending] = await query('SELECT user_id FROM account_deletions WHERE user_id=?', [
          member.userId,
        ]);
        if (pending) continue;
        await notify(
          member.userId,
          competitionId,
          teamId,
          'leader_changed',
          `「${team.name}」当前暂无队长，点击申请队长。`,
        );
        notified++;
      }
      return accountJson({ notified });
    }
    const input = move
      ? z.object({ memberId: z.uuid(), targetTeamId: z.uuid() }).strict().parse(body)
      : null;
    const [member] = await query(
      'SELECT id,user_id,role,student_number,real_name FROM team_members WHERE team_id=? AND id=?',
      [teamId, input?.memberId ?? memberId],
    );
    if (!member) throw notFound();
    const studentId = String(member.user_id);
    if (advisorId) {
      await checkSchools(advisorId, studentId);
      // A student-led team needs its captain to transfer leadership first.
      if (member.role === 'leader') throw conflict('LEADER_TRANSFER_REQUIRED', '队长需先转让队长');
    }
    if (input) {
      await requireManagedTeam(competitionId, input.targetTeamId, advisorId);
      await checkTeamEntry(input.targetTeamId, studentId, teamId);
      const student = await visibleMember(member);
      if (!student.studentNumber) throw identityRequired();
      await checkTeamStudentNumber(input.targetTeamId, student.studentNumber);
      await insertMember(input.targetTeamId, { ...student, studentNumber: student.studentNumber });
    }
    if (member.role === 'leader') await updateLeader(teamId, userId, null, false);
    await query('DELETE FROM team_members WHERE id=?', [String(member.id)]);
    await refreshWorkspaceRostersForTeam(teamId);
    if (input) {
      const [target] = await query('SELECT name FROM teams WHERE id=?', [input.targetTeamId]);
      await notify(
        studentId,
        competitionId,
        input.targetTeamId,
        'team_moved',
        `你已被老师调入「${target.name}」。`,
      );
      await refreshWorkspaceRostersForTeam(input.targetTeamId);
      return accountJson({
        team: await teacherTeamView(teamId, userId, competitionId),
        targetTeam: await teacherTeamView(input.targetTeamId, userId, competitionId),
      });
    }
    await notifyTeamMemberRemoval(teamId, studentId, userId, competitionId);
    return accountJson({ team: await teacherTeamView(teamId, userId, competitionId) });
  });
}
