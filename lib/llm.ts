import { eventData, partialAnswer } from './events.ts';

export const modelName = () => process.env.AI_MODEL || 'deepseek-flash';
/**
 * 统一构造服务请求，只从服务器环境读取地址与密钥。
 * 请求合并调用方取消信号和 90 秒超时，响应错误不向浏览器暴露供应商配置。
 */
export async function chatRequest(body: Record<string, unknown>, signal?: AbortSignal) {
  const base = (process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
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
  if (!response.ok) throw new Error(`整理服务暂时不可用，请稍后重试（${response.status}）`);
  return response;
}
/**
 * 读取完整正文。空响应或输出被截断时增加一次输出预算重试，仍失败则抛出业务错误。
 */
export async function completion(messages: unknown[], json = false, model = modelName()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await chatRequest({
      model,
      messages,
      max_tokens: attempt ? 16384 : 8192,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
    });
    const body = await response.json();
    const choice = body.choices?.[0];
    const content = choice?.message?.content;
    if (choice?.finish_reason === 'length' || typeof content !== 'string' || !content.trim()) {
      if (!attempt) continue;
      throw new Error(
        choice?.finish_reason === 'length'
          ? '内容较长，请分次整理'
          : '整理服务未返回内容，请稍后重试',
      );
    }
    return content;
  }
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
  const response = await chatRequest(
    { messages, stream: true, response_format: { type: 'json_object' } },
    signal,
  );
  if (!response.body) throw new Error('未建立回答连接，请重试');
  let content = '',
    latest = '',
    finish = '';
  for await (const data of eventData(response.body)) {
    if (data === '[DONE]') break;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error('回答中断，请重试');
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    // 只读取最终正文；reasoning_content 不进入页面、历史记录或日志。
    if (typeof choice?.delta?.content === 'string') {
      content += choice.delta.content;
      if (content.length > 200000) throw new Error('回答内容过长，请缩小问题范围');
      const text = partialAnswer(content);
      if (text && text !== latest) {
        latest = text;
        onText(text);
      }
    }
  }
  if (finish === 'length' || !content.trim()) throw new Error('回答未完成，请重试');
  return content;
}
