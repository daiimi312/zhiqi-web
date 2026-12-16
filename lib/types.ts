/** 一条事实的回查位置。quote 是指定页上的原文，不能保存无法定位的摘要作为引用。 */
export type Source = {
  // 文档 ID 必须属于当前用户的当前事项。
  // 关联原文档 ID，检索前必须验证它属于当前授权事项。
  documentId: string;
  // 展示名称取服务器保存的文档名。
  // 原文展示名称，不用它作为磁盘路径或权限凭据。
  name: string;
  // 页码从一开始，不能使用分批请求序号代替。
  // 原始文档页码从一开始。
  page: number;
  // 引文必须能逐字定位到指定原文页。
  quote: string;
};
/** 从通知提取的要求。confirmed 表示用户已核对；date 仅在原文日期明确时存在。 */
export type Field = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 要求类别决定页面分组和后续处理方式。
  type: 'date' | 'eligibility' | 'material' | 'contact' | 'other';
  // 向用户展示的名称，不作为记录唯一标识。
  label: string;
  // 当前要求正文，用户核对修订后可以与原引文不同。
  value: string;
  // 只有原文能确定合法日期时才填写，缺失年份等情况保持未定义。
  date?: string;
  // 每条事实或核对结果必须保留原文位置。
  source: Source;
  // 仅用户明确核对后才标为已确认，生成结果不能自动确认。
  confirmed: boolean;
};
/** 当前事项的原文快照。pages 保留原始页序；path 指向加密文件，不接受客户端自定路径。 */
export type NoticeDocument = {
  // 每份通知分别保存整理状态，补充新通知不能覆盖另一份仍未完成的警告。
  analysisWarning?: string;
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 原文展示名称，不用它作为磁盘路径或权限凭据。
  name: string;
  // 服务器按实际文件签名确认的类型。
  mime: string;
  // 只保存加密原文件的文件名，不接受客户端指定绝对路径。
  path: string;
  hasOriginalFile?: boolean;
  // 按原始页序保存正文，空页也占据对应位置。
  pages: string[];
  // 服务器生成的创建时间，使用 ISO 格式。
  createdAt: string;
  // 记录实际使用的文字、OCR、图片或网页导入方式。
  mode: 'text' | 'ocr' | 'vision' | 'web';
  sourceKind?: 'meeting-note';
  // 仅网页来源保存公开来源链接。
  url?: string;
  // 网页快照的实际抓取时间，原网页之后可能已经变更。
  fetchedAt?: string;
  // 浏览器备用读取的快照必须明确标记，不声称由服务器独立抓取核验。
  retrieval?: 'server' | 'browser';
};
/** 任务的 date 可为空、全天日期或带时区时刻。suggested 区分准备建议与通知时间，confirmed 控制导出资格。 */
export type Task = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 当前任务或事项标题，由对应编辑入口校验长度。
  title: string;
  // 可为空、全天日期或带时区时刻，不能缺失年份后自行补全。
  date: string;
  // 任务进度分为待完成、进行中和已完成，与用户确认标记分开。
  status: 'todo' | 'doing' | 'done';
  // 由通知要求生成的任务保留出处，手工扩展数据可没有来源。
  source?: Source;
  // 关联生成此任务的要求，重复生成时以此去重。
  fieldId?: string;
  // 区分建议准备日期和通知明确时间，不能混为同一事实。
  suggested: boolean;
  // 仅用户明确核对后才标为已确认，生成结果不能自动确认。
  confirmed: boolean;
  // 协作事项中的负责成员 ID；未分配保持 null。
  assigneeMemberId?: string | null;
};
export type WorkflowStep = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 向用户展示的名称，不作为记录唯一标识。
  label: string;
  // 处理步骤只展示运行中、完成和失败状态。
  status: 'running' | 'done' | 'error';
  // 步骤的简短执行说明，不保存内部推理或敏感配置。
  detail?: string;
};
export type Message = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 区分用户问题和系统答复，用于历史消息渲染。
  role: 'user' | 'assistant';
  // 保存可公开显示的正文，不包含推理字段。
  text: string;
  // 正文引用号从一开始，对应此来源数组。
  sources?: Source[];
  // 记录实际回答方式，方便回看是否只是原文摘录。
  mode?: string;
  // 保存本次实际完成的处理步骤。
  steps?: WorkflowStep[];
  // 尚未采用的待办建议只保存在回答中。
  proposals?: Task[];
  // 标记这条回答的草稿是否已经加入清单，避免重复采用。
  adopted?: boolean;
};
/** 用户自填条件。空字符串和 null 表示未知，false 与 0 是有效值，不能当作未填写。 */
export type PersonalProfile = {
  // 学校名称由用户填写，空字符串表示未知。
  school: string;
  // 专业名称按用户实际填写保存，不自动猜测相近专业。
  major: string;
  // 学历值来自统一选项，未填写时保持空字符串。
  education: string;
  // 兼容旧资料，未填写时不能把五年制限定错误套用到所有专科生。
  programLength?: string;
  // 保存全日制或非全日制等已声明选项。
  studyMode: string;
  // 区分在校与已毕业，不能根据年龄等信息猜测。
  enrollment: string;
  // 年级使用统一选项，不混用本科和研究生阶段。
  grade: string;
  // 队伍人数未知时为 null，填写时必须为有效整数。
  teamSize: number | null;
  // 指导教师人数可为零，零不代表未填写。
  advisorCount: number | null;
  // true 表示同校，false 表示不同校，null 才表示未知。
  sameSchool: boolean | null;
  // 最近一次服务器保存时间，用于刷新界面和判断资料变化。
  updatedAt: string;
};
// 符合、不符合、缺少资料和人工确认是四种独立结果。
export type EligibilityStatus = 'match' | 'mismatch' | 'missing' | 'review';
export type EligibilityCheck = {
  // 向用户展示的名称，不作为记录唯一标识。
  label: string;
  // 这条核对对应的个人资料维度名称。
  field: string;
  // 已保存个人资料中的实际值，缺失时明确显示未填写。
  actual: string;
  // 通知要求的值或上下限，必须由原文支持。
  expected: string;
  // 由本地比较和来源校验得出的状态，不能直接采用服务猜测。
  status: EligibilityStatus;
  // 每条事实或核对结果必须保留原文位置。
  source: Source;
};
/** 资格核对结果及输入指纹。groups 只返回唯一匹配路径；无法匹配时为空并说明缺失或歧义。 */
export type EligibilityResult = {
  // 参与核对的原文、字段、个人条件和规则版本的摘要。
  fingerprint: string;
  // 本次资格核对完成的服务器时间。
  checkedAt: string;
  // 记录实际执行方式，服务失败后的规则结果不能冒充完整比较。
  mode: 'ai' | 'rules';
  // 由本地比较和来源校验得出的状态，不能直接采用服务猜测。
  status: EligibilityStatus;
  // 原文整理不完整或结果存在歧义时附带待核对提示。
  warning?: string;
  // 记录适用组是否唯一匹配，以及无法匹配的原因。
  selection?: {
    // 分别表示已匹配、缺资料、无适用组和仍有歧义。
    state: 'matched' | 'missing' | 'none' | 'ambiguous';
    // 只有确定具体组别时才填写原文组名。
    label?: string;
    // 列出阻碍组别选择的缺失资料，供页面引导补充。
    missing?: string[];
  };
  // 只返回唯一适用路径及逐项核对，无法确定时保持空数组。
  groups: {
    label: string;
    status: EligibilityStatus;
    checks: EligibilityCheck[];
  }[];
};
/** 一件校园事项及其关联资料。账号归属由数据库列和会话上下文管理，不由该对象的客户端字段决定。 */
export type Workspace = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 当前任务或事项标题，由对应编辑入口校验长度。
  title: string;
  // 事项展示分类，不能作为数据访问权限。
  category: string;
  // 服务器生成的创建时间，使用 ISO 格式。
  createdAt: string;
  // 最近一次服务器保存时间，用于刷新界面和判断资料变化。
  updatedAt: string;
  teamId?: string;
  sharedWithTeam?: boolean;
  canUsePrivateWorkspace?: boolean;
  teamName?: string;
  noticeId?: string;
  // 当前事项关联的真实通知快照。
  documents: NoticeDocument[];
  // 从这些通知提取并可能经过用户修订的要求。
  fields: Field[];
  // 当前事项独立的行动清单和完成状态。
  tasks: Task[];
  // 当前事项独立的问题、回答和草稿历史。
  messages: Message[];
  // 提取存在遗漏时保留提示，资格核对不得忽略这个警告。
  analysisWarning?: string;
  // 最近一次保存的核对结果，使用前还要比对指纹。
  eligibility?: EligibilityResult;
  // 保存最近一次要求提取实际采用的方式。
  extractionMode: 'rules' | 'ai';
};
export type Chunk = {
  // 记录的稳定 ID，用于页面更新、服务器查找和去重。
  id: string;
  // 关联原文档 ID，检索前必须验证它属于当前授权事项。
  documentId: string;
  // 原始文档页码从一开始。
  page: number;
  // 保存可公开显示的正文，不包含推理字段。
  text: string;
  // 可选向量索引，没有配置时仍能用关键词检索。
  vector?: number[];
};
/** 登录页需要的公开会话状态，不包含供应商、模型名称、内部服务地址或调试能力标识。 */
export type Status = {
  // true 表示当前请求还需要完成登录。
  auth: boolean;
  adminAuthenticated?: boolean;
  // 只包含当前会话公开身份，不携带邮箱密文或密码哈希。
  user?: {
    id: string;
    username: string;
    contactVerified?: boolean;
    isAdmin?: boolean;
    teacherStatus?: import('./teacher-auth.ts').TeacherStatus;
    teacherReviewDeadline?: string | null;
    teacherRejectReason?: string | null;
  } | null;
  // 仅空站点开放首次部署，已有账号的站点始终走正常登录。
  setupRequired?: boolean;
  // 只声明邮箱验证码渠道是否配置，不公开发信授权信息。
  delivery?: { email: boolean };
  // 显式开发开关，正式站不应允许跳过邮箱验证。
  unverifiedRegistration?: boolean;
};
