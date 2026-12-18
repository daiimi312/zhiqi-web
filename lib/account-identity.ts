import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decodeStored, seal, teacherRealNameHash } from './crypto.ts';
import {
  memberName,
  validMemberName,
  studentNameHash,
  studentNumberHash,
  studentNumberText,
  validStudentNumber,
  organizationHash,
  readSnapshot,
  removedTeacher,
  removedStudent,
} from './account-schema.ts';
import { isSiteAdministrator } from './installation.ts';
import { readJson, StoredDataError } from './api-errors.ts';
import { query, transaction, refreshWorkspaceRostersForTeam } from './store.ts';

export class AccountError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const accountJson = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
export const accountErrorResponse = (error: AccountError) =>
  accountJson(
    {
      error: error.message,
      code: error.code,
      ...(error.details ? { details: error.details } : {}),
    },
    error.status,
  );
export const notFound = () => new AccountError('记录不存在或无权访问', 404, 'NOT_FOUND');
export const forbidden = () => new AccountError('无权执行此操作', 403, 'FORBIDDEN');
export const identityRequired = () =>
  new AccountError('请先补全身份资料', 403, 'IDENTITY_REQUIRED');
export const rowLock = () => (process.env.DATABASE_URL ? ' FOR UPDATE' : '');

export async function lockAccountChanges() {
  await query('SELECT id FROM identity_mutation_lock WHERE id=?' + rowLock(), ['accounts']);
}

export function accountChange<T>(fn: () => Promise<T>) {
  return transaction(async () => {
    await lockAccountChanges();
    return fn();
  });
}

export const databaseTimeExpression = () =>
  process.env.DATABASE_URL
    ? 'FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000)'
    : "CAST((julianday('now')-2440587.5)*86400000+0.5 AS INTEGER)";

export async function databaseTime() {
  const [row] = await query('SELECT ' + databaseTimeExpression() + ' AS time_ms');
  return Number(row.time_ms);
}

export async function requireAccountActive(userId: string) {
  const [row] = await query(
    'SELECT u.id,d.delete_at FROM users u LEFT JOIN account_deletions d ON d.user_id=u.id WHERE u.id=?',
    [userId],
  );
  if (!row) throw new AccountError('请先登录', 401, 'INVALID_CREDENTIALS');
  if (row.delete_at != null)
    throw new AccountError('账号处于注销冷静期', 403, 'ACCOUNT_DELETION_PENDING');
}

const nameSchema = z.string().max(160).transform(memberName).refine(validMemberName);
export const numberSchema = z
  .string()
  .max(160)
  .transform(studentNumberText)
  .refine(validStudentNumber);
export const teacherOrganization = z.object({ schoolId: z.uuid(), departmentId: z.uuid() });
const studentIdentity = teacherOrganization
  .extend({
    realName: nameSchema,
    studentNumber: numberSchema,
    classId: z.uuid(),
    gender: z.enum(['男', '女']),
  })
  .strict();
const teacherCorrection = teacherOrganization.extend({ realName: nameSchema.optional() }).strict();

type Profile = Partial<z.infer<typeof studentIdentity>>;
const studentFields = [
  'realName',
  'studentNumber',
  'schoolId',
  'departmentId',
  'classId',
  'gender',
] as const;
const teacherFields = ['schoolId', 'departmentId'] as const;
const kindSchema = z.enum(['school', 'department', 'class']);
type Kind = z.infer<typeof kindSchema>;
const parentKind = { school: null, department: 'school', class: 'department' };

export async function organizationNodes() {
  return (
    await query('SELECT id,kind,parent_id,name,active FROM organization_nodes ORDER BY name,id')
  ).map((row) => ({
    id: String(row.id),
    kind: kindSchema.parse(row.kind),
    parentId: row.parent_id == null ? null : String(row.parent_id),
    name: String(row.name),
    active: Number(row.active) === 1,
  }));
}

export async function publicOrganizations() {
  const nodes = (await organizationNodes()).filter((node) => node.active);
  const schools = nodes
    .filter((node) => node.kind === 'school')
    .map((school) => ({
      id: school.id,
      name: school.name,
      departments: nodes
        .filter((node) => node.parentId === school.id)
        .map((department) => ({
          id: department.id,
          name: department.name,
          classes: nodes
            .filter((node) => node.parentId === department.id)
            .map(({ id, name }) => ({ id, name })),
        })),
    }));
  return { schools, configured: schools.some((school) => school.departments.length > 0) };
}

const invalidOrganization = () =>
  new AccountError('请选择有效的学校、系部和班级', 400, 'INVALID_ORGANIZATION');

async function validateOrganization(profile: Profile, existing: Profile) {
  const nodes = await organizationNodes();
  const chain = [profile.schoolId, profile.departmentId, profile.classId].filter(Boolean);
  for (const [index, id] of chain.entries()) {
    const kind = kindSchema.options[index];
    const node = nodes.find((item) => item.id === id && item.kind === kind);
    const previous = [existing.schoolId, existing.departmentId, existing.classId][index];
    if (!node || (!node.active && previous !== id) || node.parentId !== (chain[index - 1] ?? null))
      throw invalidOrganization();
  }
  return nodes.find((node) => node.id === profile.departmentId)?.name ?? '';
}

type IdentityRow = {
  actor_id?: unknown;
  profile?: unknown;
  teacher_status?: unknown;
  body?: unknown;
  complete?: unknown;
};

export async function accountRole(id: string, teacherStatus?: unknown) {
  if (await isSiteAdministrator(id)) return 'admin' as const;
  if (teacherStatus === undefined)
    teacherStatus = (
      await query('SELECT teacher_status FROM teacher_applications WHERE user_id=?', [id])
    )[0]?.teacher_status;
  return teacherStatus ? ('teacher' as const) : ('student' as const);
}

export async function identityView(userId: string) {
  const [row] = (await query(
    `SELECT u.id,a.profile,a.teacher_status,i.body,i.complete
    FROM users u LEFT JOIN teacher_applications a ON a.user_id=u.id
    LEFT JOIN account_identities i ON i.user_id=u.id WHERE u.id=?`,
    [userId],
  )) as IdentityRow[];
  if (!row) throw notFound();
  const role = await accountRole(userId, row.teacher_status ?? null);
  const profile = row.body ? decodeStored<Profile>(row.body) : {};
  if (role === 'teacher' && row.profile) {
    try {
      const name = decodeStored<{ realName?: string }>(row.profile).realName;
      if (name) profile.realName = name;
    } catch (error) {
      if (!(error instanceof StoredDataError)) throw error;
    }
  }
  const nodes = await organizationNodes();
  const required =
    role === 'student' ? [...studentFields] : role === 'teacher' ? [...teacherFields] : [];
  const missing = required.filter((field) => !profile[field]);
  const complete = role === 'admin' || (Number(row.complete) === 1 && !missing.length);
  return {
    role,
    required,
    missing,
    complete,
    locked: complete
      ? [...new Set([...required, ...(role === 'teacher' ? ['realName'] : [])])]
      : role === 'teacher'
        ? ['realName']
        : [],
    profile: {
      ...profile,
      schoolName: nodes.find((node) => node.id === profile.schoolId)?.name ?? '',
      departmentName: nodes.find((node) => node.id === profile.departmentId)?.name ?? '',
      className: nodes.find((node) => node.id === profile.classId)?.name ?? '',
    },
  };
}

export async function identityAudit(
  actorId: string,
  userId: string,
  action: string,
  details: unknown,
) {
  await query(
    'INSERT INTO account_identity_audits (id,actor_id,user_id,action,body,created_at) VALUES (?,?,?,?,?,?)',
    [randomUUID(), actorId, userId, action, seal(JSON.stringify(details)), await databaseTime()],
  );
}

export async function storeIdentity(
  userId: string,
  value: unknown,
  actorId = userId,
  reason?: string,
) {
  return accountChange(async () => {
    if (!reason) await requireAccountActive(userId);
    const current = await identityView(userId);
    if (current.role === 'admin') throw forbidden();
    const profile =
      current.role === 'student'
        ? studentIdentity.parse(value)
        : (reason ? teacherCorrection : teacherOrganization.strict()).parse(value);
    if (current.complete && !reason) {
      if (
        Object.entries(profile).every(
          ([field, val]) => current.profile[field as keyof Profile] === val,
        )
      )
        return current;
      throw new AccountError('身份字段已锁定，请联系管理员更正', 409, 'IDENTITY_LOCKED');
    }
    const department = await validateOrganization(profile, current.profile);
    const student = current.role === 'student' ? studentIdentity.parse(profile) : null;
    const numberHash = student ? studentNumberHash(student.schoolId, student.studentNumber) : null;
    const [duplicate] = numberHash
      ? await query('SELECT user_id FROM account_identities WHERE number_hash=? AND user_id<>?', [
          numberHash,
          userId,
        ])
      : [];
    if (duplicate) throw new AccountError('该学号在学校内已被使用', 409, 'STUDENT_NUMBER_TAKEN');
    const schoolHash = organizationHash(profile.schoolId);
    if (student) {
      const [otherSchool] = await query(
        `SELECT m.id FROM team_members mine
        JOIN teams t ON t.id=mine.team_id AND t.dissolved_at IS NULL
        JOIN team_members m ON m.team_id=t.id AND m.user_id<>mine.user_id
        JOIN account_identities i ON i.user_id=m.user_id
        WHERE mine.user_id=? AND i.school_hash<>?
        UNION SELECT mine.id FROM team_members mine
        JOIN competition_teams ct ON ct.team_id=mine.team_id AND ct.status='active'
        JOIN competitions c ON c.id=ct.competition_id
        JOIN account_identities i ON i.user_id=c.owner_id
        WHERE mine.user_id=? AND i.school_hash<>?
        UNION SELECT mine.id FROM team_members mine
        JOIN teams t ON t.id=mine.team_id AND t.dissolved_at IS NULL
        JOIN team_teachers tt ON tt.team_id=t.id
        JOIN account_identities i ON i.user_id=tt.teacher_user_id
        WHERE mine.user_id=? AND i.school_hash<>?`,
        [userId, schoolHash, userId, schoolHash, userId, schoolHash],
      );
      if (otherSchool) throw new AccountError('请先解除跨校队伍或比赛关系', 403, 'CROSS_SCHOOL');
    } else {
      const [otherSchool] = await query(
        `SELECT m.id FROM competitions c
        JOIN competition_teams ct ON ct.competition_id=c.id AND ct.status='active'
        JOIN team_members m ON m.team_id=ct.team_id
        JOIN account_identities i ON i.user_id=m.user_id
        WHERE (c.owner_id=? OR EXISTS(SELECT 1 FROM competition_collaborators cc WHERE cc.competition_id=c.id AND cc.user_id=?))
        AND i.school_hash<>?
        UNION SELECT m.id FROM team_teachers tt
        JOIN teams t ON t.id=tt.team_id AND t.dissolved_at IS NULL
        JOIN team_members m ON m.team_id=t.id
        JOIN account_identities i ON i.user_id=m.user_id
        WHERE tt.teacher_user_id=? AND i.school_hash<>?`,
        [userId, userId, schoolHash, userId, schoolHash],
      );
      if (otherSchool) throw new AccountError('请先解除跨校比赛关系', 403, 'CROSS_SCHOOL');
    }
    const data = [
      seal(JSON.stringify(profile)),
      1,
      student ? studentNameHash(student.realName) : null,
      schoolHash,
      organizationHash(profile.departmentId),
      student ? organizationHash(student.classId) : null,
      numberHash,
    ];
    const [existing] = await query('SELECT user_id FROM account_identities WHERE user_id=?', [
      userId,
    ]);
    await query(
      existing
        ? 'UPDATE account_identities SET body=?,complete=?,name_hash=?,school_hash=?,department_hash=?,class_hash=?,number_hash=? WHERE user_id=?'
        : 'INSERT INTO account_identities (body,complete,name_hash,school_hash,department_hash,class_hash,number_hash,user_id) VALUES (?,?,?,?,?,?,?,?)',
      [...data, userId],
    );
    if (student) {
      await query(
        'UPDATE team_members SET real_name=?,student_number=?,student_number_hash=NULL WHERE user_id=?',
        [seal(student.realName), seal(student.studentNumber), userId],
      );
      const teams = await query('SELECT team_id FROM team_members WHERE user_id=?', [userId]);
      for (const team of teams) await refreshWorkspaceRostersForTeam(String(team.team_id));
    } else {
      const [application] = await query(
        'SELECT profile FROM teacher_applications WHERE user_id=?',
        [userId],
      );
      const stored = application?.profile
        ? decodeStored<Record<string, unknown>>(application.profile)
        : {};
      const realName =
        'realName' in profile && typeof profile.realName === 'string'
          ? profile.realName
          : stored.realName;
      await query('UPDATE teacher_applications SET profile=?,real_name_hash=? WHERE user_id=?', [
        seal(JSON.stringify({ ...stored, department, ...(realName ? { realName } : {}) })),
        typeof realName === 'string' ? teacherRealNameHash(realName) : null,
        userId,
      ]);
    }
    if (reason)
      await identityAudit(actorId, userId, 'identity_corrected', {
        reason,
        before: current.profile,
        after: profile,
      });
    return identityView(userId);
  });
}

export function registrationIdentity(value: unknown, fields: readonly string[], required: boolean) {
  const input =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
  const selected = Object.fromEntries(
    fields.filter((field) => Object.hasOwn(input, field)).map((field) => [field, input[field]]),
  );
  if (!required && !Object.keys(selected).length) return null;
  return fields.length === 2
    ? teacherOrganization.parse(selected)
    : studentIdentity.parse(selected);
}

export const studentRegistrationFields = studentFields;
export const teacherRegistrationFields = teacherFields;
export const latestIdentity = (request: Request) => request.headers.get('x-zhiqi-identity') === '1';

export async function requireCompleteIdentity(request: Request, userId: string) {
  if (latestIdentity(request) || (await publicOrganizations()).configured) {
    if (!(await identityView(userId)).complete) throw identityRequired();
  }
}

export async function registrationDepartment(profile: z.infer<typeof teacherOrganization> | null) {
  return profile ? validateOrganization(profile, {}) : '';
}

export async function studentTeamIdentity(
  userId: string,
  legacy: { realName?: string; studentNumber?: string },
) {
  await requireAccountActive(userId);
  const identity = await identityView(userId);
  if (identity.role !== 'student') {
    // Old fixtures and older site administrators may own compatibility teams.
    if (identity.role !== 'admin' || !legacy.realName || !legacy.studentNumber) throw forbidden();
  }
  const realName = identity.profile.realName || legacy.realName;
  const studentNumber = identity.profile.studentNumber || legacy.studentNumber;
  if (!realName || !studentNumber) throw identityRequired();
  return { realName, studentNumber };
}

export async function visibleMember(row: Record<string, unknown>) {
  const realName = readSnapshot(row.real_name);
  const studentNumber = readSnapshot(row.student_number) || null;
  const userId = String(row.user_id);
  const [member] = await query(
    'SELECT u.username,i.body FROM users u LEFT JOIN account_identities i ON i.user_id=u.id WHERE u.id=?',
    [userId],
  );
  const profile = member?.body ? decodeStored<Profile>(member.body) : {};
  const [classNode] = profile.classId
    ? await query('SELECT name FROM organization_nodes WHERE id=?', [profile.classId])
    : [];
  return {
    userId,
    username: String(member?.username ?? ''),
    realName: profile.realName || realName || '已注销学生',
    studentNumber: profile.studentNumber || studentNumber,
    classId: profile.classId ?? null,
    className: String(classNode?.name ?? ''),
    gender: profile.gender ?? null,
  };
}

export async function annotationAuthor(userId: string) {
  if (userId === removedTeacher) return '已注销教师';
  if (userId === removedStudent) return '已注销学生';
  const [member] = await query(
    'SELECT u.username,i.body,a.profile FROM users u LEFT JOIN account_identities i ON i.user_id=u.id LEFT JOIN teacher_applications a ON a.user_id=u.id WHERE u.id=?',
    [userId],
  );
  let teacher: { realName?: string } | null = null;
  if (member?.profile) {
    try {
      teacher = decodeStored<{ realName?: string }>(member.profile);
    } catch (error) {
      if (!(error instanceof StoredDataError)) throw error;
    }
  }
  const identity = member?.body ? decodeStored<Profile>(member.body) : null;
  return teacher?.realName || identity?.realName || String(member?.username ?? '');
}

export function disambiguate<
  T extends {
    realName: string;
    className: string;
    classId: string | null;
    gender: string | null;
    studentNumber: string | null;
    username: string;
  },
>(members: T[]) {
  return members.map((member) => {
    const names = members.filter((other) => other.realName === member.realName);
    if (names.length === 1) return { ...member, displayName: member.realName };
    const classmates = names.filter((other) => other.classId === member.classId);
    const sameGender = classmates.filter((other) => other.gender === member.gender);
    const tail = member.studentNumber?.slice(-4);
    const uniqueTail =
      tail && sameGender.filter((other) => other.studentNumber?.slice(-4) === tail).length === 1;
    let displayName = [member.className, member.realName].filter(Boolean).join(' · ');
    if (classmates.length > 1 && member.gender) displayName += '（' + member.gender + '）';
    if (sameGender.length > 1) displayName += uniqueTail ? ' · ' + tail : ' · @' + member.username;
    return { ...member, displayName };
  });
}

async function organizationReferences(node: { id: string; kind: Kind }) {
  const field = { school: 'school_hash', department: 'department_hash', class: 'class_hash' }[
    node.kind
  ];
  const [row] = await query('SELECT COUNT(*) AS n FROM account_identities WHERE ' + field + '=?', [
    organizationHash(node.id),
  ]);
  return Number(row.n);
}

export async function handleOrganizationAdmin(request: Request, id?: string) {
  const method = request.method;
  if (method === 'GET' && !id) {
    const nodes = await organizationNodes();
    return accountJson({
      nodes: await Promise.all(
        nodes.map(async (node) => ({ ...node, references: await organizationReferences(node) })),
      ),
    });
  }
  return accountChange(async () => {
    const nodes = await organizationNodes();
    const current = nodes.find((node) => node.id === id);
    if (id && !current) throw notFound();
    if (current && method === 'DELETE') {
      if (nodes.some((node) => node.parentId === id) || (await organizationReferences(current)))
        throw new AccountError('组织节点仍被引用，请先停用', 409, 'ORGANIZATION_IN_USE');
      await query('DELETE FROM organization_nodes WHERE id=?', [current.id]);
      return accountJson({ ok: true });
    }
    const name = z.string().trim().min(1).max(160);
    if (!id && method === 'POST') {
      const input = z
        .object({ kind: kindSchema, parentId: z.uuid().nullish(), name })
        .strict()
        .parse(await readJson(request));
      const parentId = input.parentId ?? null;
      const parent = nodes.find((node) => node.id === parentId);
      if (
        parentKind[input.kind]
          ? parent?.kind !== parentKind[input.kind] || !parent.active
          : parentId !== null
      )
        throw invalidOrganization();
      const node = {
        id: randomUUID(),
        kind: input.kind,
        parentId,
        name: input.name,
        active: true,
        references: 0,
      };
      if (nodes.some((item) => item.parentId === parentId && item.name === node.name))
        throw invalidOrganization();
      await query(
        'INSERT INTO organization_nodes (id,kind,parent_id,name,active) VALUES (?,?,?,?,1)',
        [node.id, node.kind, parentId, node.name],
      );
      return accountJson({ node }, 201);
    }
    if (current && method === 'PATCH') {
      const input = z
        .object({ name: name.optional(), active: z.boolean().optional() })
        .strict()
        .parse(await readJson(request));
      const node = { ...current, ...input, references: await organizationReferences(current) };
      if (
        nodes.some(
          (item) =>
            item.id !== node.id && item.parentId === node.parentId && item.name === node.name,
        )
      )
        throw invalidOrganization();
      await query('UPDATE organization_nodes SET name=?,active=? WHERE id=?', [
        node.name,
        Number(node.active),
        node.id,
      ]);
      return accountJson({ node });
    }
    throw notFound();
  });
}
