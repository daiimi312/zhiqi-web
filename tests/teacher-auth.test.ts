import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';

const data = await mkdtemp(path.join(tmpdir(), 'zhiqi-teacher-auth-'));
process.env.DATA_DIR = data;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;
const { query, closeStore, withOwner, saveWorkspace } = await import('../lib/store.ts');
const { contactHash, seal, teacherRealNameHash, unseal } = await import('../lib/crypto.ts');
const { handleAuth, applyForTeacher, AuthError, currentUser, hashPassword } =
  await import('../lib/auth.ts');
const {
  requireSchoolEmail,
  teacherReviewDeadline,
  teacherStatusFor,
  expirePendingTeachers,
  handleTeacherAdmin,
  TeacherAuthError,
} = await import('../lib/teacher-auth.ts');
const { mobileGateway, mobileRouteAllowed } = await import('../lib/mobile.ts');
const { handleCompetitionRequest } = await import('../lib/competition.ts');
const { listAccessibleWorkspaces, workspaceAccess } = await import('../lib/p1.ts');
const { writeSiteSetting } = await import('../lib/site-settings.ts');
const { unexpectedApiError, readJson, StoredDataError } = await import('../lib/api-errors.ts');
const { newWorkspace } = await import('../lib/workspace.ts');

after(async () => {
  await closeStore();
  await rm(data, { recursive: true, force: true });
});

const password = 'teacher-test';
async function account(username: string, email: string, secret = password) {
  const id = randomUUID();
  await query(
    'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) VALUES (?,?,?,?,?,?)',
    [id, username, contactHash(email), seal(email), 1, await hashPassword(secret)],
  );
  return id;
}
function request(parts: string[], method = 'GET', input?: object, queryString = '') {
  return new Request('http://localhost/api/' + parts.join('/') + queryString, {
    method,
    headers: { 'Content-Type': 'application/json', 'x-real-ip': randomUUID() },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }),
  });
}
const auth = (action: string, body: object) =>
  handleAuth(request(['auth', action], 'POST', body), action);
const fields = {
  realName: '示例教师',
  department: '工程学院',
  employeeNo: 'T-231',
};
const denied = (status: number, message?: RegExp) => (error: unknown) =>
  (error instanceof TeacherAuthError || error instanceof AuthError) &&
  error.status === status &&
  (!message || message.test(error.message));
const admin = (userId: string, parts: string[], method = 'GET', input?: object, search = '') =>
  handleTeacherAdmin(request(parts, method, input, search), parts, userId);
const competition = (userId: string, parts: string[], method = 'GET', body?: object) =>
  withOwner(userId, () => handleCompetitionRequest(request(parts, method, body), parts, userId));

test('education domains match full labels and the deadline preserves Beijing time over weekends', () => {
  for (const email of [
    'a@faculty.school.edu.cn',
    'a@school.ac.uk',
    'a@school.edu',
    'a@school.ac.jp',
    'a@school.edu.ng',
  ]) {
    assert.equal(requireSchoolEmail(email, ''), email);
  }
  assert.equal(
    requireSchoolEmail('a@dept.school.example', '.school.example'),
    'a@dept.school.example',
  );
  for (const email of [
    'a@example.com',
    'a@sub.gmail.com',
    'a@school.edu.cn.example',
    'a@notschool.example',
    'a@xnotedu.cn',
  ]) {
    assert.throws(
      () => requireSchoolEmail(email, 'school.example,gmail.com'),
      denied(400, /学校邮箱/),
    );
  }
  const friday = Date.parse('2026-12-18T15:45:00+08:00');
  assert.equal(new Date(teacherReviewDeadline(friday)).toISOString(), '2026-12-29T07:45:00.000Z');
  const fridayLate = Date.parse('2026-12-18T23:45:00+08:00');
  assert.equal(
    new Date(teacherReviewDeadline(fridayLate)).toISOString(),
    '2026-12-29T15:45:00.000Z',
  );
});

test('teacher application lifecycle, email ownership, review and separate mobile session contract', async (t) => {
  const administrator = await account('site_admin', 'admin@example.org');
  await writeSiteSetting('installation', {
    ownerId: administrator,
    completedAt: Date.now(),
  });
  const student = await account('existing_student', 'personal@example.org');
  const outbox = new Map<string, string>();
  let accepted = true;
  t.mock.method(nodemailer, 'createTransport', (() => ({
    sendMail: async (mail: { to: string; text: string }) => {
      outbox.set(mail.to, mail.text.match(/\b\d{6}\b/)![0]);
      return {
        accepted: accepted ? [mail.to] : [],
        rejected: [],
        messageId: 'test',
      };
    },
    close() {},
  })) as unknown as typeof nodemailer.createTransport);
  t.mock.method(console, 'info', () => {});
  for (const key of ['SMTP_URL', 'SMTP_PROVIDER', 'SMTP_HOST', 'MAIL_FROM'])
    delete process.env[key];
  process.env.ALLOW_UNVERIFIED_REGISTRATION = '1';
  await assert.rejects(
    auth('code', { contact: 'first@school.edu', purpose: 'teacher-register' }),
    denied(503, /邮箱验证码服务/),
  );
  process.env.SMTP_URL = 'smtp://never-contacted.invalid';
  process.env.MAIL_FROM = 'sender@example.org';

  const codeFor = async (contact: string, purpose = 'teacher-register') => {
    const result = await (await auth('code', { contact, purpose })).json();
    assert.ok(!('code' in result));
    return {
      challengeId: result.challengeId as string,
      code: outbox.get(contact)!,
      contact,
    };
  };
  await assert.rejects(codeFor('personal@example.com'), denied(400, /学校邮箱/));
  accepted = false;
  await assert.rejects(codeFor('send-fails@school.edu'), denied(502, /验证码发送失败/));
  const [failed] = await query('SELECT id FROM challenges WHERE contact_hash=?', [
    contactHash('send-fails@school.edu'),
  ]);
  assert.equal(failed, undefined);
  accepted = true;

  const wrongPurpose = await codeFor('ordinary@school.edu', 'register');
  await assert.rejects(
    auth('register-teacher', {
      ...fields,
      ...wrongPurpose,
      username: 'educator',
      password,
    }),
    denied(400, /验证码/),
  );
  const teacherCode = await codeFor('teacher@school.ac.uk');
  await assert.rejects(codeFor(teacherCode.contact), denied(429));
  await assert.rejects(
    auth('register', { ...teacherCode, username: 'ordinary', password }),
    denied(400, /验证码/),
  );
  await assert.rejects(auth('recover-username', teacherCode), denied(400, /验证码/));
  const registration = {
    ...fields,
    ...teacherCode,
    username: 'EduCator_1',
    password,
  };
  const mobile = mobileGateway(async (req, context) => {
    const { parts } = await context.params;
    if (parts[0] === 'auth') return handleAuth(req, parts[1]);
    const user = await currentUser(req);
    assert.ok(user);
    if (parts[0] === 'teacher') return Response.json(await applyForTeacher(req, user.id));
    return Response.json({
      user: { ...user, ...(await teacherStatusFor(user.id)) },
    });
  });
  const registered = await mobile(
    request(['mobile', 'auth', 'register-teacher'], 'POST', registration),
    { params: Promise.resolve({ parts: ['auth', 'register-teacher'] }) },
  );
  assert.equal(registered.status, 201);
  assert.equal(registered.headers.has('set-cookie'), false);
  const view = await registered.json();
  assert.equal(view.teacherStatus, 'pending');
  assert.equal(view.username, 'educator_1');
  assert.equal(view.expiresIn, 604800);
  assert.match(view.token, /^[a-f0-9]{64}$/);
  assert.ok(Date.parse(view.reviewDeadline) > Date.now());
  const user = await currentUser(
    new Request('http://localhost', {
      headers: { Cookie: 'zhiqi_session=' + view.token },
    }),
  );
  assert.ok(user?.contactVerified);
  const teacher = user!.id;
  const [stored] = await query(
    'SELECT profile,real_name_hash FROM teacher_applications WHERE user_id=?',
    [teacher],
  );
  assert.match(String(stored.profile), /^v1\./);
  assert.equal(String(stored.profile).includes(fields.employeeNo), false);
  assert.equal(stored.real_name_hash, teacherRealNameHash(fields.realName));
  assert.deepEqual(await teacherStatusFor(teacher), {
    teacherStatus: 'pending',
    teacherReviewDeadline: view.reviewDeadline,
    teacherRejectReason: null,
  });
  await assert.rejects(auth('register-teacher', registration), denied(400, /验证码/));
  const takenUsername = await codeFor('unique@school.edu');
  await assert.rejects(
    auth('register-teacher', {
      ...fields,
      ...takenUsername,
      username: 'educator_1',
      password,
    }),
    denied(409),
  );
  for (const identifier of ['educator_1', 'TEACHER@school.ac.uk', fields.realName])
    assert.equal((await auth('login', { identifier, password, role: 'teacher' })).status, 200);

  assert.equal((await competition(student, ['competitions', 'mine']))?.status, 200);
  assert.equal(
    (
      await competition(student, ['teams'], 'POST', {
        name: '队伍',
        realName: '学生',
        studentNumber: '001',
      })
    )?.status,
    201,
  );
  assert.equal((await competition(student, ['teacher', 'context']))?.status, 403);
  await assert.rejects(admin(student, ['admin', 'teachers']), denied(403));
  assert.equal((await competition(administrator, ['teacher', 'context']))?.status, 200);
  const created = await competition(teacher, ['competitions'], 'POST', {
    name: '认证比赛',
  });
  assert.equal(created?.status, 201);
  const publishedCompetition = (await created!.json()).competition.id;
  const workspace = newWorkspace('比赛源稿');
  workspace.documents.push({
    id: randomUUID(),
    name: 'notice.txt',
    mime: 'text/plain',
    path: '',
    pages: ['比赛报名时请提交材料。'],
    createdAt: workspace.createdAt,
    mode: 'text',
  });
  await withOwner(teacher, () => saveWorkspace(workspace));
  assert.equal(
    (
      await competition(teacher, ['teacher', 'notices'], 'POST', {
        competitionId: publishedCompetition,
        workspaceId: workspace.id,
      })
    )?.status,
    201,
  );

  const staleTime = Date.now() - 1;
  await query('UPDATE teacher_applications SET review_deadline=? WHERE user_id=?', [
    staleTime,
    teacher,
  ]);
  await assert.rejects(
    admin(administrator, ['admin', 'teachers', teacher, 'review'], 'POST', {
      decision: 'approve',
    }),
    denied(409, /过期.*重新提交/),
  );
  assert.equal((await teacherStatusFor(teacher)).teacherStatus, 'expired');
  assert.equal(
    (await competition(teacher, ['teacher', 'competitions', publishedCompetition, 'dashboard']))
      ?.status,
    403,
  );
  assert.equal((await competition(teacher, ['competitions', 'mine']))?.status, 200);
  assert.equal((await workspaceAccess(workspace.id, teacher)).workspace.id, workspace.id);

  const newCode = await codeFor('teacher-new@school.edu');
  assert.equal(
    (
      await applyForTeacher(
        request(['teacher', 'apply'], 'POST', { ...fields, ...newCode }),
        teacher,
      )
    ).teacherStatus,
    'pending',
  );
  assert.equal((await auth('login', { identifier: newCode.contact, password })).status, 200);
  const [primary] = await query('SELECT contact FROM users WHERE id=?', [teacher]);
  assert.equal(unseal(String(primary.contact)).toString(), teacherCode.contact);
  const ordinaryApply = await codeFor('student-school@school.edu.cn');
  assert.equal(
    (
      await applyForTeacher(
        request(['teacher', 'apply'], 'POST', { ...fields, ...ordinaryApply }),
        student,
      )
    ).teacherStatus,
    'pending',
  );
  const [originalStudent] = await query('SELECT contact FROM users WHERE id=?', [student]);
  assert.equal(unseal(String(originalStudent.contact)).toString(), 'personal@example.org');
  const conflictingCode = await codeFor('conflict@school.edu');
  await transactionWithAlias(conflictingCode.contact, student);
  await assert.rejects(
    auth('register-teacher', {
      ...fields,
      ...conflictingCode,
      username: 'conflicting',
      password,
    }),
    denied(409),
  );
  const reviewParts = ['admin', 'teachers', teacher, 'review'];
  await assert.rejects(
    admin(administrator, reviewParts, 'POST', {
      decision: 'reject',
      reason: ' ',
    }),
    denied(400, /原因/),
  );
  const page = await (await admin(
    administrator,
    ['admin', 'teachers'],
    'GET',
    undefined,
    '?status=pending&limit=1',
  ))!.json();
  assert.equal(page.applications.length, 1);
  assert.ok(page.nextCursor);
  const tail = await (await admin(
    administrator,
    ['admin', 'teachers'],
    'GET',
    undefined,
    '?status=pending&limit=1&cursor=' + page.nextCursor,
  ))!.json();
  assert.equal(tail.applications.length, 1);
  assert.notEqual(tail.applications[0].userId, page.nextCursor);
  assert.equal(tail.nextCursor, null);
  const reject = await admin(administrator, reviewParts, 'POST', {
    decision: 'reject',
    reason: '请补充工号',
  });
  assert.equal((await reject!.json()).teacherStatus, 'rejected');
  assert.equal((await teacherStatusFor(teacher)).teacherRejectReason, '请补充工号');
  assert.equal((await competition(teacher, ['teacher', 'notices']))?.status, 403);
  const rejected = await (await admin(
    administrator,
    ['admin', 'teachers'],
    'GET',
    undefined,
    '?status=rejected',
  ))!.json();
  assert.equal(rejected.applications[0].employeeNo, fields.employeeNo);
  assert.equal(rejected.applications[0].reviewedBy, administrator);
  assert.equal('password' in rejected.applications[0], false);
  const resubmit = await codeFor('teacher-third@school.edu');
  const updatedName = '修改后的示例姓名';
  await applyForTeacher(
    request(['teacher', 'apply'], 'POST', { ...fields, ...resubmit, realName: updatedName }),
    teacher,
  );
  const [updated] = await query('SELECT real_name_hash FROM teacher_applications WHERE user_id=?', [
    teacher,
  ]);
  assert.equal(updated.real_name_hash, teacherRealNameHash(fields.realName));
  assert.equal((await teacherStatusFor(teacher)).teacherRejectReason, null);
  const reviews = await Promise.allSettled([
    admin(administrator, reviewParts, 'POST', { decision: 'approve' }),
    admin(administrator, reviewParts, 'POST', { decision: 'approve' }),
  ]);
  assert.equal(reviews.filter((review) => review.status === 'fulfilled').length, 1);
  const deniedReview = reviews.find((review) => review.status === 'rejected');
  assert.ok(deniedReview?.status === 'rejected' && denied(409)(deniedReview.reason));
  assert.equal((await teacherStatusFor(teacher)).teacherStatus, 'verified');
  const [auditCount] = await query(
    "SELECT COUNT(*) AS n FROM audit_events WHERE scope_id=? AND action='teacher.approve'",
    [teacher],
  );
  assert.equal(Number(auditCount.n), 1);
  assert.equal(mobileRouteAllowed(['teacher', 'apply'], 'POST'), true);
  assert.equal(mobileRouteAllowed(['admin', 'teachers'], 'GET'), false);
  const pendingStudentDeadline = Date.now();
  await query('UPDATE teacher_applications SET review_deadline=? WHERE user_id=?', [
    pendingStudentDeadline,
    student,
  ]);
  await expirePendingTeachers(pendingStudentDeadline, student);
  assert.equal((await teacherStatusFor(student)).teacherStatus, 'expired');
});

test('teacher name login migrates legacy profiles and accepts only one password match', async () => {
  const name = '  示例\t Ada   Teacher  ';
  const first = await account('legacy_real_name_one', 'legacy-name-1@example.org');
  const otherPassword = 'different-password';
  const second = await account('legacy_real_name_two', 'legacy-name-2@example.org', otherPassword);
  const corrupt = await account('legacy_real_name_corrupt', 'legacy-name-3@example.org');
  const empty = await account('legacy_real_name_empty', 'legacy-name-4@example.org');
  const student = await account('legacy_name_student', 'legacy-name-5@example.org');
  await query('INSERT INTO user_profiles (owner_id,body) VALUES (?,?)', [
    student,
    seal(JSON.stringify({ realName: '仅学生档案' })),
  ]);
  for (const [id, state, profile] of [
    [first, 'pending', seal(JSON.stringify({ realName: name }))],
    [second, 'rejected', seal(JSON.stringify({ realName: '示例 ada teacher' }))],
    [corrupt, 'verified', 'invalid-profile'],
    [empty, 'verified', null],
  ]) {
    await query(
      'INSERT INTO teacher_applications (user_id,teacher_status,profile,review_deadline) VALUES (?,?,?,?)',
      [id, state, profile, Date.now() + 60_000],
    );
  }
  await query('DROP INDEX teacher_real_name');
  await query('ALTER TABLE teacher_applications DROP COLUMN real_name_hash');
  await closeStore();
  const migrated = () =>
    query(
      'SELECT real_name_hash FROM teacher_applications WHERE user_id IN (?,?) ORDER BY user_id',
      [first, second],
    );
  const expected = Array.from({ length: 2 }, () => ({
    real_name_hash: contactHash('teacher-real-name:示例 ada teacher'),
  }));
  assert.deepEqual(
    (await migrated()).map((row) => ({ ...row })),
    expected,
  );
  await closeStore();
  assert.deepEqual(
    (await migrated()).map((row) => ({ ...row })),
    expected,
  );
  for (const row of await query(
    'SELECT real_name_hash FROM teacher_applications WHERE user_id IN (?,?)',
    [corrupt, empty],
  ))
    assert.equal(row.real_name_hash, null);
  const [index] = await query('PRAGMA index_info(teacher_real_name)');
  assert.equal(index.name, 'real_name_hash');

  const login = (identifier: string, secret: string, role = 'teacher') =>
    auth('login', { identifier, password: secret, role });
  const failure = denied(401, /^账号或密码不正确$/);
  await assert.rejects(login('示例 Ada Teacher', password, 'student'), failure);
  await assert.rejects(login('仅学生档案', password), failure);
  for (const [secret, username] of [
    [password, 'legacy_real_name_one'],
    [otherPassword, 'legacy_real_name_two'],
  ]) {
    const result = await login('  示例 ADA\u3000 Teacher ', secret);
    assert.equal((await result.json()).username, username);
    assert.match(result.headers.get('set-cookie') || '', /zhiqi_session=/);
  }
  assert.equal((await teacherStatusFor(second)).teacherStatus, 'rejected');
  await query('UPDATE teacher_applications SET review_deadline=? WHERE user_id=?', [
    Date.now(),
    first,
  ]);
  assert.equal((await login(name, password)).status, 200);
  assert.equal((await teacherStatusFor(first)).teacherStatus, 'expired');
  await query('UPDATE users SET password=? WHERE id=?', [await hashPassword(password), second]);
  await assert.rejects(login(name, password), failure);

  for (let attempt = 0; attempt < 10; attempt += 1)
    await assert.rejects(login(attempt % 2 ? '没有\t此人' : ' 没有   此人 ', password), failure);
  await assert.rejects(login('没有 此人', password), denied(429));
});

async function transactionWithAlias(email: string, userId: string) {
  await query('UPDATE teacher_applications SET school_email_hash=? WHERE user_id=?', [
    contactHash(email),
    userId,
  ]);
}

test('old competition owners and collaborators are backfilled once and old/empty workspaces load', async () => {
  const owner = await account('historical_owner', 'legacy-owner@example.org');
  const collaborator = await account('historical_collab', 'legacy-collab@example.org');
  const student = await account('historical_student', 'legacy-student@example.org');
  const competitionId = randomUUID();
  await query(
    'INSERT INTO competitions (id,owner_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
    [competitionId, owner, '早期比赛', Date.now(), Date.now()],
  );
  await query(
    'INSERT INTO competition_collaborators (competition_id,user_id,invited_by,joined_at) VALUES (?,?,?,?)',
    [competitionId, collaborator, owner, Date.now()],
  );
  await query('DELETE FROM schema_migrations WHERE id=?', ['teacher-certification-v1']);
  await closeStore();
  assert.equal((await teacherStatusFor(owner)).teacherStatus, 'verified');
  assert.equal((await teacherStatusFor(collaborator)).teacherStatus, 'verified');
  assert.equal((await teacherStatusFor(student)).teacherStatus, 'none');
  assert.equal((await competition(owner, ['teacher', 'context']))?.status, 200);
  assert.deepEqual(await listAccessibleWorkspaces(student), []);
  const id = randomUUID();
  await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [
    id,
    student,
    seal(JSON.stringify({ id, title: '旧事项' })),
  ]);
  assert.deepEqual((await workspaceAccess(id, student)).workspace.documents, []);
  assert.equal((await listAccessibleWorkspaces(student))[0].title, '旧事项');
});

test('business and storage errors are mapped without leaking private data to diagnostic logs', async () => {
  const seen: unknown[] = [];
  const log = (...args: unknown[]) => {
    seen.push(args);
  };
  const req = new Request('http://localhost/api/workspaces/private-token?secret=231231');
  await assert.rejects(
    readJson(new Request('http://localhost', { method: 'POST', body: 'not json' })),
    (error) => unexpectedApiError(req, error, log).status === 400,
  );
  assert.equal(unexpectedApiError(req, new Error('事项不存在或已删除'), log).status, 404);
  const underlying = new SyntaxError('私密通知原文 teacher@example.org 231231');
  const corrupt = new StoredDataError('无法读取', { cause: underlying });
  const response = unexpectedApiError(req, corrupt, log);
  assert.equal(response.status, 500);
  assert.match((await response.json()).error, /无法读取/);
  const locked = Object.assign(new Error('password=abc'), {
    code: 'ER_LOCK_DEADLOCK',
  });
  assert.equal(unexpectedApiError(req, locked, log).status, 503);
  const generic = unexpectedApiError(req, new Error('账号 token 093020 teacher@example.org'), log);
  const fallback = await generic.json();
  assert.equal(fallback.error, '服务暂时不可用，请稍后重试');
  assert.match(fallback.reference, /^[a-f0-9]{8}$/);
  const logged = JSON.stringify(seen);
  for (const sensitive of [
    'private-token',
    '231231',
    '秘密通知原文',
    'abc',
    '093020',
    'teacher@example.org',
  ])
    assert.ok(!logged.includes(sensitive));
  assert.ok(logged.includes('/api/workspaces/:id'));
});
