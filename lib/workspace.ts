import { randomUUID } from 'node:crypto';
import type { Workspace } from './types';

export function newWorkspace(title: string): Workspace {
  // 新事项保持空白，只保存用户实际导入的通知。
  return {
    id: randomUUID(),
    title,
    category: '校园事项',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    documents: [],
    fields: [],
    tasks: [],
    messages: [],
    extractionMode: 'rules',
  };
}
