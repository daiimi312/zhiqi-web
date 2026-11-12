import { eventData, partialAnswer } from './events.ts';

// 模型名称只从服务器配置读取，未配置时使用默认服务模型。
export const modelName = () => process.env.AI_MODEL || 'deepseek-flash';
/**
 * 统一构造服务请求，只从服务器环境读取地址与密钥。
 * 请求合并调用方取消信号和 90 秒超时，响应错误不向浏览器暴露供应商配置。
 */
export async function chatRequest(body: Record<string, unknown>, signal?: AbortSignal) {
  // 去除接口地址末尾斜杠，避免拼接路径时产生重复分隔符。
  const base = (process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
  // 使用兼容的对话接口发送请求，密钥只放在服务端请求头中。
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(90000)])
      : AbortSignal.timeout(90000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.AI_API_KEY}`,
    },
    body: JSON.stringify({
      model: modelName(),
      stream: false,
      thinking: { type: 'disabled' },
      temperature: 0.15,
      max_tokens: 8192,
      ...body,
    }),
  });
  // 服务返回错误状态时终止，不把供应商错误正文直接传给浏览器。
  if (!response.ok) throw new Error(`整理服务暂时不可用，请稍后重试（${response.status}）`);
  // 响应状态正常后交给完整读取或流式读取分支处理。
  return response;
}
/**
 * 读取完整正文。空响应或输出被截断时增加一次输出预算重试，仍失败则抛出业务错误。
 */
export async function completion(messages: unknown[], json = false, model = modelName()) {
  // 最多请求两次，第二次只用于重试空内容或被截断的结果。
  for (let attempt = 0; attempt < 2; attempt++) {
    // 按本次指定模型和消息发送请求，JSON 模式由调用方显式开启。
    const response = await chatRequest({
      model,
      messages,
      max_tokens: attempt ? 16384 : 8192,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    });
    // 解析供应商响应结构，后续只取第一条候选回答。
    const body = await response.json();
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
