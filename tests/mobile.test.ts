import { test } from 'node:test';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage, RequestOptions } from 'node:http';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mobileGateway, mobileRouteAllowed } from '../lib/mobile.ts';

test('mobile route access is an exact path and method allowlist for legacy and v2 clients', () => {
  const allowed: [string[], string][] = [
    [['status'], 'GET'],
    [['profile'], 'GET'],
    [['profile'], 'PUT'],
    [['privacy'], 'GET'],
    [['workspaces'], 'GET'],
    [['workspaces'], 'POST'],
    [['workspaces', 'w'], 'GET'],
    [['workspaces', 'w', 'imports'], 'POST'],
    [['workspaces', 'w', 'pages', 'd'], 'GET'],
    [['workspaces', 'w', 'verification'], 'POST'],
    [['workspaces', 'w', 'materials'], 'GET'],
    [['workspaces', 'w', 'materials', 'm'], 'PATCH'],
    [['workspaces', 'w', 'materials', 'm', 'files'], 'POST'],
    [['workspaces', 'w', 'members'], 'GET'],
    [['workspaces', 'w', 'packs', 'p', 'annotations'], 'POST'],
    [['classes', 'join'], 'POST'],
    [['classes', 'mine'], 'GET'],
    [['competitions'], 'GET'],
    [['competitions', 'mine'], 'GET'],
    [['competitions', 'join'], 'POST'],
    [['competitions', 'c', 'notices'], 'GET'],
    [['teams'], 'GET'],
    [['teams'], 'POST'],
    [['teams', 'join'], 'POST'],
    [['teams', 't', 'invitations'], 'POST'],
    [['teams', 't', 'members', 'm'], 'DELETE'],
    [['teacher', 'context'], 'GET'],
    [['teacher', 'competitions', 'c', 'dashboard'], 'GET'],
    [['teacher', 'competitions', 'c', 'teams'], 'GET'],
    [['teacher', 'competitions', 'c', 'review-queue'], 'GET'],
    [['teacher', 'notices', 'n', 'dashboard', 'students'], 'GET'],
  ];
  for (const [parts, method] of allowed)
    assert.equal(mobileRouteAllowed(parts, method), true, `${method} ${parts.join('/')}`);

  const denied: [string[], string][] = [
    [['settings', 'model'], 'GET'],
    [['auth', 'setup'], 'POST'],
    [['voice', 'status'], 'GET'],
    [['workspaces', 'w', 'unknown'], 'GET'],
    [['workspaces', 'w', 'verification'], 'DELETE'],
    [['workspaces', 'w', 'materials', 'm', 'files', 'f', 'extra'], 'GET'],
    [['teacher', 'classes'], 'POST'],
    [['teacher', 'templates'], 'GET'],
    [['competitions'], 'DELETE'],
    [['competitions', 'c', 'invitations'], 'POST'],
    [['teams', 't', 'members', 'm'], 'PATCH'],
    [['notices', 'n', 'collaborators', 'join'], 'POST'],
    [['workspaces', 'w', 'packs', 'p', 'submit'], 'GET'],
  ];
  for (const [parts, method] of denied)
    assert.equal(mobileRouteAllowed(parts, method), false, `${method} ${parts.join('/')}`);
});

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-mobile-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
if (process.env.TEST_MYSQL_URL) {
  assert.ok(new URL(process.env.TEST_MYSQL_URL).pathname.endsWith('_test'));
  process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
} else delete process.env.DATABASE_URL;
delete process.env.AI_API_KEY;
delete process.env.EMBEDDING_API_KEY;
const { handleAuth, currentUser, hashPassword, AuthError } = await import('../lib/auth.ts');
const {
  query,
  withOwner,
  listWorkspaces,
  saveWorkspace,
  getWorkspace,
  closeStore,
  deleteWorkspace,
} = await import('../lib/store.ts');
const { contactHash, seal } = await import('../lib/crypto.ts');
const { mobileWorkspace } = await import('../lib/mobile-view.ts');
const { newWorkspace } = await import('../lib/workspace.ts');
const { createImport, readImports, waitForImports } = await import('../lib/import-jobs.ts');

const ownerA = randomUUID(),
  ownerB = randomUUID();
const nameA = 'mobile_' + randomBytes(5).toString('hex'),
  nameB = 'mobile_' + randomBytes(5).toString('hex');
// 使用真实密码派生、会话表和归属查询，测试小程序适配没有另建一套账号逻辑。
test('mobile and browser share accounts while tokens, password changes and data remain isolated', async (t) => {
  try {
    for (const [id, username] of [
      [ownerA, nameA],
      [ownerB, nameB],
    ])
      await query(
        'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password,created_at) VALUES (?,?,?,?,?,?,?)',
        [
          id,
          username,
          contactHash(username + '@example.com'),
          seal(username + '@example.com'),
          1,
          await hashPassword('Mobile-123'),
          Date.now(),
        ],
      );
    const original = async (
      request: Request,
      context: { params: Promise<{ parts: string[] }> },
    ) => {
      const { parts } = await context.params;
      try {
        if (parts[0] === 'auth') return handleAuth(request, parts[1]);
        const user = await currentUser(request);
        if (!user) throw new AuthError();
        return Response.json(
          await withOwner(user.id, () => (parts[1] ? getWorkspace(parts[1]) : listWorkspaces())),
        );
      } catch (e) {
        return Response.json(
          { error: e instanceof Error ? e.message : 'failure' },
          { status: 401 },
        );
      }
    };
    const mobile = mobileGateway(original);
    const call = (
      parts: string[],
      body?: object,
      token?: string,
      extra: Record<string, string> = {},
    ) =>
      mobile(
        new Request('https://site.example/api/mobile/' + parts.join('/'), {
          method: body ? 'POST' : 'GET',
          headers: {
            'Content-Type': 'application/json',
            'x-real-ip': randomUUID(),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...extra,
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        { params: Promise.resolve({ parts }) },
      );
    const web = await handleAuth(
      new Request('https://site.example/api/auth/login', {
        method: 'POST',
        headers: { 'x-real-ip': randomUUID() },
        body: JSON.stringify({ identifier: nameA, password: 'Mobile-123' }),
      }),
      'login',
    );
    const cookie = web.headers.get('set-cookie')!;
    const login = await call(['auth', 'login'], {
      identifier: nameA + '@example.com',
      password: 'Mobile-123',
    });
    const credentials = await login.json();
    assert.match(credentials.token, /^[a-f\d]{64}$/);
    assert.equal(login.headers.get('set-cookie'), null);
    const other = await (
      await call(['auth', 'login'], {
        identifier: nameB,
        password: 'Mobile-123',
      })
    ).json();
    const item = newWorkspace('private-a');
    await withOwner(ownerA, () => saveWorkspace(item));
    await t.test('same account sees website data, another account never does', async () => {
      assert.equal(
        (await (await call(['workspaces'], undefined, credentials.token)).json())[0].id,
        item.id,
      );
      assert.deepEqual(await (await call(['workspaces'], undefined, other.token)).json(), []);
      assert.equal((await call(['workspaces', item.id], undefined, other.token)).status, 401);
      assert.equal(
        (await call(['workspaces'], undefined, undefined, { Cookie: cookie })).status,
        401,
      );
      assert.equal((await call(['workspaces'], undefined, 'malformed')).status, 401);
    });
    await t.test('cross-origin access and setup/configuration routes are blocked', async () => {
      assert.equal(
        (
          await call(['auth', 'login'], {}, undefined, {
            Origin: 'https://attacker.example',
          })
        ).status,
        403,
      );
      assert.equal((await call(['auth', 'setup'], {})).status, 404);
      assert.equal((await call(['settings', 'model'], {})).status, 404);
    });
    await t.test(
      'proxy HTTPS origins retain the public port and reject foreign origins',
      async () => {
        // 模拟反向代理后的内部请求 URL，不能把本机地址误当成用户访问的公开地址。
        const echo = mobileGateway(async () => Response.json({ ok: true }));
        const proxyCall = (origin: string, extra: Record<string, string> = {}) =>
          echo(
            new Request('http://127.0.0.1:3000/api/mobile/status', {
              headers: {
                Host: 'site.example:5675',
                'X-Forwarded-Proto': 'https',
                Origin: origin,
                ...extra,
              },
            }),
            { params: Promise.resolve({ parts: ['status'] }) },
          );
        assert.equal((await proxyCall('https://site.example:5675')).status, 200);
        for (const origin of [
          'https://site.example',
          'http://site.example:5675',
          'https://other.example:5675',
        ])
          assert.equal((await proxyCall(origin)).status, 403);
        // 即使附带其他转发域名，也不能让跨站来源被当作本站。
        assert.equal(
          (
            await proxyCall('https://other.example', {
              'X-Forwarded-Host': 'other.example',
            })
          ).status,
          403,
        );
        assert.equal(
          (
            await proxyCall('https://site.example:5675', {
              'X-Forwarded-Proto': 'https,http',
            })
          ).status,
          403,
        );
      },
    );
    await t.test(
      'native POST override updates through PATCH without exposing cookie credentials',
      async () => {
        const echo = mobileGateway(async (request) =>
          Response.json({
            method: request.method,
            body: await request.json(),
            cookie: request.headers.get('cookie'),
          }),
        );
        const response = await echo(
          new Request('https://site.example/api/mobile/workspaces/x/tasks/y', {
            method: 'POST',
            headers: {
              'X-Zhiqi-Method': 'PATCH',
              Authorization: `Bearer ${credentials.token}`,
            },
            body: JSON.stringify({ status: 'done' }),
          }),
          {
            params: Promise.resolve({
              parts: ['workspaces', 'x', 'tasks', 'y'],
            }),
          },
        );
        assert.equal((await response.json()).method, 'PATCH');
        assert.equal(
          (
            await call(['workspaces'], {}, credentials.token, {
              'X-Zhiqi-Method': 'DELETE',
            })
          ).status,
          400,
        );
        const rawPatch = await echo(
          new Request('https://site.example/api/mobile/workspaces/x/tasks/y', {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${credentials.token}` },
          }),
          {
            params: Promise.resolve({
              parts: ['workspaces', 'x', 'tasks', 'y'],
            }),
          },
        );
        assert.equal(rawPatch.status, 400);
      },
    );
    await t.test('changing password revokes both browser and old mobile sessions', async () => {
      const response = await call(
        ['auth', 'change-password'],
        { currentPassword: 'Mobile-123', password: 'new-password' },
        credentials.token,
      );
      const changed = await response.json();
      assert.ok(changed.token && changed.token !== credentials.token);
      assert.equal(
        await currentUser(
          new Request('https://site.example', {
            headers: { Cookie: cookie },
          }),
        ),
        null,
      );
      assert.equal((await call(['workspaces'], undefined, credentials.token)).status, 401);
      assert.equal((await call(['workspaces'], undefined, changed.token)).status, 200);
      await call(['auth', 'logout'], {}, changed.token);
      assert.equal((await call(['workspaces'], undefined, changed.token)).status, 401);
    });
    await t.test(
      'background imports deduplicate, persist and preserve account/workspace boundaries',
      async (importTest) => {
        const second = newWorkspace('private-b');
        await withOwner(ownerB, () => saveWorkspace(second));
        const form = new FormData();
        form.set('text', '通知甲：请在2026年12月20日前提交参赛报名表。仅限本科在校学生参加。');
        const job = await withOwner(ownerA, () => createImport(ownerA, item.id, form));
        assert.equal(
          (await withOwner(ownerA, () => createImport(ownerA, item.id, form))).id,
          job.id,
        );
        await assert.rejects(() => readImports(ownerB, item.id, job.id));
        await waitForImports();
        assert.equal(
          ((await readImports(ownerA, item.id, job.id)) as { state: string }).state,
          'done',
        );
        const result = await withOwner(ownerA, () => getWorkspace(item.id));
        assert.equal(result.documents.length, 1);
        const mobileView = mobileWorkspace(result);
        assert.equal(mobileView.documents[0].pageCount, result.documents[0].pages.length);
        assert.deepEqual(mobileView.documents[0].pages, []);
        assert.ok(result.documents[0].pages.length, '序列化不能清掉服务器保存的原文');
        assert.match(result.documents[0].pages.join(''), /通知甲/);
        assert.equal((await withOwner(ownerB, () => getWorkspace(second.id))).documents.length, 0);
        const webForm = new FormData();
        webForm.set('url', 'http://127.0.0.1/private');
        const bad = await withOwner(ownerB, () => createImport(ownerB, second.id, webForm));
        await waitForImports();
        const failed = (await readImports(ownerB, second.id, bad.id)) as {
          state: string;
          error: string;
        };
        assert.equal(failed.state, 'error');
        assert.ok(!failed.error.includes('127.0.0.1'));
        const stored = await readFile(path.join(directory, 'imports', bad.id), 'utf8');
        assert.ok(!stored.includes('127.0.0.1'));
        await Promise.all([
          readImports(ownerB, second.id, bad.id, true),
          readImports(ownerB, second.id, bad.id, true),
        ]);
        await waitForImports();
        assert.equal(
          ((await readImports(ownerB, second.id, bad.id)) as { state: string }).state,
          'error',
        );
        importTest.mock.method(dns, 'lookup', (async () => [
          { address: '8.8.8.8', family: 4 },
        ]) as unknown as typeof dns.lookup);
        importTest.mock.method(https, 'request', ((
          url: URL,
          _options: RequestOptions,
          callback: (response: IncomingMessage) => void,
        ) => {
          assert.equal(url.hostname, 'gateway.boxuegu.com');
          const request = new EventEmitter() as EventEmitter & {
            end: () => void;
          };
          request.end = () =>
            queueMicrotask(() => {
              const response = Readable.from([JSON.stringify({ code: 10000 })]) as IncomingMessage;
              response.statusCode = 200;
              response.headers = { 'content-type': 'application/json' };
              callback(response);
            });
          return request;
        }) as unknown as typeof https.request);
        const participant = new FormData();
        participant.set('url', 'https://xuexi.boxuegu.com/matchProcess/?id=185275');
        const event = await createImport(ownerB, second.id, participant);
        await waitForImports();
        const noticeFailure = (await readImports(ownerB, second.id, event.id)) as {
          state: string;
          error: string;
        };
        assert.equal(noticeFailure.state, 'error');
        assert.match(noticeFailure.error, /传智杯参赛流程页面/);
        await withOwner(ownerB, () => deleteWorkspace(second.id));
        await assert.rejects(() => readImports(ownerB, second.id, bad.id));
      },
    );
  } finally {
    await waitForImports();
    // 只移除本套件明确创建的账号和事项，不能影响专用库内其他测试的数据。
    for (const owner of [ownerA, ownerB]) {
      const owned = await withOwner(owner, () => listWorkspaces());
      for (const item of owned) await withOwner(owner, () => deleteWorkspace(item.id));
      await query('DELETE FROM sessions WHERE user_id=?', [owner]);
      await query('DELETE FROM users WHERE id=?', [owner]);
    }
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  }
});
