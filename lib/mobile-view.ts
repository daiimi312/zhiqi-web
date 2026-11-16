import type { Workspace } from './types.ts';
// 手机详情不一次传输整份 PDF 正文；引用页单独经过归属校验读取。
export function mobileWorkspace(item: Workspace) {
  return {
    ...item,
    documents: item.documents.map((doc) => ({ ...doc, pages: [], pageCount: doc.pages.length })),
  };
}
