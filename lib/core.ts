import { createHash, randomUUID } from 'node:crypto';
import type { Chunk, Field, NoticeDocument, Task } from './types.ts';

export function normalizeDate(text: string): string | undefined {
  if ([...text.matchAll(/20\d{2}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2}/g)].length > 1) return;
  const match = text.match(/(20\d{2})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/);
  if (!match) return;
  const [, year, month, day] = match;
  const value = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return;
  const time = text.slice(match.index! + match[0].length).match(/^\s*(\d{1,2})[:：](\d{2})/);
  if (!time) return value;
  if (+time[1] > 23 || +time[2] > 59) return;
  return `${value}T${time[1].padStart(2, '0')}:${time[2]}:00+08:00`;
}
export function classifyDate(text: string) {
  if (/报名/.test(text)) return '报名截止';
  if (/提交|交稿|交付|材料.*截止/.test(text)) return '材料提交截止';
  if (/评审|评选/.test(text)) return '评审时间';
  if (/比赛|活动|讲座|考试/.test(text)) return '活动时间';
  return '时间节点';
}
export function splitChunks(document: NoticeDocument): Chunk[] {
  return document.pages.flatMap((page, index) => {
    const parts: string[] = [];
    let text = '';
    for (const line of page.split('\n')) {
      if (text.length + line.length > 700 && text) { parts.push(text); text = ''; }
      text += `${line}\n`;
    }
    if (text.trim()) parts.push(text);
    return parts.map((part, i) => ({ id: `${document.id}-${index + 1}-${i}`, documentId: document.id, page: index + 1, text: part.trim() }));
  });
}
export function extractRules(document: NoticeDocument): Field[] {
  const fields: Field[] = [];
  document.pages.forEach((page, index) => {
    const lines = page.split(/[\n；;]/).map(line => line.trim()).filter(Boolean);
    for (const line of lines) {
      let type: Field['type'] = 'other';
      let label = '';
      const date = normalizeDate(line);
      if ((date && /截止|报名|提交|评审|比赛|活动|考试|讲座/.test(line)) || /截止|报名时间|提交时间|评审时间|活动时间/.test(line)) { type = 'date'; label = classifyDate(line); }
      else if (/对象|资格|全日制|在校|年级|专业|同校|组队|学生组成/.test(line)) { type = 'eligibility'; label = '参与条件'; }
      else if (/材料|文档|视频|仓库|PDF|MP4|页数|分钟|README|证明|简历|申请表/.test(line)) { type = 'material'; label = '材料要求'; }
      else if (/联系|邮箱|https?:\/\//.test(line)) { type = 'contact'; label = '联系与提交'; }
      if (!label) continue;
      fields.push({ id: createHash('sha256').update(`${document.id}:${index}:${line}`).digest('hex').slice(0, 20), type, label,
        value: line.slice(0, 600), ...(date ? { date } : {}),
        source: { documentId: document.id, name: document.name, page: index + 1, quote: line.slice(0, 600) }, confirmed: false });
    }
  });
  return fields.slice(0, 60);
}
export function draftTasks(fields: Field[], existing: Task[]): Task[] {
  const known = new Set(existing.map(task => task.fieldId));
  const dates = fields.filter(field => field.type === 'date' && /提交/.test(field.label));
  const uniqueDeadline = new Set(dates.map(field => field.date).filter(Boolean));
  return fields.filter(field => (field.type === 'material' || field.type === 'date') && !known.has(field.id)).map(field => ({
    id: randomUUID(), title: field.type === 'date' ? `${field.label} · 请核对提交` : field.value,
    date: field.type === 'date' ? field.date || '' : uniqueDeadline.size === 1 ? dates[0].date || '' : '',
    status: 'todo', source: field.source, fieldId: field.id, suggested: field.type !== 'date', confirmed: false,
  }));
}
export function rankChunks(question: string, chunks: Chunk[]) {
  const clean = question.replace(/[\s，。？！、,.?!]/g, '').toLowerCase();
  const tokens = new Set(Array.from({ length: Math.max(0, clean.length - 1) }, (_, i) => clean.slice(i, i + 2)));
  const hints = [
    [/资格|参加|参与|条件/, /对象|资格|全日制|在校|年级|同校|组队/],
    [/时间|什么时候|几号|截止/, /截止|日期|报名|提交/],
    [/材料|准备|缺什么/, /材料|文档|视频|仓库|PDF|README/],
    [/视频/, /视频|分钟|MP4|1080/],
  ] as const;
  return chunks.map(chunk => {
    let score = 0;
    const text = chunk.text.toLowerCase();
    for (const token of tokens) if (text.includes(token)) score += 1;
    for (const [query, terms] of hints) if (query.test(question) && terms.test(text)) score += 3;
    return { ...chunk, score };
  }).filter(chunk => chunk.score > 0).sort((a, b) => b.score - a.score).slice(0, 6);
}
export function calendar(tasks: Task[], title: string) {
  const escape = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Zhiqi//Campus Notice//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  for (const task of tasks.filter(item => item.confirmed && item.date)) {
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/.test(task.date)) throw new Error('任务日期格式有误');
    const parsed = new Date(task.date.length === 10 ? `${task.date}T00:00:00Z` : task.date);
    if (Number.isNaN(parsed.getTime())) throw new Error('任务日期无效');
    const dateOnly = task.date.length === 10;
    if (dateOnly && parsed.toISOString().slice(0, 10) !== task.date) throw new Error('任务日期无效');
    lines.push('BEGIN:VEVENT', `UID:${task.id}@zhiqi`, `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}`);
    if (dateOnly) {
      lines.push(`DTSTART;VALUE=DATE:${task.date.replace(/-/g, '')}`);
      parsed.setUTCDate(parsed.getUTCDate() + 1);
      lines.push(`DTEND;VALUE=DATE:${parsed.toISOString().slice(0, 10).replace(/-/g, '')}`);
    } else {
      lines.push(`DTSTART:${parsed.toISOString().replace(/[-:]|\.\d{3}/g, '')}`);
    }
    lines.push(`SUMMARY:${escape(task.title)}`, `DESCRIPTION:${escape(`${title}\n${task.suggested ? '准备日期建议，已由用户确认' : '通知时间，已由用户确认'}\n${task.source ? `${task.source.name} 第${task.source.page}页\n${task.source.quote}` : ''}`)}`, 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(line => {
    let part = ''; let count = 0; const folded: string[] = [];
    for (const char of line) {
      const length = Buffer.byteLength(char);
      if (count + length > 73) { folded.push(part); part = ' '; count = 1; }
      part += char; count += length;
    }
    folded.push(part); return folded.join('\r\n');
  }).join('\r\n') + '\r\n';
}
