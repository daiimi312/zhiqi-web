import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { parsePdf } from '../lib/pdf.ts';
import { scannedPdf, textPdf } from './fixtures/pdf.ts';

test('PDF.js retains all 25 pages and over 80000 characters without Poppler', async () => {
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
});

test('PDF.js renders a scan-only PDF and bundled Chinese-English OCR reads its marker', async () => {
  const canvas = createCanvas(1600, 500);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 1600, 500);
  context.fillStyle = '#000000';
  context.font = 'bold 112px Arial';
  context.fillText('SCAN TEST 2026', 80, 280);
  const jpeg = canvas.toBuffer('image/jpeg', 95);
  const temp = await mkdtemp(path.join(tmpdir(), 'zhiqi-scan-test-'));
  try {
    const file = path.join(temp, 'scan.pdf');
    await writeFile(file, scannedPdf(jpeg, 1600, 500));
    const result = await parsePdf(file);
    assert.equal(result.pages.length, 1);
    assert.equal(result.mode, 'ocr');
    assert.match(result.pages[0].toUpperCase(), /SCAN\s*TEST\s*2026/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
