import { GET as business } from '@/app/api/[...parts]/route';
import { mobileGateway } from '@/lib/mobile';
import { currentUser, AuthError, rateLimit } from '@/lib/auth';
import { mobileWorkspace } from '@/lib/mobile-view';
import { withOwner, getWorkspace } from '@/lib/store';
import { conflictingDates, dateConflictKey, dateDisplayLabel } from '@/lib/notice-rules';
import type { Workspace } from '@/lib/types';
import { createImport, readImports, removeImport } from '@/lib/import-jobs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// 适配层统一处理令牌，已有接口继续执行原来的来源、账号与事项归属检查。
const handler = mobileGateway(async (request, context) => {
  const { parts } = await context.params;
  if (
    parts[0] === 'workspaces' &&
    parts[2] === 'pages' &&
    parts.length === 4 &&
    request.method === 'GET'
  ) {
    const user = await currentUser(request);
    if (!user) return Response.json({ error: '请先登录' }, { status: 401 });
    try {
      const item = await withOwner(user.id, () => getWorkspace(parts[1]));
      const document = item.documents.find((doc) => doc.id === parts[3]);
      const page = Number(new URL(request.url).searchParams.get('page') || 1);
      if (!document || !Number.isInteger(page) || page < 1 || page > document.pages.length)
        return Response.json({ error: '原文页不存在' }, { status: 404 });
      return Response.json({
        document: mobileWorkspace(item).documents.find((doc) => doc.id === document.id),
        page,
        text: document.pages[page - 1],
      });
    } catch {
      return Response.json({ error: '原文不存在' }, { status: 404 });
    }
  }
  if (parts[0] !== 'workspaces' || parts[2] !== 'imports') {
    const response = await business(request, context);
    if (!response.ok || request.method !== 'GET' || parts[0] !== 'workspaces') return response;
    if (parts.length === 1) {
      // 列表不携带全文和聊天历史，避免手机首屏下载所有 PDF 的识别正文。
      const items: Workspace[] = await response.json();
      return Response.json(
        items.map((item) => ({
          ...item,
          documents: mobileWorkspace(item).documents,
          fields: [],
          messages: [],
        })),
      );
    }
    if (parts.length === 2) {
      const item: Workspace = await response.json();
      // 与网站共用日期语义规则，不能只比较标签就误报不同赛段的日期冲突。
      const conflicts = conflictingDates(
        item.fields.filter((field) => !field.confirmed),
        item.documents,
      );
      const dateConflicts = [
        ...new Set(conflicts.map((field) => dateConflictKey(field, item.documents))),
      ].map((key) => ({
        label: dateDisplayLabel(
          conflicts.find((field) => dateConflictKey(field, item.documents) === key)!,
          item.documents,
        ),
        values: conflicts
          .filter((field) => dateConflictKey(field, item.documents) === key)
          .map((field) => field.value)
          .join(' / '),
      }));
      return Response.json({ ...mobileWorkspace(item), dateConflicts });
    }
    return response;
  }
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  try {
    if (parts.length > 4 || !parts[1]) return json({ error: '接口不存在' }, 404);
    const user = await currentUser(request);
    if (!user) throw new AuthError();
    return await withOwner(user.id, async () => {
      if (request.method === 'GET') return json(await readImports(user.id, parts[1], parts[3]));
      if (request.method === 'DELETE' && parts[3])
        return json(await removeImport(user.id, parts[1], parts[3]));
      if (request.method === 'POST') {
        await rateLimit(`imports:${user.id}`, 12, 300000);
        if (parts[3]) return json(await readImports(user.id, parts[1], parts[3], true));
        if (Number(request.headers.get('content-length')) > 22 * 1024 * 1024)
          return json({ error: '文件超过 20 MB' }, 413);
        const form = new FormData();
        if (request.headers.get('content-type')?.includes('application/json')) {
          const input = await request.json();
          for (const key of ['name', 'url', 'text'])
            if (typeof input[key] === 'string') form.set(key, input[key]);
        } else {
          const uploaded = await request.formData();
          for (const key of ['name', 'url', 'text', 'file']) {
            const value = uploaded.get(key);
            if (value !== null) form.set(key, value);
          }
        }
        return json(await createImport(user.id, parts[1], form), 202);
      }
      return json({ error: '接口不存在' }, 404);
    });
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return json(
      {
        error:
          error instanceof Error && error.message.includes('不存在')
            ? '事项不存在'
            : '暂时无法处理，请稍后重试',
      },
      400,
    );
  }
});
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
