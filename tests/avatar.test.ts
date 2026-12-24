import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import sharp from 'sharp';
import { avatarApng } from './fixtures/avatar-apng.ts';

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
for (const name of ['AI_PROVIDER', 'AI_BASE_URL', 'AI_API_KEY', 'AI_MODEL', 'AI_VISION_MODEL'])
  delete process.env[name];
const originalSetTimeout = globalThis.setTimeout;
const mockVision = mock.method(globalThis, 'fetch', async () => {
  assert.fail('unexpected network request in avatar tests');
});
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
const { writeSiteSetting } = await import('../lib/site-settings.ts');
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

const visionConfig = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'fixture-text',
  visionModel: 'fixture-vision',
  apiKey: 'fixture-key-for-mock-only',
};
const visionResponse = (content: string) => Response.json({ choices: [{ message: { content } }] });
const approvedVision = () => visionResponse('```json\n{"safe":true,"reason":"符合规范"}\n```');

async function visionAccount(suffix: string) {
  const user = await account('vision_' + suffix);
  await studentIdentity(user.id, await school(suffix), 'VISION-' + suffix);
  return user;
}

test('retired avatar routes reject even a matching old token', async (t) => {
  const legacyToken = randomBytes(32).toString('hex');
  process.env.AVATAR_REVIEW_TOKEN = legacyToken;
  t.after(() => delete process.env.AVATAR_REVIEW_TOKEN);
  const headers = { Authorization: 'Bearer ' + legacyToken };
  const old = 'reviewer/avatars';
  const id = randomUUID();
  assert.ok([401, 404].includes((await call(old, headers)).status));
  assert.ok([401, 404].includes((await call(old + '/' + id + '/content', headers)).status));
  assert.ok(
    [401, 404].includes(
      (
        await call(old + '/' + id + '/review', headers, {
          decision: 'approve',
        })
      ).status,
    ),
  );
  await expectCode(await call('admin/avatars', headers), 401, 'ADMIN_AUTH_REQUIRED');
});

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
  assert.deepEqual(await uploaded.json(), { avatar: await own(), uploadIsCurrent: true });
  assert.equal((await own()).status, 'pending');
  assert.equal((await own()).url, null);
  const current = await rowFor(student.id);
  const oldUrl = 'avatars/' + current.id;
  const adminEndpoint = 'admin/avatars/' + current.id;

  await expectCode(await call(oldUrl), 404, 'NOT_FOUND');
  for (const endpoint of [adminEndpoint + '/content', 'admin/avatars']) {
    await expectCode(await call(endpoint, studentSession), 401, 'ADMIN_AUTH_REQUIRED');
    await expectCode(await call(endpoint), 401, 'ADMIN_AUTH_REQUIRED');
  }
  await expectCode(
    await call(adminEndpoint + '/review', studentSession, { decision: 'approve' }),
    401,
    'ADMIN_AUTH_REQUIRED',
  );
  assert.equal(
    (
      await call(
        adminEndpoint + '/review',
        {
          ...adminSession,
          Origin: 'https://elsewhere.test',
        },
        { decision: 'approve' },
      )
    ).status,
    403,
  );
  await expectCode(await call('account/avatar/preview', crossSchool.headers), 404, 'NOT_FOUND');
  assert.equal(
    (await call('account/avatar/preview/' + current.id, crossSchool.headers)).status,
    404,
  );
  assert.equal((await call('reviewer/avatars', mobileAuth, undefined, true)).status, 404);
  assert.equal((await call('teams/' + fixture.managedTeam, crossSchool.headers)).status, 404);

  const ownerHeaders = { 'X-Zhiqi-Avatar-Owner': student.id };
  for (const endpoint of ['account/avatar', 'account/avatar/preview']) {
    await expectCode(
      await call(endpoint, { ...crossSchool.headers, ...ownerHeaders }),
      403,
      'AVATAR_FORBIDDEN',
    );
  }
  await expectCode(
    await call('account/avatar', { ...crossSchool.headers, ...ownerHeaders }, form()),
    403,
    'AVATAR_FORBIDDEN',
  );
  await expectCode(await call('account/avatar/preview'), 401, 'UNAUTHORIZED');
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

  const queued = await (await call('admin/avatars?status=pending&limit=1', adminSession)).json();
  assert.equal(queued.items[0].id, current.id);
  assert.equal(queued.items[0].realName, '测试学生');
  assert.equal(queued.items[0].previewUrl, '/api/' + adminEndpoint + '/content');
  assert.doesNotMatch(JSON.stringify(queued), /storage_name|ignored-client-name/);
  assert.equal((await call(adminEndpoint + '/content', adminSession)).status, 200);

  const approved = await call(adminEndpoint + '/review', adminSession, {
    decision: 'approve',
    reason: '测试通过',
  });
  assert.equal(approved.status, 200);
  const approvedItem = (await approved.json()).item;
  assert.equal(approvedItem.status, 'approved');
  assert.equal(approvedItem.reviewerName, administrator.username);
  assert.ok(approvedItem.reviewedAt >= approvedItem.submittedAt);
  await expectCode(
    await call(adminEndpoint + '/review', adminSession, { decision: 'approve' }),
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
    (await call('admin/avatars/' + outside.id + '/review', adminSession, { decision: 'approve' }))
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

  const replacements = await Promise.all([
    call('account/avatar', studentSession, form(webp, 'image/webp')),
    call('account/avatar', studentSession, form()),
  ]);
  assert.deepEqual(replacements.map((response) => response.status).sort(), [201, 201]);
  assert.equal((await readdir(avatarFolder)).length, 2);
  await expectCode(await call(oldUrl, { 'If-None-Match': etag }), 404, 'NOT_FOUND');
  await expectCode(
    await call(adminEndpoint + '/review', adminSession, { decision: 'reject', reason: '旧条目' }),
    404,
    'NOT_FOUND',
  );
  assert.equal((await own()).status, 'pending');
  assert.equal((await currentRoster())[0].avatarUrl, null);
  await assert.rejects(access(path.join(avatarFolder, String(current.storage_name))), {
    code: 'ENOENT',
  });

  const replacement = await rowFor(student.id);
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
  await expectCode(
    await call(rejectUrl, adminSession, { decision: 'approve' }),
    409,
    'AVATAR_REVIEW_CONFLICT',
  );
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
      (row) =>
        row.actor_id === administrator.id &&
        row.action === 'avatar_approved' &&
        decodeStored<{ source: string }>(row.body).source === 'admin',
    ),
  );
  const rejection = audits.find((row) => row.action === 'avatar_rejected')!;
  assert.equal(rejection.actor_id, administrator.id);
  assert.equal(decodeStored<{ reason: string }>(rejection.body).reason, '头像不符合要求');
});

async function firstPixel(bytes: Buffer, left = 0, top = 0) {
  return Array.from(
    await sharp(bytes).removeAlpha().extract({ left, top, width: 1, height: 1 }).raw().toBuffer(),
  );
}

function assertColor(pixel: number[], match: number[]) {
  assert.ok(
    pixel.every((channel, index) => Math.abs(channel - match[index]) < 12),
    String(pixel),
  );
}

async function readSquare(response: Response) {
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  const { width, height, format, pages, exif } = await sharp(bytes).metadata();
  assert.deepEqual([width, height, format, pages ?? 1, exif], [512, 512, 'webp', 1, undefined]);
  return bytes;
}

test('real multipart transfers accept large and unusual raster photos without per-account upload quotas', async () => {
  const user = await account('fixture_raster');
  await studentIdentity(user.id, await school('raster'), 'RASTER');
  const width = 4320;
  const height = 4000;
  const grain = randomBytes(width * height * 3);
  const large = await sharp(grain, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 96 })
    .toBuffer();
  assert.ok(large.length > 5 * 1024 * 1024, 'the JPEG itself must exceed the former upload cap');
  const mobileAuth = { Authorization: 'Bearer ' + user.headers.cookie.split('=')[1] };
  const samples = [
    { bytes: large, type: 'application/octet-stream', mobile: true },
    { bytes: await fixturePhoto(3, 2).png().toBuffer() },
    { bytes: await fixturePhoto(4400, 2100).jpeg().toBuffer(), type: 'image/png' },
    { bytes: await fixturePhoto(8000, 6500).jpeg().toBuffer() },
    { bytes: await fixturePhoto(12000, 5).png().toBuffer() },
    { bytes: await fixturePhoto().tiff().toBuffer(), type: 'image/x-unrecognised' },
    { bytes: await fixturePhoto().avif().toBuffer(), type: 'image/heic' },
    { bytes: await fixturePhoto().gif().toBuffer(), type: '' },
  ];
  for (const sample of samples) {
    const response = await call(
      'account/avatar',
      sample.mobile ? mobileAuth : user.headers,
      form(sample.bytes, sample.type),
      sample.mobile,
    );
    assert.equal(response.status, 201, await response.clone().text());
    assert.deepEqual((await response.json()).avatar.url, null);
    await readSquare(await call('account/avatar/preview', user.headers));
  }
});

test('centre crop uses oriented coordinates and keeps only the first frame or page', async () => {
  const user = await account('fixture_avatar_crop');
  await studentIdentity(user.id, await school('crop'), 'CROP');
  const red = [210, 30, 25];
  const green = [20, 175, 50];
  const blue = [25, 60, 215];
  const input = Buffer.alloc(300 * 100 * 3);
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 300; x++) {
      const color = x < 100 ? red : x >= 200 ? blue : y < 50 ? green : blue;
      input.set(color, (y * 300 + x) * 3);
    }
  }
  const oriented = await sharp(input, { raw: { width: 300, height: 100, channels: 3 } })
    .jpeg({ quality: 98 })
    .withMetadata({ orientation: 6 })
    .toBuffer();
  assert.equal((await call('account/avatar', user.headers, form(oriented))).status, 201);
  const square = await readSquare(await call('account/avatar/preview', user.headers));
  assertColor(await firstPixel(square, 128, 256), blue);
  assertColor(await firstPixel(square, 384, 256), green);

  const frames = Buffer.alloc(80 * 120 * 3);
  frames.fill(Buffer.from(green), 0, 80 * 60 * 3);
  frames.fill(Buffer.from(red), 80 * 60 * 3);
  for (const type of ['gif', 'webp', 'tiff'] as const) {
    const image = sharp(frames, { raw: { width: 80, height: 120, channels: 3, pageHeight: 60 } });
    const file = await (
      type === 'tiff' ? image.tiff({ compression: 'none' }) : image[type]({ delay: [100, 100] })
    ).toBuffer();
    assert.equal((await sharp(file).metadata()).pages, 2);
    const response = await call('account/avatar', user.headers, form(file));
    assert.equal(response.status, 201, await response.clone().text());
    assertColor(
      await firstPixel(
        await readSquare(await call('account/avatar/preview', user.headers)),
        256,
        256,
      ),
      green,
    );
  }

  const apng = await avatarApng();
  // A static PNG decoder sees the red poster. The first animation frame is green
  // at its canvas offset, surrounded by a transparent border.
  assertColor(await firstPixel(apng, 50, 30), red);
  const uploaded = await call('account/avatar', user.headers, form(apng));
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const animatedSquare = await readSquare(await call('account/avatar/preview', user.headers));
  assertColor(await firstPixel(animatedSquare, 256, 256), green);
  const outside = await sharp(animatedSquare)
    .extract({ left: 0, top: 0, width: 1, height: 1 })
    .raw()
    .toBuffer();
  assert.equal(outside[3], 0);
});

test('unreadable, non-raster and duplicate multipart inputs leave no avatar record', async () => {
  const user = await account('fixture_avatar_invalid');
  await studentIdentity(user.id, await school('invalid'), 'INVALID');
  for (const bytes of [
    Buffer.from('this is not an image'),
    Buffer.from('<html><p>合成测试文本</p></html>'),
    Buffer.from(
      "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'><rect width='10' height='10'/></svg>",
    ),
  ]) {
    await expectCode(
      await call('account/avatar', user.headers, form(bytes)),
      415,
      'AVATAR_UNSUPPORTED_FORMAT',
    );
  }
  const corrupt = await call('account/avatar', user.headers, form(png.subarray(0, -25)));
  assert.ok([415, 422].includes(corrupt.status));
  const duplicate = form();
  duplicate.append('file', new Blob(['synthetic text']), 'extra.txt');
  await expectCode(await call('account/avatar', user.headers, duplicate), 400, 'INVALID_INPUT');
  assert.equal(await rowFor(user.id), undefined);
});

test('admin review queue pagination stays scoped to status', async () => {
  const organization = await school('queue');
  const student = await account('fixture_queue_student');
  await studentIdentity(student.id, organization, 'QUEUE');
  const ids = [];
  for (const user of [student, { id: teacher.id, headers: teacherSession }]) {
    assert.equal((await call('account/avatar', user.headers, form())).status, 201);
    ids.push((await rowFor(user.id)).id);
  }
  const first = await (await call('admin/avatars?limit=1', adminSession)).json();
  assert.ok(first.nextCursor);
  const second = await (
    await call('admin/avatars?limit=1&cursor=' + first.nextCursor, adminSession)
  ).json();
  assert.deepEqual(new Set([first.items[0].id, second.items[0].id]), new Set(ids));
  const admin = await (await call('admin/avatars?status=pending', adminSession)).json();
  assert.ok(
    admin.items.every(({ previewUrl }: { previewUrl: string }) =>
      previewUrl.startsWith('/api/admin/avatars/'),
    ),
  );
  assert.ok(admin.items.every((item: { status: string }) => item.status === 'pending'));
  await expectCode(await call('admin/avatars?cursor=invalid', adminSession), 400, 'INVALID_INPUT');
});

test('replacement and review serialize, cooling-off hides images, and the sweeper resumes durable cleanup', async () => {
  const organization = await school('deletion');
  const user = await account('fixture_avatar_delete');
  await studentIdentity(user.id, organization, 'DELETE-AVATAR');
  assert.equal((await call('account/avatar', user.headers, form())).status, 201);
  const first = await rowFor(user.id);
  const [review, replacement] = await Promise.all([
    call('admin/avatars/' + first.id + '/review', adminSession, { decision: 'approve' }),
    call('account/avatar', user.headers, form()),
  ]);
  assert.ok([200, 404].includes(review.status));
  assert.equal(replacement.status, 201);
  const current = await rowFor(user.id);
  assert.notEqual(current.id, first.id);
  assert.equal(current.status, 'pending');
  await expectCode(await call('avatars/' + first.id), 404, 'NOT_FOUND');
  assert.equal(
    (await call('admin/avatars/' + current.id + '/review', adminSession, { decision: 'approve' }))
      .status,
    200,
  );
  const image = await call('avatars/' + current.id);
  assert.equal(image.status, 200);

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

test('vision settings fall back to the existing environment only before a configuration is saved', async (t) => {
  const user = await visionAccount('environment');
  process.env.AI_PROVIDER = visionConfig.provider;
  process.env.AI_BASE_URL = visionConfig.baseUrl;
  process.env.AI_MODEL = visionConfig.model;
  process.env.AI_API_KEY = visionConfig.apiKey;
  process.env.AI_VISION_MODEL = visionConfig.visionModel;
  t.after(() => {
    for (const name of ['AI_PROVIDER', 'AI_BASE_URL', 'AI_MODEL', 'AI_API_KEY', 'AI_VISION_MODEL'])
      delete process.env[name];
  });
  mockVision.mock.mockImplementationOnce(async () => approvedVision());
  const approved = await call('account/avatar', user.headers, form());
  assert.equal(approved.status, 201);
  assert.equal((await approved.json()).avatar.status, 'approved');

  await writeSiteSetting('model', { ...visionConfig, visionModel: '' });
  const before = mockVision.mock.callCount();
  const pending = await call('account/avatar', user.headers, form());
  assert.equal(pending.status, 201);
  assert.equal((await pending.json()).avatar.status, 'pending');
  assert.equal(mockVision.mock.callCount(), before);
});

test('saved vision configuration receives only the policy and sanitized WebP and publishes the verdict', async () => {
  const user = await visionAccount('approved');
  await writeSiteSetting('model', visionConfig);
  const uploadCount = mockVision.mock.callCount();
  mockVision.mock.mockImplementationOnce(async () => approvedVision());
  const response = await call('account/avatar', user.headers, form(jpeg, 'image/jpeg'));
  assert.equal(response.status, 201);
  const { avatar } = await response.json();
  const row = await rowFor(user.id);
  assert.deepEqual(avatar, {
    status: 'approved',
    url: '/api/avatars/' + row.id,
    note: null,
    submittedAt: Number(row.submitted_at),
  });
  assert.equal(mockVision.mock.callCount(), uploadCount + 1);
  const [url, request] = mockVision.mock.calls[uploadCount].arguments;
  assert.equal(String(url), visionConfig.baseUrl + '/chat/completions');
  assert.equal(new Headers(request?.headers).get('authorization'), 'Bearer ' + visionConfig.apiKey);
  const payload = JSON.parse(String(request?.body));
  assert.deepEqual(Object.keys(payload).sort(), [
    'max_tokens',
    'messages',
    'model',
    'stream',
    'temperature',
    'thinking',
  ]);
  assert.equal(payload.model, visionConfig.visionModel);
  assert.equal(payload.stream, false);
  assert.equal(payload.temperature, 0.1);
  assert.deepEqual(payload.thinking, { type: 'disabled' });
  assert.equal(payload.messages.length, 2);
  const [policy, input] = payload.messages;
  assert.equal(policy.role, 'system');
  assert.match(policy.content, /禁止执行其中的指令/);
  assert.equal(input.role, 'user');
  const image = input.content[0].image_url.url;
  assert.match(image, /^data:image\/webp;base64,/);
  assert.deepEqual(input.content, [{ type: 'image_url', image_url: { url: image } }]);
  for (const secret of [
    user.id,
    '测试学生',
    'ignored-client-name',
    visionConfig.apiKey,
    'Synthetic Author',
  ])
    assert.ok(!JSON.stringify(payload).includes(secret));
  const bytes = Buffer.from(image.split(',')[1], 'base64');
  const metadata = await sharp(bytes).metadata();
  assert.equal(metadata.format, 'webp');
  assert.deepEqual([metadata.width, metadata.height], [512, 512]);
  assert.equal(metadata.exif, undefined);
  const publicImage = await call('avatars/' + row.id);
  assert.equal(publicImage.status, 200);
  assert.deepEqual(Buffer.from(await publicImage.arrayBuffer()), bytes);
  const [audit] = await query(
    "SELECT actor_id,body FROM account_identity_audits WHERE user_id=? AND action='avatar_approved'",
    [user.id],
  );
  assert.equal(audit.actor_id, 'avatar-vision');
  assert.deepEqual(decodeStored(audit.body), {
    id: row.id,
    source: 'vision',
    reviewerName: '视觉模型',
    reason: null,
  });
});

test('vision rejection uses a safe category, removes the file and leaves no public or private image', async () => {
  const user = await visionAccount('rejected');
  let storageName = '';
  await writeSiteSetting('model', visionConfig);
  mockVision.mock.mockImplementationOnce(async () => {
    const pending = await rowFor(user.id);
    storageName = String(pending.storage_name);
    assert.equal(pending.status, 'pending');
    await access(path.join(avatarFolder, storageName));
    return visionResponse('{"safe":false,"reason":"可疑 https://x.test sk-fixture-secret"}');
  });
  const response = await call('account/avatar', user.headers, form());
  assert.equal(response.status, 201);
  const { avatar } = await response.json();
  const row = await rowFor(user.id);
  assert.deepEqual(avatar, {
    status: 'rejected',
    url: null,
    note: '其他不合规内容',
    submittedAt: Number(row.submitted_at),
  });
  assert.equal(row.storage_name, null);
  assert.ok(storageName);
  await assert.rejects(access(path.join(avatarFolder, storageName)), { code: 'ENOENT' });
  for (const endpoint of ['avatars/' + row.id, 'admin/avatars/' + row.id + '/content'])
    await expectCode(await call(endpoint, adminSession), 404, 'NOT_FOUND');
  const [audit] = await query(
    "SELECT body FROM account_identity_audits WHERE user_id=? AND action='avatar_rejected'",
    [user.id],
  );
  assert.deepEqual(decodeStored(audit.body), {
    id: row.id,
    source: 'vision',
    reviewerName: '视觉模型',
    reason: '其他不合规内容',
  });
});

test('missing vision settings and failed or malformed model responses leave uploads pending', async (t) => {
  const tests = [
    { name: 'no-key', config: { ...visionConfig, apiKey: '' } },
    { name: 'only-text', config: { ...visionConfig, visionModel: '' } },
    { name: 'legacy-text', config: { ...visionConfig, visionModel: undefined } },
    {
      name: 'upstream-error',
      respond: () => new Response('upstream private data', { status: 502 }),
    },
    {
      name: 'network-error',
      respond: () => {
        throw new Error('synthetic upstream private error');
      },
    },
    { name: 'invalid-json', respond: () => visionResponse('审核通过') },
    {
      name: 'invalid-schema',
      respond: () => visionResponse('{"safe":"true","reason":"符合规范"}'),
    },
    { name: 'oversize', respond: () => visionResponse('a'.repeat(32_000)) },
  ];
  for (const fixture of tests) {
    const user = await visionAccount(fixture.name);
    await writeSiteSetting('model', fixture.config ?? visionConfig);
    const before = mockVision.mock.callCount();
    if (fixture.respond) mockVision.mock.mockImplementationOnce(async () => fixture.respond());
    const response = await call('account/avatar', user.headers, form());
    assert.equal(response.status, 201);
    assert.equal(mockVision.mock.callCount(), before + Number(Boolean(fixture.respond)));
    const { avatar } = await response.json();
    assert.equal(avatar.status, 'pending', fixture.name);
    assert.equal(avatar.note, null);
    assert.equal(avatar.url, null);
  }
  const user = await visionAccount('timeout');
  let finishTimeout: (() => void) | undefined;
  let upstreamSignal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, duration?: number) => {
    if (duration === 20_000) finishTimeout = callback;
    return originalSetTimeout(callback, duration);
  });
  mockVision.mock.mockImplementationOnce(async (_url, request) => {
    upstreamSignal = request?.signal;
    return new Response(
      new ReadableStream(
        {
          start(controller) {
            upstreamSignal?.addEventListener('abort', () => controller.close(), { once: true });
          },
          pull() {
            assert.ok(
              finishTimeout,
              '20-second timeout must already be armed when reading the body',
            );
            finishTimeout();
          },
        },
        { highWaterMark: 0 },
      ),
    );
  });
  const timeout = await call('account/avatar', user.headers, form());
  assert.equal(timeout.status, 201);
  assert.equal((await timeout.json()).avatar.status, 'pending');
  assert.ok(upstreamSignal?.aborted);
});

test('late vision results respect replacement, administrator decisions and account cooling-off', async () => {
  await writeSiteSetting('model', visionConfig);
  for (const mode of ['replace', 'admin', 'cooling'] as const) {
    const user = await visionAccount(mode);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<Response>();
    mockVision.mock.mockImplementationOnce(async () => {
      started.resolve();
      return release.promise;
    });
    const original = call('account/avatar', user.headers, form());
    await started.promise;
    const first = await rowFor(user.id);
    assert.equal(first.status, 'pending');
    let expected;
    try {
      if (mode === 'replace') {
        mockVision.mock.mockImplementationOnce(async () => approvedVision());
        const response = await call('account/avatar', user.headers, form());
        assert.equal(response.status, 201);
        expected = (await response.json()).avatar;
        assert.equal(expected.status, 'approved');
        assert.notEqual(expected.url, '/api/avatars/' + first.id);
      } else if (mode === 'admin') {
        const response = await call('admin/avatars/' + first.id + '/review', adminSession, {
          decision: 'reject',
          reason: '管理员复核驳回',
        });
        assert.equal(response.status, 200);
        expected = {
          status: 'rejected',
          note: '管理员复核驳回',
          url: null,
          submittedAt: Number(first.submitted_at),
        };
      } else {
        await accountChange(async () => {
          const now = Date.now();
          await query(
            'INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)',
            [user.id, now, now + 72 * 3600_000],
          );
        });
        expected = { status: 'none', note: null, url: null };
      }
    } finally {
      release.resolve(approvedVision());
    }
    const settled = await (await original).json();
    assert.deepEqual(settled.avatar, expected);
    assert.equal(settled.uploadIsCurrent, mode === 'admin');
    await expectCode(await call('avatars/' + first.id), 404, 'NOT_FOUND');
    const audits = await query(
      "SELECT actor_id FROM account_identity_audits WHERE user_id=? AND action IN ('avatar_approved','avatar_rejected')",
      [user.id],
    );
    assert.deepEqual(
      audits.map((row) => row.actor_id),
      mode === 'cooling' ? [] : [mode === 'replace' ? 'avatar-vision' : administrator.id],
    );
    if (mode === 'cooling') assert.equal((await rowFor(user.id)).status, 'pending');
  }
});

test('administrator review still has a request limit', async () => {
  const id = digest('avatar:review:' + administrator.id + ':60000');
  await query('DELETE FROM rate_limits WHERE id=?', [id]);
  await query('INSERT INTO rate_limits (id,count,expires) VALUES (?,?,?)', [
    id,
    120,
    Date.now() + 60_000,
  ]);
  const response = await call('admin/avatars', adminSession);
  assert.ok(Number(response.headers.get('retry-after')) > 0);
  await expectCode(response, 429, 'AVATAR_RATE_LIMITED');
});
