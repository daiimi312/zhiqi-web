import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { completion, aiConfigured } from './ai';
import { ocr, parsePdf } from './pdf';

async function parseTemporary(file: string, data: Buffer, mime: string): Promise<{ pages: string[]; mode: 'text' | 'ocr' | 'vision' }> {
  if (mime === 'text/plain') return { pages: [data.toString('utf8').slice(0, 80000)], mode: 'text' };
  if (mime.startsWith('image/')) {
    if (aiConfigured() && process.env.AI_VISION_MODEL) {
      try {
      const text = await completion([{ role: 'user', content: [
        { type: 'text', text: '请逐行识别这张通知图片中的文字，保留表格内容与所有日期，模糊处标记待确认。仅返回识别正文。' },
        { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } },
      ] }], false, process.env.AI_VISION_MODEL);
      return { pages: [text], mode: 'vision' };
      } catch { /* Keep image import usable when the optional vision service is unavailable. */ }
    }
    return { pages: [await ocr(file)], mode: 'ocr' };
  }
  return parsePdf(file);
}

export async function parseFile(data: Buffer, mime: string) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zhiqi-'));
  const file = path.join(dir, 'notice');
  try { await writeFile(file, data, { mode: 0o600 }); return await parseTemporary(file, data, mime); }
  finally { await rm(dir, { recursive: true, force: true }); }
}
