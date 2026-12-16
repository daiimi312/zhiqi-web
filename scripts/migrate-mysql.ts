// Run only with the application stopped. Secrets come from the server environment.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  stat,
  lstat,
  chown,
  chmod,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import { dataDir, seal, unseal, contactHash } from '../lib/crypto.ts';
import { hashPassword, normalizeEmail } from '../lib/auth.ts';
import { query, transaction, closeStore } from '../lib/store.ts';
import { splitChunks } from '../lib/core.ts';
import type { Workspace, Chunk } from '../lib/types.ts';

// 迁移备份目录由服务器环境指定，不从网页请求接收。
const backup = process.env.MIGRATION_BACKUP_DIR;
// 迁移必须同时具备 MySQL、固定加密密钥和独立备份目录。
if (!backup || !process.env.DATA_ENCRYPTION_KEY || !process.env.DATABASE_URL)
  throw new Error('迁移需要 MySQL、加密密钥和独立备份目录');
// 旧版数据库位置固定在当前应用数据目录内。
const database = path.join(dataDir, 'zhiqi.sqlite');
// 原始上传目录与数据库一起迁移，保持文件引用有效。
const uploads = path.join(dataDir, 'uploads');
// 记录每个旧文件的所有者，原子替换和回滚时恢复原权限归属。
type FileInfo = { name: string; uid: number; gid: number };
// 加密清单记录数据库权限、上传文件和事项 ID，供恢复与数量检查使用。
type Manifest = {
  databaseUid: number;
  databaseGid: number;
  files: FileInfo[];
  workspaceIds: string[];
};

// 先写独立临时文件，再原子替换目标，避免写一半时损坏原文件。
async function atomic(file: string, data: Buffer | string, uid: number, gid: number) {
  // 每次替换使用不同临时名，不能覆盖其他进行中的文件。
  const temporary = file + '.migration-' + randomUUID();
  try {
    // 独占创建临时文件，只允许所有者读写。
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
    // 替换前恢复原文件所属用户和组。
    await chown(temporary, uid, gid);
    // 完整写入后再原子切换，读取者不会看到半写入文件。
    await rename(temporary, file);
  } finally {
    // 成功或失败都移除本次临时文件。
    await rm(temporary, { force: true });
  }
}
// 恢复只读取加密备份清单声明的文件，不扫描任意外部路径。
async function restore(manifest: Manifest) {
  // 按清单逐一处理原上传文件，保留对应权限信息。
  for (const file of manifest.files) {
    await atomic(
      path.join(uploads, file.name),
      unseal(await readFile(path.join(backup!, 'uploads', file.name), 'utf8')),
      file.uid,
      file.gid,
    );
  }
  // 恢复旧库前移除旧日志和共享内存侧文件，避免状态不一致。
  for (const suffix of ['-wal', '-shm']) await rm(database + suffix, { force: true });
  await atomic(
    database,
    unseal(await readFile(path.join(backup!, 'database.sealed'), 'utf8')),
    manifest.databaseUid,
    manifest.databaseGid,
  );
  // 恢复后删除迁移完成标记，不能把已回滚状态视为成功迁移。
  await rm(path.join(backup!, 'complete'), { force: true });
}

try {
  // 显式恢复模式只还原已有备份，不新建迁移账号。
  if (process.argv.includes('--restore')) {
    // 先解密备份清单，确保恢复信息通过完整性验证。
    const manifest = JSON.parse(
      unseal(await readFile(path.join(backup, 'manifest.sealed'), 'utf8')).toString(),
    ) as Manifest;
    // 按清单恢复旧数据库和上传原文件。
    await restore(manifest);
    console.log('Legacy database and uploads restored from encrypted backup');
  } else {
    // 仅此手动迁移脚本允许指定承接旧资料的账号，网站启动不会调用它。
    const username = process.env.LEGACY_OWNER_USERNAME || 'exampleuser';
    // 迁移邮箱按正常账号规则标准化。
    const contact = normalizeEmail(process.env.LEGACY_OWNER_CONTACT || 'exampleuser@example.com');
    // 密码从维护环境读取，不写进源码或输出日志。
    const password = process.env.LEGACY_OWNER_PASSWORD || process.env.ACCESS_CODE;
    // 没有明确提供迁移密码时停止，不能生成默认凭据。
    if (!password) throw new Error('请通过环境提供原工作空间访问码或迁移账号密码');
    // 读取旧版单工作空间数据库，操作前要求应用已经停止。
    const legacy = new DatabaseSync(database);
    // 把旧 WAL 写回主库，确保备份文件包含完整提交。
    legacy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    // 从旧表读取完整事项正文，之后统一加密写入新表。
    const workspaces = (
      legacy.prepare('SELECT body FROM workspaces').all() as { body: string }[]
    ).map((row) => JSON.parse(row.body) as Workspace);
    // 按片段 ID 保存旧索引，文本不变时可以复用已有向量。
    const chunks = new Map<string, Chunk>();
    for (const row of legacy.prepare('SELECT body FROM chunks').all() as {
      body: string;
    }[]) {
      // 把旧索引 JSON 还原为片段对象。
      const chunk = JSON.parse(row.body) as Chunk;
      // 同一 ID 只保留一条旧片段记录。
      chunks.set(chunk.id, chunk);
    }
    // 读取完成先关闭旧库，后续文件替换不占用句柄。
    legacy.close();
    // 备份目录限制为当前维护用户访问。
    await mkdir(path.join(backup, 'uploads'), { recursive: true, mode: 0o700 });
    // 即使外层目录已经存在，也收紧其访问权限。
    await chmod(backup, 0o700);
    // 记录旧数据库原始用户和组供回滚恢复。
    const dbInfo = await stat(database);
    // 备份清单先保存原库权限和旧事项 ID，随后补入上传文件信息。
    const manifest: Manifest = {
      databaseUid: dbInfo.uid,
      databaseGid: dbInfo.gid,
      files: [],
      workspaceIds: workspaces.map((workspace) => workspace.id),
    };
    await writeFile(path.join(backup, 'database.sealed'), seal(await readFile(database)), {
      flag: 'wx',
      mode: 0o600,
    });
    // 逐个备份旧上传文件，备份内容也必须加密。
    for (const name of await readdir(uploads)) {
      // 拒绝带目录跳转的文件名。
      if (path.basename(name) !== name) throw new Error('上传文件名不合法');
      // 文件路径只能在当前应用上传目录中构造。
      const file = path.join(uploads, name);
      // 检查目录项本身，不跟随符号链接。
      const info = await lstat(file);
      // 迁移只允许普通文件，链接和其他特殊条目直接拒绝。
      if (!info.isFile()) throw new Error('迁移上传目录包含非常规文件');
      // 把原文件权限归属加入加密清单。
      manifest.files.push({ name, uid: info.uid, gid: info.gid });
      await writeFile(path.join(backup, 'uploads', name), seal(await readFile(file)), {
        flag: 'wx',
        mode: 0o600,
      });
    }
    await writeFile(path.join(backup, 'manifest.sealed'), seal(JSON.stringify(manifest)), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      // 迁移新账号同样使用正常长度校验和随机盐哈希。
      const hashed = await hashPassword(password);
      // 新账号、事项和索引在同一事务中写入，任一失败整体撤销。
      await transaction(async () => {
        if (
          (
            await query('SELECT id FROM users WHERE username=? OR contact_hash=?', [
              username,
              contactHash(contact),
            ])
          ).length
        )
          throw new Error('迁移账号已存在，请检查是否已执行迁移');
        // 为承接旧资料的账号创建独立内部 ID。
        const owner = randomUUID();
        await query(
          'INSERT INTO users (id,username,contact_hash,contact,contact_verified,password) VALUES (?,?,?,?,0,?)',
          [owner, username, contactHash(contact), seal(contact), hashed],
        );
        // 每个旧事项绑定同一个明确指定的迁移账号。
        for (const workspace of workspaces) {
          await query('INSERT INTO user_workspaces (id,owner_id,body) VALUES (?,?,?)', [
            workspace.id,
            owner,
            seal(JSON.stringify(workspace)),
          ]);
          // 按现有原文重新分片，避免保留已经不匹配的旧索引。
          const index = workspace.documents.flatMap(splitChunks).map((chunk) => {
            // 根据稳定片段 ID 查找旧向量记录。
            const old = chunks.get(chunk.id);
            // 只有正文完全相同时复用旧索引，否则保留新片段。
            return old?.text === chunk.text ? old : chunk;
          });
          await query('INSERT INTO user_chunks (workspace_id,body) VALUES (?,?)', [
            workspace.id,
            seal(JSON.stringify(index)),
          ]);
        }
        // 按清单逐一处理原上传文件，保留对应权限信息。
        for (const file of manifest.files) {
          // 从已加密备份读回原字节，后续用当前密钥加密正式上传文件。
          const original = unseal(await readFile(path.join(backup, 'uploads', file.name), 'utf8'));
          // 加密后原子替换旧明文文件，并恢复原用户归属。
          await atomic(path.join(uploads, file.name), seal(original), file.uid, file.gid);
          // 写入后解密复核字节，不能只凭文件存在认定迁移成功。
          if (!unseal(await readFile(path.join(uploads, file.name), 'utf8')).equals(original))
            throw new Error('上传文件加密核对失败');
        }
      });
      // 事务完成后再核对旧事项是否全部进入新表。
      const count = await query('SELECT id FROM user_workspaces');
      // 任何旧事项 ID 缺失都按迁移失败处理。
      if (!manifest.workspaceIds.every((id) => count.some((row) => row.id === id)))
        throw new Error('迁移事项数量核对失败');
      // 只有数据和文件检查都通过后才写迁移完成标记。
      await writeFile(path.join(backup, 'complete'), 'Migration verified\n', {
        mode: 0o600,
      });
      // 验证成功后移除旧版明文数据库及其侧文件，加密备份仍保留供维护恢复。
      for (const suffix of ['', '-wal', '-shm']) await rm(database + suffix, { force: true });
      console.log(
        `MySQL migration verified: ${workspaces.length} workspaces, ${manifest.files.length} encrypted uploads; owner=${username}`,
      );
    } catch (error) {
      // 按清单恢复旧数据库和上传原文件。
      await restore(manifest);
      // 回滚完成后仍以失败退出，不能把恢复成功当作迁移成功。
      throw error;
    }
  }
} finally {
  // 任何结束路径都释放数据库连接。
  await closeStore();
}
