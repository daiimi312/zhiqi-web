import { eventData, partialAnswer } from './events.ts';

export const modelName = () => process.env.AI_MODEL || 'deepseek-flash';
export async function chatRequest(body: Record<string, unknown>, signal?: AbortSignal) {
  const base = (process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.AI_API_KEY}` },
    body: JSON.stringify({ model: modelName(), stream: false, thinking: { type: 'disabled' }, temperature: 0.15, max_tokens: 8192, ...body }),
  });
  if (!response.ok) throw new Error(`模型服务返回 ${response.status}，请检查服务端模型配置与账户额度`);
  return response;
}
export async function completion(messages: unknown[], json = false, model = modelName()) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await chatRequest({ model, messages, max_tokens: attempt ? 16384 : 8192, ...(json ? { response_format: { type: 'json_object' } } : {}) });
    const body = await response.json(); const choice = body.choices?.[0]; const content = choice?.message?.content;
    if (choice?.finish_reason === 'length' || typeof content !== 'string' || !content.trim()) {
      if (!attempt) continue;
      throw new Error(choice?.finish_reason === 'length' ? '模型输出达到长度上限，请缩小单次整理内容' : '模型未返回正文，请检查模型是否支持关闭思考模式');
    }
    return content;
  }
  throw new Error('模型未能完成回答');
}
export async function streamedJson(messages: unknown[], onText: (text: string) => void, signal?: AbortSignal) {
  const response = await chatRequest({ messages, stream: true, response_format: { type: 'json_object' } }, signal);
  if (!response.body) throw new Error('模型流式连接未建立');
  let content = '', latest = '', finish = '';
  for await (const data of eventData(response.body)) {
    if (data === '[DONE]') break;
    const chunk = JSON.parse(data); if (chunk.error) throw new Error('模型流式生成失败，请重试');
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    // Never render or persist reasoning_content; only public answer content is used.
    if (typeof choice?.delta?.content === 'string') {
      content += choice.delta.content;
      if (content.length > 200000) throw new Error('模型回答超过允许长度');
      const text = partialAnswer(content);
      if (text && text !== latest) { latest = text; onText(text); }
    }
  }
  if (finish === 'length' || !content.trim()) throw new Error('模型回答未完整生成，请重试');
  return content;
}
