import { z } from 'zod';
import dns from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import { asrProtocols, modelProviders, type ModelForm } from './model-options.ts';
import { modelRequestBody } from './model-runtime.ts';
import { publicAddress } from './web.ts';
import { eventData } from './events.ts';

// 严格限定公开 HTTPS 基础地址，不接受凭据、查询串或完整对话接口路径。
export function validModelUrl(input: string) {
  try {
    const url = new URL(input);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.port && url.port !== '443') ||
      /\/chat\/completions\/?$/.test(url.pathname) ||
      /(^localhost$|\.(local|internal|localhost)$)/i.test(url.hostname)
    )
      return false;
    if (/^[\d.]+$/.test(url.hostname) || url.hostname.includes(':'))
      return publicAddress(url.hostname.replace(/^\[|\]$/g, ''));
    return url.hostname.includes('.');
  } catch {
    return false;
  }
}
export function validAsrUrl(input: string) {
  if (!validModelUrl(input)) return false;
  try {
    const pathname = decodeURIComponent(new URL(input).pathname).replace(/\/+$/, '');
    return !/\/(?:audio\/transcriptions|chat\/completions|services\/aigc\/multimodal-generation\/generation|services\/audio\/asr\/transcription)$/i.test(
      pathname,
    );
  } catch {
    return false;
  }
}

// 校验时不输出 schema 的实际输入，避免将 Key 包含在错误响应中。
export const modelSchema = z
  .object({
    provider: z.string().refine((value) => modelProviders.some((item) => item.id === value)),
    baseUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(validModelUrl)
      .transform((value) => value.replace(/\/+$/, '')),
    model: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => !/[\r\n]/.test(value)),
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => !/[\s\x00-\x1f]/.test(value)),
    visionModel: z.string().trim().max(200).default(''),
    asrProtocol: z.enum(asrProtocols).optional(),
    asrBaseUrl: z
      .string()
      .trim()
      .max(2048)
      .refine((value) => !value || validAsrUrl(value))
      .transform((value) => value.replace(/\/+$/, ''))
      .optional(),
    asrModel: z
      .string()
      .trim()
      .max(200)
      .refine((value) => !/[\r\n]/.test(value))
      .optional(),
    asrApiKey: z
      .string()
      .trim()
      .max(4096)
      .refine((value) => !/[\s\x00-\x1f]/.test(value))
      .optional(),
  })
  .strict();

export class ModelConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelConfigurationError';
  }
}
/** 自定义地址的实际连接固定到已验证公网 IP，防止 DNS 重绑定和内网探测。 */
export async function modelFetch(
  value: ModelForm,
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Response> {
  // 已取消的请求不能继续做 DNS 查询或打开连接。
  signal.throwIfAborted();
  if (!validModelUrl(value.baseUrl))
    throw new ModelConfigurationError(
      '接口地址须为公开 HTTPS 基础地址，不要包含 /chat/completions',
    );
  const endpoint = new URL(value.baseUrl.replace(/\/+$/, '') + '/chat/completions');
  // 固定官方主机可直接使用标准 fetch；所有改写域名及自定义地址使用固定 IP 连接。
  const official = modelProviders.find((item) => item.id === value.provider);
  if (official?.baseUrl && endpoint.hostname === new URL(official.baseUrl).hostname) {
    return fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${value.apiKey}`,
      },
      body: JSON.stringify(body),
    });
  }
  return pinnedModelPost(
    endpoint,
    { 'Content-Type': 'application/json', Authorization: `Bearer ${value.apiKey}` },
    JSON.stringify(body),
    signal,
  );
}

export async function pinnedModelPost(
  endpoint: URL,
  requestHeaders: Record<string, string>,
  body: string | Buffer,
  signal: AbortSignal,
): Promise<Response> {
  signal.throwIfAborted();
  // DNS 与请求共用超时；查询结束后移除监听，避免长请求累积取消处理器。
  let abort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  const addresses = await Promise.race([
    dns.lookup(endpoint.hostname, { all: true }),
    aborted,
  ]).finally(() => signal.removeEventListener('abort', abort));
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((item) => !publicAddress(item.address)))
    throw new ModelConfigurationError('接口地址不能指向本机、内网或保留地址');
  const selected = addresses[0];
  return new Promise((resolve, reject) => {
    const request = https.request(
      endpoint,
      {
        method: 'POST',
        signal,
        // 固定 TCP 目标，同时让 TLS 证书与 Host 保持原始域名，连接时不再做第二次 DNS 查询。
        hostname: selected.address,
        servername: endpoint.hostname,
        headers: {
          Host: endpoint.host,
          ...requestHeaders,
        },
      },
      (response) => {
        // 不跟随跳转，授权头不能被重定向到另一台服务器。
        const headers = new Headers();
        for (const [name, item] of Object.entries(response.headers))
          if (item) headers.set(name, Array.isArray(item) ? item.join(', ') : item);
        // 异常上游状态也必须通过 Promise 返回，不能在回调内抛错导致进程退出。
        try {
          const status = response.statusCode || 502;
          const noBody = [204, 205, 304].includes(status);
          if (noBody) response.resume();
          resolve(
            new Response(noBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
              status,
              headers,
            }),
          );
        } catch {
          response.destroy();
          reject(new ModelConfigurationError('模型接口返回无效响应，请检查兼容服务'));
        }
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** 使用无个人资料的小请求依次验证 JSON、工具调用和流式输出；失败不保存配置。 */
export async function verifyModel(value: ModelForm) {
  const signal = AbortSignal.timeout(60000);
  const post = async (body: Record<string, unknown>) => {
    const response = await modelFetch(value, modelRequestBody(value, body), signal);
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelConfigurationError(
        response.status === 401 || response.status === 403
          ? 'API Key 无效或没有模型权限，请核对所选厂商与地域'
          : response.status === 429
            ? '模型额度不足或请求过多，请检查余额与限额'
            : '模型接口拒绝请求，请检查地址、模型名称与兼容能力',
      );
    }
    return response;
  };
  // 分块限制验证响应体积，避免异常自定义服务占用无限内存。
  const jsonBody = async (response: Response) => {
    if (!response.body) throw new ModelConfigurationError('模型验证未返回正文');
    const reader = response.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 128000) {
          await reader.cancel();
          throw new ModelConfigurationError('模型验证响应过大，请检查兼容接口');
        }
        chunks.push(value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally {
      reader.releaseLock();
    }
  };
  try {
    const messages: Record<string, unknown>[] = [
      {
        role: 'user',
        content: 'Return exactly this JSON object: {"ok":true}.',
      },
    ];
    const json = await jsonBody(
      await post({
        messages,
        max_tokens: 1024,
        response_format: { type: 'json_object' },
      }),
    );
    if (JSON.parse(json.choices?.[0]?.message?.content || 'null')?.ok !== true)
      throw new ModelConfigurationError(
        '该模型未通过 JSON 输出验证，请选择支持结构化输出的对话模型',
      );
    const probe = {
      type: 'function',
      function: {
        name: 'deployment_probe',
        description: 'Verify installation. Return ok=true.',
        parameters: {
          type: 'object',
          properties: { ok: { type: 'boolean' } },
          required: ['ok'],
          additionalProperties: false,
        },
      },
    };
    const planned = await jsonBody(
      await post({
        messages: [{ role: 'user', content: 'Call deployment_probe with ok=true.' }],
        tools: [probe],
        tool_choice: {
          type: 'function',
          function: { name: 'deployment_probe' },
        },
        max_tokens: 1024,
      }),
    );
    const call = planned.choices?.[0]?.message?.tool_calls?.[0];
    if (
      call?.type !== 'function' ||
      typeof call.id !== 'string' ||
      call.function?.name !== 'deployment_probe' ||
      JSON.parse(call.function?.arguments || 'null')?.ok !== true
    )
      throw new ModelConfigurationError(
        '该模型未通过工具调用验证，请选择支持 Function Calling 的模型',
      );
    const stream = await post({
      messages: [
        {
          role: 'user',
          content: 'Call deployment_probe with ok=true, then return JSON {"ok":true}.',
        },
        {
          role: 'assistant',
          content: null,
          tool_calls: [call],
          // 某些厂商要求工具往返时原样携带此字段；只在服务器请求内存传递。
          ...(typeof planned.choices?.[0]?.message?.reasoning_content === 'string'
            ? {
                reasoning_content: planned.choices[0].message.reasoning_content,
              }
            : {}),
        },
        { role: 'tool', tool_call_id: call.id, content: '{"ok":true}' },
      ],
      stream: true,
      max_tokens: 1024,
      response_format: { type: 'json_object' },
    });
    if (!stream.body) throw new ModelConfigurationError('该接口未提供流式响应');
    let content = '',
      finish = '',
      bytes = 0;
    for await (const data of eventData(stream.body)) {
      if ((bytes += data.length) > 100000) {
        await stream.body.cancel().catch(() => {});
        throw new ModelConfigurationError('模型验证响应异常，请检查兼容接口');
      }
      if (data === '[DONE]') break;
      const chunk = JSON.parse(data);
      if (chunk.error) throw new ModelConfigurationError('模型流式响应失败，请检查接口兼容能力');
      const choice = chunk.choices?.[0];
      content += choice?.delta?.content || '';
      if (choice?.finish_reason) finish = choice.finish_reason;
    }
    // 结束标记到达后主动关闭上游，兼容仍保持 SSE 连接的服务代理。
    await stream.body.cancel().catch(() => {});
    if (finish !== 'stop' || JSON.parse(content)?.ok !== true)
      throw new ModelConfigurationError('该模型未通过流式 JSON 验证，请更换兼容模型');
  } catch (error) {
    if (error instanceof ModelConfigurationError) throw error;
    throw new ModelConfigurationError(
      signal.aborted
        ? '模型验证超时，请检查服务器能否联网访问所选厂商'
        : error instanceof SyntaxError
          ? '模型返回格式不兼容，请确认支持 JSON、工具调用和流式输出'
          : '无法连接模型服务，请检查服务器网络、DNS 和接口地址',
    );
  }
}
