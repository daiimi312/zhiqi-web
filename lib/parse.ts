import { readFile } from 'node:fs/promises';
import { completion, aiConfigured } from './ai';
import { ocr, parsePdf } from './pdf';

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
  return parsePdf(file);
}
