// 浏览器只读取这一固定的公开正文接口，不向用户输入的任意地址发送跨域请求。
export function publicTrack(input: string) {
  try {
    const source = new URL(input);
    if (
      !['http:', 'https:'].includes(source.protocol) ||
      source.username ||
      source.password ||
      source.port ||
      !['www.boxuegu.com', 'boxuegu.com', 'm.boxuegu.com', 'xuexi.boxuegu.com'].includes(
        source.hostname,
      ) ||
      !/^\/matchTrack\/detail\/?$/.test(source.pathname)
    )
      return undefined;
    const id = source.searchParams.get('id');
    if (!id || !/^\d{1,12}$/.test(id)) return undefined;
    source.hash = '';
    const endpoint = new URL(
      'https://gateway.boxuegu.com/portal-marketing/competition/track/detail',
    );
    endpoint.search = new URLSearchParams({
      id,
      includeDetail: 'true',
    }).toString();
    return { id, source: source.href, endpoint: endpoint.href };
  } catch {
    return undefined;
  }
}

export type BrowserSnapshot = { trackId: string; title: string; html: string };
// 接口返回的网络故障代号，不能因任意参数错误或登录失效就访问外部网页。
export const browserRetryCodes = new Set([
  'WEB_NETWORK_UNAVAILABLE',
  'WEB_TIMEOUT',
  'WEB_DNS_FAILED',
]);

/** 服务器连接失败时，借助当前浏览器读取公开正文；不携带本站 Cookie、服务 Key 或网站登录凭据。 */
export async function readBrowserSnapshot(input: string): Promise<BrowserSnapshot> {
  const track = publicTrack(input);
  if (!track) throw new Error('此链接暂不支持浏览器读取，请粘贴通知正文');
  let response: Response;
  try {
    response = await fetch(track.endpoint, {
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new Error('浏览器也未能读取该网页，请打开原网页复制正文，或下载文件后上传');
  }
  if (!response.ok || !response.body)
    throw new Error('网页未返回可读取的正文，请复制通知正文后导入');
  // 边读取边限制体积，不能先把无限响应整体读入内存。
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0,
    text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4 * 1024 * 1024) {
        await reader.cancel();
        throw new Error('网页正文超过 4 MB，请粘贴需要整理的部分');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch (error) {
    if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) throw error;
    throw new Error('浏览器读取网页中断，请重试或粘贴通知正文');
  } finally {
    reader.releaseLock();
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('网页没有返回有效正文，请改用粘贴正文');
  }
  if (
    payload?.code !== 200 ||
    String(payload.data?.id) !== track.id ||
    typeof payload.data?.detailContent !== 'string' ||
    typeof payload.data?.name !== 'string'
  )
    throw new Error('网页返回的通知与链接不匹配，请核对链接或粘贴正文');
  return {
    trackId: track.id,
    title: payload.data.name.slice(0, 160),
    html: payload.data.detailContent,
  };
}
