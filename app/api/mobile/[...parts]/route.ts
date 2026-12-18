import { GET as business } from '@/app/api/[...parts]/route';
import { mobileGateway } from '@/lib/mobile';
import { currentUser, AuthError, rateLimit } from '@/lib/auth';
import { mobileWorkspace, mobileWorkspacePage } from '@/lib/mobile-view';
import {
  canUseWorkspaceOwnerOperations,
  linkUnassignedWorkspaces,
  teamWorkspaceScope,
  withOwner,
} from '@/lib/store';
import { conflictingDates, dateConflictKey, dateDisplayLabel } from '@/lib/notice-rules';
import type { Workspace } from '@/lib/types';
import { createImport, readImports, removeImport } from '@/lib/import-jobs';
import { P1Error } from '@/lib/p1';
import { readJson, unexpectedApiError } from '@/lib/api-errors';
import {
  AccountError,
  accountErrorResponse,
  requireCompleteIdentity,
  requireAccountActive,
} from '@/lib/account-identity';

async function requireMobileBusinessUser(request: Request) {
  const user = await currentUser(request);
  if (!user) throw new AuthError();
  await requireAccountActive(user.id);
  await requireCompleteIdentity(request, user.id);
  return user;
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// 适配层统一处理令牌，已有接口继续执行原来的来源、账号与事项归属检查。
const gateway = mobileGateway(async (request, context) => {
  const { parts } = await context.params;
  if (
    parts[0] === 'workspaces' &&
    parts[2] === 'pages' &&
    parts.length === 4 &&
    request.method === 'GET'
  ) {
    try {
      const user = await requireMobileBusinessUser(request);
      const page = Number(new URL(request.url).searchParams.get('page') || 1);
      return Response.json(await mobileWorkspacePage(parts[1], parts[3], page, user.id));
    } catch (error) {
      if (error instanceof P1Error)
        return Response.json({ error: '原文不存在' }, { status: error.status });
      if (error instanceof AuthError)
        return Response.json({ error: error.message }, { status: error.status });
      throw error;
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
          ...(Object.hasOwn(item, 'messages') ? { messages: [] } : {}),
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
    const user = await requireMobileBusinessUser(request);
    await linkUnassignedWorkspaces(user.id);
    const scope = await teamWorkspaceScope(parts[1], user.id);
    if (!canUseWorkspaceOwnerOperations(scope, user.id))
      return json({ error: '事项不存在或已删除' }, 404);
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
          const input = await readJson(request);
          if (!input || typeof input !== 'object' || Array.isArray(input))
            return json({ error: '导入参数无效' }, 400);
          for (const key of ['name', 'url', 'text'])
            if (typeof (input as Record<string, unknown>)[key] === 'string')
              form.set(key, (input as Record<string, string>)[key]);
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
    if (error instanceof AccountError) return accountErrorResponse(error);
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    return unexpectedApiError(request, error);
  }
});
const handler: typeof gateway = async (request, context) => {
  try {
    return await gateway(request, context);
  } catch (error) {
    if (error instanceof AccountError) return accountErrorResponse(error);
    return unexpectedApiError(request, error);
  }
};
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
