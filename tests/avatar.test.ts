import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-avatar-test-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;
if (process.env.AVATAR_TEST_MYSQL_URL) {
  const isolated = new URL(process.env.AVATAR_TEST_MYSQL_URL);
  assert.equal(isolated.protocol, 'mysql:');
  assert.equal(isolated.hostname, '127.0.0.1');
  assert.match(isolated.pathname, /^\/avatar_[a-z0-9_]+_test$/);
  process.env.DATABASE_URL = isolated.href;
}
delete process.env.AVATAR_REVIEW_TOKEN;
delete process.env.AVATAR_REVIEWER_NAME;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/'))
      return nextResolve(
        new URL('../' + specifier.slice(2) + '.ts', import.meta.url).href,
        context,
      );
    return nextResolve(specifier, context);
  },
});
const web = await import('../app/api/[...parts]/route.ts');
const mobile = await import('../app/api/mobile/[...parts]/route.ts');
const { query, closeStore } = await import('../lib/store.ts');
const { contactHash, decodeStored, digest, seal } = await import('../lib/crypto.ts');
const { createUserSession, hashPassword } = await import('../lib/auth.ts');
const { accountChange, storeIdentity } = await import('../lib/account-identity.ts');
const { handleDeletion, runScheduledDeletionSweep, sweepAccountDeletions } =
  await import('../lib/account-deletion.ts');
const { queueAvatarCleanup, writeAvatarFile } = await import('../lib/avatar-store.ts');
const { seedTeacherWorkbench } = await import('./fixtures/teacher-workbench.ts');

const fixture = await seedTeacherWorkbench();
const { student, administrator, teacher, collaborator } = fixture.accounts;
const password = 'Test-avatar-28';
const passwordHash = await hashPassword(password);
const reviewerToken = randomBytes(32).toString('hex');
const reviewer = { Authorization: 'Bearer ' + reviewerToken };
const avatarFolder = path.join(directory, 'uploads', 'avatars');
const fixturePhoto = (width = 96, height = 80) =>
  sharp({ create: { width, height, channels: 3, background: '#62a9e4' } });
const png = await fixturePhoto().png().toBuffer();
const jpeg = await fixturePhoto()
  .withExif({ IFD0: { Artist: 'Synthetic Author' } })
  .jpeg()
  .toBuffer();
const webp = await fixturePhoto().webp().toBuffer();

test.after(async () => {
  await runScheduledDeletionSweep();
  hooks.deregister();
  await closeStore();
  await rm(directory, { recursive: true, force: true });
});

function form(bytes = png, type = 'image/png') {
  const result = new FormData();
  result.set('file', new Blob([new Uint8Array(bytes)], { type }), 'ignored-client-name.png');
  return result;
}

function call(
  endpoint: string,
  headers: HeadersInit = {},
  body?: FormData | object,
  useMobile = false,
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set('host', 'example.test');
  const method = body === undefined ? 'GET' : 'POST';
  const url = new URL('https://example.test/api/' + (useMobile ? 'mobile/' : '') + endpoint);
  if (body && !(body instanceof FormData)) requestHeaders.set('Content-Type', 'application/json');
  return (useMobile ? mobile : web)[method](
    new Request(url, {
      method,
      headers: requestHeaders,
      body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ parts: endpoint.split('?')[0].split('/') }) },
  );
}

async function session(id: string) {
  const cookie = (await createUserSession(id, new Request('https://example.test'))).split(';')[0];
  return { cookie };
}

const studentSession = await session(student.id);
const teacherSession = await session(teacher.id);
const pendingSession = await session(collaborator.id);
const adminSession = await session(administrator.id);
const adminToken = randomBytes(32).toString('hex');
await query('INSERT INTO admin_sessions (token,user_id,expires,created_at) VALUES (?,?,?,?)', [
  digest(adminToken),
  administrator.id,
  Date.now() + 60_000,
  Date.now(),
]);
adminSession.cookie += '; zhiqi_admin=' + adminToken;

async function account(username: string) {
  const id = randomUUID();
  const email = username + '@example.test';
  await query(
    'INSERT INTO users (id,username,contact_hash,contact,password,contact_verified) VALUES (?,?,?,?,?,1)',
    [id, username, contactHash(email), seal(email), passwordHash],
  );
  return { id, headers: await session(id) };
}

async function expectCode(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

async function expireMinute(id: string) {
  await query('UPDATE rate_limits SET expires=0 WHERE id=?', [
    digest('avatar:upload:' + id + ':60000'),
  ]);
}

async function rowFor(id: string) {
  const [row] = await query('SELECT * FROM account_avatars WHERE user_id=?', [id]);
  return row;
}

async function school(suffix: string) {
  let parent = null;
  const [schoolId, departmentId, classId] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, kind] of [
    [schoolId, 'school'],
    [departmentId, 'department'],
    [classId, 'class'],
  ]) {
    await query(
      'INSERT INTO organization_nodes (id,kind,parent_id,name,active) VALUES (?,?,?,?,1)',
      [id, kind, parent, 'Fixture ' + kind + suffix],
    );
    parent = id;
  }
  return { schoolId, departmentId, classId };
}

async function studentIdentity(
  id: string,
  organization: Awaited<ReturnType<typeof school>>,
  number: string,
) {
  await storeIdentity(id, {
    ...organization,
    realName: '测试学生',
    gender: '女',
    studentNumber: number,
  });
}

test('Cookie and mobile uploads publish only the current explicitly approved image', async () => {
  const organization = await school('A');
  const remote = await school('B');
  await studentIdentity(student.id, organization, 'FIXTURE-A');
  const { schoolId, departmentId } = organization;
  await storeIdentity(teacher.id, { schoolId, departmentId });
  await storeIdentity(collaborator.id, { schoolId, departmentId });
  const crossSchool = await account('fixture_crossschool');
  await studentIdentity(crossSchool.id, remote, 'FIXTURE-B');
  const mobileAuth = { Authorization: 'Bearer ' + studentSession.cookie.split('=')[1] };
  const own = async () =>
    (await (await call('status', mobileAuth, undefined, true)).json()).user.avatar;
  assert.deepEqual(await own(), { status: 'none', url: null, note: null });
  await expectCode(await call('account/avatar', studentSession, form(), true), 401, 'UNAUTHORIZED');
  await expectCode(await call('account/avatar', pendingSession, form()), 403, 'AVATAR_FORBIDDEN');
  await expectCode(await call('account/avatar', adminSession, form()), 403, 'AVATAR_FORBIDDEN');
  assert.equal(
    (await call('account/avatar', { ...studentSession, origin: 'https://other.test' }, form()))
      .status,
    403,
  );

  const uploaded = await call('account/avatar', mobileAuth, form(jpeg, 'image/jpeg'), true);
  assert.equal(uploaded.status, 201);
  assert.deepEqual(await uploaded.json(), { avatar: await own() });
  assert.equal((await own()).status, 'pending');
  assert.equal((await own()).url, null);
  const current = await rowFor(student.id);
  const oldUrl = 'avatars/' + current.id;
  const adminEndpoint = 'admin/avatars/' + current.id;
  const reviewEndpoint = 'reviewer/avatars/' + current.id;

  await expectCode(await call(oldUrl), 404, 'NOT_FOUND');
  await expectCode(
    await call(reviewEndpoint + '/review', reviewer, { decision: 'approve' }),
    401,
    'UNAUTHORIZED',
  );
  await expectCode(await call(reviewEndpoint + '/content', adminSession), 401, 'UNAUTHORIZED');
  await expectCode(
    await call(adminEndpoint + '/content', studentSession),
    401,
    'ADMIN_AUTH_REQUIRED',
  );
  await expectCode(
    await call(adminEndpoint + '/review', adminSession, { decision: 'approve' }),
    403,
    'AVATAR_FORBIDDEN',
  );
  await expectCode(await call('account/avatar/preview', crossSchool.headers), 404, 'NOT_FOUND');
  assert.equal(
    (await call('account/avatar/preview/' + current.id, crossSchool.headers)).status,
    404,
  );
  assert.equal((await call('reviewer/avatars', mobileAuth, undefined, true)).status, 404);
  assert.equal((await call('teams/' + fixture.managedTeam, crossSchool.headers)).status, 404);

  const preview = await call('account/avatar/preview', mobileAuth, undefined, true);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/webp');
  assert.match(preview.headers.get('cache-control') ?? '', /no-store/);
  const previewBytes = Buffer.from(await preview.arrayBuffer());
  const metadata = await sharp(previewBytes).metadata();
  assert.ok((await sharp(jpeg).metadata()).exif);
  assert.equal(metadata.exif, undefined);
  assert.equal(metadata.xmp, undefined);
  assert.equal(metadata.iptc, undefined);
  assert.equal(metadata.icc, undefined);
  assert.equal((await call(adminEndpoint + '/content', adminSession)).status, 200);

  const currentRoster = async () =>
    (await (await call('teacher/roster?studentNumber=FIXTURE-A', teacherSession)).json()).students;
  const teamView = async () =>
    (await (await call('teams/' + fixture.managedTeam, studentSession)).json()).team;
  const adminDetail = async () =>
    (await (await call('admin/users/' + student.id, adminSession)).json()).user;
  assert.equal((await currentRoster())[0].avatarUrl, null);
  assert.equal((await teamView()).leader.avatarUrl, null);
  assert.equal((await adminDetail()).avatarUrl, null);

  process.env.AVATAR_REVIEW_TOKEN = reviewerToken;
  await expectCode(
    await call('reviewer/avatars', { Authorization: 'Bearer wrong-fixture' }),
    401,
    'UNAUTHORIZED',
  );
  await expectCode(await call('reviewer/avatars?token=' + reviewerToken), 401, 'UNAUTHORIZED');
  const queued = await (await call('reviewer/avatars?status=pending&limit=1', reviewer)).json();
  assert.equal(queued.items[0].id, current.id);
  assert.equal(queued.items[0].realName, '测试学生');
  assert.equal(queued.items[0].previewUrl, '/api/' + reviewEndpoint + '/content');
  assert.doesNotMatch(JSON.stringify(queued), /storage_name|ignored-client-name/);
  assert.equal((await call(reviewEndpoint + '/content', reviewer)).status, 200);

  const approved = await call(reviewEndpoint + '/review', reviewer, {
    decision: 'approve',
    reason: '测试通过',
  });
  assert.equal(approved.status, 200);
  const approvedItem = (await approved.json()).item;
  assert.equal(approvedItem.status, 'approved');
  assert.equal(approvedItem.reviewerName, 'DeepSeek');
  assert.ok(approvedItem.reviewedAt >= approvedItem.submittedAt);
  await expectCode(
    await call(reviewEndpoint + '/review', reviewer, { decision: 'approve' }),
    409,
    'AVATAR_REVIEW_CONFLICT',
  );
  await expectCode(await call('account/avatar/preview', studentSession), 404, 'NOT_FOUND');
  const publicUrl = '/api/' + oldUrl;
  assert.equal((await own()).url, publicUrl);
  assert.equal((await own()).note, '测试通过');
  assert.equal((await currentRoster())[0].avatarUrl, publicUrl);
  assert.equal((await call('account/avatar', crossSchool.headers, form())).status, 201);
  const outside = await rowFor(crossSchool.id);
  assert.equal(
    (await call('reviewer/avatars/' + outside.id + '/review', reviewer, { decision: 'approve' }))
      .status,
    200,
  );
  // Legacy membership can predate school scoping.
  await query(
    "INSERT INTO team_members (id,team_id,user_id,role,real_name,joined_at) VALUES (?,?,?,'member',?,?)",
    [randomUUID(), fixture.managedTeam, crossSchool.id, seal('跨校学生'), Date.now() + 100],
  );
  const outsideMember = (await teamView()).members.find(
    (member: { userId: string }) => member.userId === crossSchool.id,
  );
  assert.equal(outsideMember.avatarUrl, null);
  assert.deepEqual(
    (await (await call('teacher/roster?studentNumber=FIXTURE-B', teacherSession)).json()).students,
    [],
  );
  assert.equal((await teamView()).leader.avatarUrl, publicUrl);
  assert.equal((await teamView()).members[0].avatarUrl, publicUrl);
  assert.equal((await adminDetail()).avatarUrl, publicUrl);
  assert.equal(
    (await (await call('admin/users?q=' + student.username, adminSession)).json()).users[0]
      .avatarUrl,
    publicUrl,
  );
  const workbenchPath = 'teacher/teams/' + fixture.managedTeam + '/workspaces/' + fixture.sharedId;
  assert.equal(
    (await (await call(workbenchPath, teacherSession)).json()).members[0].avatarUrl,
    publicUrl,
  );
  assert.equal(
    (await (await call(workbenchPath, pendingSession)).json()).members[0].avatarUrl,
    null,
  );

  const published = await call(oldUrl);
  assert.equal(published.status, 200);
  assert.equal(published.headers.get('x-content-type-options'), 'nosniff');
  assert.match(published.headers.get('cache-control') ?? '', /no-cache/);
  const etag = published.headers.get('etag')!;
  assert.equal((await call(oldUrl, { 'If-None-Match': 'W/' + etag })).status, 304);
  assert.deepEqual(Buffer.from(await published.arrayBuffer()), previewBytes);

  await expireMinute(student.id);
  const replacements = await Promise.all([
    call('account/avatar', studentSession, form(webp, 'image/webp')),
    call('account/avatar', studentSession, form()),
  ]);
  assert.deepEqual(replacements.map((response) => response.status).sort(), [201, 429]);
  const rate = replacements.find((response) => response.status === 429)!;
  assert.ok(Number(rate.headers.get('retry-after')) > 0);
  await expectCode(rate, 429, 'AVATAR_RATE_LIMITED');
  await expectCode(await call(oldUrl, { 'If-None-Match': etag }), 404, 'NOT_FOUND');
  await expectCode(
    await call(reviewEndpoint + '/review', reviewer, { decision: 'reject', reason: '旧条目' }),
    404,
    'NOT_FOUND',
  );
  assert.equal((await own()).status, 'pending');
  assert.equal((await currentRoster())[0].avatarUrl, null);
  await assert.rejects(access(path.join(avatarFolder, String(current.storage_name))), {
    code: 'ENOENT',
  });

  const replacement = await rowFor(student.id);
  delete process.env.AVATAR_REVIEW_TOKEN;
  const rejectUrl = 'admin/avatars/' + replacement.id + '/review';
  await expectCode(
    await call(rejectUrl, adminSession, { decision: 'reject', reason: '  ' }),
    400,
    'INVALID_INPUT',
  );
  const rejected = await call(rejectUrl, adminSession, {
    decision: 'reject',
    reason: '头像不符合要求',
  });
  assert.equal(rejected.status, 200);
  assert.equal((await rejected.json()).item.previewUrl, null);
  assert.deepEqual(await own(), {
    status: 'rejected',
    url: null,
    note: '头像不符合要求',
    submittedAt: replacement.submitted_at,
  });
  await expectCode(await call('account/avatar/preview', studentSession), 404, 'NOT_FOUND');
  await assert.rejects(access(path.join(avatarFolder, String(replacement.storage_name))), {
    code: 'ENOENT',
  });
  const audits = await query(
    "SELECT actor_id,action,body FROM account_identity_audits WHERE user_id=? AND action LIKE 'avatar_%'",
    [student.id],
  );
  assert.ok(
    audits.some(
      (row) => row.actor_id === 'deepseek-avatar-review' && row.action === 'avatar_approved',
    ),
  );
  const rejection = audits.find((row) => row.action === 'avatar_rejected')!;
  assert.equal(rejection.actor_id, administrator.id);
  assert.equal(decodeStored<{ reason: string }>(rejection.body).reason, '头像不符合要求');
});

test('size, MIME, framing, dimensions, animation and daily quota are checked before storage', async () => {
  const organization = await school('validation');
  const animation = await sharp(Buffer.alloc(64 * 128 * 3).fill(200, 64 * 64 * 3), {
    raw: { width: 64, height: 128, channels: 3, pageHeight: 64 },
  })
    .webp({ delay: [100, 100] })
    .toBuffer();
  assert.equal((await sharp(animation).metadata()).pages, 2);
  const checks = [
    [Buffer.alloc(5 * 1024 * 1024 + 1), 'image/png', 413, 'AVATAR_TOO_LARGE'],
    [Buffer.alloc(6 * 1024 * 1024), 'image/png', 413, 'AVATAR_TOO_LARGE'],
    [Buffer.from('this is not an image'), 'image/png', 415, 'AVATAR_UNSUPPORTED_FORMAT'],
    [png, 'image/jpeg', 415, 'AVATAR_UNSUPPORTED_FORMAT'],
    [png.subarray(0, -12), 'image/png', 422, 'AVATAR_INVALID_IMAGE'],
    [Buffer.concat([jpeg, jpeg]), 'image/jpeg', 422, 'AVATAR_INVALID_IMAGE'],
    [await fixturePhoto(63, 64).png().toBuffer(), 'image/png', 422, 'AVATAR_INVALID_IMAGE'],
    [await fixturePhoto(4097, 64).png().toBuffer(), 'image/png', 422, 'AVATAR_INVALID_IMAGE'],
    [animation, 'image/webp', 422, 'AVATAR_INVALID_IMAGE'],
  ] as const;
  for (const [index, [bytes, mime, status, code]] of checks.entries()) {
    const user = await account('fixture_invalid_' + index);
    await studentIdentity(user.id, organization, 'BAD-' + index);
    await expectCode(await call('account/avatar', user.headers, form(bytes, mime)), status, code);
    assert.equal(await rowFor(user.id), undefined);
  }
  const daily = await account('fixture_daily_quota');
  await studentIdentity(daily.id, organization, 'DAILY');
  for (let attempt = 0; attempt < 5; attempt++) {
    await expireMinute(daily.id);
    await expectCode(
      await call('account/avatar', daily.headers, form(jpeg, 'image/png')),
      415,
      'AVATAR_UNSUPPORTED_FORMAT',
    );
  }
  await expireMinute(daily.id);
  const response = await call('account/avatar', daily.headers, form());
  assert.ok(Number(response.headers.get('retry-after')) > 60);
  await expectCode(response, 429, 'AVATAR_RATE_LIMITED');
});

test('review queue pagination stays scoped to status and supports both reviewer identities', async () => {
  const organization = await school('queue');
  process.env.AVATAR_REVIEW_TOKEN = reviewerToken;
  const student = await account('fixture_queue_student');
  await studentIdentity(student.id, organization, 'QUEUE');
  const ids = [];
  for (const user of [student, { id: teacher.id, headers: teacherSession }]) {
    assert.equal((await call('account/avatar', user.headers, form())).status, 201);
    ids.push((await rowFor(user.id)).id);
  }
  const first = await (await call('reviewer/avatars?limit=1', reviewer)).json();
  assert.ok(first.nextCursor);
  const second = await (
    await call('reviewer/avatars?limit=1&cursor=' + first.nextCursor, reviewer)
  ).json();
  assert.equal(second.nextCursor, null);
  assert.deepEqual(new Set([first.items[0].id, second.items[0].id]), new Set(ids));
  const admin = await (await call('admin/avatars?status=pending', adminSession)).json();
  assert.ok(
    admin.items.every(({ previewUrl }: { previewUrl: string }) =>
      previewUrl.startsWith('/api/admin/avatars/'),
    ),
  );
  await expectCode(await call('reviewer/avatars?cursor=invalid', reviewer), 400, 'INVALID_INPUT');
});

test('replacement and review serialize, cooling-off hides images, and the sweeper resumes durable cleanup', async () => {
  const organization = await school('deletion');
  const user = await account('fixture_avatar_delete');
  await studentIdentity(user.id, organization, 'DELETE-AVATAR');
  await query('DELETE FROM rate_limits WHERE id=?', [
    digest('avatar:review:deepseek-avatar-review:60000'),
  ]);
  process.env.AVATAR_REVIEW_TOKEN = reviewerToken;
  assert.equal((await call('account/avatar', user.headers, form())).status, 201);
  const first = await rowFor(user.id);
  await expireMinute(user.id);
  const [review, replacement] = await Promise.all([
    call('reviewer/avatars/' + first.id + '/review', reviewer, { decision: 'approve' }),
    call('account/avatar', user.headers, form()),
  ]);
  assert.ok([200, 404].includes(review.status));
  assert.equal(replacement.status, 201);
  const current = await rowFor(user.id);
  assert.notEqual(current.id, first.id);
  assert.equal(current.status, 'pending');
  await expectCode(await call('avatars/' + first.id), 404, 'NOT_FOUND');
  assert.equal(
    (await call('reviewer/avatars/' + current.id + '/review', reviewer, { decision: 'approve' }))
      .status,
    200,
  );
  const image = await call('avatars/' + current.id);
  assert.equal(image.status, 200);

  await expireMinute(user.id);
  const multipart = new Request('https://example.test', { method: 'POST', body: form() });
  const chunk = new Uint8Array(await multipart.arrayBuffer());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        started.resolve();
        await release.promise;
        controller.enqueue(chunk);
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const uploadHeaders = new Headers(user.headers);
  uploadHeaders.set('content-type', multipart.headers.get('content-type')!);
  const interruptedUpload = web.POST(
    new Request('https://example.test/api/account/avatar', {
      method: 'POST',
      headers: uploadHeaders,
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' }),
    { params: Promise.resolve({ parts: ['account', 'avatar'] }) },
  );
  await started.promise;

  let code = '';
  const mail = async (_address: string, message: string) => {
    code = /\b\d{6}\b/.exec(message)?.[0] ?? code;
  };
  const request = (body: object) =>
    new Request('https://example.test/api/account/deletion', {
      method: 'POST',
      headers: user.headers,
      body: JSON.stringify(body),
    });
  const challenge = await (
    await handleDeletion(request({ action: 'apply' }), user.id, 'code', mail)
  ).json();
  const deletion = await handleDeletion(
    request({
      password,
      challengeId: challenge.challengeId,
      code,
      confirmed: true,
      confirmedAgain: true,
      acknowledgeRetainedDocuments: true,
    }),
    user.id,
    'apply',
    mail,
  );
  assert.equal(deletion.status, 200);
  release.resolve();
  await expectCode(await interruptedUpload, 403, 'ACCOUNT_DELETION_PENDING');
  assert.equal((await rowFor(user.id)).id, current.id);
  const status = await (await call('status', user.headers)).json();
  assert.equal(status.user.avatar, undefined);
  await expectCode(
    await call('avatars/' + current.id, { 'If-None-Match': image.headers.get('etag')! }),
    404,
    'NOT_FOUND',
  );
  await expectCode(
    await call('account/avatar', user.headers, form()),
    403,
    'ACCOUNT_DELETION_PENDING',
  );
  assert.equal(
    (await (await call('admin/users/' + user.id, adminSession)).json()).user.avatarUrl,
    null,
  );

  // Simulate a process disappearing after persisting an intent and writing a file.
  const orphan = randomUUID() + '.webp';
  await accountChange(async () => queueAvatarCleanup(orphan));
  await writeAvatarFile(orphan, webp);
  await query('UPDATE account_deletions SET delete_at=0 WHERE user_id=?', [user.id]);
  await closeStore();
  assert.equal(await sweepAccountDeletions(mail), 1);
  assert.equal(await rowFor(user.id), undefined);
  assert.deepEqual(
    await query('SELECT id FROM account_identity_audits WHERE user_id=?', [user.id]),
    [],
  );
  assert.ok(!(await readdir(avatarFolder)).includes(orphan));
  await assert.rejects(access(path.join(avatarFolder, String(current.storage_name))), {
    code: 'ENOENT',
  });
});
