import { eventData, partialAnswer } from './events.ts';
import { currentModel, modelRequestBody } from './model-runtime.ts';
import { modelFetch } from './model-settings.ts';

// 仅保存可公开展示的故障分类，不携带接口地址、授权信息或供应商响应正文。
export class ServiceRequestError extends Error {
  readonly kind: 'timeout' | 'connection' | 'configuration' | 'unavailable';
  readonly status?: number;
  constructor(kind: 'timeout' | 'connection' | 'configuration' | 'unavailable', status?: number) {
    super(
      kind === 'timeout'
        ? '回答服务连接超时，请稍后重试'
        : kind === 'connection'
          ? '暂时无法连接回答服务，请稍后重试'
          : kind === 'configuration'
            ? '回答服务配置异常，请联系管理员检查'
            : '回答服务暂时不可用，请稍后重试',
    );
    this.name = 'ServiceRequestError';
    this.kind = kind;
    this.status = status;
  }
}

/** 将连接或读取响应时的网络异常转换成固定提示，其他程序错误仍由调用方区分。 */
export function serviceFailure(error: unknown): ServiceRequestError | undefined {
  if (error instanceof ServiceRequestError) return error;
  if (!(error instanceof Error)) return undefined;
  // 多地址连接失败可能包装在 AggregateError 内，只读取错误代号，不传播原始异常。
  const cause = error.cause as { code?: string; errors?: { code?: string }[] } | undefined;
  const codes = [
    cause?.code,
    ...(Array.isArray(cause?.errors) ? cause.errors.map((item) => item.code) : []),
  ];
  if (
    error.name === 'TimeoutError' ||
    codes.some((code) => code && /^(ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(code))
  )
    return new ServiceRequestError('timeout');
  if (
    (error instanceof TypeError && error.message === 'fetch failed') ||
    codes.some(
      (code) =>
        code &&
        /^(EHOSTUNREACH|ENETUNREACH|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET)$/.test(
          code,
        ),
    )
  )
    return new ServiceRequestError('connection');
  return undefined;
}

// 模型名称只从服务器配置读取，未配置时使用默认服务模型。
export const modelName = () => currentModel().model;
/**
 * 统一构造服务请求，只从服务器环境读取地址与密钥。
 * 请求合并调用方取消信号和 90 秒超时，响应错误不向浏览器暴露供应商配置。
 */
export async function chatRequest(body: Record<string, unknown>, signal?: AbortSignal) {
  // 去除接口地址末尾斜杠，避免拼接路径时产生重复分隔符。
  const configuration = currentModel();
  // 同一次请求固定厂商、地址和 Key；供应商专有参数只加给对应服务。
  // 两次连接共用九十秒预算，重试不能延长整次请求的等待上限。
  const deadline = AbortSignal.timeout(90000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      // 只重连尚未收到响应的请求；这里不会执行工具或写入任何事项。
      response = await modelFetch(
        configuration,
        modelRequestBody(configuration, body),
        requestSignal,
      );
    } catch (error) {
      // 用户取消立即退出，不能通过重试继续使用已取消的请求。
      signal?.throwIfAborted();
      const failure = serviceFailure(error);
      // 短暂断连只重试一次；超时、权限、参数和程序错误保留原有失败处理。
      if (attempt === 0 && failure?.kind === 'connection' && !requestSignal.aborted) continue;
      throw failure || error;
    }
    // 已有响应后不重试，避免重复付费请求或掩盖授权与服务状态错误。
    if (!response.ok)
      throw new ServiceRequestError(
        response.status === 401 || response.status === 403 ? 'configuration' : 'unavailable',
        response.status,
      );
    return response;
  }
  // 循环只可能返回响应或抛错；保留明确的类型兜底。
  throw new ServiceRequestError('connection');
}
/**
 * 读取完整正文。空响应或输出被截断时增加一次输出预算重试，仍失败则抛出业务错误。
 */
export async function completion(messages: unknown[], json = false, model = modelName()) {
  // 最多完整读取两次；空内容、截断或正文传输中断时才进入第二次。
  for (let attempt = 0; attempt < 2; attempt++) {
    // 按本次指定模型和消息发送请求，JSON 模式由调用方显式开启。
    const response = await chatRequest({
      model,
      messages,
      max_tokens: attempt ? 16384 : 8192,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    });
    // 解析供应商响应结构，后续只取第一条候选回答。
    let body;
    try {
      // 收到响应头后仍可能断流；正文读完之前不能把结果交给业务处理。
      body = await response.json();
    } catch (error) {
      const failure = serviceFailure(error);
      // 正文传输中断只重试一次；JSON格式错误仍交给原有的结构校验重试。
      if (!attempt && failure?.kind === 'connection') continue;
      throw failure || error;
    }
    // 读取第一个候选，没有候选时由下面的内容检查兜底。
    const choice = body.choices?.[0];
    // 只读取公开正文，不使用推理或调试字段。
    const content = choice?.message?.content;
    // 输出到达长度上限、正文不是字符串或为空时，都视为未完成。
    if (choice?.finish_reason === 'length' || typeof content !== 'string' || !content.trim()) {
      // 首次失败进入第二次请求，扩大输出预算后再试一次。
      if (!attempt) continue;
      throw new Error(
        choice?.finish_reason === 'length'
          ? '内容较长，请分次整理'
          : '整理服务未返回内容，请稍后重试',
      );
    }
    // 仅完整非空的正文可以返回给业务层。
    // 返回完整 JSON 原文，由业务层继续做结构与来源校验。
    return content;
  }
  // 两次请求都无法返回可用结果时给出可重试错误。
  throw new Error('本次回答未完成，请重试');
}
/**
 * 接收流式 JSON，增量提取公开正文供页面显示。
 * 仅消费 content，不显示推理字段；最终结构和引用仍由业务层校验后决定是否保存。
 */
export async function streamedJson(
  messages: unknown[],
  onText: (text: string) => void,
  signal?: AbortSignal,
) {
  // 流式请求仍要求 JSON 结构，便于最终校验正文和引用编号。
  const response = await chatRequest(
    { messages, stream: true, response_format: { type: 'json_object' } },
    signal,
  );
  // 没有响应流时直接失败，不能让页面一直处于等待状态。
  if (!response.body) throw new Error('未建立回答连接，请重试');
  // 分别缓存累计 JSON、上次显示的正文和服务结束原因。
  let content = '',
    latest = '',
    finish = '';
  // 按 SSE 完整事件消费网络数据，不按任意字节块解析 JSON。
  for await (const data of eventData(response.body)) {
    // 收到协议结束标记后停止读取。
    if (data === '[DONE]') break;
    // 每个完整事件解析成供应商响应片段。
    const chunk = JSON.parse(data);
    // 流内错误立即终止，让调用方进入明确的失败处理。
    if (chunk.error) throw new Error('回答中断，请重试');
    // 取当前事件的第一条增量候选。
    const choice = chunk.choices?.[0];
    // 保存终止原因，结束后检查是否被长度限制截断。
    if (choice?.finish_reason) finish = choice.finish_reason;
    // 只读取最终正文；reasoning_content 不进入页面、历史记录或日志。
    if (typeof choice?.delta?.content === 'string') {
      // 只把公开正文片段追加到累计 JSON 中。
      content += choice.delta.content;
      // 限制累计回答大小，防止异常长响应持续占用内存。
      if (content.length > 200000) throw new Error('回答内容过长，请缩小问题范围');
      // 从尚未完整的 JSON 中安全读取已经到达的回答正文。
      const text = partialAnswer(content);
      // 只有正文确实更新时才触发页面回调，避免重复渲染。
      if (text && text !== latest) {
        // 记录本次已经向页面展示的完整正文前缀。
        latest = text;
        // 回调提供累计正文，由页面替换当前显示内容。
        onText(text);
      }
    }
  }
  // 流结束后仍需拒绝截断和空回答，不能把它们保存为成功结果。
  if (finish === 'length' || !content.trim()) throw new Error('回答未完成，请重试');
  // 仅完整非空的正文可以返回给业务层。
  // 返回完整 JSON 原文，由业务层继续做结构与来源校验。
  return content;
}
