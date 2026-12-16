import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { spawnSync } from 'node:child_process';

// 默认使用独立临时数据库；MySQL 验收只能在普通测试全部结束后单独运行。
const directory = await mkdtemp(path.join(tmpdir(), 'zhiqi-installation-'));
process.env.DATA_DIR = directory;
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test' });
if (process.env.INSTALLATION_MYSQL_TEST === '1') {
  assert.ok(
    process.env.TEST_MYSQL_URL && new URL(process.env.TEST_MYSQL_URL).pathname.endsWith('_test'),
  );
  process.env.DATABASE_URL = process.env.TEST_MYSQL_URL;
} else delete process.env.DATABASE_URL;
const { mailEnvironmentKeys, mailEnvironment, readSiteSetting } =
  await import('../lib/site-settings.ts');
for (const key of mailEnvironmentKeys) delete process.env[key];
process.env.ALLOW_UNVERIFIED_REGISTRATION = '0';
const { query, closeStore } = await import('../lib/store.ts');
const { installationRequired, installationToken, isSiteAdministrator } =
  await import('../lib/installation.ts');
const { handleAuth, currentUser, AuthError } = await import('../lib/auth.ts');
const { handleMailSettings } = await import('../lib/mail-admin.ts');
const { mailConfiguration, sendVerificationEmail } = await import('../lib/mail.ts');
const { unseal, digest } = await import('../lib/crypto.ts');
const { handleModelSettings } = await import('../lib/model-admin.ts');
const { savedModel } = await import('../lib/model-config-store.ts');
const { withModel, currentModel } = await import('../lib/model-runtime.ts');

test('fresh deployment, password-only owner and administrator-controlled sender configuration', async (t) => {
  const owned: string[] = [];
  const outbox: { to: string; text: string }[] = [];
  const transports: Record<string, unknown>[] = [];
  const password = 'install-password';
  let ownerCookie = '',
    ordinaryCookie = '',
    failConnection = false;
  let initializedHere = false;
  // 使用模拟的公开服务地址和专门的假 Key，测试不能读取部署者真实凭据。
  const model = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'synthetic-model',
    apiKey: 'installation-synthetic-key',
    visionModel: '',
  };
  let modelFailure = '',
    modelRequests = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string | URL | Request, options?: RequestInit) => {
      modelRequests++;
      const body = JSON.parse(String(options?.body));
      if (modelFailure === 'authorization') return Response.json({}, { status: 401 });
      if (body.stream)
        return new Response(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: {
                    content: modelFailure === 'stream' ? '{"ok":false}' : '{"ok":true}',
                  },
                  finish_reason: 'stop',
                },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      if (body.tools)
        return Response.json({
          choices: [
            {
              message:
                modelFailure === 'tools'
                  ? { content: 'not a tool' }
                  : {
                      tool_calls: [
                        {
                          id: 'deployment-call',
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
        choices: [
          {
            message: {
              content: modelFailure === 'json' ? 'not JSON' : '{"ok":true}',
            },
          },
        ],
      });
    },
  );
  const cookie = (response: Response) => response.headers.get('set-cookie')!.split(';')[0];
  const auth = (action: string, body: unknown, session = '') =>
    handleAuth(
      new Request(`http://localhost/api/auth/${action}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-real-ip': randomUUID(),
          Cookie: session,
        },
        body: JSON.stringify(
          action === 'setup' ? { model, ...(body as Record<string, unknown>) } : body,
        ),
      }),
      action,
    );
  const settings = (method: string, body?: unknown, session = ownerCookie) =>
    handleMailSettings(
      new Request('http://localhost/api/settings/mail', {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: session },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  const models = (method: string, body?: unknown, session = ownerCookie) =>
    handleModelSettings(
      new Request('http://localhost/api/settings/model', {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: session },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  const form = (overrides: Record<string, unknown> = {}) => ({
    provider: 'qq',
    from: 'user@example.com',
    user: 'user@example.com',
    host: '',
    port: '465',
    authType: 'password',
    password: 'qq-authorization-test',
    accessToken: '',
    clientId: '',
    clientSecret: '',
    refreshToken: '',
    tokenUrl: '',
    currentPassword: password,
    ...overrides,
  });
  t.mock.method(nodemailer, 'createTransport', ((options: Record<string, unknown>) => {
    transports.push(options);
    return {
      verify: async () => {
        if (failConnection) throw new Error('authentication-failed');
        return true;
      },
      sendMail: async (message: { to: string; text: string }) => {
        outbox.push(message);
        return { accepted: [message.to], messageId: 'installation-test' };
      },
      close: () => {},
    };
  }) as unknown as typeof nodemailer.createTransport);
  t.mock.method(console, 'info', () => {});
  try {
    // 拒绝在存在账号的数据库中伪造“首次部署”，不清空或覆盖未知数据。
    assert.equal(Number((await query('SELECT COUNT(*) AS total FROM users'))[0].total), 0);
    assert.equal(await readSiteSetting('installation'), undefined);
    assert.equal(await readSiteSetting('mail'), undefined);
    const tokens = await Promise.all(Array.from({ length: 8 }, () => installationToken()));
    assert.equal(
      new Set(tokens).size,
      1,
      'Concurrent token creation must publish one complete key',
    );
    const token = tokens[0];
    await t.test(
      'deployment key is local-only and ordinary registration cannot claim the empty site',
      async () => {
        assert.equal(await installationRequired(), true);
        assert.equal((await stat(path.join(directory, '.setup-token'))).mode & 0o777, 0o600);
        await assert.rejects(
          auth('setup', {
            token: 'wrong-deployment-token-123456789',
            username: 'intruder',
            password,
            confirmPassword: password,
          }),
          (error) => error instanceof AuthError && error.status === 403,
        );
        process.env.SMTP_URL = 'smtps://sender:legacy-test-password@smtp.example.com:465';
        process.env.MAIL_FROM = 'sender@example.com';
        await assert.rejects(
          auth('code', {
            contact: 'intruder@example.com',
            purpose: 'register',
          }),
          (error) => error instanceof AuthError && error.status === 409,
        );
        await assert.rejects(
          auth('register', {
            contact: 'intruder@example.com',
            username: 'intruder',
            password,
          }),
          (error) => error instanceof AuthError && error.status === 409,
        );
        assert.equal(outbox.length, 0);
        assert.equal(modelRequests, 0, 'An invalid deployment token must not send a model request');
      },
    );
    await t.test(
      'missing API credentials and failed capability checks leave the site uninitialized',
      async () => {
        await assert.rejects(
          auth('setup', {
            token,
            username: 'missing_model',
            password,
            confirmPassword: password,
            model: undefined,
          }),
        );
        await assert.rejects(
          auth('setup', {
            token,
            username: 'empty_key',
            password,
            confirmPassword: password,
            model: { ...model, apiKey: '' },
          }),
        );
        for (const failure of ['authorization', 'json', 'tools', 'stream']) {
          modelFailure = failure;
          await assert.rejects(
            auth('setup', {
              token,
              username: 'failed_owner',
              password,
              confirmPassword: password,
            }),
          );
          assert.equal(Number((await query('SELECT COUNT(*) AS total FROM users'))[0].total), 0);
          assert.equal(await readSiteSetting('installation'), undefined);
          assert.equal(await readSiteSetting('model'), undefined);
        }
        modelFailure = '';
      },
    );
    await t.test(
      'concurrent initialization creates exactly one owner with no email required',
      async () => {
        const results = await Promise.allSettled(
          ['deployer_one', 'deployer_two'].map((username) =>
            auth('setup', {
              token,
              username,
              password,
              confirmPassword: password,
            }),
          ),
        );
        const winners = results.filter((result) => result.status === 'fulfilled');
        assert.equal(winners.length, 1);
        ownerCookie = cookie(winners[0].value);
        const owner = await currentUser(
          new Request('http://localhost', { headers: { Cookie: ownerCookie } }),
        );
        owned.push(owner!.id);
        initializedHere = true;
        assert.equal(owner?.contactVerified, false);
        const [configuration] = await query('SELECT body FROM site_settings WHERE id=?', ['model']);
        assert.ok(!String(configuration.body).includes(model.apiKey));
        assert.equal((await savedModel()).apiKey, model.apiKey);
        assert.equal(await isSiteAdministrator(owner!.id), true);
        const [record] = await query('SELECT contact,password FROM users WHERE id=?', [owner!.id]);
        assert.equal(unseal(String(record.contact)).toString(), '');
        assert.ok(!String(record.password).includes(password));
        assert.equal(await installationRequired(), false);
        await assert.rejects(installationToken(), /不能重新初始化/);
        await assert.rejects(
          auth('setup', {
            token,
            username: 'another_owner',
            password,
            confirmPassword: password,
          }),
          (error) => error instanceof AuthError && error.status === 409,
        );
        const signedIn = await auth('login', {
          identifier: owner!.username,
          password,
        });
        assert.equal(signedIn.status, 200);
      },
    );
    await t.test(
      'mail check commands close their database connection even when SMTP is missing',
      () => {
        // 子进程不继承模拟邮件对象；缺少发件配置时，不应访问任何真实邮箱服务。
        const result = spawnSync(
          process.execPath,
          ['--experimental-strip-types', 'scripts/check-mail.mjs'],
          {
            env: {
              ...process.env,
              MAIL_FROM: '',
              SMTP_URL: '',
              SMTP_PROVIDER: '',
              SMTP_HOST: '',
            },
            encoding: 'utf8',
            timeout: 5000,
          },
        );
        // MySQL 专项验收会实际创建连接池，超时说明维护命令没有正确释放资源。
        assert.equal(
          result.error,
          undefined,
          'Mail check CLI must exit instead of leaving a database pool open',
        );
        assert.equal(result.status, 1);
        assert.match(result.stderr, /"verified":false/);
      },
    );
    await t.test(
      'regular users still verify email and cannot read or modify sender settings',
      async () => {
        const contact = 'ordinary-install-test@example.com';
        const proof = await (await auth('code', { contact, purpose: 'register' })).json();
        const code = outbox.at(-1)!.text.match(/\d{6}/)![0];
        await assert.rejects(
          auth('register', { contact, username: 'ordinary', password }),
          /验证码/,
        );
        const registered = await auth('register', {
          contact,
          username: 'ordinary',
          password,
          challengeId: proof.challengeId,
          code,
        });
        ordinaryCookie = cookie(registered);
        const ordinary = await currentUser(
          new Request('http://localhost', {
            headers: { Cookie: ordinaryCookie },
          }),
        );
        owned.push(ordinary!.id);
        assert.equal(ordinary?.contactVerified, true);
        assert.equal(await isSiteAdministrator(ordinary!.id), false);
        await assert.rejects(
          settings('GET', undefined, ''),
          (error) => error instanceof AuthError && error.status === 401,
        );
        await assert.rejects(
          settings('GET', undefined, ordinaryCookie),
          (error) => error instanceof AuthError && error.status === 403,
        );
        await assert.rejects(
          settings('PUT', form(), ordinaryCookie),
          (error) => error instanceof AuthError && error.status === 403,
        );
      },
    );
    await t.test(
      'read responses redact existing secrets and changes require the owner password',
      async () => {
        const view = await (await settings('GET')).json();
        assert.equal(view.provider, 'custom');
        assert.equal(view.hasPassword, true);
        assert.ok(!JSON.stringify(view).includes('legacy-test-password'));
        await assert.rejects(
          settings('PUT', form({ currentPassword: 'incorrect' })),
          (error) => error instanceof AuthError && error.status === 403,
        );
        assert.equal(await readSiteSetting('mail'), undefined);
      },
    );
    await t.test(
      'test-only connections do not save and successful saves encrypt the SMTP credentials',
      async () => {
        assert.equal((await (await settings('POST', form())).json()).verified, true);
        assert.equal(await readSiteSetting('mail'), undefined);
        const saved = await (await settings('PUT', form())).json();
        assert.equal(saved.saved, true);
        assert.ok(!JSON.stringify(saved).includes('qq-authorization-test'));
        const [record] = await query('SELECT body FROM site_settings WHERE id=?', ['mail']);
        assert.ok(!String(record.body).includes('qq-authorization-test'));
        assert.equal((await mailEnvironment()).SMTP_PROVIDER, 'qq');
        assert.equal(mailConfiguration(await mailEnvironment()).options.service, 'QQ');
        await settings('PUT', form({ password: '' }));
        assert.equal((await mailEnvironment()).SMTP_PASS, 'qq-authorization-test');
      },
    );
    await t.test(
      'switching services needs fresh authorization and failed connections retain the previous sender',
      async () => {
        const switched = form({
          provider: '163',
          from: 'user@example.com',
          user: 'user@example.com',
          password: '',
        });
        await assert.rejects(
          settings('PUT', switched),
          (error) => error instanceof AuthError && error.status === 502,
        );
        assert.equal((await mailEnvironment()).SMTP_PROVIDER, 'qq');
        await settings('PUT', {
          ...switched,
          password: '163-authorization-test',
        });
        assert.equal((await mailEnvironment()).SMTP_PROVIDER, '163');
        await sendVerificationEmail('delivery-check@example.com', '验证码 123456');
        assert.equal(transports.at(-1)?.service, '163');
        const before = await readSiteSetting('mail');
        failConnection = true;
        await assert.rejects(
          settings(
            'PUT',
            form({
              provider: 'gmail',
              from: 'sender@gmail.com',
              user: 'sender@gmail.com',
              password: 'gmail-authorization-test',
            }),
          ),
          (error) => error instanceof AuthError && error.status === 502,
        );
        failConnection = false;
        assert.deepEqual(await readSiteSetting('mail'), before);
      },
    );
    await t.test(
      'OAuth2 secrets stay encrypted and are not reused for a different application',
      async () => {
        const oauth = form({
          provider: 'gmail',
          from: 'sender@gmail.com',
          user: 'sender@gmail.com',
          authType: 'oauth2',
          password: '',
          accessToken: 'oauth-access-test-secret',
        });
        await settings('PUT', oauth);
        const view = await (await settings('GET')).json();
        assert.equal(view.hasAccessToken, true);
        assert.ok(!JSON.stringify(view).includes('oauth-access-test-secret'));
        const [record] = await query('SELECT body FROM site_settings WHERE id=?', ['mail']);
        assert.ok(!String(record.body).includes('oauth-access-test-secret'));
        await assert.rejects(
          settings('PUT', {
            ...oauth,
            accessToken: '',
            clientId: 'another-application',
          }),
          (error) => error instanceof AuthError && error.status === 502,
        );
        assert.equal(
          (await mailEnvironment()).SMTP_OAUTH2_ACCESS_TOKEN,
          'oauth-access-test-secret',
        );
        await settings(
          'PUT',
          form({
            provider: '163',
            from: 'user@example.com',
            user: 'user@example.com',
            password: '163-authorization-test',
          }),
        );
      },
    );
    await t.test(
      'model configuration is admin-only, redacted and preserves the previous service after failure',
      async () => {
        await assert.rejects(
          models('GET', undefined, ''),
          (error) => error instanceof AuthError && error.status === 401,
        );
        await assert.rejects(
          models('GET', undefined, ordinaryCookie),
          (error) => error instanceof AuthError && error.status === 403,
        );
        await assert.rejects(
          models('PUT', { currentPassword: password, model }, ordinaryCookie),
          (error) => error instanceof AuthError && error.status === 403,
        );
        const view = await (await models('GET')).json();
        assert.equal(view.hasApiKey, true);
        assert.equal(view.asrProtocol, 'openai-transcriptions');
        assert.ok(!JSON.stringify(view).includes(model.apiKey));
        await assert.rejects(models('PUT', { currentPassword: 'wrong', model }), /当前密码/);
        await assert.rejects(
          models('PUT', {
            currentPassword: password,
            model: {
              ...model,
              provider: 'aliyun',
              baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
              apiKey: '',
            },
          }),
        );
        modelFailure = 'authorization';
        await assert.rejects(
          models('PUT', {
            currentPassword: password,
            model: { ...model, apiKey: 'rejected-synthetic-key' },
          }),
        );
        assert.equal((await savedModel()).apiKey, model.apiKey);
        modelFailure = '';
        const changed = await (
          await models('PUT', {
            currentPassword: password,
            model: { ...model, model: 'new-synthetic-model', apiKey: '' },
          })
        ).json();
        assert.equal(changed.saved, true);
        assert.ok(!JSON.stringify(changed).includes(model.apiKey));
        await withModel(await savedModel(), async () => {
          assert.equal(currentModel().model, 'new-synthetic-model');
          assert.equal(currentModel().apiKey, model.apiKey);
        });
        const asrApiKey = 'synthetic-asr-settings-secret';
        const { hasApiKey: initialKeyPresent, ...initialVisible } = changed.settings;
        assert.equal(initialKeyPresent, true);
        const configured = await (
          await models('PUT', {
            currentPassword: password,
            model: {
              ...initialVisible,
              apiKey: '',
              asrBaseUrl: 'https://api.openai.com/v1',
              asrModel: 'whisper-1',
              asrApiKey,
            },
          })
        ).json();
        assert.equal(configured.settings.hasAsrApiKey, true);
        const saved = await (await models('GET')).json();
        assert.equal(saved.asrBaseUrl, 'https://api.openai.com/v1');
        assert.equal(saved.asrProtocol, 'openai-transcriptions');
        assert.equal(saved.hasAsrApiKey, true);
        assert.ok(!('asrApiKey' in saved));
        assert.ok(!JSON.stringify(configured).includes(asrApiKey));
        const { hasApiKey: keyPresent, ...visible } = saved;
        assert.equal(keyPresent, true);
        await models('PUT', {
          currentPassword: password,
          model: { ...visible, apiKey: '', asrApiKey: '', asrModel: 'other-transcription-model' },
        });
        assert.equal((await savedModel()).asrApiKey, asrApiKey);
        await assert.rejects(
          models('PUT', {
            currentPassword: password,
            model: { ...visible, apiKey: '', asrBaseUrl: 'https://api.siliconflow.cn/v1' },
          }),
          (error) => error instanceof AuthError && error.status === 422,
        );
        await assert.rejects(
          models('PUT', {
            currentPassword: password,
            model: { ...visible, apiKey: '', asrProtocol: 'qwen-chat' },
          }),
          (error) =>
            error instanceof AuthError && error.status === 422 && /协议/.test(error.message),
        );
        const qwen = {
          ...visible,
          apiKey: '',
          asrProtocol: 'qwen-chat',
          asrBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
          asrModel: 'qwen3-asr-flash',
          asrApiKey: 'qwen-synthetic-key',
        };
        const switched = await (
          await models('PUT', { currentPassword: password, model: qwen })
        ).json();
        assert.equal(switched.settings.asrProtocol, 'qwen-chat');
        assert.equal(
          switched.settings.asrBaseUrl,
          'https://dashscope.aliyuncs.com/compatible-mode/v1',
        );
        assert.ok(!JSON.stringify(switched).includes(qwen.asrApiKey));
        const legacyClient = { ...model, model: 'new-synthetic-model', apiKey: '' };
        await models('PUT', { currentPassword: password, model: legacyClient });
        assert.equal((await savedModel()).asrProtocol, 'qwen-chat');
        assert.equal((await savedModel()).asrApiKey, qwen.asrApiKey);
      },
    );
    await t.test('saved sender and administrator survive a connection restart', async () => {
      await closeStore();
      assert.equal((await mailEnvironment()).SMTP_PROVIDER, '163');
      assert.equal(await isSiteAdministrator(owned[0]), true);
      assert.equal(await installationRequired(), false);
      assert.equal((await savedModel()).model, 'new-synthetic-model');
    });
    await t.test(
      'removing accounts does not reopen initialization without an explicit site reset',
      async () => {
        for (const id of owned) {
          await query('DELETE FROM sessions WHERE user_id=?', [id]);
          await query('DELETE FROM users WHERE id=?', [id]);
        }
        assert.equal(await installationRequired(), false);
        await assert.rejects(
          auth('setup', {
            token,
            username: 'replacement',
            password,
            confirmPassword: password,
          }),
          (error) => error instanceof AuthError && error.status === 409,
        );
      },
    );
  } finally {
    // 仅清理本次测试自己的账号及固定配置，不连接生产库，也不执行全站清空命令。
    for (const id of owned) {
      await query('DELETE FROM sessions WHERE user_id=?', [id]);
      await query('DELETE FROM users WHERE id=?', [id]);
      await query('DELETE FROM rate_limits WHERE id=?', [digest(`site-mail:${id}`)]);
    }
    if (initializedHere)
      for (const id of ['installation', 'installation-lock', 'mail', 'model'])
        await query('DELETE FROM site_settings WHERE id=?', [id]);
    await closeStore();
    await rm(directory, { recursive: true, force: true });
  }
});
