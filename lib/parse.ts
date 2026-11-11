import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { completion, aiConfigured } from './ai';

const exec = promisify(execFile);
async function ocr(file: string) {
  try {
    const result = await exec('tesseract', [file, 'stdout', '-l', 'chi_sim+eng', '--psm', '3'], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
    return result.stdout.trim();
  } catch { throw new Error('图片识别失败，请检查图片清晰度或服务器 OCR 组件'); }
}
export async function parseFile(file: string, mime: string): Promise<{ pages: string[]; mode: 'text' | 'ocr' | 'vision' }> {
  if (mime === 'text/plain') return { pages: [(await readFile(file, 'utf8')).slice(0, 80000)], mode: 'text' };
  if (mime.startsWith('image/')) {
    if (aiConfigured() && process.env.AI_VISION_MODEL) {
      const data = await readFile(file);
      const text = await completion([{ role: 'user', content: [
        { type: 'text', text: '请逐行识别这张通知图片中的文字，保留表格内容与所有日期，模糊处标记待确认。仅返回识别正文。' },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } },
      ] }], false, process.env.AI_VISION_MODEL);
      return { pages: [text], mode: 'vision' };
    }
    return { pages: [await ocr(file)], mode: 'ocr' };
  }
  const temp = await mkdtemp(path.join(tmpdir(), 'zhiqi-'));
  try {
    const { stdout: info } = await exec('pdfinfo', [file], { timeout: 15000 });
    const count = Number(info.match(/Pages:\s+(\d+)/)?.[1]);
    if (!count || count > 20) throw new Error('PDF 需包含 1 至 20 页');
    const output = path.join(temp, 'text.txt');
    await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, output], { timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
    const text = await readFile(output, 'utf8');
    const pages = text.split('\f').slice(0, count);
    while (pages.length < count) pages.push('');
    let mode: 'text' | 'ocr' = 'text';
    for (let i = 0; i < count; i++) {
      if (pages[i].replace(/\s/g, '').length >= 15) continue;
      const prefix = path.join(temp, `page-${i + 1}`);
      await exec('pdftoppm', ['-f', String(i + 1), '-l', String(i + 1), '-scale-to', '2000', '-png', '-singlefile', file, prefix], { timeout: 30000 });
      pages[i] = await ocr(`${prefix}.png`);
      mode = 'ocr';
    }
    if (pages.join('').length > 80000) throw new Error('通知文字超过 8 万字，请分拆文件后重试');
    return { pages, mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('服务器需要安装 poppler-utils 才能解析 PDF');
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
