// 请求上下文固定本次使用的配置，避免并发切换服务时把旧 Key 发给新厂商。
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelForm } from './model-options.ts';
import { asrProtocols, defaultAsrProtocol, modelProviders } from './model-options.ts';

const configuration = new AsyncLocalStorage<ModelForm>();
// 兼容已有站点的环境配置；新站初始化仍必须在表单中提交自己的完整配置。
export function environmentModel(): ModelForm {
  const baseUrl = (process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, '');
  // 旧地址格式异常时仍允许管理员打开设置页，具体错误留到请求校验时提示。
  let inferred = 'custom';
  try {
    const host = new URL(baseUrl).hostname;
    inferred =
      modelProviders.find((item) => item.baseUrl && new URL(item.baseUrl).hostname === host)?.id ||
      'custom';
  } catch {
    /* 调用时统一处理无效地址。 */
  }
  return {
    provider: process.env.AI_PROVIDER || inferred,
    baseUrl,
    model: process.env.AI_MODEL || 'deepseek-flash',
    apiKey: process.env.AI_API_KEY || '',
    visionModel: process.env.AI_VISION_MODEL || '',
    ...environmentAsr(),
  };
}
// 纯业务模块无需自行读取数据库，测试与维护命令也能显式传入独立配置。
export function environmentAsr() {
  const asrBaseUrl = (process.env.ASR_BASE_URL || '').trim().replace(/\/+$/, '');
  const asrModel = (process.env.ASR_MODEL || '').trim();
  const asrApiKey = (process.env.ASR_API_KEY || '').trim();
  const protocol = process.env.ASR_PROTOCOL?.trim() || defaultAsrProtocol;
  const asrProtocol = asrProtocols.find((value) => value === protocol);
  return asrBaseUrl && asrModel && asrApiKey && asrProtocol
    ? { asrBaseUrl, asrModel, asrApiKey, asrProtocol }
    : {};
}

export const currentModel = () => configuration.getStore() || environmentModel();
export const modelConfigured = () => Boolean(currentModel().apiKey);
export const withModel = <T>(value: ModelForm, fn: () => T) => configuration.run(value, fn);

/** 仅对明确支持的厂商添加专有参数，不能把 DeepSeek 参数发送给所有接口。 */
export function modelRequestBody(value: ModelForm, body: Record<string, unknown>) {
  const request: Record<string, unknown> = {
    model: value.model,
    stream: false,
    max_tokens: 8192,
    ...body,
  };
  if (['deepseek', 'volcengine'].includes(value.provider)) request.thinking = { type: 'disabled' };
  // Kimi 不同代际使用不同参数；不能向只支持推理强度的新模型强行发送关闭思考字段。
  if (value.provider === 'moonshot' && /^kimi-k[3-9]/i.test(String(request.model)))
    request.reasoning_effort = 'low';
  else if (value.provider === 'moonshot' && /^kimi-k2\.5/i.test(String(request.model)))
    request.thinking = { type: 'disabled' };
  // 可关闭思考的 GLM 版本使用公开正文模式；其他版本交给实际能力验证决定是否兼容。
  if (value.provider === 'zhipu' && /^glm-4\.[567]/i.test(String(request.model)))
    request.thinking = { type: 'disabled' };
  if (
    value.provider === 'aliyun' ||
    (value.provider === 'siliconflow' && /qwen3/i.test(String(request.model)))
  )
    request.enable_thinking = false;
  // 新版 OpenAI 推理模型使用独立输出预算字段；工具核对采用非推理模式。
  if (value.provider === 'openai' && /^(gpt-[5-9]|o[1-9])/.test(String(request.model))) {
    request.max_completion_tokens = request.max_tokens;
    delete request.max_tokens;
    if (/^gpt-[5-9]/.test(String(request.model)))
      request.reasoning_effort = /^gpt-5($|-)/.test(String(request.model)) ? 'minimal' : 'none';
  }
  return request;
}
