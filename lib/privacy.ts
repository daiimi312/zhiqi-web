import { modelProviders, type ModelForm } from './model-options.ts';

/** 隐私页只接收运营者主动公开的信息，不从发件账号或用户资料推断联系方式。 */
export function privacyInfo(
  model: Pick<ModelForm, 'provider' | 'apiKey'>,
  environment: Record<string, string | undefined> = process.env,
) {
  // 联系邮箱单独配置；SMTP账号可能是无人值守地址，不能自动充当隐私联系人。
  const email = (environment.PRIVACY_CONTACT_EMAIL || '').trim();
  // 不接受换行或其他地址列表，防止错误配置泄露额外内容。
  const contactEmail =
    /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(email) && email.length <= 254 ? email : '';
  // 主体名称由部署者填写；未配置时页面引导查看微信登记信息，不编造公司名称。
  const operator = (environment.PRIVACY_OPERATOR_NAME || '').trim();
  // 当前处理服务只公开厂商名称，接口地址、模型Key与发件授权都不进入响应。
  const provider = modelProviders.find((item) => item.id === model.provider);
  return {
    version: '2026-11-17',
    operatorName: operator.length <= 100 && !/[\r\n]/.test(operator) ? operator : '',
    contactEmail,
    processorName: model.apiKey ? provider?.name || '运营方配置的内容处理服务' : '',
  };
}
