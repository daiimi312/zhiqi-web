import { randomUUID } from 'node:crypto';

export class RequestBodyError extends Error {}
export class StoredDataError extends Error {}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new RequestBodyError('请求正文不是有效的 JSON');
    throw error;
  }
}

export async function readBoundedForm(
  request: Request,
  limit: number,
  tooLarge: () => Error,
  invalid: () => Error,
  {
    deadlineMs,
    missing = invalid,
    timedOut = invalid,
  }: { deadlineMs?: number; missing?: () => Error; timedOut?: () => Error } = {},
) {
  if (Number(request.headers.get('content-length')) > limit) throw tooLarge();
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data') || !request.body)
    throw missing();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  async function read() {
    for (;;) {
      const { value, done } = await reader.read().catch(() => {
        throw invalid();
      });
      if (done) {
        complete = true;
        break;
      }
      size += value.length;
      if (size > limit) throw tooLarge();
      parts.push(value);
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await (deadlineMs
      ? Promise.race([
          read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(timedOut()), deadlineMs);
          }),
        ])
      : read());
  } finally {
    clearTimeout(timer);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  try {
    return await new Response(new Uint8Array(Buffer.concat(parts)), {
      headers: { 'Content-Type': contentType },
    }).formData();
  } catch {
    throw invalid();
  }
}

// An exact list protects against leaking upstream or database messages that happen to contain Chinese.
const businessErrors = new Map<string, number>([
  ['请先登录', 401],
  ['事项不存在或已删除', 404],
  ['通知不存在', 404],
  ['任务不存在', 404],
  ['字段不存在', 404],
  ['材料不存在', 404],
  ['附件不存在', 404],
  ['行动草稿不存在，请重新生成', 404],
  ['网页快照需要有效的来源链接', 400],
  ['请选择 20 MB 以内的有效文件', 400],
  ['支持 PDF、PNG、JPEG 或 UTF-8 文本文件', 415],
  ['图片识别失败，请检查清晰度并确认已完成 npm install', 422],
  ['无法读取 PDF 页数，请检查文件是否有效或已加密', 422],
  ['未识别到有效文字，请上传更清晰的文件', 422],
  ['这份文件已在当前事项中，可以直接查看', 409],
  ['每个事项最多关联 5 份通知', 409],
  ['这份文件正在处理或已经上传，请稍后刷新', 409],
  ['任务日期格式有误', 400],
  ['任务日期无效', 400],
  ['材料状态无效', 400],
  ['请先确认至少一个带日期的任务', 400],
  ['个人条件或通知已更新，请重新核对', 409],
  ['通知要求已更新，请重新生成草稿后加入清单', 409],
  ['网站已有账号，不能重新初始化', 409],
  ['整理结果的引用与当前原文不匹配，请重试', 422],
  ['整理结果的引用与原文不匹配，请重新整理', 422],
  ['通知整理未完成', 422],
  ['回答引用校验未通过，请重试', 422],
  ['回答来源编号不一致，请重试', 422],
  ['回答缺少原文来源，请重试', 422],
  ['向量检索服务暂时不可用，请检查 Embedding 配置', 502],
  [
    '未能读取有效网页正文。页面可能由脚本动态加载或需要登录，请使用公开可访问的通知链接，或粘贴正文、上传文件。',
    422,
  ],
  ['网页链接过长', 400],
  ['请输入完整的 http:// 或 https:// 网页链接', 400],
  ['仅支持不含账号密码、使用标准端口的 HTTP 或 HTTPS 网页链接', 400],
  ['仅支持公开网页，不支持本机或内网地址', 400],
  ['网页正文超过 8 万字，请粘贴需要整理的通知正文', 413],
  ['该链接不是可读取的网页正文，PDF 或图片请下载后上传', 415],
  ['网页文件超过 4 MB，请改用粘贴正文', 413],
  ['网页编码不支持，请改用粘贴正文', 422],
  ['比赛链接缺少有效赛道 ID', 400],
  ['比赛平台未提供公开正文，请稍后重试', 422],
  ['该链接返回数据接口，请使用通知详情网页链接', 422],
  ['网页字符编码无法识别，请改用粘贴正文', 422],
  ['网页跳转次数过多，请使用最终页面链接', 422],
  ['此链接不支持浏览器网页快照，请粘贴正文', 400],
  ['网页快照超过 4 MB，请粘贴需要整理的部分', 413],
  ['网页快照格式无效，请重新读取', 400],
  ['网页快照与链接不匹配，请重新读取', 400],
]);

export function knownBusinessError(error: unknown) {
  if (!(error instanceof Error)) return null;
  const { message } = error;
  const status = businessErrors.get(message);
  if (status) return { message, status };
  if (/^网页返回 [1-5]\d{2}，请确认链接可以公开访问，或粘贴正文$/.test(message))
    return { message, status: 422 };
  return null;
}

const routeWords = new Set(
  'api mobile auth status code setup login logout register register-teacher reset-password change-password recover-username admin teacher teachers review apply classes competitions teams invitations members mine join leave transfer-leader notices dashboard students review-queue claim confirm collaborators templates from-template workspaces documents imports voice-notes audio retry files pages materials verification tasks packs annotations exports export submit ask reanalyze fields profile eligibility calendar privacy settings mail model adopt-plan account avatar avatars preview content'.split(
    ' ',
  ),
);
const transientCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'PROTOCOL_CONNECTION_LOST',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
]);
const duplicateCodes = new Set([
  'ER_DUP_ENTRY',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
]);
const safeErrorNames = new Set([
  'Error',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'AggregateError',
  'RequestBodyError',
  'StoredDataError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
]);

function safeRoute(request: Request) {
  return new URL(request.url).pathname
    .split('/')
    .map((segment) => (!segment || routeWords.has(segment) ? segment : ':id'))
    .join('/')
    .slice(0, 160);
}

function errorDetails(error: unknown) {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const rawName = cause instanceof Error ? cause.name : '';
  const name = safeErrorNames.has(rawName) ? rawName : 'Error';
  const code =
    cause &&
    typeof cause === 'object' &&
    'code' in cause &&
    typeof cause.code === 'string' &&
    /^(?:ER_|ERR_|SQLITE_|E[A-Z0-9])[A-Z0-9_]{1,48}$/.test(cause.code)
      ? cause.code
      : undefined;
  const stack =
    cause instanceof Error
      ? (cause.stack ?? '')
          .split('\n')
          .slice(1)
          .flatMap((line) => {
            const frame =
              /(?:^|[\/\\])([a-z_][a-z0-9_.-]{0,65}\.[cm]?[jt]sx?):(\d{1,7}):(\d{1,7})\)?$/i.exec(
                line,
              );
            return frame ? [`${frame[1]}:${frame[2]}:${frame[3]}`] : [];
          })
          .slice(0, 6)
          .join(' ← ')
      : '';
  return { name, code, stack };
}

export function unexpectedApiError(
  request: Request,
  error: unknown,
  log = console.error,
  fallback = { message: '服务暂时不可用，请稍后重试', status: 503 },
) {
  const headers = { 'Cache-Control': 'no-store' };
  const respond = (message: string, status: number, reference?: string) =>
    Response.json({ error: message, ...(reference ? { reference } : {}) }, { status, headers });
  const message = error instanceof Error ? error.message : '';
  const known = knownBusinessError(error);
  if (known) return respond(known.message, known.status);
  if (error instanceof RequestBodyError) return respond('请求正文不是有效的 JSON', 400);
  if (error instanceof TypeError && /formdata|multipart|content.type/i.test(message))
    return respond('上传内容格式有误，请重新选择文件', 400);

  const { name, code, stack } = errorDetails(error);
  const path = safeRoute(request);
  if (code === 'ENOENT' && /\/(?:files|exports)\//.test(path))
    return respond('文件不存在或已移除', 404);
  if (
    code &&
    (duplicateCodes.has(code) ||
      (code === 'ERR_SQLITE_ERROR' && /^(?:UNIQUE|PRIMARY KEY) constraint failed/.test(message)))
  )
    return respond('该记录已存在，请刷新后重试', 409);

  const reference = randomUUID().slice(0, 8);
  const details =
    error instanceof StoredDataError || /加密数据格式无效|authenticate data/i.test(message)
      ? {
          message: '已保存的数据无法读取，请联系管理员',
          status: 500,
          diagnostic: '无法解密或解析已保存的数据',
        }
      : code &&
          (transientCodes.has(code) ||
            (code === 'ERR_SQLITE_ERROR' && /database is locked/i.test(message)))
        ? {
            message: '数据服务连接繁忙，请稍后重试',
            status: 503,
            diagnostic: '数据服务连接或锁等待失败',
          }
        : {
            ...fallback,
            diagnostic: '未识别的内部异常',
          };
  log('API failure', {
    time: new Date().toISOString(),
    method: request.method,
    path,
    reference,
    name,
    code,
    message: details.diagnostic,
    stack,
  });
  return respond(details.message, details.status, reference);
}
