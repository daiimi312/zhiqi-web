import { z } from 'zod';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';
import { decodeStored, unseal } from './crypto.ts';
import { isSiteAdministrator } from './installation.ts';
import { query } from './store.ts';
import { detachAdvisedCompetitions } from './advised-competitions.ts';
import { TeacherAuthError } from './teacher-auth.ts';
import { AccountError } from './account-identity.ts';

export const isoDate = (value: unknown) =>
  value == null ? null : new Date(Number(value)).toISOString();
const teacherProfileSchema = z.object({
  realName: z.string().optional(),
  schoolEmail: z.string().optional(),
  department: z.string().optional(),
  employeeNo: z.string().optional(),
});
type TeacherProfile = z.infer<typeof teacherProfileSchema>;

export function readTeacherProfile(value: unknown): TeacherProfile {
  if (!value) return {};
  try {
    const profile = teacherProfileSchema.safeParse(decodeStored<unknown>(value));
    return profile.success ? profile.data : {};
  } catch {
    return {};
  }
}

export async function teamTeachers(teamId: string, viewerId?: string) {
  const rows = await query(
    `SELECT u.id,u.username,ta.profile,t.added_at,${approvedAvatarIdFor('u.id', Boolean(viewerId))} AS avatar_id FROM team_teachers t
     INNER JOIN users u ON u.id=t.teacher_user_id LEFT JOIN teacher_applications ta ON ta.user_id=u.id
     WHERE t.team_id=? ORDER BY t.added_at,u.id`,
    viewerId ? [viewerId, teamId] : [teamId],
  );
  return rows.map((row) => ({
    userId: String(row.id),
    username: String(row.username),
    avatarUrl: avatarUrl(row.avatar_id),
    realName: readTeacherProfile(row.profile).realName || String(row.username),
    addedAt: isoDate(row.added_at),
  }));
}

export async function teamCompetitions(teamId: string) {
  const rows = await query(
    "SELECT c.id,c.name FROM competition_teams ct INNER JOIN competitions c ON c.id=ct.competition_id WHERE ct.team_id=? AND ct.status='active' ORDER BY c.created_at,c.id",
    [teamId],
  );
  return rows.map((row) => ({ id: String(row.id), name: String(row.name) }));
}

export async function addTeamTeacher(teamId: string, actorId: string, body: unknown) {
  const { teacherUuid } = z.object({ teacherUuid: z.uuid() }).strict().parse(body);
  const [teacher] = await query(
    `SELECT u.id,a.teacher_status,i.school_hash FROM users u LEFT JOIN teacher_applications a ON a.user_id=u.id
     LEFT JOIN account_identities i ON i.user_id=u.id LEFT JOIN account_deletions d ON d.user_id=u.id
     WHERE u.id=? AND d.user_id IS NULL`,
    [teacherUuid],
  );
  if (!teacher) throw new TeacherAuthError('教师 UUID 对应的账号不存在', 404);
  if (teacher.teacher_status !== 'verified' && !(await isSiteAdministrator(teacherUuid)))
    throw new TeacherAuthError('该账号未通过教师认证，不能添加为指导教师', 400);
  const [foreign] = await query(
    `SELECT i.user_id FROM team_members m JOIN account_identities i ON i.user_id=m.user_id
    WHERE m.team_id=? AND i.school_hash IS NOT NULL AND i.school_hash<>? LIMIT 1`,
    [teamId, String(teacher.school_hash ?? '')],
  );
  if (foreign && !(await isSiteAdministrator(teacherUuid)))
    throw new AccountError('不能邀请其他学校的指导教师', 403, 'CROSS_SCHOOL');
  const [existing] = await query(
    'SELECT teacher_user_id FROM team_teachers WHERE team_id=? AND teacher_user_id=?',
    [teamId, teacherUuid],
  );
  if (existing) return { teachers: await teamTeachers(teamId, actorId) };
  await query(
    `${process.env.DATABASE_URL ? 'INSERT IGNORE' : 'INSERT OR IGNORE'} INTO team_teachers (team_id,teacher_user_id,added_by,added_at) VALUES (?,?,?,?)`,
    [teamId, teacherUuid, actorId, Date.now()],
  );
  await detachAdvisedCompetitions(teamId);
  return { teachers: await teamTeachers(teamId, actorId) };
}

export async function advisedTeams(userId: string) {
  const rows = await query(
    `SELECT t.id,t.name,tt.added_at,
       (SELECT COUNT(*) FROM team_members m WHERE m.team_id=t.id) AS member_count,
       leader_member.real_name AS leader_name,
       ${approvedAvatarIdFor('leader_member.user_id', true)} AS leader_avatar_id
     FROM team_teachers tt INNER JOIN teams t ON t.id=tt.team_id AND t.dissolved_at IS NULL
     LEFT JOIN team_members leader_member ON leader_member.id=(
       SELECT tm.id FROM team_members tm WHERE tm.team_id=t.id AND tm.role='leader' LIMIT 1
     )
     WHERE tt.teacher_user_id=? ORDER BY tt.added_at DESC,t.id`,
    [userId, userId],
  );
  return Promise.all(
    rows.map(async (row) => ({
      id: String(row.id),
      name: String(row.name),
      memberCount: Number(row.member_count),
      leaderName: row.leader_name ? unseal(String(row.leader_name)).toString() : '',
      leaderAvatarUrl: avatarUrl(row.leader_avatar_id),
      addedAt: isoDate(row.added_at),
      competitions: await teamCompetitions(String(row.id)),
    })),
  );
}
