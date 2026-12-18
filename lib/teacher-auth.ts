import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contactHash, decodeStored, seal, teacherRealNameHash, unseal } from './crypto.ts';
import { isSiteAdministrator } from './installation.ts';
import { query, transaction } from './store.ts';
import { readJson, StoredDataError } from './api-errors.ts';

export class TeacherAuthError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'TeacherAuthError';
    this.status = status;
  }
}

const day = 86_400_000;
const chinaOffset = 8 * 60 * 60 * 1000;

/** Preserve the China clock time while counting the next seven weekdays. */
export function teacherReviewDeadline(submittedAt: number) {
  let chinaTime = submittedAt + chinaOffset;
  let weekdays = 0;
  while (weekdays < 7) {
    chinaTime += day;
    const dayOfWeek = new Date(chinaTime).getUTCDay();
    if (dayOfWeek >= 1 && dayOfWeek <= 5) weekdays += 1;
  }
  return chinaTime - chinaOffset;
}

const educationDomains = new Set(
  `
  edu edu.cn edu.hk edu.tw edu.mo ac.uk ac.jp edu.au edu.sg edu.kr ac.kr ac.nz
  edu.in ac.in ac.th ac.id ac.il ac.at ac.be ac.cy edu.my edu.tr edu.sa edu.eg
  edu.ng edu.za edu.br edu.mx edu.ar edu.co edu.pe edu.vn edu.pk edu.ph edu.pl
  edu.es edu.it ac.za ac.ke ac.ug ac.tz ac.ir ac.ae ac.ma ac.rs ac.gr
`
    .trim()
    .split(/\s+/),
);
const publicMail = [
  'qq.com',
  '163.com',
  '126.com',
  'yeah.net',
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'yahoo.com',
  'foxmail.com',
];
const matchesDomain = (domain: string, suffix: string) =>
  domain === suffix || domain.endsWith('.' + suffix);

export function requireSchoolEmail(
  email: string,
  configured = process.env.TEACHER_EMAIL_DOMAINS ?? '',
) {
  const domain = email.trim().toLowerCase().split('@').at(-1) ?? '';
  const extras = configured
    .split(',')
    .map((suffix) => suffix.trim().toLowerCase().replace(/^\./, '').replace(/\.$/, ''))
    .filter((suffix) =>
      /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(suffix),
    );
  if (
    publicMail.some((suffix) => matchesDomain(domain, suffix)) ||
    ![...educationDomains, ...extras].some((suffix) => matchesDomain(domain, suffix))
  ) {
    throw new TeacherAuthError('请输入学校邮箱，当前邮箱域名不在学校邮箱允许范围内');
  }
  return email;
}

export const teacherApplicationInput = z
  .object({
    challengeId: z.uuid(),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/),
    contact: z.string().trim().min(1).max(254),
    realName: z.string().trim().min(1).max(120),
    department: z.string().trim().min(1).max(160).optional(),
    schoolId: z.uuid().optional(),
    departmentId: z.uuid().optional(),
    employeeNo: z.string().trim().min(1).max(80),
  })
  .strict()
  .refine((input) => Boolean(input.department || (input.schoolId && input.departmentId)), {
    message: '请选择学校和系部，或填写旧版认证所需的系部',
  });

export type TeacherStatus = 'none' | 'pending' | 'verified' | 'rejected' | 'expired';
type StoredProfile = {
  realName: string;
  department: string;
  employeeNo: string;
  schoolEmail: string;
};
type Row = Awaited<ReturnType<typeof query>>[number];

const asIso = (value: unknown) => {
  const numeric = Number(value);
  return value == null || !Number.isFinite(numeric) ? null : new Date(numeric).toISOString();
};
const asText = (value: unknown) => (value == null ? null : String(value));
const lock = () => (process.env.DATABASE_URL ? ' FOR UPDATE' : '');
const availabilityErrors: Record<'none' | 'rejected' | 'expired', string> = {
  none: '请先完成教师认证',
  rejected: '教师认证已被驳回，请重新提交认证',
  expired: '教师认证已过期，请重新提交认证',
};

export async function expirePendingTeachers(now = Date.now(), userId?: string) {
  await query(
    "UPDATE teacher_applications SET teacher_status='expired' WHERE teacher_status='pending' AND (review_deadline IS NULL OR review_deadline<=?)" +
      (userId ? ' AND user_id=?' : ''),
    userId ? [now, userId] : [now],
  );
}

export async function teacherStatusFor(userId: string, now = Date.now()) {
  await expirePendingTeachers(now, userId);
  const [row] = await query(
    'SELECT teacher_status,review_deadline,reject_reason FROM teacher_applications WHERE user_id=?',
    [userId],
  );
  const teacherStatus = (row?.teacher_status ?? 'none') as TeacherStatus;
  return {
    teacherStatus,
    teacherReviewDeadline: asIso(row?.review_deadline),
    teacherRejectReason:
      teacherStatus === 'rejected' && row?.reject_reason
        ? unseal(String(row.reject_reason)).toString()
        : null,
  };
}

export async function requireTeacher(userId: string) {
  if (await isSiteAdministrator(userId)) return;
  await expirePendingTeachers(Date.now(), userId);
  const [row] = await query(
    'SELECT teacher_status,review_deadline FROM teacher_applications WHERE user_id=?',
    [userId],
  );
  if (row?.teacher_status === 'verified') return;
  if (row?.teacher_status === 'pending' && Number(row.review_deadline) > Date.now()) return;
  const status = row?.teacher_status;
  const reason =
    status === 'pending' || status === 'expired'
      ? 'expired'
      : status === 'rejected'
        ? 'rejected'
        : 'none';
  throw new TeacherAuthError(availabilityErrors[reason], 403);
}

/** Call within the transaction that assigns a primary email or a teacher login alias. */
export async function lockAccountEmail(email: string, userId?: string) {
  const hash = contactHash(email);
  const insert = process.env.DATABASE_URL
    ? 'INSERT INTO account_email_locks (contact_hash) VALUES (?) ON DUPLICATE KEY UPDATE contact_hash=contact_hash'
    : 'INSERT INTO account_email_locks (contact_hash) VALUES (?) ON CONFLICT(contact_hash) DO NOTHING';
  await query(insert, [hash]);
  const [primary] = await query('SELECT id FROM users WHERE contact_hash=?' + lock(), [hash]);
  const [alias] = await query(
    'SELECT user_id FROM teacher_applications WHERE school_email_hash=?' + lock(),
    [hash],
  );
  if ((primary && primary.id !== userId) || (alias && alias.user_id !== userId)) {
    throw new TeacherAuthError('该邮箱已被其他账号使用', 409);
  }
  return hash;
}

export async function saveTeacherApplication(
  userId: string,
  profile: StoredProfile,
  verify?: () => Promise<void>,
) {
  const [current] = await query(
    'SELECT teacher_status,review_deadline,profile FROM teacher_applications WHERE user_id=?' +
      lock(),
    [userId],
  );
  if (current?.teacher_status === 'verified')
    throw new TeacherAuthError('已通过教师认证，无需重复提交', 409);
  if (current?.teacher_status === 'pending' && Number(current.review_deadline) > Date.now())
    throw new TeacherAuthError('教师认证正在审核中，无需重复提交', 409);
  if (current?.profile) {
    try {
      const previous = decodeStored<StoredProfile>(current.profile);
      if (previous.realName) profile = { ...profile, realName: previous.realName };
    } catch (error) {
      if (!(error instanceof StoredDataError)) throw error;
    }
  }
  if (verify) await verify();
  const schoolEmailHash = await lockAccountEmail(profile.schoolEmail, userId);
  const now = Date.now();
  const deadline = teacherReviewDeadline(now);
  const encoded = seal(JSON.stringify(profile));
  const realNameHash = teacherRealNameHash(profile.realName);
  if (current) {
    await query(
      "UPDATE teacher_applications SET teacher_status='pending', school_email_hash=?,real_name_hash=?,profile=?,submitted_at=?,review_deadline=?,reviewed_at=NULL,reviewed_by=NULL,reject_reason=NULL WHERE user_id=?",
      [schoolEmailHash, realNameHash, encoded, now, deadline, userId],
    );
  } else {
    await query(
      "INSERT INTO teacher_applications (user_id,teacher_status,school_email_hash,real_name_hash,profile,submitted_at,review_deadline) VALUES (?,'pending',?,?,?,?,?)",
      [userId, schoolEmailHash, realNameHash, encoded, now, deadline],
    );
  }
  return {
    teacherStatus: 'pending' as const,
    reviewDeadline: new Date(deadline).toISOString(),
  };
}

function applicationView(row: Row) {
  const profile: Partial<StoredProfile> = row.profile
    ? decodeStored<StoredProfile>(row.profile)
    : {};
  return {
    userId: String(row.user_id),
    username: String(row.username),
    realName: profile.realName ?? '',
    schoolEmail: profile.schoolEmail ?? '',
    department: profile.department ?? '',
    employeeNo: profile.employeeNo ?? '',
    teacherStatus: String(row.teacher_status),
    submittedAt: asIso(row.submitted_at),
    reviewDeadline: asIso(row.review_deadline),
    reviewedAt: asIso(row.reviewed_at),
    reviewedBy: asText(row.reviewed_by),
    rejectReason: row.reject_reason ? unseal(String(row.reject_reason)).toString() : null,
  };
}

async function listApplications(search: URLSearchParams) {
  const status = z
    .enum(['pending', 'verified', 'rejected', 'expired', 'all'])
    .parse(search.get('status') || 'all');
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(search.get('limit') || 30);
  const cursor = search.get('cursor');
  const conditions: string[] = [];
  const values: (string | number)[] = [];
  if (status !== 'all') {
    conditions.push('a.teacher_status=?');
    values.push(status);
  }
  if (cursor) {
    const id = z.uuid().parse(cursor);
    const [previous] = await query(
      'SELECT COALESCE(submitted_at,0) AS submitted_at FROM teacher_applications WHERE user_id=?',
      [id],
    );
    if (!previous) throw new TeacherAuthError('审核列表分页位置已失效，请重新加载');
    conditions.push(
      '(COALESCE(a.submitted_at,0)<? OR (COALESCE(a.submitted_at,0)=? AND a.user_id>?))',
    );
    values.push(Number(previous.submitted_at), Number(previous.submitted_at), id);
  }
  const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
  const rows = await query(
    'SELECT a.*,u.username FROM teacher_applications a INNER JOIN users u ON u.id=a.user_id' +
      where +
      ' ORDER BY COALESCE(a.submitted_at,0) DESC,a.user_id LIMIT ?',
    [...values, limit + 1],
  );
  return {
    applications: rows.slice(0, limit).map(applicationView),
    nextCursor: rows.length > limit ? String(rows[limit - 1].user_id) : null,
  };
}

async function reviewApplication(userId: string, administratorId: string, body: unknown) {
  const { decision, reason } = z
    .object({
      decision: z.enum(['approve', 'reject']),
      reason: z.string().trim().max(2000).optional(),
    })
    .strict()
    .parse(body);
  if (decision === 'reject' && !reason) throw new TeacherAuthError('驳回认证时请填写原因');
  const result = await transaction(async () => {
    const [account] = await query('SELECT id FROM users WHERE id=?' + lock(), [userId]);
    if (!account) throw new TeacherAuthError('教师账号不存在', 404);
    const [application] = await query(
      'SELECT teacher_status,review_deadline FROM teacher_applications WHERE user_id=?' + lock(),
      [userId],
    );
    const now = Date.now();
    if (application?.teacher_status === 'expired') return null;
    if (application?.teacher_status !== 'pending')
      throw new TeacherAuthError('该账号没有待审核的教师认证申请', 409);
    if (Number(application.review_deadline) <= now) {
      await expirePendingTeachers(now, userId);
      return null;
    }
    const teacherStatus = decision === 'approve' ? 'verified' : 'rejected';
    await query(
      'UPDATE teacher_applications SET teacher_status=?,reviewed_at=?,reviewed_by=?,reject_reason=? WHERE user_id=?',
      [teacherStatus, now, administratorId, decision === 'reject' ? seal(reason!) : null, userId],
    );
    await query(
      'INSERT INTO audit_events (id,actor_id,scope_type,scope_id,action,created_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), administratorId, 'teacher_application', userId, 'teacher.' + decision, now],
    );
    return { teacherStatus, reviewedAt: new Date(now).toISOString() };
  });
  if (!result) throw new TeacherAuthError('认证申请已过期，教师需重新提交认证', 409);
  return result;
}

export async function handleTeacherAdmin(request: Request, parts: string[], userId: string) {
  if (parts[0] !== 'admin' || parts[1] !== 'teachers') return null;
  if (!(await isSiteAdministrator(userId)))
    throw new TeacherAuthError('仅站点管理员可审核教师认证', 403);
  await expirePendingTeachers();
  const headers = { 'Cache-Control': 'no-store' };
  if (request.method === 'GET' && parts.length === 2)
    return Response.json(await listApplications(new URL(request.url).searchParams), { headers });
  if (request.method === 'POST' && parts.length === 4 && parts[3] === 'review')
    return Response.json(
      await reviewApplication(z.uuid().parse(parts[2]), userId, await readJson(request)),
      { headers },
    );
  throw new TeacherAuthError('接口不存在', 404);
}
