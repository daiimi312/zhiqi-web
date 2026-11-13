// 终端检查使用与业务接口一致的配置，不输出 Key，也不读取任何用户通知。
import { savedModel } from '../lib/model-config-store.ts';
import { verifyModel, ModelConfigurationError, modelSchema } from '../lib/model-settings.ts';
import { closeStore } from '../lib/store.ts';

try {
  // 已保存网页配置优先，旧站点兼容环境配置；检查过程不会修改设置。
  await verifyModel(modelSchema.parse(await savedModel()));
  console.log(JSON.stringify({ verified: true, checks: ['json', 'tools', 'stream'] }));
} catch (error) {
  // 仅返回固定中文提示，配置对象与供应商响应都不能进入维护日志。
  console.error(
    JSON.stringify({
      verified: false,
      error:
        error instanceof ModelConfigurationError
          ? error.message
          : '模型配置缺失或无效，请在部署设置中填写',
    }),
  );
  process.exitCode = 1;
} finally {
  // MySQL 连接池需要显式关闭，维护命令才能正常退出。
  await closeStore();
}
