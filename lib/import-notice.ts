import { createHash, randomUUID } from 'node:crypto';
import { writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { dataDir, mutateWorkspace, getChunks, insertChunks } from './store.ts';
import { seal } from './crypto.ts';
import { readWebPage, readBrowserWebPage } from './web.ts';
import { parseFile } from './parse.ts';
import { analyze } from './ai.ts';
import type { Workspace, NoticeDocument } from './types.ts';

/** 网站和小程序共用导入流程；调用前必须绑定已验证账号并检查事项归属。 */
export async function importNotice(
  workspace: Workspace,
  form: FormData,
  idempotent = false,
  assertOwnerAccess?: () => Promise<void>,
) {
  const id = workspace.id;
  // 读取上传文件字段，仍需确认实际是 File 对象。
  const file = form.get('file');
  // 读取用户直接粘贴的通知正文。
  const pasted = form.get('text');
  // 读取公开网页链接，抓取安全检查由网页模块执行。
  const url = form.get('url');
  const browserSnapshot = form.get('browserSnapshot');
  if (
    browserSnapshot !== null &&
    (typeof browserSnapshot !== 'string' || typeof url !== 'string' || !url.trim())
  )
    throw new Error('网页快照需要有效的来源链接');
  // 在开始解析前检查当前事项文档数量上限。

  // 统一保存通知原始字节，后续用于去重和加密。
  let buffer: Buffer;
  // 统一保存清理后的文档展示名。
  let name: string;
  // 保存服务器确认的实际类型，不直接相信浏览器声明。
  let mime: string;
  // 网页导入额外保留最终链接和抓取时间。
  let web: Awaited<ReturnType<typeof readWebPage>> | undefined;
  // 优先处理已填写的网页链接，其内容会作为纯文本快照存储。
  if (typeof url === 'string' && url.trim()) {
    // 只抓取通过公网地址检查的网页，不访问内网。
    web =
      typeof browserSnapshot === 'string'
        ? readBrowserWebPage(url, browserSnapshot)
        : await readWebPage(url);
    // 将已清理的网页正文转换成 UTF-8 字节。
    buffer = Buffer.from(web.text);
    // 网页有标题则用标题，否则显示域名。
    name = web.title || new URL(web.url).hostname;
    // 网页或粘贴来源都按纯文本进入解析。
    mime = 'text/plain';
    // 上传来源必须是真正的文件对象，不能把普通表单字符串当文件。
  } else if (file instanceof File) {
    // 上传文件不能是空文件，也不能超过二十兆。
    if (file.size > 20 * 1024 * 1024 || file.size === 0)
      throw new Error('请选择 20 MB 以内的有效文件');
    // 读取上传字节，之后根据文件签名判断真实格式。
    buffer = Buffer.from(await file.arrayBuffer());
    // 去掉用户文件名中的目录部分，并限制显示名长度。
    name = path.basename(file.name).slice(0, 180);
    if (buffer.subarray(0, 5).toString() === '%PDF-') mime = 'application/pdf';
    else if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png';
    else if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) mime = 'image/jpeg';
    else if (/\.(txt|md)$/i.test(name) && !buffer.includes(0)) mime = 'text/plain';
    else throw new Error('支持 PDF、PNG、JPEG 或 UTF-8 文本文件');
  } else {
    // 粘贴正文要求十至八万个字符，去掉首尾空白后再保存。
    const text = z.string().trim().min(10).max(80000).parse(pasted);
    // 把粘贴正文编码为 UTF-8，与其他来源使用同样的加密存储。
    buffer = Buffer.from(text);
    // 网页或粘贴来源都按纯文本进入解析。
    mime = 'text/plain';
    // 正文名称限制长度；用户已填写文本扩展名时不再重复追加。
    name = (String(form.get('name') || '').trim() || '粘贴的通知').slice(0, 160);
    if (!/\.(txt|md)$/i.test(name)) name += '.txt';
  }
  // 按文件实际内容计算摘要，当前事项内相同内容只导入一次。
  const hash = createHash('sha256').update(buffer).digest('hex');
  // 同一事项已经有相同内容时提示直接查看。
  if (workspace.documents.some((doc) => doc.id === hash)) {
    if (idempotent) return workspace;
    throw new Error('这份文件已在当前事项中，可以直接查看');
  }
  if (workspace.documents.filter((doc) => doc.sourceKind !== 'meeting-note').length >= 5)
    throw new Error('每个事项最多关联 5 份通知');
  // 文件名同时包含事项 ID 和内容摘要，不同用户同内容不会共用路径。
  const filePath = path.join(dataDir, 'uploads', `${id}-${hash}-${randomUUID()}`);
  // 原文件先加密再独占写入，仅当前系统用户可读写。
  await writeFile(filePath, seal(buffer), { flag: 'wx', mode: 0o600 }).catch((error) => {
    // 只有重复文件单独提示，其他磁盘错误继续上抛。
    if (error.code !== 'EEXIST') throw error;
    throw new Error('这份文件正在处理或已经上传，请稍后刷新');
  });
  try {
    // 按已验证格式识别全部页，临时识别文件会由解析模块清理。
    const parsed = await parseFile(buffer, mime);
    // 识别结果至少包含少量有效文字，避免保存空白通知。
    if (parsed.pages.join('').replace(/\s/g, '').length < 5)
      throw new Error('未识别到有效文字，请上传更清晰的文件');
    // 保存原文件信息、文字页和来源快照，不把服务器绝对路径发给页面。
    const document: NoticeDocument = {
      id: hash,
      name,
      mime,
      path: path.basename(filePath),
      ...parsed,
      createdAt: new Date().toISOString(),
      ...(web
        ? {
            mode: 'web',
            url: web.url,
            fetchedAt: web.fetchedAt,
            retrieval: web.retrieval,
          }
        : {}),
    };
    // 整理要求并生成检索片段，外部服务异常时保留基础提取和警告。
    const analysis = await analyze(document);
    document.analysisWarning = analysis.warning;
    // 通过事务把通知、要求和索引一起写入当前用户事项。
    const updated = await mutateWorkspace(id, async (current) => {
      await assertOwnerAccess?.();
      // 加锁后再次检查数量，防止并发导入绕过五份限制。
      if (current.documents.filter((doc) => doc.sourceKind !== 'meeting-note').length >= 5)
        throw new Error('每个事项最多关联 5 份通知');
      // 并发上传同一内容时只允许一份落库，其余副本由异常清理。
      if (current.documents.some((doc) => doc.id === hash))
        throw new Error('这份文件已在当前事项中，可以直接查看');
      // 原文识别与整理成功后才加入事项文档列表。
      current.documents.push(document);
      // 追加本次通知提取的要求，保留其他通知已有字段。
      current.fields.push(...analysis.fields);
      // 保存此次实际处理方式，不伪装服务成功。
      current.extractionMode = analysis.mode;
      // 保留整理不完整提示，后续资格核对不能据此声称整体符合。
      current.analysisWarning =
        current.documents
          .map((doc) => doc.analysisWarning)
          .filter(Boolean)
          .join('') || undefined;
      // 读取当前事项旧索引，其他用户或事项片段不会参与。
      const previous = await getChunks(id);
      // 只替换当前文档索引，保留同事项其他通知的片段。
      await insertChunks(id, [
        ...previous.filter((chunk) => chunk.documentId !== document.id),
        ...analysis.chunks,
      ]);
    });
    // 事务提交后返回完整更新事项供页面刷新。
    return updated;
  } catch (error) {
    // 解析或数据库保存失败时移除本次加密原文件，避免遗留孤立资料。
    await unlink(filePath).catch(() => undefined);
    throw error;
  }
}
