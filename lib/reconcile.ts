import type { Field } from './types.ts';

/**
 * 重新整理时按类型、标签、页码和引文匹配旧字段，一条旧记录只能被复用一次。
 * 用户已确认的内容优先保留，即使本次提取遗漏也不能无声删除，待办状态不在这里改写。
 */
export function reconcileFields(previous: Field[], extracted: Field[]): Field[] {
  const key = (field: Field) =>
    JSON.stringify([
      field.type,
      field.label,
      field.source.page,
      field.source.quote.replace(/\s/g, ''),
    ]);
  const unique = [...new Map(previous.map((field) => [field.id, field])).values()];
  const used = new Set<string>();
  const result = extracted.map((field) => {
    // 一条旧要求只能匹配一次；相同引用下的不同条件必须保留不同 ID，避免 React 复用错误行。
    const old = unique.find((item) => !used.has(item.id) && key(item) === key(field));
    if (!old) return field;
    used.add(old.id);
    return old.confirmed ? old : { ...field, id: old.id };
  });
  return [...result, ...unique.filter((field) => field.confirmed && !used.has(field.id))];
}
