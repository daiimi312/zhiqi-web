import { randomUUID } from 'node:crypto';
import type { Workspace } from './types';

export function newWorkspace(title: string): Workspace {
  // 新事项保持空白，只保存用户实际导入的通知。
  return {
    // 为事项生成独立 ID，不用标题作为唯一标识。
    id: randomUUID(),
    // 保存用户输入的事项名称。
    title,
    // 设置新事项的初始分类。
    category: '校园事项',
    // 记录事项创建时间，统一使用 ISO 时间字符串。
    createdAt: new Date().toISOString(),
    // 初始化最近更新时间，后续每次保存都会刷新。
    updatedAt: new Date().toISOString(),
    // 原始通知列表初始为空，等待用户真实导入。
    documents: [],
    // 提取要求列表初始为空，不添加示例条件。
    fields: [],
    // 行动清单初始为空，后续根据已确认要求生成。
    tasks: [],
    // 问答历史初始为空，且只保存在当前事项内。
    messages: [],
    // 尚未调用整理服务时使用规则处理标记。
    extractionMode: 'rules',
  };
}
