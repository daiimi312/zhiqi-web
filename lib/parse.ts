import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { completion, aiConfigured } from './ai.ts';
import { currentModel } from './model-runtime.ts';
import { ocr, parsePdf } from './pdf.ts';

async function parseTemporary(
  file: string,
  data: Buffer,
  mime: string,
): Promise<{ pages: string[]; mode: 'text' | 'ocr' | 'vision' }> {
  // 文件体积已在上传入口校验；完整保留正文，不能悄悄丢弃长 TXT 的末尾要求。
  // 后续整理模块会自行分批，原文与检索索引都应使用同一份完整内容。
  if (mime === 'text/plain') return { pages: [data.toString('utf8')], mode: 'text' };
  // 图片优先尝试已配置的图片识别服务，失败后转本地 OCR。
  if (mime.startsWith('image/')) {
    // 只有接口密钥和图片模型都已配置时才发起远程图片识别。
    if (aiConfigured() && currentModel().visionModel) {
      try {
        // 把通知图片与保留日期、表格的识别要求一起提交，只接收识别正文。
        const text = await completion(
          [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: '请逐行识别这张通知图片中的文字，保留表格内容与所有日期，模糊处标记待确认。仅返回识别正文。',
                },
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:${mime};base64,${data.toString('base64')}`,
                  },
                },
              ],
            },
          ],
          false,
          currentModel().visionModel,
        );
        // 单张图片按一页返回，并保留识别来源标记。
        return { pages: [text], mode: 'vision' };
      } catch {
        /* 图片服务不可用时继续使用本地文字识别。 */
      }
    }
    // 远程识别未启用或失败时，从临时图片文件读取本地识别结果。
    return { pages: [await ocr(file)], mode: 'ocr' };
  }
  // 其余已被接口验证的文件类型按 PDF 处理。
  return parsePdf(file);
}

/**
 * 将上传字节写入权限受限的临时文件，按已验证的 MIME 类型解析。
 * 解析结果只返回文字页与识别方式，临时原文件无论成功失败都会删除。
 */
export async function parseFile(data: Buffer, mime: string) {
  // 为每次上传创建独立临时目录，避免不同用户文件互相覆盖。
  const dir = await mkdtemp(path.join(tmpdir(), 'zhiqi-'));
  // 临时文件名由服务器固定，不直接使用用户上传的文件名。
  const file = path.join(dir, 'notice');
  try {
    // 把上传字节写入仅当前系统用户可读写的文件。
    await writeFile(file, data, { mode: 0o600 });
    // 等待解析完成再退出 try，确保 finally 不会过早删除文件。
    return await parseTemporary(file, data, mime);
  } finally {
    // 无论识别成功还是失败，都删除临时原文件与目录。
    await rm(dir, { recursive: true, force: true });
  }
}
