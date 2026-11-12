/**
 * 清空网站业务数据的维护命令。必须在服务停止后运行，不提供浏览器接口。
 * 账号、会话、邮箱验证、资料、事项和索引统一清空，不生成保留这些信息的备份。
 * 全局环境配置和开发密钥文件保留，程序启动后不会创建默认账号。
 */
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { query, transaction, closeStore, dataDir } from '../lib/store.ts';

if (!process.argv.includes('--all-user-data')) {
  throw new Error('此操作会删除全部网站账号和资料，必须明确传入 --all-user-data。');
}
const expected = process.argv.find((argument) => argument.startsWith('--database='))?.slice(11);
const actual = process.env.DATABASE_URL
  ? new URL(process.env.DATABASE_URL).pathname.slice(1)
  : 'local';
if (
  !expected ||
  expected !== actual ||
  ['mysql', 'sys', 'information_schema', 'performance_schema'].includes(actual)
) {
  throw new Error('必须用 --database=数据库名 指定当前应用数据库；本地开发使用 --database=local。');
}
if (dataDir === path.parse(dataDir).root || dataDir === process.cwd()) {
  throw new Error('数据目录配置不安全。');
}

const tables = [
  'user_chunks',
  'user_workspaces',
  'user_profiles',
  'sessions',
  'challenges',
  'rate_limits',
  'users',
];
const counts = {};
try {
  await transaction(async () => {
    for (const table of tables) {
      // 表名来自固定白名单，不能由命令参数或网站输入拼接。
      const [row] = await query(`SELECT COUNT(*) AS total FROM ${table}`);
      counts[table] = Number(row.total);
      await query(`DELETE FROM ${table}`);
    }
  });
} finally {
  await closeStore();
}
// 只清理明确的数据目录；不跟随其中的符号链接到其他目录。
for (const entry of await readdir(dataDir, { withFileTypes: true })) {
  if (entry.name === '.encryption-key') continue;
  await rm(path.join(dataDir, entry.name), { recursive: true, force: true });
}
console.log(JSON.stringify({ database: actual, removed: counts, defaultAccountsCreated: 0 }));
