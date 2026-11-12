import { retrieve } from './retrieval.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Chunk, Field, NoticeDocument, Task } from './types.ts';

/**
 * 只标准化原文明示的单一日期或时刻，使用北京时间解释中文时刻。
 * 缺少年份、相对日期、多个日期或时间区间返回 undefined，交由用户确认；24:00 归入次日零点。
 */
export function normalizeDate(text: string): string | undefined {
  if ([...text.matchAll(/20\d{2}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2}/g)].length > 1) return;
  const match = text.match(/(20\d{2})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/);
  if (!match) return;
  const [, year, month, day] = match;
  const value = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return;
  const tail = text
    .slice(match.index! + match[0].length)
    .replace(/^\s*[（(](?:周|星期)[一二三四五六日天][）)]\s*/, '');
  // 区间不能悄悄变成截止日；缺少单一时刻时保留原文，等待用户选择。
  if (
    /^\s*(?:至|到|[-—–~～一])\s*\d/.test(tail) ||
    /^\s*(?:上午|下午|晚上|中午|凌晨)?\s*\d{1,2}\s*(?:[:：]\s*\d{2}|[时点](?:\s*\d{1,2}\s*分?)?)\s*(?:至|到|[-—–~～一])\s*\d/.test(
      tail,
    )
  )
    return;
  const time = tail.match(
    /^\s*(上午|下午|晚上|中午|凌晨)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|[时点](?:\s*(\d{1,2})\s*分?)?)/,
  );
  if (!time) return value;
  let hour = +time[2];
  const minute = +(time[3] || time[4] || 0);
  if (hour > 24 || minute > 59 || (hour === 24 && (minute !== 0 || time[1]))) return;
  if (/上午|凌晨|中午/.test(time[1] || '') && hour > 12) return;
  if (/下午|晚上|中午/.test(time[1] || '') && hour < 12) hour += 12;
  if (/上午|凌晨/.test(time[1] || '') && hour === 12) hour = 0;
  if (hour === 24) {
    parsed.setUTCDate(parsed.getUTCDate() + 1);
    return `${parsed.toISOString().slice(0, 10)}T00:00:00+08:00`;
  }
  return `${value}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`;
}
/**
 * 依据当前原文片段标记时间用途，不把报名、材料提交和评审当成同一个节点。
 */
export function classifyDate(text: string) {
  if (/报名/.test(text)) return '报名截止';
  if (/提交|交稿|交付|材料.*截止/.test(text)) return '材料提交截止';
  if (/评审|评选/.test(text)) return '评审时间';
  if (/比赛|活动|讲座|考试/.test(text)) return '活动时间';
  return '时间节点';
}
/**
 * 按原页码切分检索片段，优先在换行处截断，并保留重叠区。
 * 片段文本保持原样，后续可逐字验证引用，不把跨页拼接内容伪装成单页原文。
 */
export function splitChunks(document: NoticeDocument): Chunk[] {
  return document.pages.flatMap((page, index) => {
    const chunks: Chunk[] = [];
    for (let start = 0; start < page.length;) {
      let end = Math.min(start + 900, page.length);
      if (end < page.length) {
        const newline = page.lastIndexOf('\n', end);
        if (newline > start + 450) end = newline + 1;
      }
      const text = page.slice(start, end).trim();
      if (text)
        chunks.push({
          id: `${document.id}-${index + 1}-${chunks.length}`,
          documentId: document.id,
          page: index + 1,
          text,
        });
      if (end === page.length) break;
      start = Math.max(start + 1, end - 120);
    }
    return chunks;
  });
}
/**
 * 外部整理服务未启用或失败时的基础提取。只从原文行中识别日期、资格、材料和联系信息。
 * 所有输出均携带原始文件和页码，不为缺失内容补造结论。
 */
export function extractRules(document: NoticeDocument): Field[] {
  const fields: Field[] = [];
  document.pages.forEach((page, index) => {
    const lines = page
      .split(/[\n；;]/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const line of lines) {
      let type: Field['type'] = 'other';
      let label = '';
      const date = normalizeDate(line);
      if (
        (date && /截止|报名|提交|评审|比赛|活动|考试|讲座/.test(line)) ||
        /截止|报名时间|提交时间|评审时间|活动时间/.test(line)
      ) {
        type = 'date';
        label = classifyDate(line);
      } else if (/对象|资格|全日制|在校|年级|专业|同校|组队|学生组成/.test(line)) {
        type = 'eligibility';
        label = '参与条件';
      } else if (/材料|文档|视频|仓库|PDF|MP4|页数|分钟|README|证明|简历|申请表/.test(line)) {
        type = 'material';
        label = '材料要求';
      } else if (/联系|邮箱|https?:\/\//.test(line)) {
        type = 'contact';
        label = '联系与提交';
      }
      if (!label) continue;
      fields.push({
        id: createHash('sha256')
          .update(`${document.id}:${index}:${line}`)
          .digest('hex')
          .slice(0, 20),
        type,
        label,
        value: line.slice(0, 600),
        ...(date ? { date } : {}),
        source: {
          documentId: document.id,
          name: document.name,
          page: index + 1,
          quote: line.slice(0, 600),
        },
        confirmed: false,
      });
    }
  });
  return fields;
}
/**
 * 依据材料和时间字段生成未确认的待办。用 fieldId 避免重复生成，已有任务保持用户编辑和完成状态。
 * 只有唯一材料截止时间时才建议材料准备日期；建议日期与通知日期分别标记。
 */
export function draftTasks(fields: Field[], existing: Task[]): Task[] {
  const known = new Set(existing.map((task) => task.fieldId));
  const dates = fields.filter((field) => field.type === 'date' && /提交/.test(field.label));
  const uniqueDeadline = new Set(dates.map((field) => field.date).filter(Boolean));
  return fields
    .filter((field) => (field.type === 'material' || field.type === 'date') && !known.has(field.id))
    .map((field) => ({
      id: randomUUID(),
      title: field.type === 'date' ? `${field.label} · 请核对提交` : field.value,
      date:
        field.type === 'date'
          ? field.date || ''
          : uniqueDeadline.size === 1
            ? dates[0].date || ''
            : '',
      status: 'todo',
      source: field.source,
      fieldId: field.id,
      suggested: field.type !== 'date',
      confirmed: false,
    }));
}
export function rankChunks(question: string, chunks: Chunk[]) {
  return retrieve(question, chunks);
}
/**
 * 导出已确认且有日期的任务。全天事件的结束日期为次日，定时事件统一写成 UTC。
 * 事件 UID 取稳定任务 ID；转义换行与分隔符，并按 UTF-8 字节数折行，避免中文内容破坏 ICS 格式。
 */
export function calendar(tasks: Task[], title: string) {
  const escape = (value: string) =>
    value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Zhiqi//Campus Notice//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const task of tasks.filter((item) => item.confirmed && item.date)) {
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/.test(task.date))
      throw new Error('任务日期格式有误');
    const parsed = new Date(task.date.length === 10 ? `${task.date}T00:00:00Z` : task.date);
    if (Number.isNaN(parsed.getTime())) throw new Error('任务日期无效');
    const dateOnly = task.date.length === 10;
    if (dateOnly && parsed.toISOString().slice(0, 10) !== task.date)
      throw new Error('任务日期无效');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${task.id}@zhiqi`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}`,
    );
    if (dateOnly) {
      lines.push(`DTSTART;VALUE=DATE:${task.date.replace(/-/g, '')}`);
      parsed.setUTCDate(parsed.getUTCDate() + 1);
      lines.push(`DTEND;VALUE=DATE:${parsed.toISOString().slice(0, 10).replace(/-/g, '')}`);
    } else {
      lines.push(`DTSTART:${parsed.toISOString().replace(/[-:]|\.\d{3}/g, '')}`);
    }
    lines.push(
      `SUMMARY:${escape(task.title)}`,
      `DESCRIPTION:${escape(`${title}\n${task.suggested ? '准备日期建议，已由用户确认' : '通知时间，已由用户确认'}\n${task.source ? `${task.source.name} 第${task.source.page}页\n${task.source.quote}` : ''}`)}`,
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return (
    lines
      .map((line) => {
        let part = '';
        let count = 0;
        const folded: string[] = [];
        for (const char of line) {
          const length = Buffer.byteLength(char);
          if (count + length > 73) {
            folded.push(part);
            part = ' ';
            count = 1;
          }
          part += char;
          count += length;
        }
        folded.push(part);
        return folded.join('\r\n');
      })
      .join('\r\n') + '\r\n'
  );
}
