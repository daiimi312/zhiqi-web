import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import type { Workspace } from '../lib/types.ts';

const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-accounts-test-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
if (process.env.TEST_MYSQL_URL) {
  assert.ok(
    new URL(process.env.TEST_MYSQL_URL).pathname.endsWith('_test'),
    'MySQL tests require a dedicated _test database',
  );
  process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
} else delete process.env.DATABASE_URL;
const {
  handleAuth,
  currentUser,
  hashPassword,
  verifyPassword,
  normalizeEmail,
  deliveryConfigured,
  AuthError,
} = await import('../lib/auth.ts');
const {
  query,
  withOwner,
  saveWorkspace,
  listWorkspaces,
  getWorkspace,
  mutateWorkspace,
  insertChunks,
  getChunks,
  deleteWorkspace,
  getProfile,
  saveProfile,
  closeStore,
} = await import('../lib/store.ts');
const { emptyProfile } = await import('../lib/eligibility.ts');
const { seal, unseal, digest, contactHash } = await import('../lib/crypto.ts');
const { installationToken } = await import('../lib/installation.ts');

test('accounts, verification, sessions, encrypted storage and per-user ownership', async (t) => {
  const suffix = randomBytes(4).toString('hex');
  const email = `user-${suffix}@example.com`,
    otherEmail = `other-${suffix}@example.com`;
  const username = `user_${suffix}`,
    otherName = `other_${suffix}`;
  const password = 'Test-password-137!';
  const outbox: { to: string; text: string }[] = [];
  let smtpAccepts = true;
  process.env.SMTP_URL = 'smtp://never-contacted.invalid';
  process.env.MAIL_FROM = 'test@example.com';
  process.env.ALLOW_UNVERIFIED_REGISTRATION = '1';
  t.mock.method(nodemailer, 'createTransport', (() => ({
    sendMail: async (mail: { to: string; text: string }) => {
      outbox.push(mail);
      return {
        accepted: smtpAccepts ? [mail.to] : [],
        rejected: [],
        messageId: 'test-message',
      };
    },
    close: () => {},
  })) as unknown as typeof nodemailer.createTransport);
  t.mock.method(console, 'info', () => {});
  // 账号测试不访问真实模型厂商；初始化仍需通过完整的三步能力校验。
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string | URL | Request, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      if (body.stream)
        return new Response(
          'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      if (body.tools)
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'account-probe',
                    type: 'function',
                    function: {
                      name: 'deployment_probe',
                      arguments: '{"ok":true}',
                    },
                  },
                ],
              },
            },
          ],
        });
      return Response.json({
        choices: [{ message: { content: '{"ok":true}' } }],
      });
    },
  );
  const auth = (action: string, body: unknown, cookie = '') =>
    handleAuth(
      new Request(`http://localhost/api/auth/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-real-ip': randomUUID(),
          Cookie: cookie,
        },
        body: JSON.stringify(body),
      }),
      action,
    );
  const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
  const code = async (contact: string, purpose: 'register' | 'recover') => {
    await query('DELETE FROM rate_limits WHERE id=?', [digest(`send:${contact}`)]);
    const response = await auth('code', { contact, purpose });
    const data = await response.json();
    const message = outbox.at(-1)!;
    const value = message.text.match(/\d{6}/)![0];
    assert.ok(!JSON.stringify(data).includes(value), 'Codes must never be returned to the client');
    return { challengeId: data.challengeId as string, code: value, contact };
  };
  let firstId = '',
    secondId = '',
    setupId = '',
    workspaceId = '';
  try {
    // 普通账号场景先经过真实初始化，避免把开放注册误当成部署入口。
    const initialized = await auth('setup', {
      token: await installationToken(),
      username: `owner_${suffix}`,
      password: 'x',
      confirmPassword: 'x',
      model: {
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com',
        model: 'synthetic-model',
        apiKey: 'account-test-only-key',
        visionModel: '',
      },
    });
    assert.equal(initialized.status, 200);
    setupId = (await currentUser(
      new Request('http://localhost', {
        headers: { Cookie: cookie(initialized) },
      }),
    ))!.id;
    await t.test('registration and account recovery accept email addresses only', async () => {
      assert.equal(normalizeEmail('  Owner@Example.com  '), 'owner@example.com');
      assert.deepEqual(Object.keys(await deliveryConfigured()), ['email']);
      for (const contact of ['13800138000', '+86 13800138000']) {
        for (const action of ['code', 'register', 'recover-username', 'reset-password']) {
          await assert.rejects(
            auth(action, {
              contact,
              purpose: 'register',
              username: 'phone_' + suffix,
              password,
            }),
            (error: unknown) =>
              error instanceof AuthError && error.status === 400 && error.message.includes('邮箱'),
          );
        }
      }
      assert.equal(outbox.length, 0, 'Invalid contacts must not trigger email delivery');
    });
    await t.test(
      'selected senders work without a legacy URL and failed delivery removes the code',
      async () => {
        // 使用隔离测试库和模拟邮件，既不调用生产账号，也不发送外部邮件。
        const contact = `delivery-${suffix}@icloud.com`;
        const keys = ['SMTP_PROVIDER', 'SMTP_USER', 'SMTP_PASS', 'SMTP_URL'] as const;
        const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
        try {
          delete process.env.SMTP_URL;
          process.env.SMTP_PROVIDER = 'qq';
          process.env.SMTP_USER = 'test@example.com';
          process.env.SMTP_PASS = 'test-authorization';
          assert.equal((await deliveryConfigured()).email, true);
          const delivered = await auth('code', {
            contact,
            purpose: 'register',
          });
          const proof = await delivered.json();
          assert.equal(delivered.status, 200);
          assert.equal(
            (await query('SELECT id FROM challenges WHERE id=?', [proof.challengeId])).length,
            1,
          );
          await query('DELETE FROM challenges WHERE id=?', [proof.challengeId]);
          await query('DELETE FROM rate_limits WHERE id=?', [digest(`send:${contact}`)]);
          // SMTP 没有接受地址时必须失败，并删除刚创建的验证码。
          smtpAccepts = false;
          await assert.rejects(
            auth('code', { contact, purpose: 'register' }),
            (error: unknown) =>
              error instanceof AuthError &&
              error.status === 502 &&
              error.message === '验证码发送失败，请稍后重试',
          );
          assert.equal(
            (await query('SELECT id FROM challenges WHERE contact_hash=?', [contactHash(contact)]))
              .length,
            0,
          );
          for (const domain of [
            'qq.com',
            '163.com',
            '126.com',
            'gmail.com',
            'outlook.com',
            'hotmail.com',
            'icloud.com',
          ])
            assert.equal(normalizeEmail(`  USER@${domain.toUpperCase()}  `), `user@${domain}`);
        } finally {
          // 恢复本测试的发信环境，不影响后面的注册和找回场景。
          smtpAccepts = true;
          for (const key of keys) {
            if (previous[key] === undefined) delete process.env[key];
            else process.env[key] = previous[key];
          }
        }
      },
    );
    await t.test('password hashes are salted; AES-GCM detects tampering', async () => {
      const first = await hashPassword(password),
        second = await hashPassword(password);
      assert.notEqual(first, second);
      assert.ok(!first.includes(password));
      assert.equal(await verifyPassword(password, first), true);
      assert.equal(await verifyPassword('incorrect', first), false);
      const encrypted = seal('private-notice-data');
      assert.ok(!encrypted.includes('private-notice-data'));
      assert.equal(unseal(encrypted).toString(), 'private-notice-data');
      const parts = encrypted.split('.');
      parts[2] = Buffer.alloc(16).toString('base64');
      assert.throws(() => unseal(parts.join('.')));
    });
    await t.test(
      'new passwords accept 1 through 20 characters across account actions',
      async () => {
        // 在独立测试库检查边界，不创建正式站账号，也不发送真实邮件。
        for (const value of ['a', 'a'.repeat(20)]) {
          const hash = await hashPassword(value);
          assert.equal(await verifyPassword(value, hash), true);
        }
        for (const value of ['', 'a'.repeat(21)]) {
          await assert.rejects(hashPassword(value));
          for (const action of ['register', 'reset-password']) {
            await assert.rejects(
              auth(action, { username, contact: email, password: value }),
              (error: unknown) => error instanceof Error && error.name === 'ZodError',
            );
          }
        }
      },
    );
    await t.test(
      'configured registration requires a valid contact-bound single-use code',
      async () => {
        await assert.rejects(auth('register', { username, contact: email, password }), /验证码/);
        const challenge = await code(email, 'register');
        await assert.rejects(
          auth('register', {
            ...challenge,
            contact: otherEmail,
            username,
            password,
          }),
          /验证码/,
        );
        const registered = await auth('register', {
          ...challenge,
          username,
          password,
        });
        assert.match(registered.headers.get('set-cookie')!, /HttpOnly; SameSite=Strict/);
        const user = await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(registered) },
          }),
        );
        firstId = user!.id;
        assert.equal(user!.username, username);
        assert.equal(user!.contactVerified, true);
        await assert.rejects(
          auth('register', {
            ...challenge,
            username: username + '_retry',
            password,
          }),
          /验证码/,
        );
        const stored = (await query('SELECT * FROM users WHERE id=?', [firstId]))[0];
        assert.ok(!String(stored.contact).includes(email));
        assert.ok(!String(stored.password).includes(password));
        const token = cookie(registered).split('=')[1];
        assert.equal((await query('SELECT token FROM sessions WHERE token=?', [token])).length, 0);
      },
    );
    await t.test(
      'usernames are unique irrespective of case and temporary registration leaves contacts unverified',
      async () => {
        delete process.env.SMTP_URL;
        await assert.rejects(
          auth('register', {
            username: username.toUpperCase(),
            contact: otherEmail,
            password,
          }),
          (e: unknown) => e instanceof AuthError && e.status === 409,
        );
        const registered = await auth('register', {
          username: otherName,
          contact: otherEmail,
          password: 'a',
        });
        const user = await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(registered) },
          }),
        );
        secondId = user!.id;
        assert.equal(user!.contactVerified, false);
        await assert.rejects(
          auth('code', { contact: otherEmail, purpose: 'recover' }),
          (e: unknown) => e instanceof AuthError && e.status === 503,
        );
        process.env.SMTP_URL = 'smtp://never-contacted.invalid';
      },
    );
    await t.test(
      'workspace access, edits, indexes and deletion are restricted to the owner',
      async () => {
        workspaceId = randomUUID();
        const workspace: Workspace = {
          id: workspaceId,
          title: 'Private workspace marker',
          category: 'test',
          createdAt: '',
          updatedAt: '',
          documents: [],
          fields: [],
          tasks: [],
          messages: [],
          extractionMode: 'rules',
        };
        await withOwner(firstId, async () => {
          await saveWorkspace(workspace);
          await insertChunks(workspaceId, [
            {
              id: 'chunk',
              documentId: 'doc',
              page: 1,
              text: 'Private chunk marker',
            },
          ]);
        });
        for (const action of [
          () => getWorkspace(workspaceId),
          () => getChunks(workspaceId),
          () =>
            mutateWorkspace(workspaceId, (w) => {
              w.title = 'forbidden';
            }),
          () => deleteWorkspace(workspaceId),
        ]) {
          await assert.rejects(withOwner<Promise<unknown>>(secondId, action), /不存在/);
        }
        assert.equal(
          (await withOwner(firstId, () => getWorkspace(workspaceId))).title,
          workspace.title,
        );
        const stored = (
          await query('SELECT body FROM user_workspaces WHERE id=?', [workspaceId])
        )[0];
        assert.ok(!String(stored.body).includes('Private workspace marker'));
        await assert.rejects(listWorkspaces(), /登录/);
        // 交错执行两名用户的异步请求，验证连接池与异步上下文不会串号。
        await Promise.all(
          Array.from({ length: 12 }, (_, index) =>
            withOwner(index % 2 ? firstId : secondId, async () => {
              await new Promise((resolve) => setTimeout(resolve, index % 3));
              const visible = await listWorkspaces();
              if (index % 2) {
                assert.ok(visible.some((item) => item.id === workspaceId));
                assert.equal((await getChunks(workspaceId))[0].text, 'Private chunk marker');
              } else {
                assert.ok(!visible.some((item) => item.id === workspaceId));
                await assert.rejects(getChunks(workspaceId), /不存在/);
              }
            }),
          ),
        );
        await withOwner(firstId, () => deleteWorkspace(workspaceId));
        assert.equal(
          (await query('SELECT body FROM user_chunks WHERE workspace_id=?', [workspaceId])).length,
          0,
        );
      },
    );
    await t.test(
      'personal eligibility profiles are encrypted and isolated even under concurrent access',
      async () => {
        assert.equal(await withOwner(firstId, getProfile), null);
        const first = {
          ...emptyProfile(),
          school: 'FIRST_PRIVATE_SCHOOL',
          education: '本科',
          updatedAt: new Date().toISOString(),
        };
        const second = {
          ...emptyProfile(),
          school: 'SECOND_PRIVATE_SCHOOL',
          education: '专科',
          updatedAt: new Date().toISOString(),
        };
        await Promise.all([
          withOwner(firstId, () => saveProfile(first)),
          withOwner(secondId, () => saveProfile(second)),
        ]);
        await Promise.all(
          Array.from({ length: 16 }, (_, index) =>
            withOwner(index % 2 ? firstId : secondId, async () => {
              await new Promise((resolve) => setTimeout(resolve, index % 3));
              assert.deepEqual(await getProfile(), index % 2 ? first : second);
            }),
          ),
        );
        for (const id of [firstId, secondId]) {
          const row = (await query('SELECT body FROM user_profiles WHERE owner_id=?', [id]))[0];
          assert.ok(!String(row.body).includes('PRIVATE_SCHOOL'));
        }
        await assert.rejects(getProfile(), /登录/);
      },
    );
    await t.test(
      'forgotten username requires proof and codes cannot be replayed or used for another purpose',
      async () => {
        const registration = await code(email, 'register');
        await assert.rejects(auth('recover-username', registration), /验证码/);
        const challenge = await code(email, 'recover');
        const result = await (await auth('recover-username', challenge)).json();
        assert.equal(result.username, username);
        await assert.rejects(auth('recover-username', challenge), /验证码/);
      },
    );
    await t.test('password recovery rejects expired codes and revokes old sessions', async () => {
      const recoveredPassword = 'r'.repeat(20);
      const old = await auth('login', { identifier: email, password });
      const expired = await code(email, 'recover');
      await query('UPDATE challenges SET expires=0 WHERE id=?', [expired.challengeId]);
      await assert.rejects(
        auth('reset-password', { ...expired, password: recoveredPassword }),
        /验证码/,
      );
      const proof = await code(email, 'recover');
      await auth('reset-password', { ...proof, password: recoveredPassword });
      assert.equal(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(old) },
          }),
        ),
        null,
      );
      await assert.rejects(auth('login', { identifier: username, password }), /账号或密码/);
      const updated = await auth('login', {
        identifier: username,
        password: recoveredPassword,
      });
      assert.ok(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(updated) },
          }),
        ),
      );
      for (const value of ['', 'a'.repeat(21)]) {
        await assert.rejects(
          auth(
            'change-password',
            { currentPassword: recoveredPassword, password: value },
            cookie(updated),
          ),
          (error: unknown) => error instanceof Error && error.name === 'ZodError',
        );
      }
      const changed = await auth(
        'change-password',
        { currentPassword: recoveredPassword, password: 'x' },
        cookie(updated),
      );
      const shortLogin = await auth('login', {
        identifier: username,
        password: 'x',
      });
      assert.equal(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(updated) },
          }),
        ),
        null,
      );
      const shortReset = await code(email, 'recover');
      await auth('reset-password', { ...shortReset, password: 'y' });
      const resetLogin = await auth('login', {
        identifier: username,
        password: 'y',
      });
      assert.equal(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(shortLogin) },
          }),
        ),
        null,
      );
      assert.equal(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(changed) },
          }),
        ),
        null,
      );
      await auth('logout', {}, cookie(resetLogin));
      assert.equal(
        await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: cookie(resetLogin) },
          }),
        ),
        null,
      );
    });
    await t.test('repeated incorrect codes are limited', async () => {
      const proof = await code(email, 'recover');
      for (let i = 0; i < 5; i++)
        await assert.rejects(auth('recover-username', { ...proof, code: '000000' }), /验证码/);
      await assert.rejects(
        auth('recover-username', proof),
        (e: unknown) => e instanceof AuthError && e.status === 429,
      );
    });
  } finally {
    for (const id of [firstId, secondId, setupId].filter(Boolean)) {
      await query('DELETE FROM user_profiles WHERE owner_id=?', [id]);
      await query('DELETE FROM sessions WHERE user_id=?', [id]);
      await query('DELETE FROM users WHERE id=?', [id]);
    }
    // 本套测试创建的部署绑定随测试账号一起清理，不影响下一次独立验收。
    if (setupId)
      await query('DELETE FROM site_settings WHERE id IN (?,?,?)', [
        'installation',
        'installation-lock',
        'model',
      ]);
    if (workspaceId) {
      await query('DELETE FROM user_chunks WHERE workspace_id=?', [workspaceId]);
      await query('DELETE FROM user_workspaces WHERE id=?', [workspaceId]);
    }
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  }
});
