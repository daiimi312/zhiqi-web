import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privacyInfo } from '../lib/privacy.ts';
import { mobileGateway } from '../lib/mobile.ts';

test('隐私公开信息只采用显式配置，不泄露发件账号、密钥或模型接口', () => {
  const model = {
    provider: 'deepseek',
    apiKey: 'synthetic-private-key',
    baseUrl: 'https://private.example',
  };
  const result = privacyInfo(model, {
    PRIVACY_OPERATOR_NAME: '示例运营者',
    PRIVACY_CONTACT_EMAIL: 'privacy@example.com',
    SMTP_USER: 'private-sender@example.com',
    SMTP_PASS: 'private-authorization',
  });
  assert.equal(result.operatorName, '示例运营者');
  assert.equal(result.contactEmail, 'privacy@example.com');
  assert.equal(result.processorName, 'DeepSeek');
  assert.match(result.avatar.review, /外部视觉服务审核/);
  assert.match(result.avatar.review, /不附带账号、实名信息或原文件名/);
  assert.match(result.avatar.retention, /驳回后删除图片/);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(privacyInfo(model, { SMTP_USER: 'private-sender@example.com' }).contactEmail, '');
  assert.equal(
    privacyInfo(model, {
      PRIVACY_CONTACT_EMAIL: 'first@example.com\nsecond@example.com',
    }).contactEmail,
    '',
  );
  assert.equal(privacyInfo(model, { PRIVACY_OPERATOR_NAME: 'invalid\nname' }).operatorName, '');
  assert.equal(privacyInfo({ provider: 'deepseek', apiKey: '' }, {}).processorName, '');
});

test('小程序隐私读取可以匿名访问，不能借隐私路径调用管理员配置或写入', async () => {
  let called = 0;
  const handler = mobileGateway(async () => {
    called++;
    return Response.json({ ok: true });
  });
  const call = (parts: string[], method = 'GET') =>
    handler(
      new Request('https://example.com/api/mobile/' + parts.join('/'), {
        method,
      }),
      {
        params: Promise.resolve({ parts }),
      },
    );
  assert.equal((await call(['privacy'])).status, 200);
  assert.equal(called, 1);
  for (const [parts, method] of [
    [['privacy'], 'POST'],
    [['privacy', 'settings'], 'GET'],
    [['settings', 'mail'], 'GET'],
  ] as const)
    assert.equal((await call([...parts], method)).status, 404);
  assert.equal(called, 1);
});
