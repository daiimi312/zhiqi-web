// 模型设置只对部署管理员开放，普通账号不能查看厂商配置或替换全站服务。
import { z } from 'zod';
import { AuthError, currentUser, rateLimit, verifyPassword } from './auth.ts';
import { isSiteAdministrator } from './installation.ts';
import { savedModel, modelSettingsView } from './model-config-store.ts';
import { modelSchema, verifyModel } from './model-settings.ts';
import { writeSiteSetting } from './site-settings.ts';
import { query } from './store.ts';

export async function handleModelSettings(request: Request) {
  const user = await currentUser(request);
  if (!user) throw new AuthError();
  if (!(await isSiteAdministrator(user.id)))
    throw new AuthError('仅部署管理员可以配置模型服务', 403);
  const previous = await savedModel();
  const reply = (body: unknown) =>
    Response.json(body, { headers: { 'Cache-Control': 'no-store' } });
  if (request.method === 'GET') return reply(modelSettingsView(previous));
  if (request.method !== 'PUT') throw new AuthError('接口不存在', 404);
  await rateLimit(`site-model:${user.id}`, 10, 300000);
  const { currentPassword, model } = z
    .object({
      currentPassword: z.string().min(1).max(128),
      model: modelSchema.extend({ apiKey: z.string().trim().max(4096) }),
    })
    .strict()
    .parse(await request.json());
  const [record] = await query('SELECT password FROM users WHERE id=?', [user.id]);
  if (!record || !(await verifyPassword(currentPassword, String(record.password))))
    throw new AuthError('当前密码不正确', 403);
  // 只有相同厂商和相同地址才能保留已有 Key；换地址必须重新提供授权，防止旧 Key 泄露。
  const sameDestination =
    previous.provider === model.provider && previous.baseUrl.replace(/\/+$/, '') === model.baseUrl;
  const configuration = modelSchema.parse({
    ...model,
    apiKey: model.apiKey || (sameDestination ? previous.apiKey : ''),
  });
  await verifyModel(configuration);
  await writeSiteSetting('model', configuration);
  return reply({ saved: true, settings: modelSettingsView(configuration) });
}
