import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelProviders } from '../lib/model-options.ts';
import { modelSchema, validModelUrl, modelFetch, verifyModel } from '../lib/model-settings.ts';
import { withModel, currentModel, modelRequestBody } from '../lib/model-runtime.ts';
import { chatRequest } from '../lib/llm.ts';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';

test('providers isolate private parameters and keep credentials scoped across concurrent requests', async (t) => {
  const seen: { host: string; authorization: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, options?: RequestInit) => {
    await Promise.resolve();
    seen.push({
      host: new URL(String(url)).hostname,
      authorization: String((options?.headers as Record<string, string>).Authorization),
      body: JSON.parse(String(options?.body)),
    });
    return Response.json({});
  });
  await Promise.all(
    modelProviders
      .filter((item) => item.baseUrl)
      .map(async (provider) => {
        const value = {
          provider: provider.id,
          baseUrl: provider.baseUrl,
          model: 'synthetic-model',
          apiKey: 'synthetic-' + provider.id,
          visionModel: '',
        };
        await withModel(value, async () => {
          await Promise.resolve();
          assert.equal(currentModel().apiKey, value.apiKey);
          await chatRequest({ messages: [] });
        });
      }),
  );
  assert.equal(seen.length, 8);
  for (const request of seen) {
    const provider = modelProviders.find(
      (item) => item.baseUrl && new URL(item.baseUrl).hostname === request.host,
    )!;
    assert.equal(request.authorization, 'Bearer synthetic-' + provider.id);
    assert.equal('thinking' in request.body, ['deepseek', 'volcengine'].includes(provider.id));
    assert.equal('enable_thinking' in request.body, provider.id === 'aliyun');
  }
  const openai = {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
    apiKey: 'synthetic',
    visionModel: '',
  };
  const body = modelRequestBody(openai, { max_tokens: 321 });
  assert.equal(body.max_completion_tokens, 321);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.reasoning_effort, 'none');
});

test('configuration rejects local or credential-bearing URLs and never follows an authorization redirect', async (t) => {
  for (const url of [
    'http://api.example.com/v1',
    'https://localhost/v1',
    'https://127.0.0.1/v1',
    'https://[::1]/v1',
    'https://192.168.9.1/v1',
    'https://user:pass@api.example.com/v1',
    'https://api.example.com/v1?key=x',
    'https://api.example.com/v1#key',
    'https://api.example.com:9000/v1',
    'https://api.example.com/v1/chat/completions',
  ])
    assert.equal(validModelUrl(url), false, url);
  const value = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'synthetic',
    apiKey: 'synthetic',
    visionModel: '',
  };
  assert.equal(modelSchema.safeParse({ ...value, apiKey: '' }).success, false);
  let requestCount = 0;
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: string | URL | Request, options?: RequestInit) => {
      requestCount++;
      assert.equal(options?.redirect, 'error');
      throw new TypeError('redirect refused');
    },
  );
  await assert.rejects(verifyModel(value), /无法连接/);
  assert.equal(requestCount, 1);
  await assert.rejects(
    modelFetch(
      { ...value, provider: 'custom', baseUrl: 'https://127.0.0.1' },
      {},
      AbortSignal.timeout(1000),
    ),
    /公开 HTTPS/,
  );
  assert.equal(requestCount, 1);
});

test('custom model connections reject mixed private DNS and pin the checked public address with original TLS identity', async (t) => {
  const value = {
    provider: 'custom',
    baseUrl: 'https://models.example/v1',
    model: 'synthetic',
    apiKey: 'custom-test-only',
    visionModel: '',
  };
  let addresses = [
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  let connections = 0,
    resolutions = 0;
  t.mock.method(dns, 'lookup', (async () => {
    resolutions++;
    return addresses;
  }) as unknown as typeof dns.lookup);
  t.mock.method(https, 'request', ((
    url: URL,
    options: https.RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    connections++;
    assert.equal(url.hostname, 'models.example');
    assert.equal(options.hostname, '8.8.8.8');
    assert.equal(options.servername, 'models.example');
    assert.equal((options.headers as Record<string, string>).Host, 'models.example');
    assert.equal(
      (options.headers as Record<string, string>).Authorization,
      'Bearer ' + value.apiKey,
    );
    const request = new EventEmitter() as EventEmitter & { end: () => void };
    request.end = () =>
      queueMicrotask(() => {
        const response = Readable.from([Buffer.from('{"ok":true}')]) as IncomingMessage;
        response.statusCode = 200;
        response.headers = { 'content-type': 'application/json' };
        callback(response);
      });
    return request;
  }) as unknown as typeof https.request);
  await assert.rejects(modelFetch(value, {}, AbortSignal.timeout(1000)), /内网/);
  assert.equal(connections, 0);
  addresses = [{ address: '8.8.8.8', family: 4 }];
  assert.deepEqual(await (await modelFetch(value, {}, AbortSignal.timeout(1000))).json(), {
    ok: true,
  });
  assert.equal(resolutions, 2);
  assert.equal(connections, 1);
});

test('oversized verification responses are rejected before parsing and never leak returned content', async (t) => {
  const secret = 'upstream-private-marker';
  t.mock.method(globalThis, 'fetch', async () => new Response(secret.repeat(10000)));
  const value = {
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'synthetic',
    apiKey: 'synthetic',
    visionModel: '',
  };
  await assert.rejects(
    verifyModel(value),
    (error) =>
      error instanceof Error && /响应过大/.test(error.message) && !error.message.includes(secret),
  );
});
