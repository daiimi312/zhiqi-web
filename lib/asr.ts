import { currentModel } from './model-runtime.ts';
import { ModelConfigurationError, pinnedModelPost, validAsrUrl } from './model-settings.ts';
import {
  asrPresets,
  asrProtocols,
  asrUploadLimits,
  defaultAsrProtocol,
  type AsrProtocol,
  type ModelForm,
} from './model-options.ts';

export const maxTranscriptLength = 80_000;
const asrHosts = new Set(
  asrPresets.flatMap(({ baseUrl }) => (baseUrl ? [new URL(baseUrl).hostname] : [])),
);
const maxResponseSize = 512 * 1024;
const endpointPaths = {
  'openai-transcriptions': '/audio/transcriptions',
  'qwen-chat': '/chat/completions',
  'dashscope-native': '/services/aigc/multimodal-generation/generation',
} satisfies Record<AsrProtocol, string>;

export class VoiceNoteError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function transcriptionConfiguration(model: ModelForm = currentModel()) {
  const { asrBaseUrl, asrModel, asrApiKey } = model;
  const protocol = model.asrProtocol ?? defaultAsrProtocol;
  if (!asrBaseUrl || !asrModel || !asrApiKey)
    throw new VoiceNoteError(
      '尚未配置语音转写服务，请管理员在管理后台「模型设置」填写 ASR 地址、模型和 API Key',
      422,
      'ASR_NOT_CONFIGURED',
    );
  if (
    !asrProtocols.includes(protocol) ||
    !validAsrUrl(asrBaseUrl) ||
    !asrModel.trim() ||
    /[\s\x00-\x1f]/.test(asrApiKey)
  )
    throw new VoiceNoteError(
      '语音转写配置无效，请核对协议、接口基础地址、模型和 API Key',
      422,
      'ASR_INVALID_CONFIG',
    );
  return { baseUrl: asrBaseUrl.replace(/\/+$/, ''), model: asrModel, apiKey: asrApiKey, protocol };
}

export function audioSizeError(protocol: AsrProtocol) {
  const maxMiB = asrUploadLimits[protocol] / (1024 * 1024);
  return new VoiceNoteError(
    `当前语音转写服务最多支持 ${maxMiB} MiB 录音，请分段上传`,
    413,
    'VOICE_AUDIO_TOO_LARGE',
  );
}

function record(value: unknown) {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function contentText(value: unknown) {
  if (typeof value === 'string') return value.trim();
  return Array.isArray(value)
    ? value
        .map((part) => {
          if (typeof part === 'string') return part;
          const entry = record(part);
          const type = entry?.type;
          return (type === undefined || type === 'text' || type === 'output_text') &&
            typeof entry?.text === 'string'
            ? entry.text
            : '';
        })
        .join('')
        .trim()
    : '';
}

function transcriptText(data: unknown, protocol: AsrProtocol) {
  const root = record(data);
  if (protocol === 'openai-transcriptions')
    return typeof root?.text === 'string' ? root.text.trim() : '';
  const output = protocol === 'dashscope-native' ? record(root?.output) : root;
  const choices = output?.choices;
  const firstChoice = Array.isArray(choices) ? record(choices[0]) : undefined;
  const content = contentText(record(firstChoice?.message)?.content);
  return (
    content ||
    (protocol === 'dashscope-native' && typeof output?.text === 'string' ? output.text.trim() : '')
  );
}

async function readTranscription(response: Response, protocol: AsrProtocol) {
  const reader = response.body?.getReader();
  const parts = [];
  let size = 0;
  try {
    if (!reader) throw new Error();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxResponseSize) throw new Error();
      parts.push(value);
    }
    const text = transcriptText(JSON.parse(Buffer.concat(parts).toString('utf8')), protocol);
    if (text && text.length <= maxTranscriptLength) return text;
  } catch {
    // 上游正文可能包含输入资料或其他敏感内容，统一返回固定提示。
  } finally {
    await reader?.cancel().catch(() => {});
  }
  throw new VoiceNoteError(
    '语音转写未返回可用文字，或文字过长。请检查录音清晰度或分段上传',
    422,
    'ASR_NO_TRANSCRIPT',
  );
}

function transcriptionRequest(
  protocol: AsrProtocol,
  endpoint: URL,
  model: string,
  bytes: Buffer,
  format: { mime: string; extension: string },
): { body: string | FormData; headers: Record<string, string> } {
  if (protocol === 'openai-transcriptions') {
    const form = new FormData();
    form.set(
      'file',
      new Blob([new Uint8Array(bytes)], { type: format.mime }),
      'recording.' + format.extension,
    );
    form.set('model', model);
    // 硅基流动只声明 file 和 model，Voxtral 默认返回 JSON，未声明 response_format。
    if (endpoint.hostname !== 'api.siliconflow.cn') form.set('language', 'zh');
    if (endpoint.hostname !== 'api.siliconflow.cn' && endpoint.hostname !== 'api.mistral.ai')
      form.set('response_format', 'json');
    return { body: form, headers: {} };
  }
  const audio = 'data:' + format.mime + ';base64,' + bytes.toString('base64');
  const asr_options = { language: 'zh', enable_itn: false };
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (protocol === 'qwen-chat') {
    return {
      body: JSON.stringify({
        model,
        messages: [
          { role: 'user', content: [{ type: 'input_audio', input_audio: { data: audio } }] },
        ],
        stream: false,
        asr_options,
      }),
      headers,
    };
  }
  headers['X-DashScope-SSE'] = 'disable';
  return {
    body: JSON.stringify({
      model,
      input: { messages: [{ role: 'user', content: [{ audio }] }] },
      parameters: { asr_options },
    }),
    headers,
  };
}

export async function transcribeAudio(
  config: ReturnType<typeof transcriptionConfiguration>,
  bytes: Buffer,
  format: { mime: string; extension: string },
) {
  const { protocol } = config;
  if (bytes.length > asrUploadLimits[protocol]) throw audioSizeError(protocol);
  const signal = AbortSignal.timeout(90_000);
  const endpoint = new URL(config.baseUrl);
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + endpointPaths[protocol];
  const authorization = 'Bearer ' + config.apiKey;
  try {
    const { body, headers } = transcriptionRequest(protocol, endpoint, config.model, bytes, format);
    headers.Authorization = authorization;
    let response: Response;
    if (asrHosts.has(endpoint.hostname)) {
      response = await fetch(endpoint, {
        method: 'POST',
        body,
        redirect: 'error',
        headers,
        signal,
      });
    } else {
      const upload = new Request(endpoint, { method: 'POST', body, headers });
      const payload = Buffer.from(await upload.arrayBuffer());
      headers['Content-Type'] = upload.headers.get('content-type')!;
      headers['Content-Length'] = String(payload.length);
      response = await pinnedModelPost(endpoint, headers, payload, signal);
    }
    if (response.ok) return await readTranscription(response, protocol);
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw new VoiceNoteError(
        '语音转写认证失败，请管理员检查 API Key 和模型权限',
        502,
        'ASR_AUTH_FAILED',
      );
    if (response.status === 404)
      throw new VoiceNoteError(
        '语音转写接口或模型不存在，请管理员检查协议、地址与模型',
        422,
        'ASR_INVALID_CONFIG',
      );
    if (response.status === 429)
      throw new VoiceNoteError(
        '语音转写服务额度不足或请求过多，请稍后重试或联系管理员',
        502,
        'ASR_RATE_LIMITED',
      );
    if (
      response.status === 400 ||
      response.status === 413 ||
      response.status === 415 ||
      response.status === 422
    )
      throw new VoiceNoteError(
        '语音转写服务无法识别此录音，请尝试重新录制或转换格式',
        422,
        'ASR_AUDIO_REJECTED',
      );
    throw new VoiceNoteError('语音转写服务暂时不可用，请稍后重试', 502, 'ASR_UNAVAILABLE');
  } catch (error) {
    if (signal.aborted)
      throw new VoiceNoteError('语音转写超时，请稍后重试或将录音分段', 504, 'ASR_TIMEOUT');
    if (error instanceof VoiceNoteError) throw error;
    if (error instanceof ModelConfigurationError)
      throw new VoiceNoteError(error.message, 422, 'ASR_INVALID_CONFIG');
    throw new VoiceNoteError('无法连接语音转写服务，请稍后重试', 502, 'ASR_UNAVAILABLE');
  }
}
