import type { Field } from './types.ts';

export function reconcileFields(previous: Field[], extracted: Field[]): Field[] {
  const key = (field: Field) => JSON.stringify([field.type, field.label, field.source.page, field.source.quote.replace(/\s/g, '')]);
  const unique = [...new Map(previous.map(field => [field.id, field])).values()];
  const used = new Set<string>();
  const result = extracted.map(field => {
    // 一条旧要求只能匹配一次；相同引用下的不同条件必须保留不同 ID，避免 React 复用错误行。
    const old = unique.find(item => !used.has(item.id) && key(item) === key(field));
    if (!old) return field;
    used.add(old.id);
    return old.confirmed ? old : { ...field, id: old.id };
  });
  return [...result, ...unique.filter(field => field.confirmed && !used.has(field.id))];
}
