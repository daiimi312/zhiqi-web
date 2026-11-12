import { randomUUID, createHash } from 'node:crypto';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AuthError,
  currentUser,
  deliveryConfigured,
  unverifiedRegistration,
  handleAuth,
} from '@/lib/auth';
import { seal, unseal } from '@/lib/crypto';
import {
  withOwner,
  dataDir,
  listWorkspaces,
  getWorkspace,
  saveWorkspace,
  mutateWorkspace,
  insertChunks,
  getChunks,
  deleteWorkspace,
  getProfile,
  saveProfile,
} from '@/lib/store';
import {
  profileSchema,
  emptyProfile,
  checkEligibility,
  eligibilityFingerprint,
} from '@/lib/eligibility';
import { analyze, answer } from '@/lib/ai';
import { parseFile } from '@/lib/parse';
import { readWebPage } from '@/lib/web';
import { calendar, draftTasks, splitChunks, normalizeDate } from '@/lib/core';
import { newWorkspace } from '@/lib/workspace';
import { reconcileFields } from '@/lib/reconcile';
import type { NoticeDocument, Message } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const taskSchema = z.object({
  title: z.string().trim().min(1).max(600).optional(),
  date: z.string().max(40).optional(),
  status: z.enum(['todo', 'doing', 'done']).optional(),
  confirmed: z.boolean().optional(),
});
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * 处理应用业务接口。先检查请求来源和会话，再在用户上下文内执行资料操作。
 * 上传与重新整理在事务中同步正文和索引；文件读取、问答和日历均先验证事项归属。
 * 公开错误仅返回可理解的业务提示，配置、密钥和内部异常细节不进入响应。
 */
async function handler(request: Request, context: { params: Promise<{ parts: string[] }> }) {
  try {
    const { parts } = await context.params;
    const [resource, id, action, itemId] = parts;
    const method = request.method;
    if (method !== 'GET') {
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== request.headers.get('host'))
        return json({ error: '请求来源不匹配' }, 403);
    }
    if (resource === 'status' && method === 'GET') {
      const user = await currentUser(request);
      return json({
        auth: !user,
        user,
        delivery: deliveryConfigured(),
        unverifiedRegistration: unverifiedRegistration(),
      });
    }
    if (resource === 'auth' && method === 'POST') return await handleAuth(request, id);
    const user = await currentUser(request);
    if (!user) throw new AuthError();
    // 后续事项、文件、索引和问答均在该用户范围内读取。
    return await withOwner(user.id, async () => {
      if (resource === 'profile' && !id) {
        if (method === 'GET') return json((await getProfile()) || emptyProfile());
        if (method === 'PUT')
          return json(
            await saveProfile({
              ...profileSchema.parse(await request.json()),
              updatedAt: new Date().toISOString(),
            }),
          );
      }
      if (resource === 'workspaces' && !id) {
        if (method === 'GET') return json(await listWorkspaces());
        if (method === 'POST') {
          // 创建接口只接收事项名称，资料必须通过上传入口写入。
          const body = z
            .object({ title: z.string().trim().min(1).max(120).optional() })
            .strict()
            .parse(await request.json());
          const workspace = newWorkspace(body.title || '新的校园事项');
          await saveWorkspace(workspace);
          await insertChunks(workspace.id, workspace.documents.flatMap(splitChunks));
          return json(workspace, 201);
        }
      }
      if (resource !== 'workspaces' || !id) return json({ error: '接口不存在' }, 404);
      const workspace = await getWorkspace(id);
      if (action === 'eligibility') {
        const profile = (await getProfile()) || emptyProfile();
        if (method === 'GET')
          return json({
            result: workspace.eligibility || null,
            stale: Boolean(
              workspace.eligibility &&
              workspace.eligibility.fingerprint !== eligibilityFingerprint(workspace, profile),
            ),
          });
        if (method === 'POST') {
          z.object({})
            .strict()
            .parse(await request.json());
          const result = await checkEligibility(workspace, profile);
          return json(
            await mutateWorkspace(id, async (current) => {
              if (
                result.fingerprint !==
                eligibilityFingerprint(current, (await getProfile()) || emptyProfile())
              )
                throw new Error('个人条件或通知已更新，请重新核对');
              current.eligibility = result;
            }),
          );
        }
      }
      if (!action && method === 'GET') return json(workspace);
      if (!action && method === 'DELETE') {
        await deleteWorkspace(id);
        // 数据库删除成功后再清理当前事项的原文件，避免事务失败却先删掉文件。
        await Promise.all(
          workspace.documents
            .filter((doc) => doc.path)
            .map((doc) =>
              unlink(path.join(dataDir, 'uploads', path.basename(doc.path))).catch(() => undefined),
            ),
        );
        return json({ ok: true });
      }
      if (action === 'documents' && method === 'POST') {
        if (+request.headers.get('content-length')! > 22 * 1024 * 1024)
          return json({ error: '文件超过 20 MB，请压缩后重试' }, 413);
        const form = await request.formData();
        const file = form.get('file');
        const pasted = form.get('text');
        const url = form.get('url');
        if (workspace.documents.length >= 5) throw new Error('每个事项最多关联 5 份通知');
        let buffer: Buffer;
        let name: string;
        let mime: string;
        let web: Awaited<ReturnType<typeof readWebPage>> | undefined;
        if (typeof url === 'string' && url.trim()) {
          web = await readWebPage(url);
          buffer = Buffer.from(web.text);
          name = web.title || new URL(web.url).hostname;
          mime = 'text/plain';
        } else if (file instanceof File) {
          if (file.size > 20 * 1024 * 1024 || file.size === 0)
            throw new Error('请选择 20 MB 以内的有效文件');
          buffer = Buffer.from(await file.arrayBuffer());
          name = path.basename(file.name).slice(0, 180);
          if (buffer.subarray(0, 5).toString() === '%PDF-') mime = 'application/pdf';
          else if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png';
          else if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) mime = 'image/jpeg';
          else if (/\.(txt|md)$/i.test(name) && !buffer.includes(0)) mime = 'text/plain';
          else throw new Error('支持 PDF、PNG、JPEG 或 UTF-8 文本文件');
        } else {
          const text = z.string().trim().min(10).max(80000).parse(pasted);
          buffer = Buffer.from(text);
          mime = 'text/plain';
          name = String(form.get('name') || '粘贴的通知').slice(0, 160) + '.txt';
        }
        const hash = createHash('sha256').update(buffer).digest('hex');
        if (workspace.documents.some((doc) => doc.id === hash))
          throw new Error('这份文件已在当前事项中，可以直接查看');
        const filePath = path.join(dataDir, 'uploads', `${id}-${hash}`);
        await writeFile(filePath, seal(buffer), { flag: 'wx', mode: 0o600 }).catch((error) => {
          if (error.code !== 'EEXIST') throw error;
          throw new Error('这份文件正在处理或已经上传，请稍后刷新');
        });
        try {
          const parsed = await parseFile(buffer, mime);
          if (parsed.pages.join('').replace(/\s/g, '').length < 5)
            throw new Error('未识别到有效文字，请上传更清晰的文件');
          const document: NoticeDocument = {
            id: hash,
            name,
            mime,
            path: path.basename(filePath),
            ...parsed,
            createdAt: new Date().toISOString(),
            ...(web ? { mode: 'web', url: web.url, fetchedAt: web.fetchedAt } : {}),
          };
          const analysis = await analyze(document);
          const updated = await mutateWorkspace(id, async (current) => {
            if (current.documents.length >= 5) throw new Error('每个事项最多关联 5 份通知');
            current.documents.push(document);
            current.fields.push(...analysis.fields);
            current.extractionMode = analysis.mode;
            current.analysisWarning = 'warning' in analysis ? analysis.warning : undefined;
            const previous = await getChunks(id);
            await insertChunks(id, [
              ...previous.filter((chunk) => chunk.documentId !== document.id),
              ...analysis.chunks,
            ]);
          });
          return json(updated);
        } catch (error) {
          await unlink(filePath).catch(() => undefined);
          throw error;
        }
      }
      if (action === 'files' && method === 'GET') {
        const doc = workspace.documents.find((document) => document.id === itemId);
        if (!doc) return json({ error: '文件不存在' }, 404);
        if (!doc.path)
          return new Response(doc.pages.join('\n\n—— 下一页 ——\n\n'), {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        const bytes = unseal(
          await readFile(path.join(dataDir, 'uploads', path.basename(doc.path)), 'utf8'),
        );
        return new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': doc.mime,
            'Cache-Control': 'private, no-store',
            'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
          },
        });
      }
      if (action === 'reanalyze' && itemId && method === 'POST') {
        z.object({})
          .strict()
          .parse(await request.json());
        const document = workspace.documents.find((doc) => doc.id === itemId);
        if (!document) throw new Error('通知不存在');
        const analysis = await analyze(document);
        return json(
          await mutateWorkspace(id, async (current) => {
            const previous = current.fields.filter((field) => field.source.documentId === itemId);
            // 重试不能覆盖用户确认的字段，也不能重置已编辑的待办与完成状态。
            const replacement = reconcileFields(previous, analysis.fields);
            current.fields = [
              ...current.fields.filter((field) => field.source.documentId !== itemId),
              ...replacement,
            ];
            current.extractionMode = analysis.mode;
            current.analysisWarning = analysis.warning;
            const chunks = await getChunks(id);
            await insertChunks(id, [
              ...chunks.filter((chunk) => chunk.documentId !== itemId),
              ...analysis.chunks,
            ]);
          }),
        );
      }
      if (action === 'ask' && method === 'POST') {
        const { question } = z
          .object({ question: z.string().trim().min(2).max(1500) })
          .parse(await request.json());
        const chunks = await getChunks(id);
        const profile = (await getProfile()) || emptyProfile();
        const save = (result: Omit<Message, 'id' | 'role'>) =>
          mutateWorkspace(id, (current) => {
            current.messages.push(
              { id: randomUUID(), role: 'user', text: question },
              { id: randomUUID(), role: 'assistant', ...result },
            );
            current.messages = current.messages.slice(-60);
          });
        if (new URL(request.url).searchParams.get('stream') === '1') {
          // 取消生成会中断上游请求；只有引用校验通过的完整回答才写入数据库。
          const abort = new AbortController();
          request.signal.addEventListener('abort', () => abort.abort(), { once: true });
          const encoder = new TextEncoder();
          let closed = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (event: unknown) => {
                if (!closed && !abort.signal.aborted)
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              };
              void withOwner(user.id, async () => {
                try {
                  const result = await answer(question, chunks, workspace.documents, {
                    fields: workspace.fields,
                    tasks: workspace.tasks,
                    profile,
                    analysisWarning: workspace.analysisWarning,
                    signal: abort.signal,
                    onEvent: send,
                  });
                  abort.signal.throwIfAborted();
                  send({ type: 'result', workspace: await save(result) });
                } catch (error) {
                  if (!abort.signal.aborted)
                    send({
                      type: 'error',
                      message:
                        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
                          ? error.message
                          : '本次问答未完成，请稍后重试。',
                    });
                } finally {
                  if (!closed) {
                    closed = true;
                    controller.close();
                  }
                }
              });
            },
            cancel() {
              closed = true;
              abort.abort();
            },
          });
          return new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-store, no-transform',
              'X-Accel-Buffering': 'no',
            },
          });
        }
        return json(
          await save(
            await answer(question, chunks, workspace.documents, {
              fields: workspace.fields,
              tasks: workspace.tasks,
              profile,
              analysisWarning: workspace.analysisWarning,
            }),
          ),
        );
      }
      if (action === 'adopt-plan' && method === 'POST') {
        // 客户端只提交消息 ID，不能上传任意任务；采用前重新检查要求是否已更新。
        const { messageId } = z.object({ messageId: z.uuid() }).parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            const message = current.messages.find(
              (item) => item.id === messageId && item.role === 'assistant',
            );
            if (!message?.proposals?.length) throw new Error('行动草稿不存在，请重新生成');
            if (message.adopted) return;
            const fresh = new Map(
              draftTasks(current.fields, []).map((task) => [task.fieldId, task]),
            );
            for (const task of message.proposals) {
              if (current.tasks.some((existing) => existing.fieldId === task.fieldId)) continue;
              const latest = fresh.get(task.fieldId);
              if (!latest || latest.title !== task.title || latest.date !== task.date)
                throw new Error('通知要求已更新，请重新生成草稿后加入清单');
              current.tasks.push({ ...task, confirmed: false });
            }
            message.adopted = true;
          }),
        );
      }
      if (action === 'tasks' && method === 'POST')
        return json(
          await mutateWorkspace(id, (current) => {
            current.tasks.push(...draftTasks(current.fields, current.tasks));
          }),
        );
      if (action === 'tasks' && itemId && method === 'PATCH') {
        const patch = taskSchema.parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            const task = current.tasks.find((item) => item.id === itemId);
            if (!task) throw new Error('任务不存在');
            const preview = { ...task, ...patch };
            if (preview.date) calendar([{ ...preview, confirmed: true }], current.title);
            Object.assign(task, patch);
          }),
        );
      }
      if (action === 'confirm-tasks' && method === 'POST')
        return json(
          await mutateWorkspace(id, (current) => {
            current.tasks.forEach((task) => {
              task.confirmed = true;
            });
          }),
        );
      if (action === 'fields' && itemId && method === 'PATCH') {
        const patch = z
          .object({ value: z.string().trim().min(1).max(600), confirmed: z.boolean() })
          .parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            const field = current.fields.find((item) => item.id === itemId);
            if (!field) throw new Error('字段不存在');
            Object.assign(field, patch);
            if (field.type === 'date') field.date = normalizeDate(patch.value);
          }),
        );
      }
      if (action === 'calendar' && method === 'GET') {
        const selected = new URL(request.url).searchParams.getAll('task');
        const tasks = workspace.tasks.filter(
          (task) => selected.length === 0 || selected.includes(task.id),
        );
        if (!tasks.some((task) => task.confirmed && task.date))
          throw new Error('请先确认至少一个带日期的任务');
        return new Response(calendar(tasks, workspace.title), {
          headers: {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Content-Disposition': 'attachment; filename="zhiqi-calendar.ics"',
            'Cache-Control': 'no-store',
          },
        });
      }
      return json({ error: '接口不存在' }, 404);
    });
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError)
      return json({ error: '输入格式有误，请检查内容长度和必填项' }, 400);
    const message = error instanceof Error ? error.message : '操作失败，请重试';
    if (!/[\u4e00-\u9fff]/.test(message)) {
      console.error('API failure', error instanceof Error ? error.name : 'Unknown');
      return json({ error: '服务暂时不可用，请稍后重试' }, 503);
    }
    return json({ error: message }, message.includes('不存在') ? 404 : 400);
  }
}

export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
