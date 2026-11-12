import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
/**
 * 识别单页图片中的简体中文与英文，限制执行时间和输出体积。
 * 系统命令通过参数数组调用，文件名不参与 shell 拼接。
 */
export async function ocr(file: string) {
  try {
    const result = await exec('tesseract', [file, 'stdout', '-l', 'chi_sim+eng', '--psm', '3'], {
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch {
    throw new Error('图片识别失败，请检查图片清晰度或服务器 OCR 组件');
  }
}

/**
 * 先按页提取 PDF 文字，仅对文字稀少的页转成图片识别。
 * 原始页序始终保留，临时图片逐页清理；任意错误都会进入 finally 删除整个临时目录。
 */
export async function parsePdf(file: string): Promise<{ pages: string[]; mode: 'text' | 'ocr' }> {
  const temp = await mkdtemp(path.join(tmpdir(), 'zhiqi-'));
  try {
    const { stdout: info } = await exec('pdfinfo', [file], { timeout: 15000 });
    const count = Number(info.match(/Pages:\s+(\d+)/)?.[1]);
    if (!Number.isSafeInteger(count) || count < 1)
      throw new Error('无法读取 PDF 页数，请检查文件是否有效或已加密');
    const output = path.join(temp, 'text.txt');
    await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, output], { timeout: 120000 });
    const text = await readFile(output, 'utf8');
    const pages = text.split('\f').slice(0, count);
    while (pages.length < count) pages.push('');
    let mode: 'text' | 'ocr' = 'text';
    for (let i = 0; i < count; i++) {
      if (pages[i].replace(/\s/g, '').length >= 15) continue;
      const prefix = path.join(temp, `page-${i + 1}`);
      try {
        await exec(
          'pdftoppm',
          [
            '-f',
            String(i + 1),
            '-l',
            String(i + 1),
            '-scale-to',
            '2000',
            '-png',
            '-singlefile',
            file,
            prefix,
          ],
          { timeout: 30000 },
        );
        pages[i] = await ocr(`${prefix}.png`);
        mode = 'ocr';
      } finally {
        await rm(`${prefix}.png`, { force: true });
      }
    }
    return { pages, mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('服务器需要安装 poppler-utils 才能解析 PDF');
    throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
