import type { Field } from './types.ts';

/**
 * 重新整理时按类型、标签、页码和引文匹配旧字段，一条旧记录只能被复用一次。
 * 用户已确认的内容优先保留，即使本次提取遗漏也不能无声删除，待办状态不在这里改写。
 */
export function reconcileFields(previous: Field[], extracted: Field[]): Field[] {
  // 把类型、标签、页码和去空白后的引文组合成稳定匹配键。
  const key = (field: Field) =>
    JSON.stringify([
      field.type,
      field.label,
      field.source.page,
      field.source.quote.replace(/\s/g, ''),
    ]);
  // 先按旧字段 ID 去重，避免相同旧记录被追加多次。
  const unique = [...new Map(previous.map((field) => [field.id, field])).values()];
  // 记录已经复用的旧 ID，每条旧记录只能匹配一次。
  const used = new Set<string>();
  // 逐条处理本次重新识别的要求。
  const result = extracted.map((field) => {
    // 一条旧要求只能匹配一次；相同引用下的不同条件必须保留不同 ID，避免 React 复用错误行。
    const old = unique.find((item) => !used.has(item.id) && key(item) === key(field));
    // 没有对应旧要求时保留新字段及其新 ID。
    if (!old) return field;
    // 标记旧记录已经匹配，后面的字段不能再次使用它。
    used.add(old.id);
    // 人工已确认的内容原样保留，未确认内容更新但继续使用旧 ID。
    return old.confirmed ? old : { ...field, id: old.id };
  });
  // 本次遗漏的已确认要求仍追加回来，不能因重新整理而静默丢失。
  return [...result, ...unique.filter((field) => field.confirmed && !used.has(field.id))];
}
