import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import SMTPTransport from 'nodemailer/lib/smtp-transport';
import { mailConfiguration, sendVerificationEmail, verifyMailConnection } from '../lib/mail.ts';

test('sender selection, credentials and encrypted SMTP configuration', async (t) => {
  // 使用虚构授权信息，仅检查配置，不连接这些邮箱服务。
  const base = {
    MAIL_FROM: 'sender@example.com',
    SMTP_USER: 'sender@example.com',
    SMTP_PASS: 'secret',
  };
  await t.test('known senders resolve using the installed SMTP library', () => {
    for (const provider of [
      'qq',
      'qq-enterprise',
      '163',
      '126',
      'gmail',
      'outlook',
      'microsoft365',
      'icloud',
      'aliyun',
      'aliyun-enterprise',
    ]) {
      const config = mailConfiguration({ ...base, SMTP_PROVIDER: provider });
      // 创建连接对象不建立网络连接，确认预设由实际安装的邮件库识别。
      const transport = new SMTPTransport(config.options);
      assert.match(transport.options.host || '', /\./, provider);
      assert.equal(config.options.requireTLS, true, provider);
      transport.close();
    }
  });
  await t.test(
    'explicit selection overrides an old sender URL without reusing its credentials',
    () => {
      const config = mailConfiguration({
        ...base,
        SMTP_PROVIDER: 'qq',
        SMTP_URL: 'smtps://old:old@smtp.old.invalid',
      });
      assert.equal(config.provider, 'qq');
      assert.equal(config.options.url, undefined);
      assert.deepEqual(config.options.auth, {
        user: base.SMTP_USER,
        pass: base.SMTP_PASS,
      });
      assert.throws(() =>
        mailConfiguration({
          MAIL_FROM: base.MAIL_FROM,
          SMTP_PROVIDER: 'qq',
          SMTP_URL: 'smtps://old:old@smtp.old.invalid',
        }),
      );
    },
  );
  await t.test('existing URLs and custom SMTP retain TLS and reject invalid settings', () => {
    const url = 'smtps://sender:authorization@smtp.example.com:465';
    assert.equal(mailConfiguration({ MAIL_FROM: base.MAIL_FROM, SMTP_URL: url }).options.url, url);
    const custom = mailConfiguration({
      ...base,
      SMTP_PROVIDER: 'custom',
      SMTP_HOST: 'smtp.example.com',
      SMTP_PORT: '587',
    });
    assert.equal(custom.options.secure, false);
    assert.equal(custom.options.requireTLS, true);
    for (const port of ['0', '-1', '65536', '1.5', 'invalid'])
      assert.throws(() =>
        mailConfiguration({
          ...base,
          SMTP_HOST: 'smtp.example.com',
          SMTP_PORT: port,
        }),
      );
    assert.throws(() => mailConfiguration({ ...base, SMTP_PROVIDER: 'unknown' }));
    assert.throws(() => mailConfiguration({ ...base, SMTP_URL: 'https://smtp.example.com' }));
  });
  await t.test(
    'OAuth2 never sends another provider refresh credentials to the Gmail default',
    () => {
      const token = mailConfiguration({
        ...base,
        SMTP_PROVIDER: 'outlook',
        SMTP_AUTH_TYPE: 'oauth2',
        SMTP_OAUTH2_ACCESS_TOKEN: 'access-token',
      });
      assert.deepEqual(token.options.auth, {
        type: 'OAuth2',
        user: base.SMTP_USER,
        accessToken: 'access-token',
      });
      const refresh = {
        ...base,
        SMTP_AUTH_TYPE: 'oauth2',
        SMTP_OAUTH2_CLIENT_ID: 'client',
        SMTP_OAUTH2_CLIENT_SECRET: 'client-secret',
        SMTP_OAUTH2_REFRESH_TOKEN: 'refresh-token',
      };
      assert.throws(() => mailConfiguration({ ...refresh, SMTP_PROVIDER: 'outlook' }));
      assert.doesNotThrow(() => mailConfiguration({ ...refresh, SMTP_PROVIDER: 'gmail' }));
      const microsoft = mailConfiguration({
        ...refresh,
        SMTP_PROVIDER: 'microsoft365',
        SMTP_OAUTH2_TOKEN_URL: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      });
      assert.equal(microsoft.options.auth?.type, 'OAuth2');
      assert.throws(() =>
        mailConfiguration({
          ...refresh,
          SMTP_PROVIDER: 'microsoft365',
          SMTP_OAUTH2_TOKEN_URL: 'http://token.invalid',
        }),
      );
    },
  );
});

test('SMTP acceptance is distinct from inbox delivery and failures release connections', async (t) => {
  // 每项测试都使用独立配置，结束后自动恢复进程环境。
  const previous = { ...process.env };
  let closed = 0;
  let accepted = true;
  const messages: Record<string, unknown>[] = [];
  const logs: unknown[][] = [];
  try {
    process.env.SMTP_PROVIDER = 'qq';
    process.env.SMTP_USER = 'sender@example.com';
    process.env.SMTP_PASS = 'private-authorization';
    process.env.MAIL_FROM = 'sender@example.com';
    // 替换网络边界，验证业务流程不会向真实收件人发送测试信。
    t.mock.method(nodemailer, 'createTransport', (() => ({
      verify: async () => true,
      sendMail: async (message: Record<string, unknown>) => {
        messages.push(message);
        return {
          accepted: [accepted ? message.to : 'someone-else@example.com'],
          messageId: 'test-id',
        };
      },
      close: () => {
        closed += 1;
      },
    })) as unknown as typeof nodemailer.createTransport);
    t.mock.method(console, 'info', (...items: unknown[]) => {
      logs.push(items);
    });
    assert.deepEqual(await verifyMailConnection(process.env), {
      provider: 'qq',
      verified: true,
    });
    assert.equal(messages.length, 0, 'Connection checks must not send any email');
    for (const domain of [
      'qq.com',
      '163.com',
      '126.com',
      'gmail.com',
      'outlook.com',
      'hotmail.com',
      'icloud.com',
      'example.edu.cn',
    ]) {
      await sendVerificationEmail(`receiver@${domain}`, '验证码 123456', process.env);
    }
    assert.equal(messages.length, 8, 'Recipient providers must not be restricted');
    assert.ok(messages.every((mail) => mail.disableFileAccess && mail.disableUrlAccess));
    const recorded = JSON.stringify(logs);
    for (const secret of ['123456', 'private-authorization', 'receiver@'])
      assert.ok(!recorded.includes(secret));
    accepted = false;
    await assert.rejects(
      sendVerificationEmail('receiver@icloud.com', '验证码 123456', process.env),
      /未接受收件地址/,
    );
    assert.equal(closed, 10, 'Verify, accepted mail and rejected mail all close their connection');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  }
});
