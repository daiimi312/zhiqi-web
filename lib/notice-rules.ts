import type { Field } from './types.ts';

/** 识别可实际核对的参赛条件，排除目录、表头、教学目标和评审人员介绍。 */
export function isEligibilityText(input: string) {
  // 只在比较时移除排版空白，保存的引文仍保留原始换行和页码。
  const text = input.replace(/\s/g, '');
  if (
    /^(?:[一二三四五六七八九十\d]+[.、．])?(?:参赛对象|选手报名条件|报名条件|组队要求|参与条件|参赛资格|获奖资格核心要求)[：:]?$/.test(
      text,
    ) ||
    /^(?:组别适用对象报名规则|专业大类专业类专业名称核心课程|奖项等级.*晋级资格)$/.test(text) ||
    /以下情况.{0,40}(?:资格|违规)[：:]$/.test(text)
  )
    return false;
  // 赛事规则还包括操作、安全、评分和材料提交，这些规则不能用个人条件判断是否符合。
  if (
    /面向对象(?:建模|设计)|专业分类|核心课程|教学改革|评审组|专业设计师|评审过程|比赛成果|评分裁判|裁判评分|公示比赛成绩|优秀指导教师/.test(
      text,
    )
  )
    return false;
  if (/^[·•\-]?参赛作品/.test(text) && !/抄袭|侵权|取消|不得参赛|学籍|学历/.test(text))
    return false;
  // 介绍中的“面向学生、旨在培养”不是额外报名条款，具体对象在报名章节独立核对。
  if (/旨在|培养.{0,16}能力/.test(text) && !/参赛对象|报名对象|须为|限于|不得/.test(text))
    return false;
  const rules = [
    // 原文明示的在读、学历和参赛对象范围，不能从竞赛目的或课程介绍推导。
    /(?:全日制|非全日制).{0,20}(?:学生|在校生|本科生|专科生)/,
    /(?:在校|在籍|在读).{0,12}(?:学生|本科生|专科生)/,
    /(?:参赛对象|报名对象|参赛选手|参赛者|选手).{0,20}(?:为|限|须是|须为|必须为).{0,40}(?:学生|在校|在籍|本科|专科|高职|研究生)/,
    /^(?:本科(?:生)?组|高职(?:高专)?组|高专组|专科组|研究生组|硕士组|博士组|[ABC]组).{0,90}(?:学生|本科|专科|高职|研究生|报名|适用|院校)/,
    // 人数必须明确说人或名，比赛时长、评分比例和展示次数不属于人数资格。
    /(?:每队|每支参赛队|参赛队伍|队伍|团队|指导教?师|指导老师).{0,24}[\d一二三四五六七八九].{0,6}(?:人|名)/,
    /[\d一二三四五六七八九]名指导(?:教师|老师)/,
    /同一(?:所)?学校.{0,12}学生|(?:不得|不能|不可|不允许|允许)跨校|跨校组队|同校组队/,
    /指导教师.{0,15}(?:须为|必须为|限为).{0,12}(?:本校|专任|教师)/,
    /(?:专业|学历|年级).{0,8}(?:限于|要求|必须|须为|为)/,
    /五年制.{0,18}(?:年级|学生)/,
    // 既往获奖或重复参赛的排除条件仍需要保留，不能因为无法自动验证就漏掉。
    /(?:获得|获奖).{0,60}(?:不再|不得|不能).{0,12}(?:参赛|参加|比赛)/,
    /(?:往年|往届|相似).{0,70}(?:不得|不能).{0,12}(?:参加|参赛|比赛)/,
    /参赛学校不得以往年/,
    /(?:抄袭|侵权|代赛|冒名|作弊).{0,60}取消.{0,12}资格/,
    /每所院校.{0,30}不超过.{0,12}参赛队/,
  ];
  return rules.some((rule) => rule.test(text));
}

/** 分段保留原文中的连续字符，避免 PDF 的视觉换行把一条资格截成几条残句。 */
export function noticeStatements(page: string) {
  return page
    .split(/\n[ \t]*\n/)
    .flatMap((paragraph) =>
      (paragraph.match(/[^。；;]+[。；;]?/g) || []).flatMap((part) => splitRequirement(part)),
    );
}

/** 承办方统一提供的赛场设备属于环境说明，不能误生成学生自备材料或个人资格。 */
export function providedEquipment(pages: string[], page: number, text: string) {
  if (
    !/设备|配置|计算机|处理器|内存|硬盘|显示器|网卡|显卡|路由器|服务器|交换机|生态系统|摄像头|耳机|音响|操作系统|软件平台|硬件平台|开发工具|版本/.test(
      text,
    )
  )
    return false;
  if (/自备|自带|自行准备|自行携带|自行购置|选手须提交|选手需提交/.test(text)) return false;
  // 表格可能跨页，向前查两页找明确的提供方，不把后续其他章节也当成设备表。
  const context = pages.slice(Math.max(0, page - 3), page).join('\n');
  const section = context.lastIndexOf('设备与技术环境');
  if (section < 0 || !/承办.{0,15}统一提供|由承办.{0,15}提供/.test(context.replace(/\s/g, '')))
    return false;
  return !/\n\s*[一二三四五六七八九十]+、/.test(context.slice(section + 7));
}

/** 长要求按自然边界拆为多条，全部内容保留，不因一条超过输入框长度而丢弃整批。 */
export function splitRequirement(text: string, maximum = 600): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + maximum, text.length);
    if (end < text.length) {
      const prefix = text.slice(start, end);
      const boundaries = [...prefix.matchAll(/[。；;\n]/g)];
      const boundary = boundaries.at(-1)?.index;
      if (boundary !== undefined && boundary > maximum / 2) end = start + boundary + 1;
    }
    const part = text.slice(start, end).trim();
    if (part) parts.push(part);
    start = end;
  }
  return parts;
}

/** 同赛段、同用途的明确日期才相互比较，泛化的“时间节点”不构成冲突证据。 */
export function dateConflictKey(field: Pick<Field, 'label' | 'source'>) {
  const label = field.label.replace(/\s/g, '');
  if (/^(?:时间节点|活动时间|竞赛时间|比赛时间|日期|时间)$/.test(label)) return undefined;
  // 优先使用标签中的赛段；原文只出现一个明确赛段时才补充，多个赛段不能任选其一。
  const stages = (text: string) => [
    ...new Set(text.match(/院校赛|校内赛|校赛|初赛|省赛|国赛|决赛|复赛/g) || []),
  ];
  const explicit = stages(label);
  const quoted = stages(field.source.quote);
  // 一条引文同时提及多个赛段且标签未指明范围时，无法证明它与其他节点相冲突。
  if (!explicit.length && quoted.length > 1) return undefined;
  const stage = explicit.length ? explicit.join('/') : quoted.length === 1 ? quoted[0] : '';
  const event = label.replace(/院校赛|校内赛|校赛|初赛|省赛|国赛|决赛|复赛|[·：:—\-]/g, '');
  if (/^(?:时间节点|活动时间|竞赛时间|比赛时间|日期|时间)$/.test(event)) return undefined;
  return `${stage}:${event}`;
}

export function conflictingDates(fields: Field[]) {
  return fields.filter((field) => {
    if (field.type !== 'date' || !field.date) return false;
    const key = dateConflictKey(field);
    return (
      key !== undefined &&
      fields.some(
        (other) =>
          other.id !== field.id &&
          other.type === 'date' &&
          other.date &&
          dateConflictKey(other) === key &&
          // 同一天的全天日期和明确时刻只是精度不同，不应误报为冲突。
          (other.date.length === 10 || field.date!.length === 10
            ? other.date.slice(0, 10) !== field.date!.slice(0, 10)
            : new Date(other.date).getTime() !== new Date(field.date!).getTime()),
      )
    );
  });
}
