import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { load } from 'cheerio';
import ipaddr from 'ipaddr.js';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 80000;
const unreadable =
  '未能读取有效网页正文。初始页面未提供足够正文，可能由脚本动态加载；这不代表页面需要登录。请粘贴正文或上传文件。';

/**
 * 只允许可路由的公网地址，拒绝环回、私网、保留地址和 IPv4 映射绕过。
 */
export function publicAddress(address: string) {
  try {
    const ip = ipaddr.process(address);
    // 排除映射、私有、保留、多播和过渡地址段。
    return (
      ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3))
    );
  } catch {
    return false;
  }
}

/**
 * 解析公开网页入口，拒绝内嵌凭据、非标准端口和内网主机名。
 * 此检查不能替代 DNS 校验，实际连接与每次跳转仍需重复检查地址。
 */
export function webpageUrl(input: string) {
  if (input.length > 4096) throw new Error('网页链接过长');
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('请输入完整的 http:// 或 https:// 网页链接');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error('仅支持不含账号密码、使用标准端口的 HTTP 或 HTTPS 网页链接');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !publicAddress(host)) throw new Error('仅支持公开网页，不支持本机或内网地址');
  if (
    !isIP(host) &&
    (!host.includes('.') || /\.(localhost|local|internal|test|invalid)$/i.test(host))
  ) {
    throw new Error('仅支持公开网页，不支持本机或内网地址');
  }
  url.hash = '';
  return url;
}

/**
 * 从静态 HTML 中提取正文，不执行脚本。保留文章里的段落和表格，移除表单控件与导航。
 * 部分高校把文章放进 form 或 aside，清理时保留这些正文容器。
 */
export function extractWebText(html: string) {
  const $ = load(html);
  const title = $('title').first().text().trim().replace(/\s+/g, ' ').slice(0, 160);
  const contentSelector =
    '#js_content, .v_news_content, .TRS_Editor, [id^="vsb_content"], .wp_articlecontent, .article-content, .news-content, .notice-content, .subArticleCon';
  // 部分高校把正文嵌在 form 或 aside 中；保留正文容器，仅移除交互控件和无正文的导航区。
  $(
    'script, style, noscript, template, svg, canvas, iframe, input, select, textarea, button, [hidden], [aria-hidden="true"]',
  ).remove();
  $('nav, header, footer, aside, form').each((_, element) => {
    if (!$(element).is(contentSelector) && !$(element).find(contentSelector).length)
      $(element).remove();
  });
  $('[style]').each((_, element) => {
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($(element).attr('style') || ''))
      $(element).remove();
  });
  const candidates = (selector: string) =>
    $(selector)
      .toArray()
      .map((element) => $(element))
      .filter((element) => element.text().trim().length >= 80)
      .sort((a, b) => b.text().length - a.text().length)[0];
  let root = candidates(contentSelector) || candidates('article, main, [role="main"]');
  root ||= $('body');
  const linked = root.find('a').text().replace(/\s/g, '').length;
  const total = root.text().replace(/\s/g, '').length;
  if (total < 80 || linked > total * 0.6) throw new Error(unreadable);
  root.find('br').replaceWith('\n');
  root
    .find('p, div, section, article, h1, h2, h3, h4, h5, li, tr, ul, ol, table, blockquote')
    .each((_, element) => {
      $(element).prepend('\n').append('\n');
    });
  root.find('td, th').append('  ');
  const text = root
    .text()
    .replace(/\r/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > MAX_TEXT) throw new Error('网页正文超过 8 万字，请粘贴需要整理的通知正文');
  return { title, text };
}

/**
 * 解析并验证 DNS 后把本次连接固定到已检查的地址，防止解析结果切换。
 * 同时限制跳转、解压后体积、内容类型和下载时间，不下载网页引用的附件。
 */
async function download(url: URL, signal: AbortSignal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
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
  signal.throwIfAborted();
  if (!addresses.length || addresses.some((item) => !publicAddress(item.address)))
    throw new Error('仅支持公开网页，不支持本机或内网地址');
  const target = addresses.find((item) => item.family === 4) || addresses[0];
  // 实际连接固定到已验证地址，每次跳转也重新执行相同检查。
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise<{ location?: string; body?: Buffer; type?: string }>((resolve, reject) => {
    const options: https.RequestOptions & { autoSelectFamily: boolean } = {
      method: 'GET',
      agent: false,
      signal,
      autoSelectFamily: false,
      family: target.family,
      lookup: (_host, _options, callback) => callback(null, target.address, target.family),
      // 公开正文接口返回 JSON，需明确声明 Accept，避免接口返回 406。
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Zhiqi/1.0; NoticeReader)',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    };
    const request = transport.request(url, options, async (response) => {
      try {
        const status = response.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.destroy();
          resolve({ location: response.headers.location });
          return;
        }
        if (status < 200 || status >= 300)
          throw new Error(`网页返回 ${status}，请确认链接可以公开访问，或粘贴正文`);
        const type = response.headers['content-type'] || '';
        if (!/^(text\/(html|plain)|application\/(xhtml\+xml|json))(;|$)/i.test(type))
          throw new Error('该链接不是可读取的网页正文，PDF 或图片请下载后上传');
        if (Number(response.headers['content-length']) > MAX_BYTES)
          throw new Error('网页文件超过 4 MB，请改用粘贴正文');
        const encoding = response.headers['content-encoding'];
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
        let received = 0;
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_BYTES)
            response.destroy(new Error('网页文件超过 4 MB，请改用粘贴正文'));
        });
        if (decoder) response.on('error', (error) => decoder.destroy(error));
        const stream = decoder ? response.pipe(decoder) : response;
        const buffers: Buffer[] = [];
        let size = 0;
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > MAX_BYTES) throw new Error('网页文件超过 4 MB，请改用粘贴正文');
          buffers.push(Buffer.from(chunk));
        }
        resolve({ body: Buffer.concat(buffers), type });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    request.on('error', reject);
    request.end();
  });
}

/**
 * 读取可公开访问的页面并保存正文快照及最终链接。动态页面缺少正文时明确提示用户粘贴或上传。
 */
export async function readWebPage(input: string) {
  let url = webpageUrl(input);
  const signal = AbortSignal.timeout(25000);
  try {
    // This public Nuxt page loads its notice from a read-only public JSON endpoint.
    // Keep the adapter narrowly scoped; download still validates/pins DNS and bounds bytes.
    if (
      ['www.boxuegu.com', 'boxuegu.com'].includes(url.hostname) &&
      /^\/matchTrack\/detail\/?$/.test(url.pathname)
    ) {
      const id = url.searchParams.get('id');
      if (!id || !/^\d{1,12}$/.test(id)) throw new Error('比赛链接缺少有效赛道 ID');
      const api = new URL('https://gateway.boxuegu.com/portal-marketing/competition/track/detail');
      api.search = new URLSearchParams({ id, includeDetail: 'true' }).toString();
      const result = await download(api, signal);
      if (!result.body || result.location) throw new Error(unreadable);
      const payload = JSON.parse(result.body.toString('utf8'));
      if (payload.code !== 200 || typeof payload.data?.detailContent !== 'string')
        throw new Error('比赛平台未提供公开正文，请稍后重试');
      const extracted = extractWebText(
        `<html><body><main>${payload.data.detailContent}</main></body></html>`,
      );
      return {
        ...extracted,
        title: String(payload.data.name || '比赛通知').slice(0, 160),
        url: url.href,
        fetchedAt: new Date().toISOString(),
      };
    }
    for (let redirects = 0; redirects <= 4; redirects++) {
      const result = await download(url, signal);
      if (result.location) {
        url = webpageUrl(new URL(result.location, url).href);
        continue;
      }
      if (/application\/json/i.test(result.type || ''))
        throw new Error('该链接返回数据接口，请使用通知详情网页链接');
      const bytes = result.body!;
      const hint = result.type + ' ' + bytes.subarray(0, 2048).toString('latin1');
      const charset = hint.match(/charset\s*=\s*["']?([a-zA-Z0-9_-]+)/i)?.[1] || 'utf-8';
      let html: string;
      try {
        html = new TextDecoder(charset).decode(bytes);
      } catch {
        throw new Error('网页字符编码无法识别，请改用粘贴正文');
      }
      const extracted = result.type?.startsWith('text/plain')
        ? { title: '', text: html.trim() }
        : extractWebText(html);
      if (extracted.text.replace(/\s/g, '').length < 80) throw new Error(unreadable);
      if (extracted.text.length > MAX_TEXT)
        throw new Error('网页正文超过 8 万字，请粘贴需要整理的通知正文');
      return { ...extracted, url: url.href, fetchedAt: new Date().toISOString() };
    }
    throw new Error('网页跳转次数过多，请使用最终页面链接');
  } catch (error) {
    if (signal.aborted) throw new Error('网页读取超时，请稍后重试或粘贴正文');
    if (error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)) throw error;
    throw new Error('无法连接该网页，请确认链接可公开访问，或改用粘贴正文');
  }
}
