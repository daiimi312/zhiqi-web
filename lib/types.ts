/** 一条事实的回查位置。quote 是指定页上的原文，不能保存无法定位的摘要作为引用。 */
export type Source = { documentId: string; name: string; page: number; quote: string };
/** 从通知提取的要求。confirmed 表示用户已核对；date 仅在原文日期明确时存在。 */
export type Field = {
  id: string;
  type: 'date' | 'eligibility' | 'material' | 'contact' | 'other';
  label: string;
  value: string;
  date?: string;
  source: Source;
  confirmed: boolean;
};
/** 当前事项的原文快照。pages 保留原始页序；path 指向加密文件，不接受客户端自定路径。 */
export type NoticeDocument = {
  id: string;
  name: string;
  mime: string;
  path: string;
  pages: string[];
  createdAt: string;
  mode: 'text' | 'ocr' | 'vision' | 'web';
  url?: string;
  fetchedAt?: string;
};
/** 任务的 date 可为空、全天日期或带时区时刻。suggested 区分准备建议与通知时间，confirmed 控制导出资格。 */
export type Task = {
  id: string;
  title: string;
  date: string;
  status: 'todo' | 'doing' | 'done';
  source?: Source;
  fieldId?: string;
  suggested: boolean;
  confirmed: boolean;
};
export type WorkflowStep = {
  id: string;
  label: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
};
export type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  sources?: Source[];
  mode?: string;
  steps?: WorkflowStep[];
  proposals?: Task[];
  adopted?: boolean;
};
/** 用户自填条件。空字符串和 null 表示未知，false 与 0 是有效值，不能当作未填写。 */
export type PersonalProfile = {
  school: string;
  major: string;
  education: string;
  studyMode: string;
  enrollment: string;
  grade: string;
  teamSize: number | null;
  advisorCount: number | null;
  sameSchool: boolean | null;
  updatedAt: string;
};
export type EligibilityStatus = 'match' | 'mismatch' | 'missing' | 'review';
export type EligibilityCheck = {
  label: string;
  field: string;
  actual: string;
  expected: string;
  status: EligibilityStatus;
  source: Source;
};
/** 资格核对结果及输入指纹。groups 只返回唯一匹配路径；无法匹配时为空并说明缺失或歧义。 */
export type EligibilityResult = {
  fingerprint: string;
  checkedAt: string;
  mode: 'ai' | 'rules';
  status: EligibilityStatus;
  warning?: string;
  selection?: {
    state: 'matched' | 'missing' | 'none' | 'ambiguous';
    label?: string;
    missing?: string[];
  };
  groups: { label: string; status: EligibilityStatus; checks: EligibilityCheck[] }[];
};
/** 一件校园事项及其关联资料。账号归属由数据库列和会话上下文管理，不由该对象的客户端字段决定。 */
export type Workspace = {
  id: string;
  title: string;
  category: string;
  createdAt: string;
  updatedAt: string;
  documents: NoticeDocument[];
  fields: Field[];
  tasks: Task[];
  messages: Message[];
  analysisWarning?: string;
  eligibility?: EligibilityResult;
  extractionMode: 'rules' | 'ai';
};
export type Chunk = {
  id: string;
  documentId: string;
  page: number;
  text: string;
  vector?: number[];
};
/** 登录页需要的公开会话状态，不包含供应商、模型名称、内部服务地址或调试能力标识。 */
export type Status = {
  auth: boolean;
  user?: { id: string; username: string; contactVerified?: boolean } | null;
  delivery?: { email: boolean };
  unverifiedRegistration?: boolean;
};
