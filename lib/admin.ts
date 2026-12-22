import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { seal, unseal } from './crypto.ts';
import { readJson } from './api-errors.ts';
import { isSiteAdministrator } from './installation.ts';
import { readSiteSetting } from './site-settings.ts';
import { query, transaction } from './store.ts';
import { expirePendingTeachers, TeacherAuthError } from './teacher-auth.ts';
import { isoDate, teamCompetitions, teamTeachers, readTeacherProfile } from './team-teachers.ts';
import { identityView, notFound } from './account-identity.ts';
import { approvedAvatarIdFor, avatarUrl } from './avatar-store.ts';

type Row = Awaited<ReturnType<typeof query>>[number];
const headers = { 'Cache-Control': 'no-store' };
const statusEnum = z.enum(['none', 'pending', 'verified', 'rejected', 'expired']);
const applicationStatus = statusEnum.exclude(['none']);
const dateValue = (value: unknown) => Number(value ?? 0);

function readEncryptedText(value: unknown) {
  if (!value) return '';
  try {
    return unseal(String(value)).toString();
  } catch {
    return '';
  }
}

async function people(userId?: string) {
  const [{ ownerId } = {}, rows] = await Promise.all([
    readSiteSetting<{ ownerId?: string }>('installation'),
    query(
      `SELECT u.id,u.username,u.contact,u.created_at,a.teacher_status,a.profile,
      ${approvedAvatarIdFor('u.id')} AS avatar_id FROM users u
      LEFT JOIN teacher_applications a ON a.user_id=u.id ${userId ? 'WHERE u.id=?' : ''}
      ORDER BY COALESCE(u.created_at,0) DESC,u.id`,
      userId ? [userId] : [],
    ),
  ]);
  return rows.map((row) => ({
    row,
    id: String(row.id),
    username: String(row.username),
    avatarUrl: avatarUrl(row.avatar_id),
    isAdmin: row.id === ownerId,
    teacherStatus: String(row.teacher_status ?? 'none'),
    role:
      row.id === ownerId
        ? 'admin'
        : row.teacher_status === 'pending' || row.teacher_status === 'verified'
          ? 'teacher'
          : 'student',
    createdAt: isoDate(row.created_at) ?? new Date(0).toISOString(),
  }));
}

async function userDetails(
  { row, ...user }: Awaited<ReturnType<typeof people>>[number],
  identity?: Awaited<ReturnType<typeof identityView>>,
) {
  const details = readTeacherProfile(row.profile);
  const profile = identity ?? (await identityView(user.id));
  return {
    ...user,
    realName: profile.profile.realName ?? details.realName ?? '',
    department: profile.profile.departmentName || details.department || '',
    employeeNo: details.employeeNo ?? '',
    schoolEmail: details.schoolEmail ?? '',
    identity: profile,
  };
}

function paging(search: URLSearchParams) {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(search.get('limit') ?? 30);
  const cursor = search.get('cursor');
  return { limit, cursor: cursor ? z.uuid().parse(cursor) : null };
}

function paginate<T extends { id: string }>(
  items: T[],
  all: T[],
  cursor: string | null,
  limit: number,
) {
  const position = cursor === null ? -1 : all.findIndex((item) => item.id === cursor);
  if (cursor && position < 0) throw new TeacherAuthError('分页位置已失效，请重新加载');
  const allowed = new Set(all.slice(position + 1).map((item) => item.id));
  const rows = items.filter((item) => allowed.has(item.id)).slice(0, limit + 1);
  return {
    rows: rows.slice(0, limit),
    nextCursor: rows.length > limit ? rows[limit - 1].id : null,
  };
}

async function overview() {
  const users = await people();
  const [counts] =
    await query(`SELECT (SELECT COUNT(*) FROM teams WHERE dissolved_at IS NULL) AS teams,
    (SELECT COUNT(*) FROM competitions) AS competitions,
    (SELECT COUNT(*) FROM (SELECT notice_id FROM competition_notices UNION SELECT id FROM teacher_notices) all_notices) AS notices`);
  const today = Math.floor((Date.now() + 28_800_000) / 86_400_000) * 86_400_000 - 28_800_000;
  const countStatus = (status: string) =>
    users.filter((user) => user.teacherStatus === status).length;
  return {
    stats: {
      users: users.length,
      admins: users.filter((user) => user.role === 'admin').length,
      students: users.filter((user) => user.role === 'student').length,
      teachersTotal: users.filter((user) => user.teacherStatus !== 'none').length,
      teachersVerified: countStatus('verified'),
      teachersPending: countStatus('pending'),
      teachersRejected: countStatus('rejected'),
      teachersExpired: countStatus('expired'),
      teams: Number(counts.teams),
      competitions: Number(counts.competitions),
      notices: Number(counts.notices),
      registeredToday: users.filter((user) => dateValue(user.row.created_at) >= today).length,
      registered7d: users.filter((user) => dateValue(user.row.created_at) >= today - 6 * 86_400_000)
        .length,
    },
    recentUsers: users.slice(0, 10).map(({ id, username, role, teacherStatus, createdAt }) => ({
      id,
      username,
      role,
      teacherStatus,
      createdAt,
    })),
  };
}

async function listUsers(search: URLSearchParams) {
  const all = await people();
  const { limit, cursor } = paging(search);
  const role = z.enum(['student', 'teacher', 'admin', 'all']).parse(search.get('role') || 'all');
  const rawStatus = search.get('status');
  const status = rawStatus && rawStatus !== 'all' ? statusEnum.parse(rawStatus) : null;
  const q = (search.get('q') || '').trim().toLowerCase().slice(0, 254);
  const profiles = new Map<string, ReturnType<typeof readTeacherProfile>>();
  const profile = (row: Row) => {
    const id = String(row.id);
    if (!profiles.has(id)) profiles.set(id, readTeacherProfile(row.profile));
    return profiles.get(id)!;
  };
  const identities = new Map<string, Awaited<ReturnType<typeof identityView>>>();
  if (q) for (const user of all) identities.set(user.id, await identityView(user.id));
  const filtered = all.filter((user) => {
    if ((role !== 'all' && user.role !== role) || (status && user.teacherStatus !== status))
      return false;
    if (!q || user.username.toLowerCase().includes(q)) return true;
    const details = profile(user.row);
    const identity = identities.get(user.id)?.profile;
    return [
      identity?.realName,
      identity?.studentNumber,
      identity?.schoolName,
      identity?.departmentName,
      identity?.className,
      details.realName,
      details.schoolEmail,
      details.employeeNo,
      readEncryptedText(user.row.contact),
    ].some((value) => value?.toLowerCase().includes(q));
  });
  const { rows, nextCursor } = paginate(filtered, all, cursor, limit);
  return {
    users: await Promise.all(rows.map((user) => userDetails(user, identities.get(user.id)))),
    nextCursor,
  };
}

async function listTeams(search: URLSearchParams) {
  const { limit, cursor } = paging(search);
  const q = (search.get('q') ?? '').trim().toLowerCase().slice(0, 120);
  const all = (
    await query('SELECT id,name,created_at,dissolved_at FROM teams ORDER BY created_at DESC,id')
  ).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    createdAt: isoDate(row.created_at),
    dissolvedAt: isoDate(row.dissolved_at),
  }));
  const matches = new Set<string>();
  if (q) {
    const names = await query(`SELECT m.team_id, u.username, m.real_name, NULL AS profile
      FROM team_members m LEFT JOIN users u ON u.id=m.user_id WHERE m.role='leader'
      UNION ALL
      SELECT t.team_id, u.username, NULL AS real_name, a.profile
      FROM team_teachers t INNER JOIN users u ON u.id=t.teacher_user_id
      LEFT JOIN teacher_applications a ON a.user_id=t.teacher_user_id`);
    for (const row of names) {
      const realName = readEncryptedText(row.real_name) || readTeacherProfile(row.profile).realName;
      if ([String(row.username ?? ''), realName].some((name) => name?.toLowerCase().includes(q)))
        matches.add(String(row.team_id));
    }
  }
  const filtered = q
    ? all.filter((team) => team.name.toLowerCase().includes(q) || matches.has(team.id))
    : all;
  const { rows, nextCursor } = paginate(filtered, all, cursor, limit);
  return {
    teams: await Promise.all(
      rows.map(async (team) => {
        const roster = await query(
          `SELECT m.user_id,m.role,m.real_name,m.student_number,m.joined_at,u.username,
          ${approvedAvatarIdFor('u.id')} AS avatar_id FROM team_members m
          LEFT JOIN users u ON u.id=m.user_id WHERE m.team_id=? ORDER BY m.joined_at,m.id`,
          [team.id],
        );
        const members = roster.map((row) => ({
          userId: String(row.user_id),
          username: String(row.username ?? ''),
          avatarUrl: avatarUrl(row.avatar_id),
          role: String(row.role),
          realName: readEncryptedText(row.real_name),
          studentNumber: readEncryptedText(row.student_number) || null,
          joinedAt: isoDate(row.joined_at),
        }));
        const captain = members.find((member) => member.role === 'leader');
        const leader = captain
          ? {
              userId: captain.userId,
              username: captain.username,
              realName: captain.realName,
              avatarUrl: captain.avatarUrl,
              studentNumber: captain.studentNumber,
            }
          : null;
        return {
          id: team.id,
          name: team.name,
          createdAt: team.createdAt,
          dissolvedAt: team.dissolvedAt,
          leader,
          memberCount: members.length,
          members,
          teachers: await teamTeachers(team.id),
          competitions: await teamCompetitions(team.id),
        };
      }),
    ),
    nextCursor,
  };
}

async function setCertification(userId: string, adminId: string, grant: boolean, body: unknown) {
  let reason: string | null = null;
  if (grant) {
    z.object({ note: z.string().trim().max(2000).optional() })
      .strict()
      .parse(body);
  } else {
    const input = z
      .object({ reason: z.string().trim().max(2000).optional() })
      .strict()
      .parse(body);
    reason = input.reason || '管理员已撤销教师权限';
  }
  return transaction(async () => {
    const lock = process.env.DATABASE_URL ? ' FOR UPDATE' : '';
    const [user] = await query('SELECT id FROM users WHERE id=?' + lock, [userId]);
    if (!user) throw new TeacherAuthError('账号不存在', 404);
    if (!grant && (await isSiteAdministrator(userId)))
      throw new TeacherAuthError('站点管理员的教师权限不可撤销', 409);
    const [current] = await query(
      'SELECT teacher_status,reviewed_at FROM teacher_applications WHERE user_id=?' + lock,
      [userId],
    );
    if (!current || !applicationStatus.safeParse(current.teacher_status).success) {
      throw new TeacherAuthError(
        grant
          ? '该账号未提交教师认证。学生账号不能直接授权为教师，请先通过学校邮箱提交教师认证。'
          : '该账号不是教师，无需撤销',
        409,
      );
    }
    if (grant && current.teacher_status === 'verified') {
      await query(
        'UPDATE teacher_applications SET review_deadline=NULL WHERE user_id=? AND review_deadline IS NOT NULL',
        [userId],
      );
      return {
        teacherStatus: 'verified',
        reviewedAt: isoDate(current.reviewed_at),
      };
    }
    const status = grant ? 'verified' : 'rejected';
    const now = Date.now();
    const encryptedReason = reason ? seal(reason) : null;
    await query(
      'UPDATE teacher_applications SET teacher_status=?,reviewed_at=?,reviewed_by=?,reject_reason=?,review_deadline=NULL WHERE user_id=?',
      [status, now, adminId, encryptedReason, userId],
    );
    await query(
      'INSERT INTO audit_events (id,actor_id,scope_type,scope_id,action,created_at) VALUES (?,?,?,?,?,?)',
      [
        randomUUID(),
        adminId,
        'teacher_application',
        userId,
        grant ? 'teacher.grant' : 'teacher.revoke',
        now,
      ],
    );
    return { teacherStatus: status, reviewedAt: isoDate(now) };
  });
}

export async function handleAdmin(request: Request, parts: string[], userId: string) {
  if (parts[0] !== 'admin') return null;
  if (!(await isSiteAdministrator(userId)))
    throw new TeacherAuthError('仅站点管理员可访问管理后台', 403);
  const [, section, id, action] = parts;
  if (section === 'teachers' && (action === undefined || action === 'review')) return null;
  await expirePendingTeachers();
  const search = new URL(request.url).searchParams;
  if (request.method === 'GET' && parts.length === 2) {
    if (section === 'overview') return Response.json(await overview(), { headers });
    if (section === 'users') return Response.json(await listUsers(search), { headers });
    if (section === 'teams') return Response.json(await listTeams(search), { headers });
  }
  if (request.method === 'GET' && parts.length === 3 && section === 'users') {
    const [user] = await people(z.uuid().parse(id));
    if (!user) throw notFound();
    return Response.json({ user: await userDetails(user) }, { headers });
  }
  if (
    request.method === 'POST' &&
    parts.length === 4 &&
    section === 'teachers' &&
    (action === 'grant' || action === 'revoke')
  )
    return Response.json(
      await setCertification(
        z.uuid().parse(id),
        userId,
        action === 'grant',
        await readJson(request),
      ),
      { headers },
    );
  throw new TeacherAuthError('管理接口不存在', 404);
}
