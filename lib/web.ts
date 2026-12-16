import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { load } from 'cheerio';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { publicTrack } from './browser-web.ts';

// 页面根据固定故障代号决定是否尝试浏览器读取，不把登录或参数错误误当成网络故障。
export class WebReadError extends Error {
  readonly code:
    'WEB_NETWORK_UNAVAILABLE' | 'WEB_TIMEOUT' | 'WEB_DNS_FAILED' | 'BOXUEGU_LOGIN_REQUIRED';
  constructor(code: WebReadError['code'], message: string) {
    super(message);
    this.name = 'WebReadError';
    this.code = code;
  }
}
export type WebSnapshot = {
  title: string;
  text: string;
  url: string;
  fetchedAt: string;
  retrieval: 'server' | 'browser';
};

// 分别限制原始下载和解压后正文大小为 4 MiB。
const MAX_BYTES = 4 * 1024 * 1024;
// 网页文字超过八万个字符时提示用户选择所需片段，不静默截断。
const MAX_TEXT = 80000;
const DEFAULT_PUBLIC_DOH = [
  'https://dns.alidns.com/resolve',
  'https://cloudflare-dns.com/dns-query',
];
// 空壳动态页面使用明确提示，不误报为必须登录。
const unreadable =
  '未能读取有效网页正文。页面可能由脚本动态加载或需要登录，请使用公开可访问的通知链接，或粘贴正文、上传文件。';

/**
 * 只允许可路由的公网地址，拒绝环回、私网、保留地址和 IPv4 映射绕过。
 */
export function publicAddress(address: string) {
  try {
    // 标准化 IPv4、IPv6 和映射地址后再判断公网范围。
    const ip = ipaddr.process(address);
    // 排除映射、私有、保留、多播和过渡地址段。
    return (
      ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3))
    );
  } catch {
    // 地址解析失败就视为不可访问，不尝试连接。
    return false;
  }
}

/**
 * 解析公开网页入口，拒绝内嵌凭据、非标准端口和内网主机名。
 * 此检查不能替代 DNS 校验，实际连接与每次跳转仍需重复检查地址。
 */
export function webpageUrl(input: string) {
  // 在解析前拒绝超长链接。
  if (input.length > 4096) throw new Error('网页链接过长');
  // 保存通过解析的 URL，后续逐项检查其属性。
  let url: URL;
  try {
    // 去除首尾空白后解析完整链接。
    url = new URL(input.trim());
  } catch {
    throw new Error('请输入完整的 http:// 或 https:// 网页链接');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('仅支持不含账号密码、使用标准端口的 HTTP 或 HTTPS 网页链接');
  }
  // 去掉 IPv6 方括号，便于统一检查 IP。
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !publicAddress(host)) throw new Error('仅支持公开网页，不支持本机或内网地址');
  if (
    !isIP(host) &&
    (!host.includes('.') || /\.(localhost|local|internal|test|invalid)$/i.test(host))
  ) {
    throw new Error('仅支持公开网页，不支持本机或内网地址');
  }
  // 页面片段标记不参与 HTTP 请求，读取前去掉。
  url.hash = '';
  // 返回通过协议、端口、凭据和主机初检的链接。
  return url;
}

/**
 * 从静态 HTML 中提取正文，不执行脚本。保留文章里的段落和表格，移除表单控件与导航。
 * 部分高校把文章放进 form 或 aside，清理时保留这些正文容器。
 */
export function extractWebText(html: string) {
  // 解析静态 HTML，不执行页面脚本。
  const $ = load(html);
  // 读取并限制页面标题，作为默认通知名称。
  const title = $('title').first().text().trim().replace(/\s+/g, ' ').slice(0, 160);
  // 优先定位高校和公众号常见的文章正文容器。
  const contentSelector =
    '#js_content, .v_news_content, .TRS_Editor, [id^="vsb_content"], .wp_articlecontent, .article-content, .news-content, .notice-content, .subArticleCon';
  // 部分高校把正文嵌在 form 或 aside 中；保留正文容器，仅移除交互控件和无正文的导航区。
  $(
    'script, style, noscript, template, svg, canvas, iframe, input, select, textarea, button, [hidden], [aria-hidden="true"]',
  ).remove();
  // 导航或表单若包含正文则保留容器，只删除没有正文的区域。
  $('nav, header, footer, aside, form').each((_, element) => {
    if (!$(element).is(contentSelector) && !$(element).find(contentSelector).length)
      $(element).remove();
  });
  // 移除样式明确隐藏的节点，避免提取不可见文字。
  $('[style]').each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(element).attr('style') || ''))
      $(element).remove();
  });
  // 候选正文至少八十字，并优先选择文字最多的容器。
  const candidates = (selector: string) =>
    $(selector)
      .toArray()
      .map((element) => $(element))
      .filter((element) => element.text().trim().length >= 80)
      .sort((a, b) => b.text().length - a.text().length)[0];
  // 先选择专用正文容器，再尝试通用文章和主内容区域。
  let root = candidates(contentSelector) || candidates('article, main, [role="main"]');
  // 没有专用正文时尝试 body，但仍需通过后续导航比例检查。
  root ||= $('body');
  // 统计链接文字长度，防止把目录页当成通知正文。
  const linked = root.find('a').text().replace(/\s/g, '').length;
  // 正文有效长度不包含排版空白。
  const total = root.text().replace(/\s/g, '').length;
  // 正文过少或链接比例过高时拒绝导入。
  if (total < 80 || linked > total * 0.6) throw new Error(unreadable);
  // 把 HTML 换行转成文字换行。
  root.find('br').replaceWith('\n');
  root
    .find('p, div, section, article, h1, h2, h3, h4, h5, li, tr, ul, ol, table, blockquote')
    .each((_, element) => {
      $(element).prepend('\n').append('\n');
    });
  // 表格单元之间补空格，防止相邻值粘连。
  root.find('td, th').append('  ');
  // 保留段落结构，同时压缩多余空白和连续空行。
  const text = root
    .text()
    .replace(/\r/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > MAX_TEXT) throw new Error('网页正文超过 8 万字，请粘贴需要整理的通知正文');
  // 只返回纯文本和标题，不返回可执行页面内容。
  return { title, text };
}

/**
 * 解析并验证 DNS 后把本次连接固定到已检查的地址，防止解析结果切换。
 * 同时限制跳转、解压后体积、内容类型和下载时间，不下载网页引用的附件。
 */
async function download(url: URL, signal: AbortSignal) {
  // 下载前重新读取并标准化目标主机。
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // IP 直接检查，域名解析全部地址并受共同超时约束。
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await Promise.race([
        dns.lookup(hostname, { all: true }),
        new Promise<never>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('网页读取超时，请稍后重试或粘贴正文')),
            { once: true },
          );
        }),
      ]);
  // DNS 完成后仍需检查总超时是否已经触发。
  signal.throwIfAborted();
  // 代理软件常把所有域名映射到 198.18.0.0/15。该段不是目标地址，
  // 先用配置的可信 DoH 验证域名真实解析结果，再保留原 hostname 走系统代理。
  const fakeProxyAnswers =
    addresses.length > 0 && addresses.every((item) => isFakeProxyAddress(item.address));
  const validatedAddresses = fakeProxyAnswers
    ? await resolvePublicDoh(hostname, signal)
    : addresses;
  // 没有地址或任一真实结果不属于公网时拒绝连接；混合 fake 与真实地址也不降级。
  if (
    !validatedAddresses.length ||
    validatedAddresses.some((item) => !publicAddress(item.address)) ||
    (addresses.some((item) => isFakeProxyAddress(item.address)) && !fakeProxyAnswers)
  )
    throw new Error('仅支持公开网页，不支持本机或内网地址');
  // DoH 只用于安全校验，不用于固定连接地址：固定到公网 IP 会绕过本机 fake-IP 代理。
  const pinAddress = fakeProxyAnswers ? undefined : validatedAddresses;
  // 优先取已验证的 IPv4，没有时才用合法 IPv6。
  const target = pinAddress?.find((item) => item.family === 4) || pinAddress?.[0];
  // 实际连接固定到已验证地址，每次跳转也重新执行相同检查。
  // 按原协议选择传输方式，HTTPS 保持正常证书校验。
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<{ location?: string; body?: Buffer; type?: string }>((resolve, reject) => {
    // 把连接固定到已验证地址，避免重新解析时换到内网。
    const options: https.RequestOptions & { autoSelectFamily: boolean } = {
      method: 'GET',
      agent: false,
      signal,
      autoSelectFamily: false,
      ...(target
        ? {
            family: target.family,
            lookup: (
              _host: string,
              _options: unknown,
              callback: (
                error: NodeJS.ErrnoException | null,
                address: string,
                family: number,
              ) => void,
            ) => callback(null, target.address, target.family),
          }
        : {}),
      // 公开正文接口返回 JSON，需明确声明 Accept，避免接口返回 406。
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Zhiqi/1.0; NoticeReader)',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    };
    // 连接地址固定，但仍保留原域名用于 Host 和证书检查。
    const request = transport.request(url, options, async (response) => {
      try {
        // 缺失状态码时按无效响应处理。
        const status = response.statusCode || 0;
        // 重定向交给外层处理，下一跳必须重新校验 URL 和 DNS。
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          // 异常和跳转时结束当前响应，不再下载无用正文。
          response.destroy();
          // 只返回跳转目标，不自动绕过检查跟随。
          resolve({ location: response.headers.location });
          return;
        }
        // 非成功状态不继续提取正文。
        if (status < 200 || status >= 300)
          throw new Error(`网页返回 ${status}，请确认链接可以公开访问，或粘贴正文`);
        // 根据响应真实类型判断能否读取，不能只看文件后缀。
        const type = response.headers['content-type'] || '';
        if (!/^(text\/(html|plain)|application\/(xhtml\+xml|json))(;|$)/i.test(type))
          throw new Error('该链接不是可读取的网页正文，PDF 或图片请下载后上传');
        if (Number(response.headers['content-length']) > MAX_BYTES)
          throw new Error('网页文件超过 4 MB，请改用粘贴正文');
        // 读取压缩编码，选择对应解压器。
        const encoding = response.headers['content-encoding'];
        // 只支持 gzip、brotli 和 deflate，其他压缩编码明确报错。
        const decoder =
          encoding === 'gzip'
            ? createGunzip()
            : encoding === 'br'
              ? createBrotliDecompress()
              : encoding === 'deflate'
                ? createInflate()
                : undefined;
        if (encoding && encoding !== 'identity' && !decoder)
          throw new Error('网页编码不支持，请改用粘贴正文');
        // 累计原始网络下载体积。
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          // 每到一块数据就检查压缩前体积。
          received += chunk.length;
          if (received > MAX_BYTES)
            response.destroy(new Error('网页文件超过 4 MB，请改用粘贴正文'));
        });
        if (decoder) response.on('error', (error) => decoder.destroy(error));
        // 有压缩时消费解压流，没有压缩时消费原响应。
        const stream = decoder ? response.pipe(decoder) : response;
        // 只收集未超过大小限制的正文数据块。
        const buffers: Buffer[] = [];
        // 单独累计解压后大小，防止压缩炸弹。
        let size = 0;
        // 逐块检查体积，不能一次读入无限响应。
        for await (const chunk of stream) {
          // 把当前解压后的数据加入总大小。
          size += chunk.length;
          if (size > MAX_BYTES) throw new Error('网页文件超过 4 MB，请改用粘贴正文');
          // 检查通过后才保留当前数据块。
          buffers.push(Buffer.from(chunk));
        }
        // 全部完成后合并字节并返回响应类型。
        resolve({ body: Buffer.concat(buffers), type });
      } catch (error) {
        // 异常和跳转时结束当前响应，不再下载无用正文。
        response.destroy();
        // 下载或解压失败时结束 Promise，交给外层转换提示。
        reject(error);
      }
    });
    // 网络连接异常同样终止等待。
    request.on('error', reject);
    // GET 没有请求体，完成配置后发送请求。
    request.end();
  });
}

function isFakeProxyAddress(address: string) {
  try {
    return (
      ipaddr.process(address).kind() === 'ipv4' &&
      ipaddr.process(address).match(ipaddr.parse('198.18.0.0'), 15)
    );
  } catch {
    return false;
  }
}

function dohAnswers(payload: unknown) {
  const root = payload as {
    Answer?: { data?: unknown }[];
    answer?: { data?: unknown }[];
  };
  return [...(root.Answer || []), ...(root.answer || [])]
    .map((entry) => entry.data)
    .filter((value): value is string => typeof value === 'string' && isIP(value) !== 0)
    .map((address) => ({ address, family: isIP(address) }));
}

async function resolvePublicDoh(hostname: string, signal: AbortSignal) {
  const configured = process.env.ZHIQI_PUBLIC_DNS_DOH?.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const endpoints = configured?.length ? configured : DEFAULT_PUBLIC_DOH;
  for (const endpoint of endpoints) {
    let base: URL;
    try {
      base = new URL(endpoint);
    } catch {
      continue;
    }
    if (base.protocol !== 'https:' || base.username || base.password) continue;
    try {
      const answers: { address: string; family: number }[] = [];
      for (const type of ['A', 'AAAA']) {
        const query = new URL(base);
        query.searchParams.set('name', hostname);
        query.searchParams.set('type', type);
        const response = await fetch(query, {
          headers: { Accept: 'application/dns-json, application/json' },
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) throw new Error(`DoH returned ${response.status}`);
        const records = dohAnswers(await response.json());
        answers.push(...records);
      }
      // An empty response is not proof of public reachability. Fail closed.
      if (!answers.length || answers.some((item) => !publicAddress(item.address)))
        throw new Error('DoH resolved to a non-public address');
      return answers;
    } catch (error) {
      // Try the next configured resolver without exposing provider diagnostics.
    }
  }
  if (signal.aborted) signal.throwIfAborted();
  throw new WebReadError('WEB_DNS_FAILED', '无法通过可信公共 DNS 验证网页地址，请重试或粘贴正文');
}

/**
 * 读取可公开访问的页面并保存正文快照及最终链接。动态页面缺少正文时明确提示用户粘贴或上传。
 */
export async function readWebPage(input: string): Promise<WebSnapshot> {
  // 入口先校验用户提供的原链接。
  let url = webpageUrl(input);
  // DNS、下载和跳转共享二十五秒总超时。
  const signal = AbortSignal.timeout(25000);
  try {
    // This public Nuxt page loads its notice from a read-only public JSON endpoint.
    // Keep the adapter narrowly scoped; download still validates/pins DNS and bounds bytes.
    const boxuegu = [
      'www.boxuegu.com',
      'boxuegu.com',
      'm.boxuegu.com',
      'xuexi.boxuegu.com',
    ].includes(url.hostname);
    const participantPage = boxuegu && /^\/matchProcess\/?$/.test(url.pathname);
    if (participantPage || (boxuegu && /^\/matchTrack\/detail\/?$/.test(url.pathname))) {
      const inaccessible = () =>
        new WebReadError(
          'BOXUEGU_LOGIN_REQUIRED',
          '这是传智杯参赛流程页面，内容由脚本加载，匿名访问未取得正文。请登录后复制正文，上传通知 PDF 或截图，或改用公开赛事通知链接。',
        );
      // 特定比赛页只读取原链接里的赛道 ID。
      const id = url.searchParams.get('id');
      // 赛道 ID 只允许有限长度数字。
      if (!id || !/^\d{1,12}$/.test(id)) throw new Error('比赛链接缺少有效赛道 ID');
      // 适配范围限定到此平台固定公开只读接口。
      const api = new URL('https://gateway.boxuegu.com/portal-marketing/competition/track/detail');
      // 用查询参数编码构造请求，不能把任意字符串拼入地址。
      api.search = new URLSearchParams({
        id,
        includeDetail: 'true',
      }).toString();
      // 固定公开接口也经过相同的 DNS、体积和超时检查。
      const result = await download(api, signal);
      // 适配接口没有正文或发生跳转时直接终止。
      if (!result.body || result.location)
        throw participantPage ? inaccessible() : new Error(unreadable);
      // 接口响应按 UTF-8 JSON 解析并继续检查字段。
      let payload: {
        code?: number;
        data?: { detailContent?: unknown; name?: unknown };
      };
      try {
        payload = JSON.parse(result.body.toString('utf8'));
      } catch {
        throw participantPage ? inaccessible() : new Error('比赛平台未提供公开正文，请稍后重试');
      }
      if (!payload || payload.code !== 200 || typeof payload.data?.detailContent !== 'string')
        throw participantPage ? inaccessible() : new Error('比赛平台未提供公开正文，请稍后重试');
      // 接口返回的 HTML 正文继续走脚本和导航清理。
      let extracted: ReturnType<typeof extractWebText>;
      try {
        extracted = extractWebText(
          `<html><body><main>${payload.data.detailContent}</main></body></html>`,
        );
      } catch (error) {
        if (participantPage) throw inaccessible();
        throw error;
      }
      return {
        ...extracted,
        title: String(payload.data.name || '比赛通知').slice(0, 160),
        url: url.href,
        fetchedAt: new Date().toISOString(),
        retrieval: 'server',
      };
    }
    // 最多跟随四次跳转，第五次仍跳转则结束。
    for (let redirects = 0; redirects <= 4; redirects++) {
      // 每个新目标都重新校验 DNS，并固定本次实际连接地址。
      const result = await download(url, signal);
      if (result.location) {
        // 相对跳转转换成完整链接后再次执行协议和主机检查。
        url = webpageUrl(new URL(result.location, url).href);
        continue;
      }
      if (/application\/json/i.test(result.type || ''))
        throw new Error('该链接返回数据接口，请使用通知详情网页链接');
      // 使用已经通过体积检查的正文字节。
      const bytes = result.body!;
      // 结合响应头和前两千字节寻找字符集声明。
      const hint = result.type + ' ' + bytes.subarray(0, 2048).toString('latin1');
      const charset = hint.match(/charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i)?.[1] || 'utf-8';
      // 保存使用正确字符集解码后的页面。
      let html: string;
      try {
        // 按声明字符集解码，兼容旧版中文网站编码。
        html = new TextDecoder(charset).decode(bytes);
      } catch {
        throw new Error('网页字符编码无法识别，请改用粘贴正文');
      }
      // 纯文本直接读取，HTML 则提取正文。
      const extracted = result.type?.startsWith('text/plain')
        ? { title: '', text: html.trim() }
        : extractWebText(html);
      // 提取后仍需足够正文，不能把初始空壳页面保存为通知。
      if (extracted.text.replace(/\s/g, '').length < 80) throw new Error(unreadable);
      if (extracted.text.length > MAX_TEXT)
        throw new Error('网页正文超过 8 万字，请粘贴需要整理的通知正文');
      // 保留最终链接和抓取时间，便于回查当次正文快照。
      return {
        ...extracted,
        url: url.href,
        fetchedAt: new Date().toISOString(),
        retrieval: 'server',
      };
    }
    // 超过跳转预算就停止，不追踪无限重定向。
    throw new Error('网页跳转次数过多，请使用最终页面链接');
  } catch (error) {
    if (error instanceof WebReadError && error.code === 'BOXUEGU_LOGIN_REQUIRED') throw error;
    // 超时返回可重试或粘贴正文的提示。
    if (signal.aborted)
      throw new WebReadError('WEB_TIMEOUT', '服务器读取网页超时，请重试或改用粘贴正文');
    // 明确的中文业务错误原样保留。
    if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) throw error;
    // 其余网络内部细节不公开，转换成用户能理解的连接错误。
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
      throw new WebReadError('WEB_DNS_FAILED', '服务器暂时无法解析网页地址，请重试或改用粘贴正文');
    throw new WebReadError(
      'WEB_NETWORK_UNAVAILABLE',
      '服务器暂时无法连接该网页，请重试或改用粘贴正文',
    );
  }
}

/** 浏览器提交的内容按用户提供的快照处理；只允许固定平台、同赛道，并重新清理 HTML。 */
export function readBrowserWebPage(input: string, snapshot: string): WebSnapshot {
  const url = webpageUrl(input);
  const track = publicTrack(url.href);
  if (!track) throw new Error('此链接不支持浏览器网页快照，请粘贴正文');
  if (Buffer.byteLength(snapshot) > MAX_BYTES)
    throw new Error('网页快照超过 4 MB，请粘贴需要整理的部分');
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot);
  } catch {
    throw new Error('网页快照格式无效，请重新读取');
  }
  const result = z
    .object({
      trackId: z.literal(track.id),
      title: z.string().max(160),
      html: z.string().min(1).max(MAX_BYTES),
    })
    .strict()
    .safeParse(parsed);
  if (!result.success) throw new Error('网页快照与链接不匹配，请重新读取');
  const extracted = extractWebText(`<html><body><main>${result.data.html}</main></body></html>`);
  return {
    ...extracted,
    title: result.data.title.trim() || '比赛通知',
    url: track.source,
    fetchedAt: new Date().toISOString(),
    retrieval: 'browser',
  };
}
