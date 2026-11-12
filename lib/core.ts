import { retrieve } from './retrieval.ts';
import { isEligibilityText, noticeStatements } from './notice-rules.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { Chunk, Field, NoticeDocument, Task } from './types.ts';

/**
 * 只标准化原文明示的单一日期或时刻，使用北京时间解释中文时刻。
 * 缺少年份、相对日期、多个日期或时间区间返回 undefined，交由用户确认；24:00 归入次日零点。
 */
export function normalizeDate(text: string): string | undefined {
  // 一段出现多个完整日期时不自动挑选其中一个，交给用户核对。
  if ([...text.matchAll(/20\d{2}\s*[年./-]\s*\d{1,2}\s*[月./-]\s*\d{1,2}/g)].length > 1) return;
  // 只识别原文明示的四位年份、月份和日期，不猜测缺失年份。
  const match = text.match(/(20\d{2})\s*[年./-]\s*(\d{1,2})\s*[月./-]\s*(\d{1,2})\s*日?/);
  // 未找到完整日期时不生成标准化时间。
  if (!match) return;
  // 分别取得年份、月份和日，保留原文实际数字。
  const [, year, month, day] = match;
  // 把日期格式化为 YYYY-MM-DD，月份和日补齐两位。
  const value = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  // 先用 UTC 零点检查日期是否合法，避免本机时区影响检查。
  const parsed = new Date(`${value}T00:00:00Z`);
  // 拒绝不存在的日期及被日期对象自动进位的输入，例如二月三十日。
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return;
  // 读取日期后的时刻描述，并去掉可选的星期说明。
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
  // 在日期后识别中文时段和具体时分，不从段落其他位置随意取时间。
  const time = tail.match(
    /^\s*(上午|下午|晚上|中午|凌晨)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{2})|[时点](?:\s*(\d{1,2})\s*分?)?)/,
  );
  // 原文只有日期时保留日期精度，不补造零点或截止时刻。
  if (!time) return value;
  // 把原文小时转换成数字，稍后处理上午和下午。
  let hour = +time[2];
  // 兼容冒号和中文时分写法，没有分钟时按整点处理。
  const minute = +(time[3] || time[4] || 0);
  // 拒绝超范围时分，24 点只允许无时段描述的 24:00。
  if (hour > 24 || minute > 59 || (hour === 24 && (minute !== 0 || time[1]))) return;
  // 上午等十二小时制描述不能直接搭配超过十二的小时。
  if (/上午|凌晨|中午/.test(time[1] || '') && hour > 12) return;
  // 下午、晚上和中午的小于十二点时刻转换成二十四小时制。
  if (/下午|晚上|中午/.test(time[1] || '') && hour < 12) hour += 12;
  // 上午或凌晨十二点按当天零点处理。
  if (/上午|凌晨/.test(time[1] || '') && hour === 12) hour = 0;
  if (hour === 24) {
    // 24:00 表示次日零点，跨月和跨年由日期对象正确进位。
    // 将日期推进到次日，供全天事件的结束日期使用。
    parsed.setUTCDate(parsed.getUTCDate() + 1);
    // 输出次日北京时间零点，并明确携带时区偏移。
    return `${parsed.toISOString().slice(0, 10)}T00:00:00+08:00`;
  }
  // 含时刻的日期统一标记为北京时间，防止导入日历后产生八小时偏差。
  return `${value}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`;
}
/**
 * 依据当前原文片段标记时间用途，不把报名、材料提交和评审当成同一个节点。
 */
export function classifyDate(text: string) {
  // 同一份通知的不同赛段和开始、截止节点分开命名，不能按同一日期事件比较。
  const stage = text.match(/院校赛|校内赛|校赛|初赛|省赛|国赛|决赛|复赛/)?.[0] || '';
  const prefix = stage ? `${stage} · ` : '';
  // 先区分报名节点，避免与材料提交混在同一个任务里。
  if (/报名/.test(text))
    return (
      prefix + (/开始|开启|启动/.test(text) && !/截止|结束/.test(text) ? '报名开始' : '报名截止')
    );
  // 材料交付相关时间使用独立标签。
  if (/提交|交稿|交付|材料.*截止/.test(text)) return prefix + '材料提交截止';
  // 评审节点单独显示，不能当成报名截止。
  if (/评审|评选/.test(text)) return prefix + '评审时间';
  // 比赛、讲座等实际活动日期使用活动时间标签。
  if (/比赛|活动|讲座|考试/.test(text)) return prefix + '活动时间';
  // 无法确定具体用途时使用中性标签，不推断成截止时间。
  return '时间节点';
}
/**
 * 按原页码切分检索片段，优先在换行处截断，并保留重叠区。
 * 片段文本保持原样，后续可逐字验证引用，不把跨页拼接内容伪装成单页原文。
 */
export function splitChunks(document: NoticeDocument): Chunk[] {
  // 每页独立切分后合并结果，片段不会跨越原页边界。
  return document.pages.flatMap((page, index) => {
    // 收集当前原文页产生的检索片段。
    const chunks: Chunk[] = [];
    for (let start = 0; start < page.length;) {
      // 片段长度最多九百个字符，最后一段可不足九百。
      let end = Math.min(start + 900, page.length);
      if (end < page.length) {
        // 优先在目标末尾附近找换行，减少切断完整要求。
        const newline = page.lastIndexOf('\n', end);
        // 换行位于片段后半部分时采用它作为边界。
        if (newline > start + 450) end = newline + 1;
      }
      // 取出当前片段并去掉首尾空白，正文内部保持原样。
      const text = page.slice(start, end).trim();
      // 跳过纯空白片段，避免为无内容页面生成无效索引。
      if (text)
        chunks.push({
          id: `${document.id}-${index + 1}-${chunks.length}`,
          documentId: document.id,
          page: index + 1,
          text,
        });
      // 当前页已经处理到最后一个字符时结束切分。
      if (end === page.length) break;
      // 相邻片段保留一百二十个字符重叠，同时保证起点向前移动。
      start = Math.max(start + 1, end - 120);
    }
    // 返回当前页的全部片段，每段带原文档 ID 和原始页码。
    return chunks;
  });
}
/**
 * 外部整理服务未启用或失败时的基础提取。只从原文行中识别日期、资格、材料和联系信息。
 * 所有输出均携带原始文件和页码，不为缺失内容补造结论。
 */
export function extractRules(document: NoticeDocument): Field[] {
  // 收集规则识别到的要求，每条都必须带原文来源。
  const fields: Field[] = [];
  // 逐页处理规则提取，输出引用继续使用原始页码。
  document.pages.forEach((page, index) => {
    // 按换行或分号拆成候选要求，去掉空白行。
    const lines = noticeStatements(page);
    // 逐条判断候选行属于日期、资格、材料还是联系信息。
    for (const line of lines) {
      // 未命中规则前保持未分类，不能默认当作资格条件。
      let type: Field['type'] = 'other';
      // 只有命中明确类别后才填写展示标签。
      let label = '';
      // 从当前原文行读取可确认的单一日期，不补缺失信息。
      const date = normalizeDate(line);
      if (
        (date && /截止|报名|提交|评审|比赛|活动|考试|讲座/.test(line)) ||
        /截止|报名时间|提交时间|评审时间|活动时间/.test(line)
      ) {
        type = 'date';
        label = classifyDate(line);
      } else if (isEligibilityText(line)) {
        type = 'eligibility';
        label = '参与条件';
      } else if (/材料|文档|视频|仓库|PDF|MP4|页数|分钟|README|证明|简历|申请表/.test(line)) {
        type = 'material';
        label = '材料要求';
      } else if (/联系|邮箱|https?:\/\//.test(line)) {
        type = 'contact';
        label = '联系与提交';
      }
      // 没有命中明确规则的行不生成要求卡片。
      if (!label) continue;
      // 保存确定命中的要求，ID 根据文档、页码和原文生成以减少重复。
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
  // 返回全部提取要求，不按固定前六十条截断规则结果。
  return fields;
}
/**
 * 依据材料和时间字段生成未确认的待办。用 fieldId 避免重复生成，已有任务保持用户编辑和完成状态。
 * 只有唯一材料截止时间时才建议材料准备日期；建议日期与通知日期分别标记。
 */
export function draftTasks(fields: Field[], existing: Task[]): Task[] {
  // 记录已经生成过待办的来源字段，重复生成时跳过它们。
  const known = new Set(existing.map((task) => task.fieldId));
  // 只收集材料提交节点，报名和评审时间不能代替材料截止。
  const dates = fields.filter((field) => field.type === 'date' && /提交/.test(field.label));
  // 只有唯一明确的材料截止日时，才可以建议准备任务的日期。
  const uniqueDeadline = new Set(dates.map((field) => field.date).filter(Boolean));
  // 仅为尚未生成待办的材料和日期字段创建未确认任务。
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
  // 统一调用相关性检索实现，不在这里重复维护排序算法。
  return retrieve(question, chunks);
}
/**
 * 导出已确认且有日期的任务。全天事件的结束日期为次日，定时事件统一写成 UTC。
 * 事件 UID 取稳定任务 ID；转义换行与分隔符，并按 UTF-8 字节数折行，避免中文内容破坏 ICS 格式。
 */
export function calendar(tasks: Task[], title: string) {
  // 按 ICS 文本规范转义反斜杠、换行、逗号和分号。
  const escape = (value: string) =>
    value.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
  // 先写入日历文件头，后续按任务追加事件。
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Zhiqi//Campus Notice//ZH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  // 只导出用户确认且已有日期的待办，未确认建议不自动写入日历。
  for (const task of tasks.filter((item) => item.confirmed && item.date)) {
    if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))?$/.test(task.date))
      throw new Error('任务日期格式有误');
    // 全天日期按 UTC 零点解析，带时刻事件按自身时区转换。
    const parsed = new Date(task.date.length === 10 ? `${task.date}T00:00:00Z` : task.date);
    // 日期无法解析时停止导出，避免生成损坏的日历。
    if (Number.isNaN(parsed.getTime())) throw new Error('任务日期无效');
    // 十位日期字符串代表全天事件，其他合法格式代表定时事件。
    const dateOnly = task.date.length === 10;
    if (dateOnly && parsed.toISOString().slice(0, 10) !== task.date)
      throw new Error('任务日期无效');
    lines.push(
      'BEGIN:VEVENT',
      `UID:${task.id}@zhiqi`,
      `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')}`,
    );
    // 全天事件用 DATE 格式，结束时间按规范设为不包含的次日。
    if (dateOnly) {
      lines.push(`DTSTART;VALUE=DATE:${task.date.replace(/-/g, '')}`);
      // 24:00 表示次日零点，跨月和跨年由日期对象正确进位。
      // 将日期推进到次日，供全天事件的结束日期使用。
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
  // 全部事件写完后补上日历结束标记。
  lines.push('END:VCALENDAR');
  return (
    lines
      .map((line) => {
        // 逐字符组装当前物理行，中文字符不会被从字节中间拆开。
        let part = '';
        // 按 UTF-8 字节数计数，而不是按 JavaScript 字符串长度计数。
        let count = 0;
        // 收集当前逻辑行折叠后的多条物理行。
        const folded: string[] = [];
        for (const char of line) {
          // 计算当前字符占用的 UTF-8 字节数。
          const length = Buffer.byteLength(char);
          // 保守采用七十三字节边界，为续行前导空格保留余量。
          if (count + length > 73) {
            // 把已完成的物理行加入折行结果。
            folded.push(part);
            // ICS 续行必须以一个空格开头。
            part = ' ';
            // 续行前导空格也计入字节预算。
            count = 1;
          }
          // 把完整字符加入当前行，保持 Unicode 内容可读。
          part += char;
          // 更新当前物理行已经占用的字节数。
          count += length;
        }
        // 把已完成的物理行加入折行结果。
        folded.push(part);
        // 物理行使用 CRLF 连接，符合日历文件换行规范。
        return folded.join('\r\n');
      })
      .join('\r\n') + '\r\n'
  );
}
