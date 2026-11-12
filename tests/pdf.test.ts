import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parsePdf } from '../lib/pdf.ts';
import { textPdf } from './fixtures/pdf.ts';

let poppler = true;
try {
  for (const tool of ['pdfinfo', 'pdftotext']) execFileSync(tool, ['-v'], { stdio: 'ignore' });
} catch {
  poppler = false;
}

test(
  'PDF parsing retains all 25 pages and over 80000 characters, including the last page',
  { skip: poppler ? false : 'Requires Poppler; also run on the deployment server' },
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'zhiqi-pdf-test-'));
    try {
      const file = path.join(temp, 'long.pdf');
      const pages = Array.from({ length: 25 }, (_, i) =>
        Array.from(
          { length: 55 },
          (_, line) =>
            `Page ${i + 1} line ${line + 1}: This synthetic reference paragraph is retained in full for extraction.`,
        ),
      );
      pages[24].push('Final submission deadline: 2026-12-31. Final-page verification marker.');
      await writeFile(file, textPdf(pages));
      const result = await parsePdf(file);
      assert.equal(result.pages.length, 25);
      assert.equal(result.mode, 'text');
      assert.ok(result.pages.join('').length > 80000);
      for (let i = 0; i < 25; i++) assert.ok(result.pages[i].includes(`Page ${i + 1} line 55:`));
      assert.match(result.pages[24], /Final-page verification marker/);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
);
