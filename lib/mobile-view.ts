import type { Workspace } from './types.ts';
import { P1Error, workspaceAccess } from './p1.ts';
// 手机详情不一次传输整份 PDF 正文；引用页单独经过归属校验读取。
export function mobileWorkspace(item: Workspace) {
  return {
    ...item,
    documents: item.documents.map((doc) => ({
      ...doc,
      pages: [],
      pageCount: doc.pages.length,
    })),
  };
}

/** 只为事项 owner/member 提供指定原文页，不返回文件存储路径或整篇页数组。 */
export async function mobileWorkspacePage(
  workspaceId: string,
  documentId: string,
  page: number,
  userId: string,
) {
  const { workspace } = await workspaceAccess(workspaceId, userId);
  const document = workspace.documents.find((entry) => entry.id === documentId);
  if (!document || !Number.isInteger(page) || page < 1 || page > document.pages.length)
    throw new P1Error('原文页不存在', 404);
  return {
    document: {
      id: document.id,
      name: document.name,
      mime: document.mime,
      mode: document.mode,
      sourceKind: document.sourceKind,
      createdAt: document.createdAt,
      pageCount: document.pages.length,
    },
    page,
    text: document.pages[page - 1],
  };
}
