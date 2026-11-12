// 输入框选项和后端比较共用这些枚举，顺序也用于学历等级判断。
export const profileOptions = {
  education: ['专科', '本科', '硕士', '博士'],
  // 学历不能代替学制，五年制高职的年级限制只适用于对应学制。
  programLength: ['三年制', '五年制', '四年制', '其他'],
  studyMode: ['全日制', '非全日制'],
  enrollment: ['在校', '已毕业'],
  grade: [
    '大一',
    '大二',
    '大三',
    '大四',
    '大五',
    '研一',
    '研二',
    '研三',
    '博一',
    '博二',
    '博三',
    '其他',
  ],
} as const;
// 把内部字段名映射成个人条件表单与核对结果共用的中文名称。
export const profileLabels = {
  school: '学校',
  major: '专业',
  education: '学历层次',
  programLength: '学制',
  studyMode: '学习形式',
  enrollment: '学籍状态',
  grade: '年级',
  teamSize: '队伍人数',
  advisorCount: '指导教师人数',
  sameSchool: '队员是否同校',
} as const;
// 四种核对状态统一显示，不把资料缺失或人工确认写成符合。
export const eligibilityLabels = {
  match: '符合',
  mismatch: '不符合',
  missing: '缺少信息',
  review: '需人工确认',
} as const;
