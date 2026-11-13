// 数据库访问与模型传输分开，纯提取模块和离线测试不需要建立数据库连接。
import { readSiteSetting } from './site-settings.ts';
import { environmentModel } from './model-runtime.ts';
import type { ModelForm, ModelSettingsView } from './model-options.ts';
import { validModelUrl } from './model-settings.ts';

// 网页保存的加密配置优先，旧站点未保存时继续使用原环境配置。
export const savedModel = async () =>
  (await readSiteSetting<ModelForm>('model')) || environmentModel();
// 只允许部署管理员获得这些公开字段，真实 Key 永不回传。
export function modelSettingsView(value: ModelForm): ModelSettingsView {
  return {
    provider: value.provider,
    // 旧环境里误填了带凭据的地址时不回显；新保存配置已由严格 URL 规则校验。
    baseUrl: validModelUrl(value.baseUrl) ? value.baseUrl : '',
    model: value.model,
    visionModel: value.visionModel,
    hasApiKey: Boolean(value.apiKey),
  };
}
