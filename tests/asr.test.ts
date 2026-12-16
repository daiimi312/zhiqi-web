import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { transcribeAudio, transcriptionConfiguration, VoiceNoteError } from '../lib/asr.ts';
import {
  asrPresets,
  asrUploadLimits,
  emptyModelForm,
  type AsrProtocol,
  type ModelForm,
} from '../lib/model-options.ts';
import { validAsrUrl } from '../lib/model-settings.ts';

const testKey = 'synthetic-credential';
const audioFormat = { mime: 'audio/mpeg', extension: 'mp3' };
const audioBytes = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
const dataUrl = 'data:audio/mpeg;base64,' + audioBytes.toString('base64');
const config = (fields: Partial<ModelForm> = {}) =>
  transcriptionConfiguration({
    ...emptyModelForm(),
    asrBaseUrl: 'https://api.openai.com/v1/',
    asrModel: 'whisper-1',
    asrApiKey: testKey,
    ...fields,
  });
const failure = (code: string, status: number) => (error: unknown) => {
  assert.ok(error instanceof VoiceNoteError);
  assert.equal(error.code, code);
  assert.equal(error.status, status);
  assert.ok(!error.message.includes(testKey));
  assert.ok(!error.message.includes(dataUrl));
  assert.ok(!error.message.includes('private-upstream-body'));
  return true;
};

test('Whisper-compatible presets send multipart with each service’s supported fields', async (t) => {
  let sent: Request | undefined;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    sent = new Request(url, init);
    return Response.json({ text: '转写成功' });
  });
  assert.equal(config().protocol, 'openai-transcriptions');
  const multipartPresets = asrPresets.filter(
    (preset) => preset.protocol === 'openai-transcriptions' && preset.baseUrl,
  );
  for (const preset of multipartPresets) {
    const settings = config({ asrBaseUrl: preset.baseUrl, asrModel: preset.model });
    assert.equal(await transcribeAudio(settings, audioBytes, audioFormat), '转写成功');
    assert.ok(sent);
    assert.equal(sent.url, preset.baseUrl + '/audio/transcriptions');
    assert.equal(sent.method, 'POST');
    assert.equal(sent.headers.get('authorization'), 'Bearer ' + testKey);
    assert.match(sent.headers.get('content-type') ?? '', /^multipart\/form-data; boundary=/);
    const form = await sent.formData();
    const file = form.get('file');
    assert.ok(file instanceof File);
    assert.equal(file.name, 'recording.mp3');
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), audioBytes);
    assert.equal(form.get('model'), preset.model);
    assert.equal(form.get('language'), preset.id === 'siliconflow' ? null : 'zh');
    assert.equal(
      form.get('response_format'),
      ['mistral', 'siliconflow'].includes(preset.id) ? null : 'json',
    );
  }
});

test('Qwen chat and DashScope native send bounded JSON and accept documented text shapes', async (t) => {
  let upstream: unknown;
  let sent: Request | undefined;
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    sent = new Request(url, init);
    return Response.json(upstream);
  });
  const asrOptions = { language: 'zh', enable_itn: false };
  const qwen = config({
    asrProtocol: 'qwen-chat',
    asrBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1///',
    asrModel: 'qwen3-asr-flash',
  });
  for (const content of [
    '转写',
    [{ text: '转' }, { type: 'tool', text: '不能作速记' }, { text: '写' }],
  ]) {
    upstream = { choices: [{ message: { content } }] };
    assert.equal(await transcribeAudio(qwen, audioBytes, audioFormat), '转写');
    assert.ok(sent);
    assert.equal(sent.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(sent.headers.get('authorization'), 'Bearer ' + testKey);
    assert.equal(sent.headers.get('content-type'), 'application/json');
    assert.deepEqual(await sent.json(), {
      model: 'qwen3-asr-flash',
      messages: [
        { role: 'user', content: [{ type: 'input_audio', input_audio: { data: dataUrl } }] },
      ],
      stream: false,
      asr_options: asrOptions,
    });
  }
  const dashscope = config({
    asrProtocol: 'dashscope-native',
    asrBaseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/api/v1/',
    asrModel: 'qwen3-asr-flash',
  });
  for (const output of [
    { choices: [{ message: { content: [{ text: '转写' }] } }] },
    { choices: [{ message: { content: '转写' } }] },
    { text: '转写' },
  ]) {
    upstream = { output };
    assert.equal(await transcribeAudio(dashscope, audioBytes, audioFormat), '转写');
    assert.ok(sent);
    assert.equal(
      sent.url,
      'https://ap-southeast-1.maas.qwencloudapi.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    assert.equal(sent.headers.get('authorization'), 'Bearer ' + testKey);
    assert.equal(sent.headers.get('x-dashscope-sse'), 'disable');
    assert.deepEqual(await sent.json(), {
      model: 'qwen3-asr-flash',
      input: { messages: [{ role: 'user', content: [{ audio: dataUrl }] }] },
      parameters: { asr_options: asrOptions },
    });
  }
  upstream = { output: { choices: [{ message: { content: [{ audio: true }, { text: '  ' }] } }] } };
  await assert.rejects(
    transcribeAudio(dashscope, audioBytes, audioFormat),
    failure('ASR_NO_TRANSCRIPT', 422),
  );
});

test('bad provider responses and configuration errors return fixed, private messages', async (t) => {
  let status = 400;
  const provider = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('private-upstream-body ' + testKey, { status }),
  );
  for (const [upstream, code, expected] of [
    [400, 'ASR_AUDIO_REJECTED', 422],
    [401, 'ASR_AUTH_FAILED', 502],
    [403, 'ASR_AUTH_FAILED', 502],
    [404, 'ASR_INVALID_CONFIG', 422],
    [429, 'ASR_RATE_LIMITED', 502],
    [500, 'ASR_UNAVAILABLE', 502],
    [200, 'ASR_NO_TRANSCRIPT', 422],
  ] as const) {
    status = upstream;
    await assert.rejects(
      transcribeAudio(config(), audioBytes, audioFormat),
      failure(code, expected),
    );
  }
  const sent = provider.mock.callCount();
  assert.throws(() => config({ asrApiKey: '' }), failure('ASR_NOT_CONFIGURED', 422));
  for (const url of [
    'http://api.openai.com/v1',
    'https://127.0.0.1/v1',
    'https://api.openai.com/v1?secret=private',
    'https://api.openai.com/v1/audio/transcriptions//',
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  ]) {
    assert.equal(validAsrUrl(url), false);
    assert.throws(() => config({ asrBaseUrl: url }), failure('ASR_INVALID_CONFIG', 422));
  }
  for (const protocol of [
    'openai-transcriptions',
    'qwen-chat',
    'dashscope-native',
  ] satisfies AsrProtocol[]) {
    const overLimit = Buffer.alloc(asrUploadLimits[protocol] + 1);
    await assert.rejects(
      transcribeAudio(config({ asrProtocol: protocol }), overLimit, audioFormat),
      failure('VOICE_AUDIO_TOO_LARGE', 413),
    );
  }
  assert.equal(provider.mock.callCount(), sent);
});

test('workspace-specific Qwen endpoints cannot resolve privately or send keys to a redirect', async (t) => {
  const settings = config({
    asrProtocol: 'qwen-chat',
    asrBaseUrl: 'https://example.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    asrModel: 'qwen3-asr-flash',
  });
  let address = '127.0.0.1';
  t.mock.method(dns, 'lookup', async () => [{ address, family: 4 }]);
  const connection = t.mock.method(
    https,
    'request',
    (url: URL, options: https.RequestOptions, callback: (response: IncomingMessage) => void) => {
      assert.equal(options.hostname, address);
      assert.equal(options.servername, url.hostname);
      assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer ' + testKey);
      const request = new EventEmitter() as EventEmitter & { end: (body: Buffer) => void };
      request.end = (body) => {
        assert.ok(body.includes(dataUrl));
        const response = Readable.from([Buffer.from(testKey)]) as IncomingMessage;
        response.statusCode = 302;
        response.headers = { location: 'https://elsewhere.example' };
        callback(response);
      };
      return request;
    },
  );
  await assert.rejects(
    transcribeAudio(settings, audioBytes, audioFormat),
    failure('ASR_INVALID_CONFIG', 422),
  );
  assert.equal(connection.mock.callCount(), 0);
  address = '8.8.8.8';
  await assert.rejects(
    transcribeAudio(settings, audioBytes, audioFormat),
    failure('ASR_UNAVAILABLE', 502),
  );
  assert.equal(connection.mock.callCount(), 1);
});
