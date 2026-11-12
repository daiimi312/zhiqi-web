import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 将参数数组形式的子进程调用转换成 Promise，不使用 shell 拼接命令。
const exec = promisify(execFile);
/**
 * 识别单页图片中的简体中文与英文，限制执行时间和输出体积。
 * 系统命令通过参数数组调用，文件名不参与 shell 拼接。
 */
export async function ocr(file: string) {
  try {
    // 识别简体中文和英文，最长等待 90 秒，最多接收 4 MiB 输出。
    const result = await exec('tesseract', [file, 'stdout', '-l', 'chi_sim+eng', '--psm', '3'], {
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
    });
    // 识别结果去掉首尾空白后作为单页正文返回。
    return result.stdout.trim();
  } catch {
    // 识别组件异常统一转换成可展示的错误提示。
    throw new Error('图片识别失败，请检查图片清晰度或服务器 OCR 组件');
  }
}

/**
 * 先按页提取 PDF 文字，仅对文字稀少的页转成图片识别。
 * 原始页序始终保留，临时图片逐页清理；任意错误都会进入 finally 删除整个临时目录。
 */
export async function parsePdf(file: string): Promise<{ pages: string[]; mode: 'text' | 'ocr' }> {
  // 每份 PDF 使用独立临时目录存放文本和逐页图片。
  const temp = await mkdtemp(path.join(tmpdir(), 'zhiqi-'));
  try {
    // 先读取 PDF 元信息，最多等待十五秒。
    const { stdout: info } = await exec('pdfinfo', [file], { timeout: 15000 });
    // 从元信息中取得真实页数，不在这里限制总页数。
    const count = Number(info.match(/Pages:\s+(\d+)/)?.[1]);
    // 无法取得有效页数时拒绝继续解析。
    if (!Number.isSafeInteger(count) || count < 1)
      throw new Error('无法读取 PDF 页数，请检查文件是否有效或已加密');
    // 文字提取结果写入本次解析专用的临时文件。
    const output = path.join(temp, 'text.txt');
    // 按原布局导出 UTF-8 文字，保留表格和页面分隔信息。
    await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, output], { timeout: 120000 });
    // 读取提取工具生成的文字内容。
    const text = await readFile(output, 'utf8');
    // 使用换页符还原页序，只保留元信息声明的页数。
    const pages = text.split('\f').slice(0, count);
    // 补齐缺失的空白页，保证引用页码不会因空页移动。
    while (pages.length < count) pages.push('');
    // 默认视为文本 PDF，任意一页用到 OCR 后再更新标记。
    let mode: 'text' | 'ocr' = 'text';
    // 遍历全部页，不能只识别前几页。
    for (let i = 0; i < count; i++) {
      // 已有足够文字的页面直接保留，只对文字稀少的页面补识别。
      if (pages[i].replace(/\s/g, '').length >= 15) continue;
      // 用原始页码命名临时图片，便于把结果写回正确页面。
      const prefix = path.join(temp, `page-${i + 1}`);
      try {
        // 仅将当前页渲染为最长边 2000 像素的 PNG，避免一次生成整份文档图片。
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
        // 识别结果写回原位置，不改变页面顺序。
        pages[i] = await ocr(`${prefix}.png`);
        // 记录本次 PDF 至少有一页使用了图片文字识别。
        mode = 'ocr';
      } finally {
        // 当前页处理结束立刻删除图片，降低长文档临时磁盘占用。
        await rm(`${prefix}.png`, { force: true });
      }
    }
    // 返回全部文字页和最终识别方式。
    return { pages, mode };
  } catch (error) {
    // 系统找不到解析工具时，提供安装 Poppler 的具体提示。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('服务器需要安装 poppler-utils 才能解析 PDF');
    // 其他解析错误保留原始异常，交给接口层处理。
    throw error;
  } finally {
    // 任何退出路径都清理整份文档的临时目录。
    await rm(temp, { recursive: true, force: true });
  }
}
