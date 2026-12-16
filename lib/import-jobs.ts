import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  query,
  transaction,
  withOwner,
  getWorkspace,
  dataDir,
  linkUnassignedWorkspaces,
  canUseWorkspaceOwnerOperations,
  teamWorkspaceScope,
} from './store.ts';
import { digest, seal, unseal } from './crypto.ts';
import { importNotice } from './import-notice.ts';
import { savedModel } from './model-config-store.ts';
import { withModel } from './model-runtime.ts';
import { AuthError } from './auth.ts';
import { knownBusinessError } from './api-errors.ts';
import { WebReadError } from './web.ts';

// 原始输入单独加密暂存，数据库只存任务归属、状态和安全的错误提示。
const directory = path.join(dataDir, 'imports');
const running = new Map<string, Promise<void>>();
const lease = 15 * 60 * 1000;
type Input = { name: string; file?: string; text?: string; url?: string };
type Job = {
  id: string;
  state: string;
  error: string;
  updated_at: number;
  workspace_id: string;
};
const view = (row: Job) => ({
  id: row.id,
  workspaceId: row.workspace_id,
  state: row.state,
  error: row.error || '',
  updatedAt: Number(row.updated_at),
});
async function find(owner: string, workspace: string, id: string) {
  // 每次读取同时限制账号、事项和任务；知道任务编号不能获取他人的状态。
  const [row] = await query(
    'SELECT * FROM import_jobs WHERE id=? AND owner_id=? AND workspace_id=?',
    [id, owner, workspace],
  );
  if (!row) throw new AuthError('整理任务不存在', 404);
  return row as unknown as Job;
}

async function assertWorkspaceImportRole(owner: string, workspace: string) {
  if (!canUseWorkspaceOwnerOperations(await teamWorkspaceScope(workspace, owner), owner))
    throw new AuthError('事项不存在或已删除', 404);
}

async function authorizeWorkspaceImport(owner: string, workspace: string) {
  await linkUnassignedWorkspaces(owner);
  await assertWorkspaceImportRole(owner, workspace);
  await withOwner(owner, () => getWorkspace(workspace));
}

/** 接收完成后立即返回编号，解析在服务端继续，客户端可以安全地离开页面。 */
export async function createImport(owner: string, workspace: string, form: FormData) {
  await authorizeWorkspaceImport(owner, workspace);
  const file = form.get('file');
  const input: Input = { name: String(form.get('name') || '').slice(0, 180) };
  if (typeof form.get('url') === 'string' && String(form.get('url')).trim()) {
    input.url = String(form.get('url')).trim();
    if (input.url.length > 4096) throw new AuthError('网页链接过长', 400);
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new AuthError('请输入有效网页链接', 400);
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new AuthError('请输入有效网页链接', 400);
  } else if (file instanceof File) {
    if (!file.size || file.size > 20 * 1024 * 1024)
      throw new AuthError('请选择 20 MB 以内的有效文件', 400);
    input.file = Buffer.from(await file.arrayBuffer()).toString('base64');
    input.name = path.basename(String(form.get('name') || file.name)).slice(0, 180);
  } else {
    input.text = String(form.get('text') || '').trim();
    if (input.text.length < 10 || input.text.length > 80000)
      throw new AuthError('正文需要 10 至 80000 个字', 400);
  }
  // 同账号同事项同输入使用稳定编号，上传响应丢失后重传不会重复建立任务。
  const payload = JSON.stringify(input);
  const id = digest(`${owner}:${workspace}:${payload}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await transaction(async () => {
    await query(`SELECT id FROM users WHERE id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`, [
      owner,
    ]);
    // 以事项行锁串行化去重；任务数量限制也不能被并发请求绕过。
    await assertWorkspaceImportRole(owner, workspace);
    await withOwner(owner, () => getWorkspace(workspace, true));
    if ((await query('SELECT id FROM import_jobs WHERE id=?', [id])).length) return;
    const pending = await query(
      "SELECT id FROM import_jobs WHERE owner_id=? AND state IN ('queued','running','error')",
      [owner],
    );
    if (pending.length >= 12) throw new AuthError('待处理通知较多，请先重试或删除失败任务', 429);
    await writeFile(path.join(directory, id), seal(Buffer.from(payload)), {
      mode: 0o600,
    });
    await query(
      'INSERT INTO import_jobs (id,owner_id,workspace_id,state,error,updated_at) VALUES (?,?,?,?,?,?)',
      [id, owner, workspace, 'queued', '', Date.now()],
    );
  });
  startImport(owner, workspace, id);
  return view(await find(owner, workspace, id));
}

/** 当前进程内去重、数据库事务认领；进度查询也能唤醒尚未开始的任务。 */
function startImport(owner: string, workspace: string, id: string) {
  // 全局只并行两项重任务，防止多个 PDF/OCR 同时耗尽服务器资源。
  if (running.has(id) || running.size >= 2) return;
  const work = async () => {
    let claimed = false;
    try {
      await transaction(async () => {
        const rows = await query(
          `SELECT * FROM import_jobs WHERE id=? AND owner_id=?${process.env.DATABASE_URL ? ' FOR UPDATE' : ''}`,
          [id, owner],
        );
        if (rows[0]?.state !== 'queued') return;
        await query('UPDATE import_jobs SET state=?,updated_at=? WHERE id=? AND owner_id=?', [
          'running',
          Date.now(),
          id,
          owner,
        ]);
        claimed = true;
      });
      if (!claimed) return;
      const assertOwnerAccess = () => assertWorkspaceImportRole(owner, workspace);
      await assertOwnerAccess();
      const input: Input = JSON.parse(
        unseal(await readFile(path.join(directory, id), 'utf8')).toString(),
      );
      const form = new FormData();
      form.set('name', input.name);
      if (input.file) form.set('file', new File([Buffer.from(input.file, 'base64')], input.name));
      else if (input.url) form.set('url', input.url);
      else form.set('text', input.text || '');
      await withOwner(owner, async () =>
        withModel(await savedModel(), async () =>
          importNotice(await getWorkspace(workspace), form, true, assertOwnerAccess),
        ),
      );
      await query('UPDATE import_jobs SET state=?,error=?,updated_at=? WHERE id=? AND owner_id=?', [
        'done',
        '',
        Date.now(),
        id,
        owner,
      ]);
      // 完成后删除暂存副本；正式原文已由共用导入流程加密保存。
      await unlink(path.join(directory, id)).catch(() => undefined);
    } catch (error) {
      // 不公开上游响应、密钥、数据库或磁盘细节；失败任务保留加密输入供重试。
      const message =
        error instanceof WebReadError || error instanceof AuthError
          ? error.message
          : (knownBusinessError(error)?.message ?? '本次整理未完成，请检查来源后重试。');
      if (claimed)
        await query(
          'UPDATE import_jobs SET state=?,error=?,updated_at=? WHERE id=? AND owner_id=?',
          ['error', message, Date.now(), id, owner],
        ).catch(() => undefined);
    }
  };
  const promise = work().finally(async () => {
    running.delete(id);
    // 当前任务结束后继续认领已排队任务，不要求用户一直停留在进度页。
    const queued = await query(
      "SELECT id,owner_id,workspace_id FROM import_jobs WHERE state='queued' ORDER BY updated_at ASC LIMIT 2",
    ).catch(() => []);
    for (const row of queued)
      startImport(String(row.owner_id), String(row.workspace_id), String(row.id));
  });
  running.set(id, promise);
}
export async function readImports(owner: string, workspace: string, id?: string, retry = false) {
  await authorizeWorkspaceImport(owner, workspace);
  const rows = id
    ? [await find(owner, workspace, id)]
    : ((await query(
        'SELECT * FROM import_jobs WHERE owner_id=? AND workspace_id=? ORDER BY updated_at DESC LIMIT 20',
        [owner, workspace],
      )) as unknown as Job[]);
  for (const row of rows) {
    // 进程被重启后不把中断任务显示为永远运行；用户可以明确重试。
    if (
      row.state === 'running' &&
      Date.now() - Number(row.updated_at) > lease &&
      !running.has(row.id)
    ) {
      row.state = 'error';
      row.error = '整理已中断，请重试。';
      await query(
        "UPDATE import_jobs SET state=?,error=? WHERE id=? AND owner_id=? AND state='running'",
        [row.state, row.error, row.id, owner],
      );
    }
    if (retry && row.state === 'error') {
      row.state = 'queued';
      row.error = '';
      // 并发重试只能将失败状态排队，不能覆盖另一个请求刚完成的结果。
      await query(
        "UPDATE import_jobs SET state=?,error=?,updated_at=? WHERE id=? AND owner_id=? AND state='error'",
        ['queued', '', Date.now(), row.id, owner],
      );
    }
    if (row.state === 'queued') startImport(owner, workspace, row.id);
  }
  return id ? view(rows[0]) : rows.map(view);
}

// 测试等待真实后台完成，生产请求不需要阻塞到整理结束。
export async function waitForImports() {
  while (running.size) await Promise.all([...running.values()]);
}

/** 只允许移除自己的失败任务；进行中的任务不能被页面删除而留下仍执行的工作。 */
export async function removeImport(owner: string, workspace: string, id: string) {
  await authorizeWorkspaceImport(owner, workspace);
  const job = await find(owner, workspace, id);
  if (job.state === 'queued' || job.state === 'running')
    throw new AuthError('请等待当前整理结束', 409);
  await query('DELETE FROM import_jobs WHERE id=? AND owner_id=? AND workspace_id=?', [
    id,
    owner,
    workspace,
  ]);
  await unlink(path.join(directory, id)).catch(() => undefined);
  return { ok: true };
}
