// 小程序不依赖浏览器 Cookie 存储；令牌转换后仍走网站原有的会话与权限校验。
type Context = { params: Promise<{ parts: string[] }> };
type Handler = (request: Request, context: Context) => Promise<Response>;
const authActions = new Set([
  'login',
  'logout',
  'code',
  'register',
  'reset-password',
  'recover-username',
  'change-password',
]);

/** 只开放个人业务接口，初始化和管理员配置仍在网站完成。 */
export function mobileGateway(handler: Handler): Handler {
  return async (request, context) => {
    const { parts } = await context.params;
    const [resource, action] = parts;
    const allowed =
      resource === 'workspaces' ||
      (resource === 'profile' && parts.length === 1) ||
      (resource === 'status' && parts.length === 1) ||
      (resource === 'privacy' && parts.length === 1 && request.method === 'GET') ||
      (resource === 'auth' && parts.length === 2 && authActions.has(action));
    const error = (message: string, status: number) =>
      Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
    if (!allowed) return error('接口不存在', 404);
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
    // 微信原生请求方法列表没有 PATCH，用显式请求头承载已登录的局部更新。
    const override = headers.get('x-zhiqi-method');
    if (override && (override !== 'PATCH' || request.method !== 'POST'))
      return error('请求方法不支持', 400);
    headers.delete('x-zhiqi-method');
    const forwarded = new Request(request, { headers, method: override || request.method });
    const response = await handler(forwarded, { params: Promise.resolve({ parts }) });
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
    return new Response(response.body, { status: response.status, headers: outgoing });
  };
}
