import { createHmac, timingSafeEqual } from 'node:crypto';

export function sessionCookie() {
  const expires = String(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const signature = createHmac('sha256', process.env.ACCESS_CODE || '').update(expires).digest('hex');
  return `${expires}.${signature}`;
}
export function authorized(request: Request) {
  const code = process.env.ACCESS_CODE;
  if (!code) return true;
  const cookie = request.headers.get('cookie')?.split(';').map(item => item.trim()).find(item => item.startsWith('zhiqi_session='))?.split('=')[1];
  if (!cookie) return false;
  const [expiry, signature] = cookie.split('.');
  if (!signature || !/^\d{13}$/.test(expiry) || +expiry < Date.now()) return false;
  const expected = createHmac('sha256', code).update(expiry).digest('hex');
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
export function requireAccess(request: Request) {
  if (!authorized(request)) throw new Error('请先输入访问码');
}
