// 小程序不依赖浏览器 Cookie 存储；令牌转换后仍走网站原有的会话与权限校验。
type Context = { params: Promise<{ parts: string[] }> };
type Handler = (request: Request, context: Context) => Promise<Response>;
const authActions = new Set([
  'login',
  'logout',
  'code',
  'register',
  'register-teacher',
  'reset-password',
  'recover-username',
  'change-password',
]);

function oneOf(value: string, ...allowed: string[]) {
  return allowed.includes(value);
}

/** 小程序使用精确的路径/方法白名单；新增能力必须在此显式开放。 */
export function mobileRouteAllowed(parts: string[], method: string): boolean {
  if (!parts.length || parts.some((part) => !part)) return false;
  const [resource, id, action, itemId, extra, finalId] = parts;
  if (resource === 'status' && parts.length === 1) return method === 'GET';
  if (resource === 'privacy' && parts.length === 1) return method === 'GET';
  if (resource === 'organizations' && parts.length === 1) return method === 'GET';
  if (resource === 'account') {
    if (id === 'avatar')
      return (
        (parts.length === 2 && oneOf(method, 'GET', 'POST')) ||
        (parts.length === 3 && action === 'preview' && method === 'GET')
      );
    if (id === 'identity' && parts.length === 2) return oneOf(method, 'GET', 'PUT');
    if (id === 'username' && parts.length === 2) return method === 'POST';
    if (id === 'notifications' && parts.length === 2) return method === 'GET';
    if (id === 'notifications' && action === 'read' && parts.length === 3) return method === 'POST';
    if (id === 'deletion' && parts.length === 2) return method === 'GET';
    return (
      id === 'deletion' &&
      parts.length === 3 &&
      oneOf(action, 'code', 'apply', 'cancel') &&
      method === 'POST'
    );
  }
  if (resource === 'profile' && parts.length === 1) return oneOf(method, 'GET', 'PUT');
  if (resource === 'auth' && parts.length === 2 && authActions.has(id)) return method === 'POST';

  if (resource === 'competitions') {
    if (parts.length === 1) return oneOf(method, 'GET', 'POST');
    if (id === 'mine' && parts.length === 2) return method === 'GET';
    if (id === 'join' && parts.length === 2) return method === 'POST';
    if (id && parts.length === 2) return method === 'PATCH';
    if (id && action === 'transfer-owner' && parts.length === 3) return method === 'POST';
    if (id && action === 'notices' && parts.length === 3) return method === 'GET';
    if (id && action === 'teams') {
      if (parts.length === 3) return method === 'POST';
      if (parts.length === 4) return itemId === 'preview' ? method === 'POST' : method === 'DELETE';
      if (parts.length === 5 && oneOf(extra, 'members', 'move-member', 'remind-leader'))
        return method === 'POST';
      if (parts.length === 5 && extra === 'leader') return method === 'PUT';
      if (parts.length === 6 && extra === 'members') return method === 'DELETE';
    }
    return false;
  }
  if (resource === 'teams') {
    if (parts.length === 1) return oneOf(method, 'GET', 'POST');
    if (id === 'join' && parts.length === 2) return method === 'POST';
    if (id && action === 'invitations' && parts.length === 3) return oneOf(method, 'GET', 'POST');
    if (id && action === 'invitations' && parts.length === 4) return method === 'DELETE';
    if (id && action === 'leave' && parts.length === 3) return method === 'DELETE';
    if (id && action === 'transfer-leader' && parts.length === 3) return method === 'POST';
    if (id && action === 'apply-leader' && parts.length === 3) return method === 'POST';
    if (id && action === 'members' && parts.length === 4) return method === 'DELETE';
    if (id && action === 'teachers' && parts.length === 3) return method === 'POST';
    if (id && action === 'teachers' && parts.length === 4) return method === 'DELETE';
    if (id && !action && parts.length === 2) return oneOf(method, 'GET', 'PATCH', 'DELETE');
    return false;
  }
  if (resource === 'teacher' && id === 'context' && parts.length === 2) return method === 'GET';
  if (resource === 'teacher' && id === 'apply' && parts.length === 2) return method === 'POST';
  if (resource === 'teacher' && id === 'roster' && parts.length === 2) return method === 'GET';
  if (resource === 'teacher' && id === 'competitions' && action && parts.length === 4)
    return itemId === 'dashboard' || itemId === 'teams' || itemId === 'review-queue'
      ? method === 'GET'
      : false;

  if (resource === 'workspaces') {
    if (parts.length === 1) return oneOf(method, 'GET', 'POST');
    if (!id) return false;
    if (parts.length === 2) return oneOf(method, 'GET', 'DELETE');
    if (action === 'voice-notes') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4) return oneOf(method, 'PATCH', 'DELETE');
      if (parts.length === 5 && extra === 'audio') return method === 'GET';
      if (parts.length === 5 && (extra === 'retry' || extra === 'apply')) return method === 'POST';
      return false;
    }
    if (action === 'imports') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4) return oneOf(method, 'GET', 'POST', 'DELETE');
      return false;
    }
    if (action === 'pages' && parts.length === 4) return method === 'GET';
    if (action === 'files' && parts.length === 4) return method === 'GET';
    if (action === 'reanalyze' && parts.length === 4) return method === 'POST';
    if (action === 'fields' && parts.length === 4) return method === 'PATCH';
    if (action === 'fields' && parts.length === 3) return method === 'GET';
    if (action === 'eligibility' && parts.length === 3) return oneOf(method, 'GET', 'POST');
    if (action === 'ask' && parts.length === 3) return method === 'POST';
    if (action === 'adopt-plan' && parts.length === 3) return method === 'POST';
    if (action === 'calendar' && parts.length === 3) return method === 'GET';
    if (action === 'confirm-tasks' && parts.length === 3) return method === 'POST';
    if (action === 'tasks') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4) return method === 'PATCH';
      if (parts.length === 5 && extra === 'claim') return method === 'POST';
      return false;
    }
    if (action === 'verification' && parts.length === 3) return oneOf(method, 'GET', 'POST');
    if (action === 'materials') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4) return method === 'PATCH';
      if (parts.length === 5 && extra === 'files') return method === 'POST';
      if (parts.length === 6 && extra === 'files') return oneOf(method, 'GET', 'DELETE');
      if (parts.length === 6 && extra === 'reminders' && finalId === 'read')
        return method === 'POST';
      return false;
    }
    if (action === 'members') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4 && itemId === 'invitations') return method === 'POST';
      if (parts.length === 4) return method === 'DELETE';
      return false;
    }
    if (action === 'packs') {
      if (parts.length === 3) return oneOf(method, 'GET', 'POST');
      if (parts.length === 4) return oneOf(method, 'GET', 'PATCH');
      if (parts.length === 5 && extra === 'export') return method === 'POST';
      if (parts.length === 5 && extra === 'submit') return method === 'POST';
      if (parts.length === 5 && extra === 'annotations') return oneOf(method, 'GET', 'POST');
      if (parts.length === 6 && extra === 'exports') return method === 'GET';
      return false;
    }
    return false;
  }

  if (resource === 'classes' && id === 'join' && parts.length === 2) return method === 'POST';
  if (resource === 'classes' && id === 'mine' && parts.length === 2) return method === 'GET';
  if (resource === 'classes' && id && action === 'notices' && parts.length === 3)
    return method === 'GET';
  if (resource === 'notices' && id && parts.length === 2) return method === 'GET';
  if (resource === 'notices' && id && action === 'claim' && parts.length === 3)
    return method === 'POST';
  if (resource === 'notices' && id && action === 'confirm' && parts.length === 3)
    return method === 'POST';
  if (resource === 'teacher' && id === 'context' && parts.length === 2) return method === 'GET';
  if (resource === 'teacher' && id === 'notices' && parts.length === 2) return method === 'GET';
  if (
    resource === 'teacher' &&
    id === 'notices' &&
    action &&
    itemId === 'dashboard' &&
    parts.length === 4
  )
    return method === 'GET';
  if (
    resource === 'teacher' &&
    id === 'notices' &&
    action &&
    itemId === 'dashboard' &&
    extra === 'students' &&
    parts.length === 5
  )
    return method === 'GET';
  return false;
}

/** 身份转换后只转发明确登记的个人业务接口；配置和安装仅能在网站管理。 */
export function mobileGateway(handler: Handler): Handler {
  return async (request, context) => {
    const { parts } = await context.params;
    const resource = parts[0];
    const error = (message: string, status: number) =>
      Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
    const override = request.headers.get('x-zhiqi-method');
    if (request.method === 'PATCH' && !override) return error('请求方法不支持', 400);
    if (override && (override !== 'PATCH' || request.method !== 'POST'))
      return error('请求方法不支持', 400);
    const method = override || request.method;
    if (!mobileRouteAllowed(parts, method)) return error('接口不存在', 404);
    // 原生客户端没有网页 Origin；网页跨站请求仍必须拒绝，不能借适配层绕过来源检查。
    const origin = request.headers.get('origin');
    if (origin) {
      // Next.js 在反向代理后可能保留本机 URL，外部域名和端口以实际 Host 为准。
      const url = new URL(request.url);
      const host = request.headers.get('host') || url.host;
      // 入口 Nginx 必须覆盖此头，避免客户端自行声明入口协议。
      const protocol = request.headers.get('x-forwarded-proto') || url.protocol.slice(0, -1);
      if (protocol !== 'http' && protocol !== 'https') return error('请求来源不匹配', 403);
      let expected;
      try {
        // 保留非标准 HTTPS 端口，既接受同站请求，也拒绝其他端口和协议的来源。
        expected = new URL(`${protocol}://${host}`).origin;
      } catch {
        return error('请求来源不匹配', 403);
      }
      // 不使用客户端提供的 X-Forwarded-Host 覆盖实际 Host。
      if (origin !== expected) return error('请求来源不匹配', 403);
    }
    const headers = new Headers(request.headers);
    // 不接受浏览器自动附带的 Cookie，防止静默借用已登录的网页账号。
    headers.delete('cookie');
    const authorization = headers.get('authorization');
    if (authorization) {
      const match = /^Bearer ([a-f\d]{64})$/.exec(authorization);
      if (!match) return error('登录已失效，请重新登录', 401);
      headers.set('cookie', `zhiqi_session=${match[1]}`);
    }
    headers.delete('authorization');
    // 微信原生客户端用 POST + 显式头承载已登录的局部 PATCH 更新。
    headers.delete('x-zhiqi-method');
    const forwarded = new Request(request, {
      headers,
      method: override || request.method,
    });
    const response = await handler(forwarded, {
      params: Promise.resolve({ parts }),
    });
    // 原令牌只在成功登录、注册或修改密码的响应中交给当前客户端。
    const cookie = response.headers.get('set-cookie');
    const token = cookie?.match(/(?:^|;\s*)zhiqi_session=([a-f\d]{64})(?:;|$)/)?.[1];
    const outgoing = new Headers(response.headers);
    outgoing.delete('set-cookie');
    outgoing.set('Cache-Control', 'private, no-store');
    if (response.ok && token && resource === 'auth') {
      const body = await response.json();
      return Response.json(
        { ...body, token, expiresIn: 604800 },
        { status: response.status, headers: outgoing },
      );
    }
    return new Response(response.body, {
      status: response.status,
      headers: outgoing,
    });
  };
}
