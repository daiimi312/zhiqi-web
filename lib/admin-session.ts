import { randomBytes } from 'node:crypto';
import {
  AuthError,
  browserSessionToken,
  createUserSession,
  currentUser,
  limitPasswordAttempts,
  loginSchema,
  rateLimit,
  revokeAdminBrowserSession,
  revokeBrowserSessions,
  sessionCookie,
  verifyLoginCredentials,
} from './auth.ts';
import { readJson } from './api-errors.ts';
import { digest } from './crypto.ts';
import { isSiteAdministrator } from './installation.ts';
import { query, transaction } from './store.ts';

const adminSessionSeconds = 8 * 60 * 60;
type CurrentUser = Awaited<ReturnType<typeof currentUser>>;

export class AdminAuthRequired extends AuthError {
  readonly code = 'ADMIN_AUTH_REQUIRED';
  constructor() {
    super('请先登录管理员账号。如果会话已过期，请重新登录。', 401);
  }
}

export async function currentAdminSession(request: Request, user?: CurrentUser) {
  const token = browserSessionToken(request, 'zhiqi_admin');
  if (!token) return null;
  const normalUser = user === undefined ? await currentUser(request) : user;
  if (!normalUser) return null;
  const [session] = await query(
    'SELECT user_id FROM admin_sessions WHERE token=? AND user_id=? AND expires>?',
    [digest(token), normalUser.id, Date.now()],
  );
  return session && (await isSiteAdministrator(normalUser.id)) ? normalUser : null;
}

export async function requireAdminSession(request: Request) {
  const admin = await currentAdminSession(request);
  if (!admin) throw new AdminAuthRequired();
  return admin;
}

export async function loginAdmin(request: Request) {
  const ip = request.headers.get('x-real-ip') || 'local';
  await rateLimit(`admin-login:${ip}`, 40, 300000);
  const credentials = loginSchema.strict().parse(await readJson(request));
  await limitPasswordAttempts(credentials.identifier);
  const session = await transaction(async () => {
    const user = await verifyLoginCredentials(credentials);
    if (!(await isSiteAdministrator(user.id))) {
      throw new AuthError('当前账号不是站点管理员，无法登录管理后台', 403);
    }
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expires = now + adminSessionSeconds * 1000;
    await revokeAdminBrowserSession(request);
    await query('DELETE FROM admin_sessions WHERE expires<=?', [now]);
    await query('INSERT INTO admin_sessions (token,user_id,expires,created_at) VALUES (?,?,?,?)', [
      digest(token),
      user.id,
      expires,
      now,
    ]);
    const normalCookie = await createUserSession(user.id, request);
    return {
      username: user.username,
      adminExpiresAt: new Date(expires).toISOString(),
      normalCookie,
      adminCookie: sessionCookie(request, 'zhiqi_admin', token, adminSessionSeconds),
    };
  });

  const headers = new Headers({ 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', session.normalCookie);
  headers.append('Set-Cookie', session.adminCookie);
  return Response.json(
    { username: session.username, adminExpiresAt: session.adminExpiresAt },
    { headers },
  );
}

export async function logoutAdmin(request: Request) {
  await revokeBrowserSessions(request);
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', sessionCookie(request, 'zhiqi_session', '', 0));
  headers.append('Set-Cookie', sessionCookie(request, 'zhiqi_admin', '', 0));
  return Response.json({ ok: true }, { headers });
}
