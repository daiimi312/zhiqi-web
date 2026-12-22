import { z } from 'zod';
import { handleAdmin } from './admin.ts';
import {
  AdminAuthRequired,
  loginAdmin,
  logoutAdmin,
  requireAdminSession,
} from './admin-session.ts';
import { AuthError } from './auth.ts';
import { unexpectedApiError } from './api-errors.ts';
import { handleTeacherAdmin, TeacherAuthError } from './teacher-auth.ts';
import { handleAccountAdmin } from './account-api.ts';
import { AccountError, accountErrorResponse } from './account-identity.ts';
import { handleAvatarReview } from './avatar-api.ts';

const json = (body: unknown, status: number) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleAdminApi(request: Request, parts: string[]) {
  try {
    if (parts.length === 2 && (parts[1] === 'login' || parts[1] === 'logout')) {
      if (request.method !== 'POST') return json({ error: '请求方法不支持' }, 405);
      return parts[1] === 'login' ? await loginAdmin(request) : await logoutAdmin(request);
    }
    const admin = await requireAdminSession(request);
    if (parts[1] === 'avatars') return await handleAvatarReview(request, parts, admin);
    return (
      (await handleAccountAdmin(request, parts, admin.id)) ??
      (await handleAdmin(request, parts, admin.id)) ??
      (await handleTeacherAdmin(request, parts, admin.id)) ??
      json({ error: '管理接口不存在' }, 404)
    );
  } catch (error) {
    if (error instanceof AccountError) return accountErrorResponse(error);
    if (error instanceof AdminAuthRequired)
      return json({ error: error.message, code: error.code }, error.status);
    if (error instanceof AuthError || error instanceof TeacherAuthError)
      return json({ error: error.message }, error.status);
    if (error instanceof z.ZodError)
      return json({ error: '输入格式有误，请检查内容长度和必填项' }, 400);
    return unexpectedApiError(request, error, console.error, {
      message: '管理后台暂时无法处理请求，请稍后重试',
      status: 500,
    });
  }
}
