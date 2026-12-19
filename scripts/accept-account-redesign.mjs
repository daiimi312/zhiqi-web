import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const directory = await mkdtemp(path.join(process.cwd(), '.account-redesign-e2e-'));
for (const name of Object.keys(process.env))
  if (/^(DATABASE_URL|TEST_MYSQL_URL|MYSQL_|SMTP_|MAIL_|AI_|EMBEDDING_)/.test(name))
    delete process.env[name];
// Explicit empty values override any checked-out Next.js dotenv configuration.
for (const name of ['DATABASE_URL', 'SMTP_URL', 'SMTP_HOST', 'SMTP_PROVIDER', 'MAIL_FROM'])
  process.env[name] = '';
process.env.NODE_ENV = 'development';
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.NEXT_TELEMETRY_DISABLED = '1';

let server;
let closeStore;
try {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) =>
    listener.close((error) => (error ? reject(error) : resolve())),
  );

  const store = await import('../lib/store.ts');
  closeStore = store.closeStore;
  const { contactHash, seal } = await import('../lib/crypto.ts');
  const { hashPassword } = await import('../lib/auth.ts');
  const { writeSiteSetting } = await import('../lib/site-settings.ts');
  const password = randomBytes(9).toString('hex');
  const hashed = await hashPassword(password);
  const ids = {};
  for (const role of ['admin', 'teacher', 'student_a', 'student_b']) {
    const id = randomUUID();
    ids[role] = id;
    const contact = randomUUID() + '@example.invalid';
    await store.query(
      'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,1,?,?)',
      [id, 'e2e_' + role, contactHash(contact), seal(contact), hashed, Date.now()],
    );
  }
  await writeSiteSetting('installation', { ownerId: ids.admin, completedAt: Date.now() });
  await store.query(
    "INSERT INTO teacher_applications (user_id,teacher_status,profile) VALUES (?,'verified',?)",
    [ids.teacher, seal(JSON.stringify({ realName: '测试教师' }))],
  );
  await closeStore();

  server = spawn(
    process.execPath,
    ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', String(port)],
    { stdio: 'ignore', env: process.env },
  );
  const base = 'http://127.0.0.1:' + port;
  let calls = 0;
  async function call(label, endpoint, expected, { method = 'GET', body, headers = {} } = {}) {
    const response = await fetch(base + '/api/' + endpoint, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, expected, label);
    calls++;
    return { body: await response.json(), cookies: response.headers.getSetCookie() };
  }

  let ready = false;
  for (let i = 0; i < 60 && server.exitCode === null; i++) {
    try {
      const response = await fetch(base + '/api/organizations', {
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Start-up and initial route compilation may take a few seconds.
    }
    await delay(250);
  }
  assert.ok(ready, 'Next.js local API ready');

  const admin = await call('admin dual session', 'admin/login', 200, {
    method: 'POST',
    body: { identifier: 'e2e_admin', password },
  });
  const administrator = { cookie: admin.cookies.map((value) => value.split(';')[0]).join('; ') };
  async function organization(kind, name, parentId) {
    return (
      await call('administrator organization insert', 'admin/organizations', 201, {
        method: 'POST',
        headers: administrator,
        body: { kind, name, parentId },
      })
    ).body.node.id;
  }
  const schoolId = await organization('school', '测试学校');
  const departmentId = await organization('department', '测试系部', schoolId);
  const classId = await organization('class', '测试班级', departmentId);
  assert.ok((await call('public mobile dictionary', 'mobile/organizations', 200)).body.configured);

  const teacher = await call('browser login', 'auth/login', 200, {
    method: 'POST',
    body: { identifier: 'e2e_teacher', password, role: 'teacher' },
  });
  const browser = { cookie: teacher.cookies[0].split(';')[0] };
  const missing = await call('required profile guard', 'competitions', 403, { headers: browser });
  assert.equal(missing.body.code, 'IDENTITY_REQUIRED');
  await call('complete teacher profile', 'account/identity', 200, {
    method: 'PUT',
    headers: browser,
    body: { schoolId, departmentId },
  });

  const mobiles = [];
  for (const [index, role] of ['student_a', 'student_b'].entries()) {
    const mobile = await call('mobile login', 'mobile/auth/login', 200, {
      method: 'POST',
      body: { identifier: 'e2e_' + role, password, role: 'student' },
    });
    assert.equal(mobile.cookies.length, 0);
    const headers = { authorization: 'Bearer ' + mobile.body.token };
    mobiles.push(headers);
    await call('complete mobile student profile', 'mobile/account/identity', 200, {
      method: 'PUT',
      headers,
      body: {
        realName: '测试学生',
        studentNumber: 'E2E0' + index,
        schoolId,
        departmentId,
        classId,
        gender: '女',
      },
    });
  }
  const roster = await call('verified teacher roster', 'teacher/roster', 200, { headers: browser });
  assert.equal(roster.body.students.length, 2);
  assert.ok(roster.body.students.every((item) => !Object.hasOwn(item, 'contact')));

  const competition = (
    await call('create competition', 'competitions', 201, {
      method: 'POST',
      headers: browser,
      body: { name: '测试比赛', allowMultipleTeams: false },
    })
  ).body.competition;
  const team = (
    await call('allocate teacher team', 'competitions/' + competition.id + '/teams', 201, {
      method: 'POST',
      headers: browser,
      body: { teamCount: 1, memberLimit: 2, groups: [{ classId }] },
    })
  ).body.teams[0];
  assert.equal(team.leader, null);
  const assistant = async (question, expected, headers = browser) =>
    (
      await call('teacher assistant authorization', 'teacher/ask', expected, {
        method: 'POST',
        headers,
        body: { question },
      })
    ).body;
  await assistant('测试学生在那个队伍', 401, {});
  const byName = await assistant('测试学生在那个队伍', 200);
  assert.equal(byName.mode, 'records');
  assert.match(byName.answer, /多名匹配学生[\s\S]*测试比赛[\s\S]*暂无队长/);
  const byNumber = await assistant('学号E2E00是谁', 200);
  assert.match(byNumber.answer, /测试学生[\s\S]*测试比赛/);
  assert.doesNotMatch(byNumber.answer, /E2E00/);
  assert.match((await assistant('测试比赛每队多少人', 200)).answer, /2 人/);
  assert.match((await assistant('未登记样例在哪队', 200)).answer, /未找到匹配学生/);
  const current = await call('team visible without a leader', 'mobile/teams/' + team.id, 200, {
    headers: mobiles[0],
  });
  assert.equal(current.body.team.canApplyLeader, true);

  const attempts = await Promise.all(
    mobiles.map((headers) =>
      fetch(base + '/api/mobile/teams/' + team.id + '/apply-leader', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true }),
        signal: AbortSignal.timeout(10000),
      }),
    ),
  );
  calls += attempts.length;
  assert.deepEqual(attempts.map((response) => response.status).sort(), [200, 409]);
  const notifications = await call(
    'mobile unread notification count',
    'mobile/account/notifications',
    200,
    { headers: mobiles[0] },
  );
  assert.ok(notifications.body.unreadCount > 0);
  await call('mobile admin denied', 'mobile/admin/account-deletions', 404, { headers: mobiles[0] });

  const nonLeader = attempts.findIndex((response) => response.status === 409);
  const now = Date.now();
  await store.query(
    'INSERT INTO account_deletions (user_id,requested_at,delete_at) VALUES (?,?,?)',
    [ids[nonLeader === 0 ? 'student_a' : 'student_b'], now, now + 72 * 3600000],
  );
  const status = await call('mobile cooling-off state', 'mobile/status', 200, {
    headers: mobiles[nonLeader],
  });
  assert.equal(status.body.deletion.status, 'pending');
  const denied = await call('mobile bypass is blocked', 'mobile/workspaces', 403, {
    headers: mobiles[nonLeader],
  });
  assert.equal(denied.body.code, 'ACCOUNT_DELETION_PENDING');
  await call('administrator deletion list', 'admin/account-deletions', 200, {
    headers: administrator,
  });
  console.log('Account redesign E2E passed (' + calls + ' HTTP requests).');
} finally {
  if (server && server.exitCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  await closeStore?.();
  await rm(directory, { recursive: true, force: true });
}
