export type PagePart = { page: number; text: string };

// 分批只约束请求大小；文件会处理到最后一页，重叠区用于保留跨片段事实。
/**
 * 把各页分配到请求预算内，每个片段携带原始页码并保留边界重叠。
 * 预算限制单次请求，不限制文件总长度；超过预算的长页会继续切分直到末尾。
 */
export function extractionBatches(pages: string[], budget = 12000): PagePart[][] {
  if (budget < 1000) throw new Error('Extraction batch budget is too small');
  const batches: PagePart[][] = [];
  let batch: PagePart[] = [],
    size = 0;
  const maximum = budget - 40;
  pages.forEach((page, index) => {
    for (let start = 0; start < page.length;) {
      let end = Math.min(start + maximum, page.length);
      if (end < page.length) {
        const newline = page.lastIndexOf('\n', end);
        if (newline > start + maximum / 2) end = newline + 1;
      }
      const part = { page: index + 1, text: page.slice(start, end) };
      if (batch.length && (batch.length >= 6 || size + part.text.length + 40 > budget)) {
        batches.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(part);
      size += part.text.length + 40;
      if (end === page.length) break;
      start = end - 200;
    }
  });
  if (batch.length) batches.push(batch);
  return batches;
}
