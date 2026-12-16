#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const required = [
  'pdfjs-dist/legacy/build/pdf.mjs',
  '@napi-rs/canvas',
  'tesseract.js',
  '@tesseract.js-data/chi_sim',
  '@tesseract.js-data/eng',
];

function missingPackages() {
  return required.filter((name) => {
    try {
      const resolved = require.resolve(name);
      if (name.startsWith('@tesseract.js-data/')) {
        const language = name.split('/').at(-1);
        return !require('node:fs').existsSync(
          path.join(path.dirname(resolved), '4.0.0', `${language}.traineddata.gz`),
        );
      }
      return false;
    } catch {
      return true;
    }
  });
}

let missing = missingPackages();
if (missing.length) {
  console.log('正在准备 PDF 文本解析与简体中文/英文 OCR 依赖……');
  const result = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
    stdio: 'inherit',
  });
  if (result.error || result.status !== 0) {
    console.error('自动准备失败。请在项目目录执行：npm install');
    process.exit(result.status || 1);
  }
  missing = missingPackages();
}

if (missing.length) {
  console.error(`仍缺少 PDF/OCR 运行依赖：${missing.join(', ')}`);
  console.error('请在项目目录执行：npm install');
  process.exit(1);
}

console.log('PDF 文本解析与本地中文/英文 OCR 已就绪。');
