/**
 * 清空网站业务数据的维护命令。必须在服务停止后运行，不提供浏览器接口。
 * 账号、会话、邮箱验证、资料、事项和索引统一清空，不生成保留这些信息的备份。
 * 全局环境配置和开发密钥文件保留，程序启动后不会创建默认账号。
 */
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { query, transaction, closeStore, dataDir } from '../lib/store.ts';

// 必须明确传入全量清空标记，不能误运行后直接删数据。
if (!process.argv.includes('--all-user-data')) {
  throw new Error('此操作会删除全部网站账号和资料，必须明确传入 --all-user-data。');
}
// 读取维护者明确指定的目标库名。
const expected = process.argv.find((argument) => argument.startsWith('--database='))?.slice(11);
// 从实际连接配置取得当前数据库名称，本地 SQLite 使用 local 标记。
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
// 拒绝把根目录或项目源码目录当作可清空的数据目录。
if (dataDir === path.parse(dataDir).root || dataDir === process.cwd()) {
  throw new Error('数据目录配置不安全。');
}

// 只删除这里明确列出的业务表，不删除系统库或其他应用表。
const tables = [
  'account_cleanup_files',
  'account_deletion_mail',
  'account_deletions',
  'account_notifications',
  'competition_notice_authors',
  'voice_note_authors',
  'username_changes',
  'account_identity_audits',
  'account_identities',
  'organization_nodes',
  'teacher_created_teams',
  'competition_account_rules',
  'teacher_applications',
  'team_teachers',
  'team_workspaces',
  'dissolved_team_personal_workspaces',
  'account_email_locks',
  'pack_annotations',
  'pack_exports',
  'pack_versions',
  'packs',
  'materials',
  'verification_reports',
  'workspace_members',
  'team_notice_receipts',
  'team_notice_claims',
  'competition_notice_templates',
  'competition_notice_bodies',
  'competition_notices',
  'legacy_class_migrations',
  'legacy_class_competitions',
  'competition_teams',
  'team_members',
  'teams',
  'competition_collaborators',
  'competitions',
  'notice_receipts',
  'notice_claims',
  'notice_templates',
  'notice_collaborators',
  'teacher_notices',
  'invitations',
  'class_members',
  'classes',
  'audit_events',
  'import_jobs',
  'voice_notes',
  'user_chunks',
  'user_workspaces',
  'user_profiles',
  'admin_sessions',
  'sessions',
  'challenges',
  'rate_limits',
  'users',
];
// 记录各表删除前数量，输出只含统计而不包含用户资料。
const counts = {};
// 本地 SQLite 文件会被物理移除，先在内存保留全局发信配置的原密文。
let mailConfigurationCiphertext;
try {
  // 全部业务表在同一事务内清空，失败时不留下部分删除状态。
  await transaction(async () => {
    // 按依赖顺序先删除索引、资料和会话，再删除账号。
    for (const table of tables) {
      // 表名来自固定白名单，不能由命令参数或网站输入拼接。
      const [row] = await query(`SELECT COUNT(*) AS total FROM ${table}`);
      // 保存删除数量用于维护结果核对。
      counts[table] = Number(row.total);
      // 表名来自固定列表，用户输入不能参与 SQL 表名拼接。
      await query(`DELETE FROM ${table}`);
    }
    // 清空账号时解除旧管理员绑定，发件服务作为全局配置继续保留。
    await query('DELETE FROM site_settings WHERE id IN (?,?)', [
      'installation',
      'competition_cutover',
    ]);
    if (actual === 'local') {
      const [setting] = await query('SELECT body FROM site_settings WHERE id=?', ['mail']);
      mailConfigurationCiphertext = setting?.body;
    }
  });
} finally {
  // 数据库操作结束后释放连接，即使删除失败也执行。
  await closeStore();
}
// 只清理明确的数据目录；不跟随其中的符号链接到其他目录。
for (const entry of await readdir(dataDir, { withFileTypes: true })) {
  // 开发固定密钥保留，不能因清空业务资料而自动换钥。
  if (entry.name === '.encryption-key') continue;
  // 只删除明确数据目录内的条目，不跟随符号链接删除外部目标。
  await rm(path.join(dataDir, entry.name), { recursive: true, force: true });
}
// 仅恢复全局发信配置，不恢复旧账号、旧部署密钥或任何业务资料。
if (actual === 'local' && typeof mailConfigurationCiphertext === 'string') {
  try {
    await query('INSERT INTO site_settings (id,body) VALUES (?,?)', [
      'mail',
      mailConfigurationCiphertext,
    ]);
  } finally {
    await closeStore();
  }
}
// 输出目标库和删除统计，清空后不会创建默认账号。
console.log(
  JSON.stringify({
    database: actual,
    removed: counts,
    defaultAccountsCreated: 0,
  }),
);
