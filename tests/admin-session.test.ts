import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-admin-session-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
delete process.env.DATABASE_URL;

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const file = new URL('../' + specifier.slice(2) + '.ts', import.meta.url);
      return nextResolve(file.href, context);
    }
    return nextResolve(specifier, context);
  },
});
const route = await import('../app/api/[...parts]/route.ts');
const { hashPassword } = await import('../lib/auth.ts');
const { contactHash, digest, seal } = await import('../lib/crypto.ts');
const { mobileRouteAllowed } = await import('../lib/mobile.ts');
const { writeSiteSetting } = await import('../lib/site-settings.ts');
const { query, closeStore } = await import('../lib/store.ts');

test.after(async () => {
  hooks.deregister();
  await closeStore();
  await rm(directory, { recursive: true, force: true });
});

const password = 'isolated-test-pass';

async function call(
  endpoint: string,
  method: 'GET' | 'POST' = 'GET',
  body?: object,
  cookie = '',
  origin?: string,
) {
  return route[method](
    new Request('https://example.test/api/' + endpoint, {
      method,
      headers: {
        host: 'example.test',
        ...(origin ? { origin } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ parts: endpoint.split('/') }) },
  );
}

const cookiePairs = (response: Response) =>
  response.headers.getSetCookie().map((value) => value.split(';', 1)[0]);

test('admin route requires a separate expiring session bound to the normal user', async () => {
  const admin = randomUUID();
  const student = randomUUID();
  const hashed = await hashPassword(password);
  for (const [id, username] of [
    [admin, 'siteowner'],
    [student, 'student'],
  ]) {
    const email = username + '@example.test';
    await query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
      [id, username, contactHash(email), seal(email), 1, hashed, Date.now()],
    );
  }
  await writeSiteSetting('installation', {
    ownerId: admin,
    completedAt: Date.now(),
  });

  const login = (identifier: string, content = password, cookie = '') =>
    call('admin/login', 'POST', { identifier, password: content }, cookie, 'https://example.test');
  const badOrigin = await call(
    'admin/login',
    'POST',
    { identifier: 'siteowner', password },
    '',
    'https://other.test',
  );
  assert.equal(badOrigin.status, 403);
  const invalid = await login('siteowner', 'wrong password');
  assert.equal(invalid.status, 401);
  assert.match((await invalid.json()).error, /账号或密码不正确/);
  const nonAdmin = await login('student');
  assert.equal(nonAdmin.status, 403);
  assert.match((await nonAdmin.json()).error, /当前账号不是站点管理员/);
  const extra = await call('admin/login', 'POST', {
    identifier: 'siteowner',
    password,
    userId: admin,
  });
  assert.equal(extra.status, 400);
  for (const failure of [badOrigin, invalid, nonAdmin, extra]) {
    assert.deepEqual(failure.headers.getSetCookie(), []);
  }
  assert.deepEqual(await query('SELECT token FROM sessions'), []);
  assert.deepEqual(await query('SELECT token FROM admin_sessions'), []);

  const normal = cookiePairs(
    await call('auth/login', 'POST', { identifier: 'siteowner', password }),
  )[0];
  const normalStatus = await (await call('status', 'GET', undefined, normal)).json();
  assert.equal(normalStatus.user.isAdmin, true);
  assert.equal(normalStatus.adminAuthenticated, false);
  const readEndpoints = ['overview', 'users', 'teachers', 'teams'];
  async function assertDenied(endpoint: string, cookie: string, method: 'GET' | 'POST' = 'GET') {
    const response = await call(endpoint, method, method === 'POST' ? {} : undefined, cookie);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'ADMIN_AUTH_REQUIRED');
  }
  for (const endpoint of readEndpoints) await assertDenied('admin/' + endpoint, normal);
  for (const action of ['review', 'grant', 'revoke'])
    await assertDenied(`admin/teachers/${student}/${action}`, normal, 'POST');
  assert.equal((await (await call('status')).json()).adminAuthenticated, false);

  const signedIn = await login('SITEOWNER@example.test', password, normal);
  assert.equal(signedIn.status, 200);
  const reply = await signedIn.json();
  assert.deepEqual(Object.keys(reply).sort(), ['adminExpiresAt', 'username']);
  assert.equal(reply.username, 'siteowner');
  assert.equal(signedIn.headers.getSetCookie().length, 2);
  for (const header of signedIn.headers.getSetCookie()) {
    assert.match(header, /^(zhiqi_session|zhiqi_admin)=[a-f\d]{64};/);
    for (const attribute of ['HttpOnly', 'SameSite=Strict', 'Path=/', 'Secure'])
      assert.ok(header.includes('; ' + attribute));
  }
  assert.match(
    signedIn.headers.getSetCookie().find((cookie) => cookie.startsWith('zhiqi_admin='))!,
    /Max-Age=28800/,
  );
  const [signedNormal, adminCookie] = cookiePairs(signedIn);
  assert.notEqual(signedNormal, normal);
  const both = [signedNormal, adminCookie].join('; ');
  const adminToken = adminCookie.split('=')[1];
  const [row] = await query('SELECT * FROM admin_sessions');
  assert.equal(row.token, digest(adminToken));
  assert.equal(row.user_id, admin);
  assert.equal(Number(row.expires) - Number(row.created_at), 8 * 60 * 60 * 1000);
  assert.equal(Date.parse(reply.adminExpiresAt), Number(row.expires));
  for (const endpoint of readEndpoints)
    assert.equal((await call('admin/' + endpoint, 'GET', undefined, both)).status, 200);
  assert.equal(
    (await (await call('status', 'GET', undefined, both)).json()).adminAuthenticated,
    true,
  );
  await assertDenied('admin/overview', adminCookie);
  await assertDenied(
    'admin/overview',
    signedNormal + '; zhiqi_admin=' + randomBytes(32).toString('hex'),
  );
  const studentNormal = cookiePairs(
    await call('auth/login', 'POST', { identifier: 'student', password }),
  )[0];
  const mismatch = studentNormal + '; ' + adminCookie;
  await assertDenied('admin/overview', mismatch);
  assert.equal(
    (await (await call('status', 'GET', undefined, mismatch)).json()).adminAuthenticated,
    false,
  );

  await query(
    "INSERT INTO teacher_applications (user_id,teacher_status,review_deadline) VALUES (?,'pending',?)",
    [student, Date.now() + 60_000],
  );
  for (const [action, body, result] of [
    ['review', { decision: 'approve' }, 'verified'],
    ['revoke', { reason: '回归测试' }, 'rejected'],
    ['grant', {}, 'verified'],
  ] as const) {
    const response = await call(`admin/teachers/${student}/${action}`, 'POST', body, both);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).teacherStatus, result);
  }

  await query('UPDATE admin_sessions SET expires=? WHERE token=?', [
    Date.now() - 1,
    digest(adminToken),
  ]);
  await assertDenied('admin/users', both);
  assert.equal(
    (await (await call('status', 'GET', undefined, both)).json()).adminAuthenticated,
    false,
  );

  const concurrent = await Promise.all([login('siteowner'), login('siteowner')]);
  const pairs = concurrent.map(cookiePairs);
  assert.notDeepEqual(pairs[0], pairs[1]);
  for (const cookies of pairs)
    assert.equal((await call('admin/overview', 'GET', undefined, cookies.join('; '))).status, 200);

  const logout = await call('admin/logout', 'POST', undefined, pairs[0].join('; '));
  assert.equal(logout.status, 200);
  assert.deepEqual(cookiePairs(logout), ['zhiqi_session=', 'zhiqi_admin=']);
  for (const header of logout.headers.getSetCookie()) assert.match(header, /Max-Age=0; Secure/);
  for (const table of ['sessions', 'admin_sessions']) {
    const token = pairs[0][table === 'sessions' ? 0 : 1].split('=')[1];
    assert.deepEqual(await query(`SELECT token FROM ${table} WHERE token=?`, [digest(token)]), []);
  }
  await assertDenied('admin/overview', pairs[0].join('; '));
  assert.equal(
    (await (await call('status', 'GET', undefined, pairs[0].join('; '))).json()).user,
    null,
  );
  assert.equal((await call('admin/overview', 'GET', undefined, pairs[1].join('; '))).status, 200);

  const ordinaryLogin = await call(
    'auth/login',
    'POST',
    { identifier: 'siteowner', password },
    pairs[1].join('; '),
  );
  assert.equal(ordinaryLogin.status, 200);
  assert.equal(cookiePairs(ordinaryLogin)[1], 'zhiqi_admin=');
  await assertDenied('admin/overview', pairs[1].join('; '));

  const beforeChange = cookiePairs(await login('siteowner')).join('; ');
  const changed = await call(
    'auth/change-password',
    'POST',
    {
      currentPassword: password,
      password: 'new-isolated-pass',
    },
    beforeChange,
  );
  assert.equal(changed.status, 200);
  await assertDenied('admin/overview', beforeChange);
  assert.deepEqual(await query('SELECT token FROM admin_sessions WHERE user_id=?', [admin]), []);

  for (const endpoint of ['login', 'logout', 'overview', 'users', 'teachers', 'teams']) {
    assert.equal(mobileRouteAllowed(['admin', endpoint], 'GET'), false);
    assert.equal(mobileRouteAllowed(['admin', endpoint], 'POST'), false);
  }
});
