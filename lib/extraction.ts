// 每个片段同时保存原始页码和正文，分批后仍能回查原页。
export type PagePart = { page: number; text: string };

// 分批只约束请求大小；文件会处理到最后一页，重叠区用于保留跨片段事实。
/**
 * 把各页分配到请求预算内，每个片段携带原始页码并保留边界重叠。
 * 预算限制单次请求，不限制文件总长度；超过预算的长页会继续切分直到末尾。
 */
export function extractionBatches(pages: string[], budget = 12000): PagePart[][] {
  // 请求预算过小时无法保留合理上下文，直接拒绝不合理配置。
  if (budget < 1000) throw new Error('Extraction batch budget is too small');
  // 收集已经分配好的全部请求批次。
  const batches: PagePart[][] = [];
  // 记录当前批次的片段列表和已占字符预算。
  let batch: PagePart[] = [],
    // 新批次的字符计数从零开始。
    size = 0;
  // 为片段页码等结构信息预留四十个字符。
  const maximum = budget - 40;
  // 按原始页序处理，index 加一就是用户看到的页码。
  pages.forEach((page, index) => {
    // 长页继续切片直到末尾，不能因单页过长丢弃后半部分。
    for (let start = 0; start < page.length;) {
      // 当前片段先取不超过预算的最大长度。
      let end = Math.min(start + maximum, page.length);
      if (end < page.length) {
        // 尽量向前找到换行位置，减少把一句要求切在中间。
        const newline = page.lastIndexOf('\n', end);
        // 只有换行位于后半段时才采用它，避免切出过短片段。
        if (newline > start + maximum / 2) end = newline + 1;
      }
      // 保存片段正文及原页码，页码不使用批次序号替代。
      const part = { page: index + 1, text: page.slice(start, end) };
      // 达到六个片段或超出字符预算前，先结束当前批次。
      if (batch.length && (batch.length >= 6 || size + part.text.length + 40 > budget)) {
        // 保存当前已装满的批次。
        batches.push(batch);
        // 为下一批次重新建立片段列表。
        batch = [];
        // 新批次的字符计数从零开始。
        size = 0;
      }
      // 把当前片段加入本批次。
      batch.push(part);
      // 正文长度与结构预留一起计入预算。
      size += part.text.length + 40;
      // 当前页已经处理到末尾时停止切分。
      if (end === page.length) break;
      // 下一片段回退二百个字符，保留跨边界要求的上下文。
      start = end - 200;
    }
  });
  // 循环结束后保存尚未装满的最后一批。
  if (batch.length) batches.push(batch);
  // 一次返回覆盖全部页面的批次列表。
  return batches;
}
