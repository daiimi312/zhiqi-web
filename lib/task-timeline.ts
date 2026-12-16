import { z } from 'zod';
import { calendar, normalizeDate } from './core.ts';
import type { Field, Task, Workspace } from './types.ts';

export const taskPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(600).optional(),
    date: z.string().max(40).optional(),
    status: z.enum(['todo', 'doing', 'done']).optional(),
    confirmed: z.boolean().optional(),
    assigneeMemberId: z.string().uuid().nullable().optional(),
  })
  .strict();

export const fieldPatchSchema = z
  .object({
    value: z.string().trim().min(1).max(600),
    confirmed: z.boolean(),
  })
  .strict();

export function normalizeTimelineDate(value: string) {
  const date = value.trim();
  if (/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|[+-]\d\d:\d\d)$/.test(date)) {
    return normalizeDate(date.slice(0, 10)) && Number.isFinite(Date.parse(date)) ? date : undefined;
  }
  return normalizeDate(date.replace(/^(20\d\d-\d\d-\d\d)T/, '$1 '));
}

export function updateTimelineFromField(workspace: Workspace, field: Field) {
  if (field.type !== 'date') return;
  for (const task of workspace.tasks.filter((item) => item.fieldId === field.id)) {
    task.date = field.date ?? '';
    task.confirmed = field.confirmed;
  }
}

export function updateLinkedTask(
  workspace: Workspace,
  task: Task,
  patch: z.infer<typeof taskPatchSchema>,
) {
  const field = workspace.fields.find((item) => item.id === task.fieldId && item.type === 'date');
  const date = patch.date?.trim() ? normalizeTimelineDate(patch.date) : '';
  if (patch.date?.trim() && !date) throw new Error('任务日期无效');
  if (date) calendar([{ ...task, date, confirmed: true }], workspace.title);
  Object.assign(task, patch);
  if (patch.date !== undefined) task.date = date ?? '';
  if (!field) return;
  if (patch.date !== undefined) field.date = date || undefined;
  if (patch.confirmed !== undefined) field.confirmed = patch.confirmed;
  if (patch.date !== undefined || patch.confirmed !== undefined)
    updateTimelineFromField(workspace, field);
}

export function confirmLinkedTasks(workspace: Workspace) {
  for (const task of workspace.tasks) updateLinkedTask(workspace, task, { confirmed: true });
}
