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
    version: '2026-12-24',
    operatorName: operator.length <= 100 && !/[\r\n]/.test(operator) ? operator : '',
    contactEmail,
    processorName: model.apiKey ? provider?.name || '运营方配置的内容处理服务' : '',
    accountIdentity: {
      studentFields: ['真实姓名', '学号', '学校', '系部', '班级', '性别', '邮箱'],
      teacherFields: ['真实姓名', '学校', '系部', '学校邮箱', '工号'],
      rosterVisibility:
        '已认证教师可查看同校同系名册及本校精确学号匹配。同一队伍内可显示真实姓名和用户名。管理员可查看和更正身份字段，并记录审计。',
      emailUse: '邮箱用于账号验证、找回及注销通知，不在教师名册或队内展示。',
    },
    accountDeletion: {
      coolingOffHours: 72,
      retainedContent:
        '队伍共享内容、已提交材料包与审核记录匿名保留。原始上传文档正文中的姓名无法自动抹除。个人条件、问答、录音及头像随注销清理。',
    },
    avatar: {
      review:
        '你主动上传的头像会取首帧或第一页，校正方向后居中裁成方图并去除元数据。净化后的方图可能发送至管理员配置的外部视觉服务审核，请求不附带账号、实名信息或原文件名。待审图片在站内仅本人和管理员可查看，通过后公开。',
      retention:
        '驳回后删除图片，保留审核状态和本人可见的理由；换图会撤销旧图访问。注销冷静期隐藏头像，完成注销后清理头像文件和记录。',
    },
  };
}
