import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createWorker } from 'tesseract.js';

const projectNodeModules = path.resolve(process.cwd(), 'node_modules');
const languageDataPath = (language: string) => {
  return path.join(
    projectNodeModules,
    '@tesseract.js-data',
    language,
    '4.0.0',
    `${language}.traineddata.gz`,
  );
};

async function createOcrWorker() {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'zhiqi-ocr-'));
  try {
    await Promise.all(
      ['chi_sim', 'eng'].map(async (language) => {
        const compressed = await readFile(languageDataPath(language));
        await writeFile(
          path.join(dataDirectory, `${language}.traineddata`),
          gunzipSync(compressed),
          {
            mode: 0o600,
          },
        );
      }),
    );
    const worker = await createWorker('chi_sim+eng', 1, {
      langPath: dataDirectory,
      cachePath: dataDirectory,
      gzip: false,
    });
    return { worker, dataDirectory };
  } catch (error) {
    await rm(dataDirectory, { recursive: true, force: true });
    throw error;
  }
}

/** 使用随 npm 安装的 Tesseract.js 与本地简体中文/英文模型识别图片。 */
export async function ocr(file: string) {
  let ocrRuntime: Awaited<ReturnType<typeof createOcrWorker>> | undefined;
  try {
    ocrRuntime = await createOcrWorker();
    const result = await ocrRuntime.worker.recognize(file);
    return result.data.text.trim();
  } catch {
    throw new Error('图片识别失败，请检查清晰度并确认已完成 npm install');
  } finally {
    await ocrRuntime?.worker.terminate();
    if (ocrRuntime) await rm(ocrRuntime.dataDirectory, { recursive: true, force: true });
  }
}

function pageText(items: { str?: string; hasEOL?: boolean }[]) {
  return items
    .map((item) => `${item.str || ''}${item.hasEOL ? '\n' : ' '}`)
    .join('')
    .trim();
}

/**
 * 用 PDF.js 提取文本，只有文字不足的页面才渲染并用随包的 Tesseract 模型识别。
 * 不依赖 Poppler、Homebrew、系统 OCR 工具或外部下载。
 */
export async function parsePdf(file: string): Promise<{ pages: string[]; mode: 'text' | 'ocr' }> {
  const data = await readFile(file);
  let document: Awaited<ReturnType<typeof pdfjs.getDocument>['promise']> | undefined;
  let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;
  let ocrRuntime: Awaited<ReturnType<typeof createOcrWorker>> | undefined;
  try {
    loadingTask = pdfjs.getDocument({
      data: new Uint8Array(data),
      useSystemFonts: true,
    });
    document = await loadingTask.promise;
    if (!Number.isSafeInteger(document.numPages) || document.numPages < 1)
      throw new Error('无法读取 PDF 页数，请检查文件是否有效或已加密');

    const pages: string[] = [];
    let mode: 'text' | 'ocr' = 'text';
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      let text = pageText(content.items as { str?: string; hasEOL?: boolean }[]);
      if (text.replace(/\s/g, '').length < 15) {
        mode = 'ocr';
        ocrRuntime ||= await createOcrWorker();
        const baseViewport = page.getViewport({ scale: 1 });
        const scale = 2000 / Math.max(baseViewport.width, baseViewport.height);
        const viewport = page.getViewport({ scale });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        const context = canvas.getContext('2d');
        await page.render({
          canvas: canvas as unknown as HTMLCanvasElement,
          canvasContext: context as never,
          viewport,
        }).promise;
        const recognized = await ocrRuntime.worker.recognize(canvas.toDataURL('image/png'));
        text = recognized.data.text.trim();
      }
      pages.push(text);
      page.cleanup();
    }
    return { pages, mode };
  } catch (error) {
    if (error instanceof Error && /password|encrypted/i.test(error.message))
      throw new Error('无法读取 PDF 页数，请检查文件是否有效或已加密');
    throw error;
  } finally {
    await ocrRuntime?.worker.terminate();
    if (ocrRuntime) await rm(ocrRuntime.dataDirectory, { recursive: true, force: true });
    await loadingTask?.destroy();
  }
}
