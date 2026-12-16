// 此文件只包含公开的厂商信息，可同时用于部署表单和说明网页。
export const modelProviders = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    docs: 'https://api-docs.deepseek.com/',
  },
  {
    id: 'aliyun',
    name: '阿里云百炼 · 通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    docs: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope',
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: '',
    docs: 'https://docs.bigmodel.cn/cn/guide/develop/openai/introduction',
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: '',
    docs: 'https://docs.siliconflow.cn/docs/api/chat-completions-post',
  },
  {
    id: 'volcengine',
    name: '火山方舟 · 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: '',
    docs: 'https://www.volcengine.com/docs/82379/1330310',
  },
  {
    id: 'moonshot',
    name: '月之暗面 · Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: '',
    docs: 'https://platform.moonshot.cn/docs/guide/start-using-kimi-api',
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: '',
    docs: 'https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: '',
    docs: 'https://ai.google.dev/gemini-api/docs/openai',
  },
  { id: 'custom', name: '其他兼容接口', baseUrl: '', model: '', docs: '' },
] as const;

export const asrProtocols = ['openai-transcriptions', 'qwen-chat', 'dashscope-native'] as const;
export type AsrProtocol = (typeof asrProtocols)[number];
export const defaultAsrProtocol = asrProtocols[0];
export const asrUploadLimits = {
  'openai-transcriptions': 20 * 1024 * 1024,
  'qwen-chat': 10 * 1024 * 1024,
  'dashscope-native': 10 * 1024 * 1024,
} as const satisfies Record<AsrProtocol, number>;

export const asrPresets = [
  {
    id: 'openai',
    name: 'OpenAI GPT Transcribe',
    protocol: 'openai-transcriptions',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-transcribe',
  },
  {
    id: 'openai-whisper',
    name: 'OpenAI Whisper（旧模型）',
    protocol: 'openai-transcriptions',
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1',
  },
  {
    id: 'groq',
    name: 'Groq Whisper Large V3',
    protocol: 'openai-transcriptions',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SenseVoiceSmall',
    protocol: 'openai-transcriptions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/SenseVoiceSmall',
  },
  {
    id: 'mistral',
    name: 'Mistral Voxtral Mini Transcribe 3',
    protocol: 'openai-transcriptions',
    baseUrl: 'https://api.mistral.ai/v1',
    model: 'voxtral-mini-transcribe-3-0',
  },
  {
    id: 'qwen-chat',
    name: 'Qwen3-ASR-Flash（OpenAI 兼容）',
    protocol: 'qwen-chat',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-asr-flash',
  },
  {
    id: 'dashscope-native',
    name: 'Qwen3-ASR-Flash（DashScope 原生）',
    protocol: 'dashscope-native',
    baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/api/v1',
    model: 'qwen3-asr-flash',
  },
  {
    id: 'faster-whisper',
    name: 'faster-whisper（兼容服务）',
    protocol: 'openai-transcriptions',
    baseUrl: '',
    model: '',
  },
  {
    id: 'custom',
    name: '自定义语音转写接口',
    protocol: 'openai-transcriptions',
    baseUrl: '',
    model: '',
  },
] as const satisfies ReadonlyArray<{
  id: string;
  name: string;
  protocol: AsrProtocol;
  baseUrl: string;
  model: string;
}>;

// 表单使用独立对象；API Key 不进入页面地址、浏览器存储或公开配置。
export type ModelForm = {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  visionModel: string;
  asrProtocol?: AsrProtocol;
  asrBaseUrl?: string;
  asrModel?: string;
  asrApiKey?: string;
};
// 返回已有设置时只提供密钥存在标记，不能把真实密钥回填浏览器。
export type ModelSettingsView = Omit<ModelForm, 'apiKey' | 'asrApiKey' | 'asrProtocol'> & {
  asrProtocol: AsrProtocol;
  hasApiKey: boolean;
  hasAsrApiKey: boolean;
};
export const emptyModelForm = (): ModelForm => ({
  provider: 'deepseek',
  baseUrl: modelProviders[0].baseUrl,
  model: modelProviders[0].model,
  apiKey: '',
  visionModel: '',
});
