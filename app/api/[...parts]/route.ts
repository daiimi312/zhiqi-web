import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { writeFile, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { authorized, requireAccess, sessionCookie } from '@/lib/auth';
import { db, dataDir, listWorkspaces, getWorkspace, saveWorkspace, mutateWorkspace, insertChunks, getChunks, deleteWorkspace } from '@/lib/store';
import { aiConfigured, analyze, answer } from '@/lib/ai';
import { parseFile } from '@/lib/parse';
import { readWebPage } from '@/lib/web';
import { calendar, draftTasks, splitChunks, normalizeDate } from '@/lib/core';
import { newWorkspace, demoWorkspace } from '@/lib/demo';
import type { NoticeDocument } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const attempts = new Map<string, { count: number; at: number }>();
const taskSchema = z.object({ title: z.string().trim().min(1).max(600).optional(), date: z.string().max(40).optional(),
  status: z.enum(['todo', 'doing', 'done']).optional(), confirmed: z.boolean().optional() });
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

async function handler(request: Request, context: { params: Promise<{ parts: string[] }> }) {
  try {
    const { parts } = await context.params;
    const [resource, id, action, itemId] = parts;
    const method = request.method;
    if (method !== 'GET') {
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== request.headers.get('host')) return json({ error: '请求来源不匹配' }, 403);
    }
    if (resource === 'status' && method === 'GET') {
      let ocr = false;
      try { execFileSync('tesseract', ['--version'], { stdio: 'ignore', timeout: 2000 }); ocr = true; } catch { /* OCR is optional on development machines. */ }
      return json({ ai: aiConfigured(), vision: Boolean(process.env.AI_VISION_MODEL),
        embeddings: Boolean(process.env.EMBEDDING_API_KEY && process.env.EMBEDDING_MODEL && process.env.EMBEDDING_BASE_URL),
        auth: Boolean(process.env.ACCESS_CODE) && !authorized(request), model: process.env.AI_MODEL || 'deepseek-flash', ocr });
    }
    if (resource === 'session' && method === 'POST') {
      const ip = request.headers.get('x-real-ip') || 'local';
      let attempt = attempts.get(ip);
      if (!attempt || Date.now() - attempt.at > 5 * 60 * 1000) { attempt = { count: 0, at: Date.now() }; attempts.set(ip, attempt); }
      if (attempt.count >= 8) return json({ error: '尝试次数较多，请五分钟后重试' }, 429);
      const { code } = z.object({ code: z.string().max(200) }).parse(await request.json());
      const expected = process.env.ACCESS_CODE || '';
      const left = createHash('sha256').update(code).digest();
      const right = createHash('sha256').update(expected).digest();
      if (expected && !timingSafeEqual(left, right)) { attempt.count++; return json({ error: '访问码不正确' }, 401); }
      attempts.delete(ip);
      const secure = request.headers.get('x-forwarded-proto') === 'https' ? '; Secure' : '';
      return new Response('{}', { headers: { 'Content-Type': 'application/json', 'Set-Cookie': `zhiqi_session=${sessionCookie()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure}` } });
    }
    requireAccess(request);
    if (resource === 'workspaces' && !id) {
      if (method === 'GET') return json(listWorkspaces());
      if (method === 'POST') {
        const body = z.object({ title: z.string().trim().min(1).max(120).optional(), demo: z.boolean().optional() }).parse(await request.json());
        const workspace = body.demo ? demoWorkspace() : newWorkspace(body.title || '新的校园事项');
        saveWorkspace(workspace);
        insertChunks(workspace.id, workspace.documents.flatMap(splitChunks));
        return json(workspace, 201);
      }
    }
    if (resource !== 'workspaces' || !id) return json({ error: '接口不存在' }, 404);
    const workspace = getWorkspace(id);
    if (!action && method === 'GET') return json(workspace);
    if (!action && method === 'DELETE') {
      deleteWorkspace(id);
      // Remove each owned file after the database transaction has completed.
      await Promise.all(workspace.documents.filter(doc => doc.path).map(doc => unlink(path.join(dataDir, 'uploads', path.basename(doc.path))).catch(() => undefined)));
      return json({ ok: true });
    }
    if (action === 'documents' && method === 'POST') {
      if (+request.headers.get('content-length')! > 22 * 1024 * 1024) return json({ error: '文件超过 20 MB，请压缩后重试' }, 413);
      const form = await request.formData();
      const file = form.get('file');
      const pasted = form.get('text');
      const url = form.get('url');
      if (workspace.documents.length >= 5) throw new Error('每个事项最多关联 5 份通知');
      let buffer: Buffer; let name: string; let mime: string;
      let web: Awaited<ReturnType<typeof readWebPage>> | undefined;
      if (typeof url === 'string' && url.trim()) {
        web = await readWebPage(url);
        buffer = Buffer.from(web.text); name = web.title || new URL(web.url).hostname; mime = 'text/plain';
      } else if (file instanceof File) {
        if (file.size > 20 * 1024 * 1024 || file.size === 0) throw new Error('请选择 20 MB 以内的有效文件');
        buffer = Buffer.from(await file.arrayBuffer());
        name = path.basename(file.name).slice(0, 180);
        if (buffer.subarray(0, 5).toString() === '%PDF-') mime = 'application/pdf';
        else if (buffer.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'image/png';
        else if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) mime = 'image/jpeg';
        else if (/\.(txt|md)$/i.test(name) && !buffer.includes(0)) mime = 'text/plain';
        else throw new Error('支持 PDF、PNG、JPEG 或 UTF-8 文本文件');
      } else {
        const text = z.string().trim().min(10).max(80000).parse(pasted);
        buffer = Buffer.from(text); mime = 'text/plain'; name = String(form.get('name') || '粘贴的通知').slice(0, 160) + '.txt';
      }
      const hash = createHash('sha256').update(buffer).digest('hex');
      if (workspace.documents.some(doc => doc.id === hash)) throw new Error('这份文件已在当前事项中，可以直接查看');
      const filePath = path.join(dataDir, 'uploads', `${id}-${hash}`);
      await writeFile(filePath, buffer, { flag: 'wx', mode: 0o600 }).catch(error => {
        if (error.code !== 'EEXIST') throw error;
        throw new Error('这份文件正在处理或已经上传，请稍后刷新');
      });
      try {
        const parsed = await parseFile(filePath, mime);
        if (parsed.pages.join('').replace(/\s/g, '').length < 5) throw new Error('未识别到有效文字，请上传更清晰的文件');
        const document: NoticeDocument = { id: hash, name, mime, path: path.basename(filePath), ...parsed, createdAt: new Date().toISOString(),
          ...(web ? { mode: 'web', url: web.url, fetchedAt: web.fetchedAt } : {}) };
        const analysis = await analyze(document);
        const updated = mutateWorkspace(id, current => {
          if (current.documents.length >= 5) throw new Error('每个事项最多关联 5 份通知');
          current.documents.push(document); current.fields.push(...analysis.fields); current.extractionMode = analysis.mode;
          // Index within the same transaction as document registration.
          for (const chunk of analysis.chunks) {
            db.prepare('INSERT INTO chunks (workspace_id,body) VALUES (?,?)').run(id, JSON.stringify(chunk));
          }
        });
        return json(updated);
      } catch (error) { await unlink(filePath).catch(() => undefined); throw error; }
    }
    if (action === 'files' && method === 'GET') {
      const doc = workspace.documents.find(document => document.id === itemId);
      if (!doc) return json({ error: '文件不存在' }, 404);
      if (!doc.path) return new Response(doc.pages.join('\n\n—— 下一页 ——\n\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      const bytes = await readFile(path.join(dataDir, 'uploads', path.basename(doc.path)));
      return new Response(bytes, { headers: { 'Content-Type': doc.mime, 'Cache-Control': 'private, no-store',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}` } });
    }
    if (action === 'ask' && method === 'POST') {
      const { question } = z.object({ question: z.string().trim().min(2).max(1500) }).parse(await request.json());
      const result = await answer(question, getChunks(id), workspace.documents);
      return json(mutateWorkspace(id, current => {
        current.messages.push({ id: randomUUID(), role: 'user', text: question }, { id: randomUUID(), role: 'assistant', ...result });
        current.messages = current.messages.slice(-60);
      }));
    }
    if (action === 'tasks' && method === 'POST') return json(mutateWorkspace(id, current => { current.tasks.push(...draftTasks(current.fields, current.tasks)); }));
    if (action === 'tasks' && itemId && method === 'PATCH') {
      const patch = taskSchema.parse(await request.json());
      return json(mutateWorkspace(id, current => {
        const task = current.tasks.find(item => item.id === itemId);
        if (!task) throw new Error('任务不存在');
        const preview = { ...task, ...patch };
        if (preview.date) calendar([{ ...preview, confirmed: true }], current.title);
        Object.assign(task, patch);
      }));
    }
    if (action === 'confirm-tasks' && method === 'POST') return json(mutateWorkspace(id, current => { current.tasks.forEach(task => { task.confirmed = true; }); }));
    if (action === 'fields' && itemId && method === 'PATCH') {
      const patch = z.object({ value: z.string().trim().min(1).max(600), confirmed: z.boolean() }).parse(await request.json());
      return json(mutateWorkspace(id, current => {
        const field = current.fields.find(item => item.id === itemId);
        if (!field) throw new Error('字段不存在');
        Object.assign(field, patch);
        if (field.type === 'date') field.date = normalizeDate(patch.value);
      }));
    }
    if (action === 'calendar' && method === 'GET') {
      const selected = new URL(request.url).searchParams.getAll('task');
      const tasks = workspace.tasks.filter(task => selected.length === 0 || selected.includes(task.id));
      if (!tasks.some(task => task.confirmed && task.date)) throw new Error('请先确认至少一个带日期的任务');
      return new Response(calendar(tasks, workspace.title), { headers: { 'Content-Type': 'text/calendar; charset=utf-8',
        'Content-Disposition': 'attachment; filename="zhiqi-calendar.ics"', 'Cache-Control': 'no-store' } });
    }
    return json({ error: '接口不存在' }, 404);
  } catch (error) {
    if (error instanceof z.ZodError) return json({ error: '输入格式有误，请检查内容长度和必填项' }, 400);
    const message = error instanceof Error ? error.message : '操作失败，请重试';
    return json({ error: message }, message.includes('访问码') ? 401 : message.includes('不存在') ? 404 : 400);
  }
}

export { handler as GET, handler as POST, handler as PATCH, handler as DELETE };
