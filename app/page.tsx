'use client';

import UserAvatar, { OwnAvatar } from './user-avatar';
import type { AccountAvatarView } from './v2-types';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  Bell,
  BookOpen,
  CalendarDays,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock3,
  Crown,
  ExternalLink,
  FileArchive,
  FileCheck2,
  FileText,
  FolderOpen,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  UserCheck,
  UserCog,
  Users,
  X,
  AlertCircle,
  Pencil,
  Trash2,
  Link2,
  LogOut,
  KeyRound,
  Mic,
} from 'lucide-react';
import type { Field, Source, Task, Workspace, PersonalProfile } from '@/lib/types';
import { conflictingDates, dateDisplayLabel } from '@/lib/notice-rules';
import { browserRetryCodes, publicTrack, readBrowserSnapshot } from '@/lib/browser-web';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_PLACEHOLDER,
  EXISTING_PASSWORD_MAX_LENGTH,
} from '@/lib/password-policy';
import AuthPanel from './auth-panel';
// 首次部署表单按需加载。
const SetupPanel = dynamic(() => import('./setup-panel'));
import ProfileDialog from './profile-dialog';
import EligibilityPanel from './eligibility-panel';
import VerificationBanner from './verification-banner';
import MaterialsPanel from './materials-panel';
import PacksPanel from './packs-panel';
import MembersPanel from './members-panel';
import VoiceNotesPanel from './voice-notes-panel';
import JoinDialog from './join-dialog';
import {
  AccountDeletionCooldownScreen,
  AccountSecurityDialog,
  IdentityCompletionModal,
} from './account-identity-gate';
import type {
  AccountNotificationItem,
  ExtendedStatus,
  MaterialsSummary,
  P1Task,
  P1Workspace,
  TeamSummary,
  WorkspaceMember,
} from './v2-types';

type TimelineEntry = {
  key: string;
  title: string;
  date: string;
  confirmed: boolean;
  done: boolean;
  fromTask: boolean;
  source?: Source;
  task?: Task;
};

function safeExternalUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function buildTimelineItems(
  fields: Field[],
  tasks: Task[],
  docs: Workspace['documents'],
): TimelineEntry[] {
  const dateFields = fields.filter((field) => field.type === 'date');
  const taskByFieldId = new Map<string, Task>();
  for (const task of tasks) {
    if (!task.fieldId) continue;
    const prev = taskByFieldId.get(task.fieldId);
    if (!prev || (task.date && !prev.date) || (task.confirmed && !prev.confirmed)) {
      taskByFieldId.set(task.fieldId, task);
    }
  }

  const matchedTaskIds = new Set<string>();
  const entries: TimelineEntry[] = [];

  for (const field of dateFields) {
    const linked = taskByFieldId.get(field.id);
    if (linked) matchedTaskIds.add(linked.id);
    const resolvedDate = (linked?.date || field.date || '').trim();
    entries.push({
      key: `field-${field.id}`,
      title: dateDisplayLabel(field, docs),
      date: resolvedDate,
      confirmed: Boolean(field.confirmed || linked?.confirmed),
      done: linked?.status === 'done',
      fromTask: Boolean(linked && linked.date && linked.date !== field.date),
      source: field.source || linked?.source,
      task: linked,
    });
  }

  for (const task of tasks) {
    if (matchedTaskIds.has(task.id)) continue;
    const taskDate = (task.date || '').trim();
    if (!taskDate) continue;
    entries.push({
      key: `task-${task.id}`,
      title: task.title,
      date: taskDate,
      confirmed: Boolean(task.confirmed),
      done: task.status === 'done',
      fromTask: true,
      source: task.source,
      task,
    });
  }

  return entries.sort((a, b) => {
    if (a.date && !b.date) return -1;
    if (!a.date && b.date) return 1;
    if (a.date && b.date) return a.date.localeCompare(b.date);
    return 0;
  });
}
// 问答组件按需加载，首次打开工作台时不必下载全部问答交互代码。
const ChatPanel = dynamic(() => import('./chat-panel'), {
  loading: () => <div className="small-empty">正在打开通知问答…</div>,
});

// 七个标签分别对应要求、清单、材料与缺口、材料包、原文、团队成员和问答。
type Tab =
  'overview' | 'tasks' | 'materials' | 'packs' | 'documents' | 'voice' | 'members' | 'chat';
// 标签 ID 与显示名称集中维护，内容区域按同一 ID 切换。
const tabs: { id: Tab; name: string }[] = [
  { id: 'overview', name: '要求总览' },
  { id: 'tasks', name: '行动清单' },
  { id: 'materials', name: '材料与缺口' },
  { id: 'packs', name: '材料包' },
  { id: 'documents', name: '通知原文' },
  { id: 'voice', name: '录音速记' },
  { id: 'members', name: '团队成员' },
  { id: 'chat', name: '问知期' },
];
// 顶部路径与侧栏共用栏目名称，避免内容已切换但路径仍显示工作台。
const navigationLabels: Record<Tab, string> = {
  overview: '我的工作台',
  tasks: '行动清单',
  materials: '材料与缺口',
  packs: '材料包',
  documents: '通知资料',
  voice: '录音速记',
  members: '团队成员',
  chat: '通知问答',
};
const navigationMeta: Record<
  Tab,
  {
    heading: string;
    subtitle: string;
    emptyTitle: string;
    emptyDesc: string;
    primaryLabel: string;
    primaryAction: 'upload-file' | 'upload-url' | 'join-team';
    secondaryLabel?: string;
    secondaryAction?: 'join-class' | 'join-team' | 'upload-file';
  }
> = {
  overview: {
    heading: '我的工作台',
    subtitle: '汇总比赛通知、关键时间与行动进度。',
    emptyTitle: '还没有通知事项',
    emptyDesc: '上传文件、粘贴正文或导入公开网页链接，即可自动整理时间、材料与资格要求。',
    primaryLabel: '导入第一份通知',
    primaryAction: 'upload-file',
    secondaryLabel: '比赛通知 / 我的队伍',
    secondaryAction: 'join-class',
  },
  tasks: {
    heading: '行动清单',
    subtitle: '按截止时间确认并逐项完成待办行动。',
    emptyTitle: '暂无行动清单',
    emptyDesc: '导入通知或领取比赛通知后，可根据提取的要求一键生成待办并认领分工。',
    primaryLabel: '导入通知生成待办',
    primaryAction: 'upload-file',
    secondaryLabel: '查看比赛通知',
    secondaryAction: 'join-class',
  },
  materials: {
    heading: '材料与缺口',
    subtitle: '核对必交材料、上传附件并跟进格式与命名缺口。',
    emptyTitle: '暂无材料清单与缺口记录',
    emptyDesc: '导入含提交材料要求的通知后，系统会生成材料清单并自动检测格式、命名与临期缺口。',
    primaryLabel: '导入通知整理材料',
    primaryAction: 'upload-file',
    secondaryLabel: '查看比赛通知',
    secondaryAction: 'join-class',
  },
  packs: {
    heading: '材料包',
    subtitle: '一键汇总材料包草稿、人工修订导出压缩包或提交教师审核。',
    emptyTitle: '暂无材料包草稿',
    emptyDesc: '先导入通知或加入参赛队伍共享事项，在事项的材料清单基础上即可一键生成材料包草稿。',
    primaryLabel: '导入通知创建事项',
    primaryAction: 'upload-file',
    secondaryLabel: '管理我的队伍',
    secondaryAction: 'join-team',
  },
  documents: {
    heading: '通知资料',
    subtitle: '查看已归档通知原文，按页码核对每条引用依据。',
    emptyTitle: '暂无已归档通知资料',
    emptyDesc: '支持上传 PDF、图片、纯文本或抓取公开网页，完整保留原文分页与快照。',
    primaryLabel: '上传文件或导入网页',
    primaryAction: 'upload-url',
    secondaryLabel: '上传本地文件',
    secondaryAction: 'upload-file',
  },
  voice: {
    heading: '录音速记',
    subtitle: '在事项内记录会议口述要求。',
    emptyTitle: '请选择一个事项',
    emptyDesc: '在事项内上传录音并把会议速记补进要求。',
    primaryLabel: '导入通知创建事项',
    primaryAction: 'upload-file',
  },
  members: {
    heading: '团队成员',
    subtitle: '管理事项协作邀请码、队员分工与权限边界。',
    emptyTitle: '暂无协作队伍事项',
    emptyDesc: '你可以创建参赛队伍或输入队长提供的邀请码入队，也可直接凭单事项邀请码加入协作。',
    primaryLabel: '管理我的队伍',
    primaryAction: 'join-team',
    secondaryLabel: '导入通知创建事项',
    secondaryAction: 'upload-file',
  },
  chat: {
    heading: '通知问答',
    subtitle: '围绕已归档的通知原文进行提问，回答附带可回溯页码引用。',
    emptyTitle: '暂无可问答的通知原文',
    emptyDesc: '导入至少一份通知后，即可在此向知期提问报名条件、截止时间或材料细节。',
    primaryLabel: '导入通知开始问答',
    primaryAction: 'upload-file',
    secondaryLabel: '查看比赛通知',
    secondaryAction: 'join-class',
  },
};
// 日期只格式化原有精度，缺失时显示待确认，不补出具体时刻。
const prettyDate = (date: string) =>
  date
    ? date.slice(0, 10).replaceAll('-', '.') + (date.length > 10 ? ` ${date.slice(11, 16)}` : '')
    : '日期待确认';
// 顶栏日期固定使用北京时间，避免访问设备时区影响校园时间显示。
const today = () =>
  new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  }).format(new Date());

/**
 * 统一处理业务请求与会话过期。FormData 由浏览器自动设置 multipart 边界，不能手写 Content-Type。
 */
// 业务请求共用错误处理和会话过期通知。
async function api<T>(url: string, options?: RequestInit): Promise<T> {
  // 请求使用同源相对地址，浏览器按当前登录 Cookie 授权。
  const response = await fetch(`/api/${url}`, {
    ...options,
    headers: options?.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
  });
  // 读取接口返回的业务数据或明确错误提示。
  const data = await response.json();
  // 只有成功响应能继续更新页面状态。
  if (!response.ok) {
    // 会话失效时通知根组件卸载旧账号工作台。
    if (response.status === 401) window.dispatchEvent(new Event('zhiqi-session-expired'));
    // 把失败转给当前操作的错误区，不静默吞掉。
    throw Object.assign(new Error(data.error || '请求失败，请稍后再试'), {
      code: typeof data.code === 'string' ? data.code : undefined,
    });
  }
  // 返回服务器实际保存的数据，页面不自行假设成功。
  return data;
}

/**
 * 先读取会话，再渲染登录页或对应用户的工作台。
 * 版本号用于丢弃迟到的会话请求；账号切换通过 key 卸载旧状态，避免串用上一账号界面。
 */
export default function Home() {
  // 会话尚未读取时保持未确定状态，不能先展示上次账号内容。
  const [status, setStatus] = useState<ExtendedStatus>();
  // 组织字典是否已配置（未配置时不锁死旧用户正常使用，但在注册/设置给提示）
  const [orgConfigured, setOrgConfigured] = useState(false);
  // 强制补全门禁中允许直接打开注销弹窗
  const [gateDeletionOpen, setGateDeletionOpen] = useState(false);
  // 保存当前请求的错误提示，重试前清空。
  const [error, setError] = useState('');
  // 递增版本号识别最新会话请求，较早响应不能覆盖较新状态。
  const refreshVersion = useRef(0);
  // 从服务器重新读取登录状态和当前账号。
  async function refreshSession() {
    // 每次刷新取得新的请求版本。
    const version = ++refreshVersion.current;
    try {
      // 会话真实性由服务器 Cookie 校验决定。
      const [config, orgRes] = await Promise.all([
        api<ExtendedStatus>('status'),
        fetch('/api/organizations')
          .then((res) => (res.ok ? res.json() : null))
          .catch(() => null),
      ]);
      // 仅最新版本的请求可以写入根组件状态。
      if (version === refreshVersion.current) {
        // 使用当前服务器会话决定显示登录页还是工作台。
        setStatus(config);
        setOrgConfigured(Boolean(orgRes?.configured));
        if (config.user?.isAdmin && !config.deletion) window.location.replace('/admin');
        // 开始新操作或成功刷新后清除旧错误。
        setError('');
      }
    } catch (reason) {
      // 仅最新版本的请求可以写入根组件状态。
      if (version === refreshVersion.current) {
        // 会话切换或读取失败时先清除旧账号界面。
        setStatus(undefined);
        // 连接失败仍停留在加载入口，允许重新连接。
        setError(reason instanceof Error ? reason.message : '连接失败');
      }
    }
  }
  // 登录、注册和退出后同步刷新所有同源标签页的会话显示。
  async function sessionChanged() {
    // 会话切换或读取失败时先清除旧账号界面。
    setStatus(undefined);
    // 同源标签页共享登录 Cookie；同步清除其他标签页的旧账号界面。
    try {
      // 只广播不含凭据的变化标记，密码和会话令牌不进入本地存储。
      localStorage.setItem('zhiqi-session-change', `${Date.now()}-${Math.random()}`);
    } catch {
      /* 禁用存储时仍完成本页切换。 */
    }
    // 切换后以服务器实际会话重建界面。
    await refreshSession();
  }
  useEffect(() => {
    // 过期事件先隐藏工作台，再查询最新登录状态。
    const expired = () => {
      // 会话切换或读取失败时先清除旧账号界面。
      setStatus(undefined);
      // 触发刷新但不阻塞事件处理，错误由刷新函数自身处理。
      void refreshSession();
    };
    // 监听其他标签页广播的登录变化。
    const changed = (event: StorageEvent) => {
      // 只处理本项目的会话变化标记，忽略其他存储事件。
      if (event.key === 'zhiqi-session-change') expired();
    };
    // 触发刷新但不阻塞事件处理，错误由刷新函数自身处理。
    void refreshSession();
    // 业务接口返回未登录时统一触发根组件刷新。
    window.addEventListener('zhiqi-session-expired', expired);
    // 其他标签页登录或退出时同步清除旧显示。
    window.addEventListener('storage', changed);
    return () => {
      // 组件卸载时使所有未完成会话响应失效。
      refreshVersion.current++;
      // 卸载时移除会话监听，避免重复处理。
      window.removeEventListener('zhiqi-session-expired', expired);
      // 清理跨标签页监听。
      window.removeEventListener('storage', changed);
    };
  }, []);
  // 状态未知时仅显示连接进度或重试入口，不渲染业务资料。
  if (!status)
    return (
      <main className="login-page">
        <div className="small-empty">
          <BookOpen size={32} />
          <h2>正在打开知期</h2>
          {error ? (
            <>
              <p className="error-text">{error}</p>
              <button className="button secondary" onClick={refreshSession}>
                重新连接
              </button>
            </>
          ) : (
            <LoaderCircle size={20} className="spin" />
          )}
        </div>
      </main>
    );
  // 空站点先创建部署账号；初始化状态始终以服务器返回值为准。
  if (status.setupRequired) return <SetupPanel onCompleted={sessionChanged} />;
  // 处于注销冷静期：优先拦截并展示剩余天数小时与撤销注销界面。
  if (status.deletion?.status === 'pending' && status.user) {
    return (
      <AccountDeletionCooldownScreen
        username={status.user.username}
        deletion={status.deletion}
        onCanceled={sessionChanged}
        onLogout={async () => {
          await api('auth/logout', { method: 'POST', body: '{}' });
          await sessionChanged();
        }}
      />
    );
  }
  // 服务要求认证或没有有效用户时渲染账号表单。
  if (status.auth || !status.user)
    return (
      <AuthPanel
        delivery={status.delivery || { email: false }}
        allowUnverified={!!status.unverifiedRegistration}
        onAuthenticated={sessionChanged}
      />
    );
  if (status.user.isAdmin)
    return (
      <main className="login-page">
        <div className="small-empty" role="status">
          <LoaderCircle size={24} className="spin" />
          <p>正在进入管理后台…</p>
        </div>
      </main>
    );
  // 组织字典已配置且实名/班级资料未补全：强制补全门禁（除退出登录/注销账号外不可进入业务功能）。
  if (
    orgConfigured &&
    status.identity &&
    status.identity.required.length > 0 &&
    !status.identity.complete
  ) {
    return (
      <>
        <IdentityCompletionModal
          username={status.user.username}
          identity={status.identity}
          isAdmin={status.user.isAdmin}
          onCompleted={sessionChanged}
          onOpenDeletion={() => setGateDeletionOpen(true)}
          onLogout={async () => {
            await api('auth/logout', { method: 'POST', body: '{}' });
            await sessionChanged();
          }}
        />
        <AccountSecurityDialog
          open={gateDeletionOpen}
          username={status.user.username}
          identity={status.identity}
          isAdmin={status.user.isAdmin}
          initialTab="deletion"
          onClose={() => setGateDeletionOpen(false)}
          onUpdated={sessionChanged}
        />
      </>
    );
  }
  // 账号切换会卸载旧工作台；其迟到响应无法把上一用户资料写入新账号界面。
  return <WorkspaceHome key={status.user.id} status={status} onSessionChanged={sessionChanged} />;
}

/**
 * 管理当前账号的事项、上传、来源抽屉和编辑状态。
 * 接口仍负责最终权限校验，页面筛选只用于展示，不能作为数据隔离边界。
 */
function WorkspaceHome({
  status,
  onSessionChanged,
}: {
  status: ExtendedStatus;
  onSessionChanged: () => Promise<void>;
}) {
  const [updatedAvatar, setUpdatedAvatar] = useState<AccountAvatarView | null>(null);
  const avatar = updatedAvatar ?? status.user?.avatar;
  // 仅保存当前登录账号可访问的事项（本人拥有 + 已加入协作），账号切换时整体卸载重建。
  const [workspaces, setWorkspaces] = useState<P1Workspace[]>([]);
  // 当前账号个人条件由服务器读取，初始不填默认学历等资料。
  const [profile, setProfile] = useState<PersonalProfile>();
  // 控制个人条件编辑弹窗是否打开。
  const [profileDialog, setProfileDialog] = useState(false);
  // 记录当前选中事项 ID，所有展示数据从对应事项派生。
  const [activeId, setActiveId] = useState('');
  // 默认进入要求总览，用户可切换其他标签。
  const [tab, setTab] = useState<Tab>('overview');
  // 非空文案表示当前正在执行的操作，并用于禁用重复操作。
  const [busy, setBusy] = useState('');
  // 保存当前请求的错误提示，重试前清空。
  const [error, setError] = useState('');
  // 短期成功提示与错误分别保存。
  const [notice, setNotice] = useState('');
  // 只有服务器确认的部署管理员才显示邮箱配置入口。
  // 只有部署管理员可打开服务配置，普通账号不显示厂商或 Key 设置。
  // 控制通知导入弹窗。
  const [upload, setUpload] = useState(false);
  // 导入弹窗内的独立错误，不污染外层主页面和其他栏目。
  const [uploadError, setUploadError] = useState('');
  const [uploadErrorFromUrl, setUploadErrorFromUrl] = useState(false);
  // 新建事项可选共享队伍（当用户担任多支队伍队长时展示）
  const [uploadTeamId, setUploadTeamId] = useState('');
  const [myTeams, setMyTeams] = useState<TeamSummary[]>([]);
  // 文件、粘贴正文和公开链接三种导入模式互斥。
  const [uploadMode, setUploadMode] = useState<'file' | 'text' | 'url'>('file');
  // 决定把通知关联当前事项还是创建新事项。
  const [attach, setAttach] = useState(false);
  // 保存新事项名称或粘贴通知名称。
  const [name, setName] = useState('');
  // 保存用户粘贴的通知正文，提交前不写入事项。
  const [text, setText] = useState('');
  // 保存公开网页链接，实际抓取与安全检查由服务器完成。
  const [url, setUrl] = useState('');
  // 保存用户实际选择的待上传文件。
  const [file, setFile] = useState<File>();
  // 保存原文抽屉当前要定位的文档、页码和引文。
  const [source, setSource] = useState<Source>();
  // 原文抽屉可切换识别正文与原文件显示。
  const [sourceView, setSourceView] = useState<'recognized' | 'original'>('recognized');
  // 控制修改密码弹窗。
  const [passwordDialog, setPasswordDialog] = useState(false);
  // 原密码只暂存在组件内存中，打开或保存后清空。
  const [currentPassword, setCurrentPassword] = useState('');
  // 新密码使用共享长度规则，保存后立即清除。
  const [newPassword, setNewPassword] = useState('');
  // 搜索只筛选已返回的当前用户事项，不扩大服务器数据范围。
  const [search, setSearch] = useState('');
  // 保存待办编辑副本，确认前不会覆盖正式列表。
  const [editTask, setEditTask] = useState<Task>();
  // 保存要求核对副本，原文引用保留供用户对照。
  const [editField, setEditField] = useState<Field>();
  // 先保存用户选择的删除对象，确认后才发送删除请求。
  const [deleteTarget, setDeleteTarget] = useState<Workspace>();
  // 小屏幕导航独立控制开关，切换栏目后收起。
  const [mobileNav, setMobileNav] = useState(false);
  // 行动清单纯前端筛选状态，仅筛选当前事项任务展示。
  const [taskFilter, setTaskFilter] = useState<'all' | 'todo' | 'draft' | 'done'>('all');
  // 当前事项材料与缺口摘要，由后端 /materials 响应回传，不造假数据。
  const [materialSummary, setMaterialSummary] = useState<MaterialsSummary | null>(null);
  // 当前事项协作团队成员，用于任务认领与负责人指派显示。
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMember[]>([]);
  // 比赛通知与队伍管理弹窗开关与默认分栏。
  const [joinDialog, setJoinDialog] = useState(false);
  const [joinDialogMode, setJoinDialogMode] = useState<'class' | 'team'>('class');
  const [joinInitialTeamId, setJoinInitialTeamId] = useState<string | undefined>(undefined);
  // 账号与安全弹窗（实名锁定展示 / 修改用户名 / 注销账号）
  const [securityDialog, setSecurityDialog] = useState(false);
  // 队伍与队长未读通知（首页横幅、我的队伍红点与比赛通知同步）
  const [accountNotifications, setAccountNotifications] = useState<AccountNotificationItem[]>([]);
  const [unreadNotifCount, setUnreadNotifCount] = useState(0);
  // 根据选中 ID 找当前事项，找不到时渲染空状态。
  const current = workspaces.find((item) => item.id === activeId);
  const currentRole = current?.membershipRole ?? 'owner';
  const currentTeam = current?.teamId
    ? myTeams.find((item) => item.id === current.teamId) || null
    : null;
  const currentTeamHasLeader = currentTeam ? currentTeam.hasLeader !== false : true;
  // 个人事项 owner 或「原创建者且仍任当前队长」由后端标记 canUsePrivateWorkspace=true，开放私人问答/资格/核验/导入；
  // 队伍事项当前队长（leader）接手任务日期编辑/确认/指派、材料包导出提交与队伍事项删除；无队长时禁用管理操作。
  const isOwner = current
    ? (current.canUsePrivateWorkspace ?? currentRole === 'owner') && currentTeamHasLeader
    : false;
  const canManagePlan = current
    ? (currentRole === 'owner' || currentRole === 'leader') && currentTeamHasLeader
    : false;
  // 统计当前账号全部事项中已确认且尚未完成的待办。
  const totalTasks = workspaces
    .flatMap((item) => item.tasks)
    .filter((task) => task.confirmed && task.status !== 'done');
  // 右侧时间线合并当前事项日期字段与行动清单中的带日期/已修订任务，即时联动更新。
  const pendingDates = current?.fields.filter((field) => field.type === 'date') || [];
  // 通知列表固定取当前事项，未选中时为空数组。
  const docs = current?.documents || [];
  const timelineItems = useMemo(
    () => buildTimelineItems(current?.fields || [], current?.tasks || [], docs),
    [current?.fields, current?.tasks, docs],
  );
  const leaderTeams = useMemo(() => myTeams.filter((team) => team.myRole === 'leader'), [myTeams]);
  const teamNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const team of myTeams) map.set(team.id, team.name);
    return map;
  }, [myTeams]);
  const lastSilentRefreshRef = useRef(0);
  // 原文抽屉只能定位当前事项里的文档。
  const sourceDoc = docs.find((doc) => doc.id === source?.documentId);
  // 按当前事项已完成任务占比计算进度，没有任务时显示零。
  const progress = current?.tasks.length
    ? Math.round(
        (current.tasks.filter((task) => task.status === 'done').length / current.tasks.length) *
          100,
      )
    : 0;
  // 同标签却有不同明确日期时提示冲突，不能自动选择其中一个。
  const conflicts = conflictingDates(pendingDates, docs);

  // 服务器返回一个事项时只替换该 ID，保留其 membershipRole / 团队共享上下文。
  function update(workspace: P1Workspace) {
    setWorkspaces((items) => {
      const prev = items.find((item) => item.id === workspace.id);
      const merged: P1Workspace = {
        ...workspace,
        membershipRole: workspace.membershipRole ?? prev?.membershipRole,
        canUsePrivateWorkspace:
          workspace.canUsePrivateWorkspace !== undefined
            ? workspace.canUsePrivateWorkspace
            : prev?.canUsePrivateWorkspace,
        noticeId: workspace.noticeId ?? prev?.noticeId,
        teamId: workspace.teamId !== undefined ? workspace.teamId : prev?.teamId,
        sharedWithTeam:
          workspace.sharedWithTeam !== undefined ? workspace.sharedWithTeam : prev?.sharedWithTeam,
        teamName: workspace.teamName !== undefined ? workspace.teamName : prev?.teamName,
      };
      return [merged, ...items.filter((item) => item.id !== workspace.id)];
    });
  }
  // 统一包装进度、错误和结束清理，按钮处理不重复维护等待状态。
  async function run(label: string, fn: () => Promise<void>) {
    // 开始新操作或成功刷新后清除旧错误。
    setError('');
    // 开始新操作前清除上一条成功提示。
    setNotice('');
    // 使用实际操作名称提示当前进度。
    setBusy(label);
    try {
      // 等待业务操作完成，异常在统一错误区展示。
      await fn();
    } catch (reason) {
      // 操作失败保留页面已有资料，并显示服务器提示。
      setError(reason instanceof Error ? reason.message : '操作失败，请重试');
    } finally {
      // 所有结束路径都恢复界面可操作状态。
      setBusy('');
    }
  }
  const loadNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/account/notifications');
      if (!res.ok) return;
      const data = await res.json();
      setAccountNotifications(Array.isArray(data.notifications) ? data.notifications : []);
      setUnreadNotifCount(Number(data.unreadCount || 0));
    } catch {
      /* 忽略通知轮询错误 */
    }
  }, []);

  const markNotificationsRead = useCallback(
    async (ids?: string[]) => {
      try {
        await fetch('/api/account/notifications/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(ids ? { ids } : {}),
        });
        await loadNotifications();
      } catch {
        /* 忽略已读上报失败 */
      }
    },
    [loadNotifications],
  );

  // 并行读取当前账号的事项、个人条件、所属队伍与未读通知。
  const load = useCallback(async () => {
    const [items, personal, teamRes] = await Promise.all([
      api<P1Workspace[]>('workspaces'),
      api<PersonalProfile>('profile'),
      fetch('/api/teams')
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
      loadNotifications(),
    ]);
    setProfile(personal);
    setWorkspaces(items);
    if (teamRes && Array.isArray(teamRes.teams)) {
      setMyTeams(teamRes.teams as TeamSummary[]);
    }
    setActiveId((previous) =>
      items.some((item) => item.id === previous) ? previous : items[0]?.id || '',
    );
  }, [loadNotifications]);

  const silentRefresh = useCallback(async () => {
    const now = Date.now();
    if (now - lastSilentRefreshRef.current < 2500) return;
    lastSilentRefreshRef.current = now;
    try {
      const items = await api<P1Workspace[]>('workspaces');
      setWorkspaces(items);
      setActiveId((previous) =>
        items.some((item) => item.id === previous) ? previous : items[0]?.id || '',
      );
    } catch {
      /* 静默刷新不覆盖当前操作提示 */
    }
  }, []);

  useEffect(() => {
    // 首次挂载时载入工作台。
    run('正在打开工作台', load);
  }, [load]);

  // 切回页面或窗口重新聚焦时静默同步团队共享工作区与待办/时间线变更。
  useEffect(() => {
    const handleFocus = () => {
      if (document.visibilityState === 'visible') {
        void silentRefresh();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
    };
  }, [silentRefresh]);
  // 事项切换时关闭旧原文和编辑器，迟到的写入响应只更新所属事项的数据。
  useEffect(() => {
    // 关闭旧原文定位，避免切换事项后显示上一份通知。
    setSource(undefined);
    // 关闭待办编辑副本，避免在新事项中提交旧任务。
    setEditTask(undefined);
    // 关闭要求编辑副本，后续核对需要重新选择。
    setEditField(undefined);
    // 切换事项后恢复清单默认筛选。
    setTaskFilter('all');
    // 切换事项时清空上一事项的材料摘要，避免误显旧缺口数。
    setMaterialSummary(null);
    setWorkspaceMembers([]);
    if (!activeId) return;
    const nextWs = workspaces.find((item) => item.id === activeId);
    const nextCanPrivate = nextWs
      ? (nextWs.canUsePrivateWorkspace ?? (nextWs.membershipRole ?? 'owner') === 'owner')
      : true;
    if (nextWs && !nextCanPrivate) {
      setTab((prev) => (prev === 'chat' ? 'overview' : prev));
    }
    const controller = new AbortController();
    fetch(`/api/workspaces/${activeId}/members`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.members)) setWorkspaceMembers(data.members);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [activeId]);

  // 每次打开导入都从干净表单开始，并明确是否关联现有事项与初始导入方式。
  function openUpload(existing = false, initialMode: 'file' | 'text' | 'url' = 'file') {
    // 补充通知传入 true，新建事项使用默认 false。
    setAttach(existing);
    // 清除上次输入的事项名称。
    setName('');
    // 清除上次选择的文件引用。
    setFile(undefined);
    // 清除上次粘贴正文，避免误重复导入。
    setText('');
    // 清除上次网页链接。
    setUrl('');
    // 清空弹窗内残留错误，不影响或继承外层错误。
    setUploadError('');
    setUploadErrorFromUrl(false);
    setUploadTeamId(leaderTeams[0]?.id || '');
    // 重新打开时按传入方式初始化标签。
    setUploadMode(initialMode);
    // 所有输入重置后再打开弹窗。
    setUpload(true);
  }
  function openJoin(mode: 'class' | 'team' = 'class', teamId?: string) {
    setError('');
    setNotice('');
    setJoinDialogMode(mode);
    setJoinInitialTeamId(teamId);
    setJoinDialog(true);
    setMobileNav(false);
  }
  // 统一侧栏与栏目切换：清空残留错误、必要时自动选中首个事项，仅重置左栏内部滚动不带动整页。
  function selectNav(nextTab: Tab) {
    setError('');
    setNotice('');
    if (!activeId && workspaces.length > 0) setActiveId(workspaces[0].id);
    setTab(nextTab);
    setMobileNav(false);
    if (typeof document !== 'undefined') {
      const col = document.querySelector('.primary-column');
      if (col && col.scrollTop > 0) col.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }
  // 按选择模式导入通知，必要时先创建全空事项；失败错误仅留在导入弹窗内。
  async function importNotice(event: React.FormEvent) {
    // 表单改为异步提交，不刷新整页或丢失当前编辑状态。
    event.preventDefault();
    setUploadError('');
    setUploadErrorFromUrl(false);
    setError('');
    setNotice('');
    const currentUploadMode = uploadMode;
    setBusy(currentUploadMode === 'url' ? '正在读取网页正文…' : '正在整理通知…');
    try {
      // 优先记住当前事项 ID，是否复用由关联选项决定。
      let id = current?.id;
      // 记录本次新建事项，导入失败时只尝试清理本次空项。
      let createdId: string | undefined;
      // 未选择关联或没有当前事项时先创建新事项。
      if (!attach || !id) {
        const createPayload: Record<string, string> = {
          title:
            name.trim() ||
            (currentUploadMode === 'file'
              ? file?.name.replace(/\.[^.]+$/, '')
              : currentUploadMode === 'url'
                ? '网页通知'
                : '') ||
            '新的校园事项',
        };
        if (leaderTeams.length > 0 && uploadTeamId) {
          createPayload.teamId = uploadTeamId;
        }
        // 新事项名称依次取用户填写、文件名或默认名称。
        const created = await api<P1Workspace>('workspaces', {
          method: 'POST',
          body: JSON.stringify(createPayload),
        });
        // 后续上传使用服务器生成的事项 ID。
        id = created.id;
        // 仅标记本次创建的事项，不能因失败清理旧事项。
        createdId = id;
      }
      try {
        // 由浏览器自动生成 multipart 边界，不手写上传请求类型。
        const form = new FormData();
        // 链接模式只提交链接，正文由服务器安全抓取。
        if (uploadMode === 'url') form.set('url', url.trim());
        // 文件模式提交原文件字节，真实类型由服务器检查。
        else if (uploadMode === 'file' && file) form.set('file', file);
        else {
          // 粘贴模式提交用户实际提供的正文。
          form.set('text', text);
          // 为粘贴正文附上用户名称或默认展示名。
          form.set('name', name || '粘贴的通知');
        }
        let imported: Workspace;
        try {
          // 优先由服务器读取，浏览器只在明确的网络故障后尝试备用路径。
          imported = await api<Workspace>(`workspaces/${id}/documents`, {
            method: 'POST',
            body: form,
          });
        } catch (reason) {
          const code = (reason as Error & { code?: string })?.code;
          if (
            uploadMode !== 'url' ||
            !code ||
            !browserRetryCodes.has(code) ||
            !publicTrack(url.trim())
          )
            throw reason;
          setBusy('正在通过浏览器读取网页…');
          // 固定公开接口不携带任何本站账号信息或服务 Key；返回内容仍由服务器重新清理与校验。
          const snapshot = await readBrowserSnapshot(url.trim());
          form.set('browserSnapshot', JSON.stringify(snapshot));
          setBusy('正在整理网页正文…');
          imported = await api<Workspace>(`workspaces/${id}/documents`, {
            method: 'POST',
            body: form,
          });
        }
        // 导入成功后以服务器完整结果更新通知、要求和索引状态。
        update(imported);
        // 选中刚刚完成导入的事项。
        setActiveId(id);
      } catch (reason) {
        // 失败时只检查本次新建事项是否仍然为空。
        if (createdId) {
          try {
            // 删除前重新读取服务器数据，避免并发导入后误删已有通知。
            const empty = await api<Workspace>(`workspaces/${createdId}`);
            // 仅确认无文档时清理本次失败留下的空事项。
            if (!empty.documents.length) await api(`workspaces/${createdId}`, { method: 'DELETE' });
          } catch {
            /* 不能确认事项为空时保留数据，避免清理误删已有通知。 */
          }
        }
        // 清理后继续显示原始导入错误，不把清理当作导入成功。
        throw reason;
      }
      // 导入成功后关闭弹窗并清空错误。
      setUploadError('');
      setUpload(false);
      // 切换到事项要求总览并重置左栏内部滚动。
      setTab('overview');
      if (typeof document !== 'undefined') {
        const col = document.querySelector('.primary-column');
        if (col) col.scrollTo({ top: 0, behavior: 'smooth' });
      }
      // 整理完成仍提示人工核对，不自动标记要求已确认。
      setNotice('通知已整理，请逐项查看原文并确认。');
    } catch (reason) {
      // 导入失败只留在导入弹窗内，不残留在其他栏目页面。
      setUploadError(reason instanceof Error ? reason.message : '导入失败，请重试');
      setUploadErrorFromUrl(currentUploadMode === 'url');
    } finally {
      setBusy('');
    }
  }
  // 从当前事项要求生成尚未存在的待办草稿。
  async function generateTasks() {
    // 没有当前事项时不发出带空 ID 的请求。
    if (!current) return;
    await run('正在整理行动清单', async () => {
      update(
        await api<Workspace>(`workspaces/${current.id}/tasks`, {
          method: 'POST',
          body: '{}',
        }),
      );
      // 生成完成或用户导航时显示行动清单。
      setTab('tasks');
    });
  }
  // 任务更新固定在当前事项路径内，服务器还会再次检查归属。
  async function patchTask(id: string, patch: Partial<P1Task>) {
    // 没有当前事项时不发出带空 ID 的请求。
    if (!current) return;
    await run('正在保存任务', async () =>
      update(
        await api<P1Workspace>(`workspaces/${current.id}/tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }),
      ),
    );
  }
  // 队员或负责人认领当前事项的某条待办。
  async function claimTask(taskId: string) {
    if (!current) return;
    await run('正在认领任务', async () => {
      update(
        await api<P1Workspace>(`workspaces/${current.id}/tasks/${taskId}/claim`, {
          method: 'POST',
          body: '{}',
        }),
      );
      setNotice('已认领该待办任务。');
    });
  }
  // 学生确认已阅读并知晓教师发布的通知。
  async function confirmTeacherNotice(noticeId: string) {
    await run('正在确认通知回执', async () => {
      await api(`notices/${noticeId}/confirm`, {
        method: 'POST',
        body: JSON.stringify(current?.id ? { workspaceId: current.id } : {}),
      });
      setNotice('已回传通知确认状态至教师看板。');
    });
  }
  // 点击引用时保存文档、页码和引文并打开原文抽屉。
  function showSource(value: Source) {
    // 定位到用户实际点击的原文来源。
    setSource(value);
    // 首次查看引用默认显示可直接核对的识别正文。
    setSourceView('recognized');
  }
  // 所有来源按钮复用同一定位交互和页码显示。
  function sourceButton(value: Source) {
    return (
      <button className="source-link" onClick={() => showSource(value)}>
        <FileText size={12} />
        {docs.some((doc) => doc.id === value.documentId && doc.sourceKind === 'meeting-note')
          ? '会议速记（补充来源）'
          : '原文'}{' '}
        · 第 {value.page} 页<ArrowUpRight size={12} />
      </button>
    );
  }
  // 按资格、材料、日期等类型渲染要求，空类别不占据页面。
  function fieldGroup(type: Field['type'], title: string, icon: React.ReactNode) {
    // 字段分组只使用当前事项要求。
    const fields = current?.fields.filter((field) => field.type === type) || [];
    // 没有此类要求时不显示空标题和空列表。
    if (!fields.length) return null;
    return (
      <section className="field-group" key={type}>
        <div className="section-label">
          {icon}
          <h3>{title}</h3>
          <span>{fields.length} 项</span>
        </div>
        {fields.map((field, index) => (
          <article className="field-row" key={field.id}>
            <div className="field-bullet">{String(index + 1).padStart(2, '0')}</div>
            <div className="field-body">
              <div className="field-title">
                {field.type === 'date' ? dateDisplayLabel(field, docs) : field.label}
                {field.confirmed && (
                  <span className="verified">
                    <Check size={11} />
                    已核对
                  </span>
                )}
              </div>
              <p>{field.value}</p>
              {sourceButton(field.source)}
            </div>
            {canManagePlan && (
              <button
                className="icon-button edit-control"
                aria-label={`核对${field.label}`}
                onClick={() => setEditField({ ...field })}
              >
                <Pencil size={14} />
              </button>
            )}
          </article>
        ))}
      </section>
    );
  }

  const content = (
    <div className="app-shell">
      {/* 小屏导航展开时提供遮罩，点击遮罩仅关闭菜单。 */}
      {mobileNav && (
        <button
          className="nav-scrim"
          aria-label="关闭导航菜单"
          onClick={() => setMobileNav(false)}
        />
      )}
      <aside className={`sidebar ${mobileNav ? 'is-open' : ''}`}>
        <a href="/" className="brand">
          <span className="brand-icon">
            <BookOpen size={22} />
          </span>
          <span>
            知期<small>通知与比赛行动助手</small>
          </span>
        </a>
        <div className="workspace-label">个人工作空间</div>
        {/* 导航只切换当前页面栏目，不改变账号或事项归属。 */}
        <nav aria-label="主导航">
          <button
            className={tab === 'overview' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('overview')}
          >
            <LayoutGrid size={17} />
            {navigationLabels.overview}
            {tab === 'overview' && <span className="nav-dot" />}
          </button>
          <button
            className={tab === 'tasks' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('tasks')}
          >
            <CheckCheck size={17} />
            {navigationLabels.tasks}
            <span className="nav-count">{totalTasks.length}</span>
          </button>
          <button
            className={tab === 'materials' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('materials')}
          >
            <FileCheck2 size={17} />
            {navigationLabels.materials}
            {materialSummary && materialSummary.gapCount > 0 ? (
              <span className="nav-count is-gap">{materialSummary.gapCount}</span>
            ) : (
              tab === 'materials' && <span className="nav-dot" />
            )}
          </button>
          <button
            className={tab === 'packs' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('packs')}
          >
            <FileArchive size={17} />
            {navigationLabels.packs}
            {tab === 'packs' && <span className="nav-dot" />}
          </button>
          <button
            className={tab === 'documents' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('documents')}
          >
            <FolderOpen size={17} />
            {navigationLabels.documents}
            {tab === 'documents' && <span className="nav-dot" />}
          </button>
          <button
            className={tab === 'voice' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              setTab('voice');
              setMobileNav(false);
            }}
          >
            <Mic size={18} />
            录音速记
            {tab === 'voice' && <span className="nav-dot" />}
          </button>
          <button
            className={tab === 'members' ? 'nav-item active' : 'nav-item'}
            onClick={() => selectNav('members')}
          >
            <Users size={17} />
            {navigationLabels.members}
            {tab === 'members' && <span className="nav-dot" />}
          </button>
          {isOwner && (
            <button
              className={tab === 'chat' ? 'nav-item active' : 'nav-item'}
              onClick={() => selectNav('chat')}
            >
              <MessageCircle size={17} />
              {navigationLabels.chat}
              {tab === 'chat' && <span className="nav-dot" />}
            </button>
          )}
        </nav>
        <div className="sidebar-collab-links">
          <button type="button" className="nav-item" onClick={() => openJoin('class')}>
            <Users size={16} />
            比赛通知 / 我的队伍
            {unreadNotifCount > 0 && (
              <span className="nav-unread-badge" aria-label={`${unreadNotifCount} 条未读通知`}>
                {unreadNotifCount > 99 ? '99+' : unreadNotifCount}
              </span>
            )}
          </button>
        </div>
        <div className="sidebar-section">
          最近事项
          <button aria-label="新建事项" onClick={() => openUpload()}>
            <Plus size={16} />
          </button>
        </div>
        {/* 最近事项只展示当前账号列表，每项删除先经过确认。 */}
        <div className="recent-list">
          {workspaces.slice(0, 8).map((item) => {
            const sharedLabel =
              item.teamName || (item.teamId ? teamNameById.get(item.teamId) : '') || '';
            const isShared = Boolean(item.teamId || item.sharedWithTeam);
            return (
              <div
                key={item.id}
                className={`recent-entry ${item.id === activeId ? 'selected' : ''}`}
              >
                <button
                  className="recent-item"
                  onClick={() => {
                    // 把用户选择的事项设置为当前项。
                    setActiveId(item.id);
                    // 关闭旧原文定位，避免切换事项后显示上一份通知。
                    setSource(undefined);
                    // 切换到事项要求总览。
                    setTab('overview');
                    // 完成导航后收起小屏菜单，恢复正文可见区域。
                    setMobileNav(false);
                    void silentRefresh();
                  }}
                >
                  <span className="mini-square" />
                  <span className="recent-item-text">
                    <span>{item.title}</span>
                    {isShared && (
                      <em className="recent-team-tag">
                        队伍共享{sharedLabel ? ` · ${sharedLabel}` : ''}
                      </em>
                    )}
                  </span>
                </button>
                {((item.membershipRole ?? 'owner') === 'owner' ||
                  item.membershipRole === 'leader') && (
                  <button
                    className="recent-delete"
                    aria-label={`删除事项${item.title}`}
                    title="删除事项"
                    disabled={!!busy}
                    onClick={() => {
                      // 开始新操作或成功刷新后清除旧错误。
                      setError('');
                      // 先弹出删除确认，尚未发送删除请求。
                      setDeleteTarget(item);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            );
          })}
          {!workspaces.length && <span className="sidebar-muted">你的下一个计划，从这里开始</span>}
        </div>
        {/* 账号区域提供个人条件、改密和退出入口。 */}
        <div className="sidebar-bottom">
          <div className="profile">
            <div className="profile-user">
              <UserAvatar
                userId={status.user?.id}
                username={status.user?.username}
                realName={status.identity?.profile?.realName}
                avatarUrl={avatar?.url}
                status={avatar?.status ?? 'none'}
                size="md"
              />
              <div className="profile-info">
                <div className="profile-name-row">
                  <strong>{status.identity?.profile?.realName || status.user?.username}</strong>
                  <span className="profile-role-badge">学生</span>
                </div>
                <small>
                  @{status.user?.username}
                  {status.identity?.profile?.className
                    ? ` · ${status.identity.profile.className}`
                    : ' · 个人工作空间'}
                </small>
              </div>
            </div>
            <div className="profile-actions">
              <button
                type="button"
                className="profile-action-btn"
                aria-label="个人条件"
                title="个人条件"
                disabled={!profile}
                onClick={() => setProfileDialog(true)}
              >
                <ShieldCheck size={14} />
                <span>个人条件</span>
              </button>
              <button
                type="button"
                className="profile-action-btn"
                aria-label="账号与安全"
                title="实名资料、修改用户名与注销账号"
                onClick={() => setSecurityDialog(true)}
              >
                <UserCog size={14} />
                <span>账号与安全</span>
              </button>
              <button
                type="button"
                className="profile-action-btn"
                aria-label="修改密码"
                title="修改密码"
                onClick={() => {
                  // 开始新操作或成功刷新后清除旧错误。
                  setError('');
                  // 清空原密码内存状态，不保留上次输入。
                  setCurrentPassword('');
                  // 清空新密码内存状态。
                  setNewPassword('');
                  // 清空密码和错误后打开修改弹窗。
                  setPasswordDialog(true);
                }}
              >
                <KeyRound size={14} />
                <span>修改密码</span>
              </button>
            </div>
            <div className="profile-logout-row">
              <button
                type="button"
                className="profile-logout-btn"
                aria-label="退出登录"
                title="退出登录"
                onClick={() =>
                  run('正在退出', async () => {
                    // 服务器撤销当前令牌并清除浏览器登录 Cookie。
                    await api('auth/logout', { method: 'POST', body: '{}' });
                    // 退出后立即移除当前账号事项，避免旧资料继续留在页面。
                    setWorkspaces([]);
                    // 关闭旧原文定位，避免切换事项后显示上一份通知。
                    setSource(undefined);
                    // 同步其他标签页并重新读取当前会话。
                    await onSessionChanged();
                  })
                }
              >
                <LogOut size={14} />
                <span>退出登录</span>
              </button>
            </div>
          </div>
        </div>
      </aside>

      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <button
              className="icon-button mobile-menu"
              aria-label="展开菜单"
              onClick={() => setMobileNav(!mobileNav)}
            >
              <LayoutGrid size={18} />
            </button>
            <span>工作空间</span>
            <ChevronRight size={13} />
            {/* 直接读取当前标签，不单独保存标题状态，所有切换入口都会同步更新路径。 */}
            <strong aria-current="page">{navigationLabels[tab]}</strong>
          </div>
          <div className="topbar-right">
            <span className="today">{today()}</span>
          </div>
        </header>
        <main className="main-content">
          <section className="greeting">
            <div>
              <h1>{navigationMeta[tab].heading}</h1>
              <p>{navigationMeta[tab].subtitle}</p>
            </div>
            <button className="button primary" onClick={() => openUpload()} disabled={!!busy}>
              <Plus size={17} />
              导入通知
            </button>
          </section>

          {/* 统计完全来自当前账号已加载数据，不混入其他用户资料。 */}
          <section className="stats" aria-label="事项统计">
            <div className="stat-card">
              <span className="stat-icon cobalt">
                <FolderOpen size={20} />
              </span>
              <div>
                <span>正在关注</span>
                <strong>
                  {workspaces.length}
                  <small>个事项</small>
                </strong>
              </div>
            </div>
            <div className="stat-card">
              <span className="stat-icon amber">
                <Clock3 size={20} />
              </span>
              <div>
                <span>待办行动</span>
                <strong>
                  {totalTasks.length}
                  <small>项待完成</small>
                </strong>
              </div>
            </div>
            <div className="stat-card">
              <span className="stat-icon emerald">
                <ShieldCheck size={20} />
              </span>
              <div>
                <span>原文依据</span>
                <strong>
                  {workspaces.reduce((sum, item) => sum + item.documents.length, 0)}
                  <small>份已归档</small>
                </strong>
              </div>
            </div>
          </section>

          {/* 未读队伍与队长通知横幅（教师拉人入队、暂无队长提示、任命/变更队长、移队/移除） */}
          {unreadNotifCount > 0 && (
            <section className="home-notif-strip" role="region" aria-label="队伍与队长通知">
              <div className="home-notif-strip-head">
                <strong>
                  <Bell size={15} />
                  你有 {unreadNotifCount} 条未读队伍与队长通知
                </strong>
                <div className="home-notif-strip-actions">
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => {
                      const firstUnread = accountNotifications.find((n) => !n.readAt);
                      openJoin('team', firstUnread?.teamId || undefined);
                    }}
                  >
                    <Crown size={13} />
                    查看我的队伍 / 申请队长
                  </button>
                  <button
                    type="button"
                    className="button secondary small"
                    onClick={() => void markNotificationsRead()}
                  >
                    全部标为已读
                  </button>
                </div>
              </div>
              <ul className="home-notif-strip-list">
                {accountNotifications
                  .filter((n) => !n.readAt)
                  .slice(0, 3)
                  .map((item) => (
                    <li key={item.id}>
                      <span>{item.message}</span>
                      <button
                        type="button"
                        className="text-link-btn"
                        onClick={() => {
                          openJoin('team', item.teamId || undefined);
                          void markNotificationsRead([item.id]);
                        }}
                      >
                        立即查看 →
                      </button>
                    </li>
                  ))}
              </ul>
            </section>
          )}

          {/* 无队长共享事项管理权限限制提示 */}
          {current && !currentTeamHasLeader && (
            <div role="status" className="alert warning">
              <Crown size={16} />
              <span>
                当前事项所属队伍「{currentTeam?.name || current.teamName || ''}
                」暂无队长：提交材料包、管理共享事项等队长权限操作已禁用，需先申请队长；普通队员仍可查看与准备草稿。
              </span>
              <button
                type="button"
                className="button primary small"
                onClick={() => openJoin('team', currentTeam?.id)}
              >
                去申请队长
              </button>
            </div>
          )}

          {/* 当前操作失败提示，只有存在错误时才占用布局。 */}
          {error && (
            <div role="alert" className="alert error">
              <AlertCircle size={16} />
              <span>{error}</span>
              <button aria-label="关闭错误" onClick={() => setError('')}>
                <X size={16} />
              </button>
            </div>
          )}
          {/* 成功提示与错误分开显示，用户可主动关闭。 */}
          {notice && (
            <div role="status" className="alert success">
              <CheckCircle2 size={16} />
              <span>{notice}</span>
              <button aria-label="关闭提示" onClick={() => setNotice('')}>
                <X size={16} />
              </button>
            </div>
          )}
          {/* 异步操作展示真实进度文案，按钮同时禁用重复操作。 */}
          {busy && (
            <div role="status" className="busy-bar">
              <LoaderCircle className="spin" size={16} />
              {busy}
            </div>
          )}

          <div className="content-grid">
            <div className="primary-column">
              <div className="area-heading">
                <h2>
                  事项资料 <span>{workspaces.length.toString().padStart(2, '0')}</span>
                </h2>
                <label className="search-box">
                  <Search size={14} />
                  <input
                    placeholder="查找事项"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label="查找事项"
                  />
                </label>
              </div>
              {workspaces.length > 0 && (
                <div className="workspace-strip">
                  {workspaces
                    .filter((item) => item.title.includes(search))
                    .map((item) => (
                      <button
                        key={item.id}
                        className={`workspace-chip ${item.id === activeId ? 'selected' : ''}`}
                        onClick={() => {
                          // 把用户选择的事项设置为当前项。
                          setActiveId(item.id);
                          // 关闭旧原文定位，避免切换事项后显示上一份通知。
                          setSource(undefined);
                          void silentRefresh();
                        }}
                      >
                        <FolderOpen size={14} />
                        <span>{item.title}</span>
                        {(item.teamId || item.sharedWithTeam) && (
                          <em className="workspace-chip-team">
                            队伍共享
                            {item.teamName || (item.teamId ? teamNameById.get(item.teamId) : '')
                              ? ` · ${item.teamName || teamNameById.get(item.teamId!)}`
                              : ''}
                          </em>
                        )}
                        <small>{item.documents.length} 份通知</small>
                      </button>
                    ))}
                </div>
              )}
              {/* 没有选中事项时按当前栏目展示对应中文引导空态与可点击跳转，不千篇一律停在首页。 */}
              {!current ? (
                <section className="empty-workspace" data-empty-tab={tab}>
                  <div className="empty-art">
                    <div className="art-paper">
                      {tab === 'tasks' ? (
                        <CheckCheck size={35} />
                      ) : tab === 'materials' ? (
                        <FileCheck2 size={35} />
                      ) : tab === 'packs' ? (
                        <FileArchive size={35} />
                      ) : tab === 'members' ? (
                        <Users size={35} />
                      ) : tab === 'chat' ? (
                        <MessageCircle size={35} />
                      ) : (
                        <FileText size={35} />
                      )}
                      <i />
                      <i />
                      <i />
                    </div>
                    <span className="art-check">
                      <Check size={20} />
                    </span>
                    <span className="art-spark">
                      <Sparkles size={22} />
                    </span>
                  </div>
                  <h2>{navigationMeta[tab].emptyTitle}</h2>
                  <p>{navigationMeta[tab].emptyDesc}</p>
                  <div className="empty-actions">
                    <button
                      type="button"
                      className="button primary"
                      onClick={() => {
                        const act = navigationMeta[tab].primaryAction;
                        if (act === 'join-team') openJoin('team');
                        else if (act === 'upload-url') openUpload(false, 'url');
                        else openUpload(false, 'file');
                      }}
                    >
                      {navigationMeta[tab].primaryAction === 'join-team' ? (
                        <Users size={17} />
                      ) : (
                        <UploadCloud size={17} />
                      )}
                      {navigationMeta[tab].primaryLabel}
                    </button>
                    {navigationMeta[tab].secondaryLabel && (
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => {
                          const act = navigationMeta[tab].secondaryAction;
                          if (act === 'join-team') openJoin('team');
                          else if (act === 'join-class') openJoin('class');
                          else openUpload(false, 'file');
                        }}
                      >
                        {navigationMeta[tab].secondaryLabel}
                      </button>
                    )}
                  </div>
                  <span className="file-hint">
                    支持 PDF · 图片 · 文本 · 公开网页，单文件最大 20 MB
                  </span>
                </section>
              ) : (
                <section className="notice-panel" key={current.id}>
                  <div className="notice-heading">
                    <div>
                      <div className="notice-meta">
                        <span className="pill">{current.category}</span>
                        <span>{current.documents.length} 份来源资料</span>
                        {(current.teamId || current.sharedWithTeam) && (
                          <span className="pill-soft team-shared-pill">
                            <Users size={11} />
                            队伍共享
                            {current.teamName ||
                            (current.teamId ? teamNameById.get(current.teamId) : '')
                              ? ` · ${current.teamName || teamNameById.get(current.teamId!)}`
                              : ''}
                          </span>
                        )}
                        {!isOwner && (
                          <span className="role-badge role-member">
                            {current.membershipRole === 'leader'
                              ? '当前队长 · 可导出提交材料包'
                              : '队员协作 · 原文只读'}
                          </span>
                        )}
                      </div>
                      <h2>{current.title}</h2>
                      <p>
                        {isOwner
                          ? '核对通知要求，生成待办、材料清单与材料包。'
                          : current.membershipRole === 'leader'
                            ? '你为本队伍当前队长：可认领待办、上传材料，并负责导出、下载与提交材料包审核。'
                            : '你已作为队员加入本事项：可认领待办、上传材料与完善材料包草稿。'}
                      </p>
                    </div>
                    <div className="notice-heading-actions">
                      {current.noticeId && (
                        <button
                          className="button secondary small"
                          onClick={() => void confirmTeacherNotice(current.noticeId!)}
                          disabled={!!busy}
                        >
                          <CheckCircle2 size={14} />
                          确认已知晓通知
                        </button>
                      )}
                      {isOwner && (
                        <button
                          className="button secondary small"
                          onClick={generateTasks}
                          disabled={!!busy}
                        >
                          <CheckCheck size={15} />
                          生成清单
                        </button>
                      )}
                      {canManagePlan && (
                        <button
                          className="icon-button"
                          aria-label="删除当前事项"
                          onClick={() => {
                            // 开始新操作或成功刷新后清除旧错误。
                            setError('');
                            // 当前事项删除同样先经过确认弹窗。
                            setDeleteTarget(current);
                          }}
                        >
                          <Trash2 size={16} />
                        </button>
                      )}
                    </div>
                  </div>
                  {/* 事项顶部来源核验盾牌横幅（仅负责人可见，避免队员误触发 owner-only 核验接口）。 */}
                  {isOwner && <VerificationBanner key={`ver-${current.id}`} workspace={current} />}
                  {/* 标签按角色显隐：队员协作事项隐藏仅负责人可用的「问知期」。 */}
                  <div className="tabs" role="tablist">
                    {tabs
                      .filter((item) => isOwner || item.id !== 'chat')
                      .map((item) => (
                        <button
                          key={item.id}
                          role="tab"
                          aria-selected={tab === item.id}
                          className={tab === item.id ? 'active' : ''}
                          onClick={() => setTab(item.id)}
                        >
                          {item.name}
                          {item.id === 'tasks' && current.tasks.length > 0 && (
                            <span>{current.tasks.length}</span>
                          )}
                          {item.id === 'materials' &&
                            materialSummary &&
                            materialSummary.gapCount > 0 && (
                              <span className="tab-badge-gap">{materialSummary.gapCount}</span>
                            )}
                        </button>
                      ))}
                  </div>

                  {/* 要求总览保留整理警告、日期冲突、资格核对和逐条来源入口。 */}
                  {tab === 'overview' && (
                    <div className="panel-body">
                      {current.analysisWarning && (
                        <div
                          className={`analysis-warning${current.extractionMode === 'ai' ? ' is-partial' : ''}`}
                          role="status"
                        >
                          <AlertCircle size={16} />
                          <p>{current.analysisWarning}</p>
                        </div>
                      )}
                      {current.documents.length === 0 ? (
                        <div className="small-empty">
                          <UploadCloud size={28} />
                          <p>事项已创建，导入通知后即可整理要求。</p>
                          <button className="button secondary" onClick={() => openUpload(true)}>
                            导入通知
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="extraction-note">
                            <CheckCircle2 size={15} />
                            <span>
                              {isOwner
                                ? '请核对通知中的要求和时间'
                                : '当前为队员只读视图，原文与要求条款仅负责人可修改'}
                            </span>
                            {isOwner && (
                              <button onClick={() => openUpload(true)}>
                                补充通知
                                <Plus size={13} />
                              </button>
                            )}
                          </div>
                          {conflicts.length > 0 && (
                            <div className="conflict-box">
                              <AlertCircle size={17} />
                              <div>
                                <strong>发现同类时间节点存在差异</strong>
                                <p>请对照各份通知确认适用日期，所有来源均已保留。</p>
                              </div>
                            </div>
                          )}
                          {isOwner ? (
                            <EligibilityPanel
                              key={current.id}
                              workspace={current}
                              profile={profile}
                              onEdit={() => setProfileDialog(true)}
                              onWorkspace={update}
                              onSource={showSource}
                            />
                          ) : (
                            <div className="pack-boundary-bar" role="note">
                              <ShieldCheck size={15} />
                              <span>
                                <strong>队员协作视图：</strong>
                                个人资格核对与通知问答仅在个人自有事项中基于本人资料运行；在此共享事项中可查看全部原文与要求、认领完成待办、上传材料并完善材料包草稿。
                              </span>
                            </div>
                          )}
                          {current.fields.some((field) => field.type === 'eligibility') && (
                            <details className="eligibility-original">
                              <summary>查看全部资格原文</summary>
                              {fieldGroup('eligibility', '原文资格条款', <ShieldCheck size={17} />)}
                            </details>
                          )}
                          {fieldGroup('material', '需要准备什么', <FileText size={17} />)}
                          {fieldGroup('date', '重要时间节点', <CalendarDays size={17} />)}
                          {fieldGroup('contact', '报名与联系', <MessageCircle size={17} />)}
                          {fieldGroup('other', '其他要求', <BookOpen size={17} />)}
                          {current.fields.length === 0 && (
                            <div className="small-empty">
                              <p>未找到可整理的要求，请查看原文或重新整理。</p>
                            </div>
                          )}
                          {isOwner && (
                            <div className="next-action">
                              <div>
                                <Sparkles size={17} />
                                <span>待办安排</span>
                              </div>
                              <button
                                className="button primary small"
                                onClick={generateTasks}
                                disabled={!!busy}
                              >
                                生成行动清单
                                <ArrowRight size={15} />
                              </button>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* 行动清单展示完成进度，确认状态与任务完成状态分别保存。 */}
                  {tab === 'tasks' && (
                    <div className="panel-body">
                      <div className="task-toolbar">
                        <div>
                          <h3>把准备，一项项完成</h3>
                          <p>
                            {canManagePlan
                              ? '先核对内容和日期，再确认保存。'
                              : '认领待办后可更新自己的完成进度。'}
                          </p>
                        </div>
                        {isOwner && (
                          <button
                            className="button secondary small"
                            onClick={generateTasks}
                            disabled={!!busy}
                          >
                            <Plus size={14} />
                            整理待办
                          </button>
                        )}
                      </div>
                      {current.tasks.length === 0 ? (
                        <div className="small-empty">
                          <CheckCheck size={30} />
                          <p>
                            {isOwner
                              ? '从通知的材料要求与时间节点生成行动清单。'
                              : '负责人暂未生成行动清单。'}
                          </p>
                          {isOwner && (
                            <button
                              className="button primary small"
                              onClick={generateTasks}
                              disabled={!!busy}
                            >
                              生成行动清单
                            </button>
                          )}
                        </div>
                      ) : (
                        (() => {
                          const taskCounts = {
                            all: current.tasks.length,
                            todo: current.tasks.filter((task) => task.status !== 'done').length,
                            draft: current.tasks.filter((task) => !task.confirmed).length,
                            done: current.tasks.filter((task) => task.status === 'done').length,
                          };
                          const visibleTasks = current.tasks.filter((task) => {
                            if (taskFilter === 'todo') return task.status !== 'done';
                            if (taskFilter === 'draft') return !task.confirmed;
                            if (taskFilter === 'done') return task.status === 'done';
                            return true;
                          });
                          return (
                            <>
                              <div className="progress-line">
                                <span>准备进度</span>
                                <div>
                                  <i style={{ width: `${progress}%` }} />
                                </div>
                                <strong>{progress}%</strong>
                              </div>
                              <div className="task-filters" role="group" aria-label="筛选行动清单">
                                {(
                                  [
                                    {
                                      id: 'all',
                                      label: '全部',
                                      count: taskCounts.all,
                                    },
                                    {
                                      id: 'todo',
                                      label: '待完成',
                                      count: taskCounts.todo,
                                    },
                                    {
                                      id: 'draft',
                                      label: '待确认',
                                      count: taskCounts.draft,
                                    },
                                    {
                                      id: 'done',
                                      label: '已完成',
                                      count: taskCounts.done,
                                    },
                                  ] as const
                                ).map((item) => (
                                  <button
                                    key={item.id}
                                    type="button"
                                    aria-pressed={taskFilter === item.id}
                                    className={`filter-pill ${taskFilter === item.id ? 'active' : ''}`}
                                    onClick={() => setTaskFilter(item.id)}
                                  >
                                    {item.label}
                                    <span>{item.count}</span>
                                  </button>
                                ))}
                              </div>
                              {visibleTasks.length === 0 ? (
                                <div className="small-empty compact-empty">
                                  <p>当前筛选下暂无任务。</p>
                                </div>
                              ) : (
                                <div className="task-list">
                                  {visibleTasks.map((rawTask) => {
                                    const task = rawTask as P1Task;
                                    const assignee = workspaceMembers.find(
                                      (m) => m.memberId === task.assigneeMemberId,
                                    );
                                    const myMember = workspaceMembers.find(
                                      (m) => m.userId === status.user?.id,
                                    );
                                    const canToggleStatus =
                                      canManagePlan ||
                                      (myMember && task.assigneeMemberId === myMember.memberId);
                                    return (
                                      <article
                                        key={task.id}
                                        className={`task-row ${task.status === 'done' ? 'done' : !task.confirmed ? 'is-draft' : 'is-todo'}`}
                                      >
                                        <button
                                          className="task-check"
                                          disabled={!!busy || !canToggleStatus}
                                          title={
                                            canToggleStatus
                                              ? undefined
                                              : '队员需先认领该待办后才可标记完成'
                                          }
                                          aria-label={
                                            task.status === 'done'
                                              ? `恢复任务${task.title}`
                                              : `完成任务${task.title}`
                                          }
                                          onClick={() =>
                                            patchTask(task.id, {
                                              status: task.status === 'done' ? 'todo' : 'done',
                                            })
                                          }
                                        >
                                          {task.status === 'done' ? (
                                            <CheckCircle2 size={20} />
                                          ) : (
                                            <Circle size={20} />
                                          )}
                                        </button>
                                        <div>
                                          <h4>{task.title}</h4>
                                          <p>
                                            <span className="task-date">
                                              <CalendarDays size={12} />
                                              {prettyDate(task.date)}
                                            </span>
                                            {task.status === 'doing' && (
                                              <span className="task-doing">进行中</span>
                                            )}
                                            <span
                                              className={
                                                task.confirmed ? 'task-confirmed' : 'task-draft'
                                              }
                                            >
                                              {task.confirmed ? '已确认' : '待确认'}
                                            </span>
                                            {task.suggested && (
                                              <span className="task-suggested">准备日期建议</span>
                                            )}
                                            {assignee && (
                                              <span className="task-assignee">
                                                <UserCheck size={11} />
                                                {assignee.displayName}
                                              </span>
                                            )}
                                          </p>
                                          <div className="task-row-foot">
                                            {task.source && sourceButton(task.source)}
                                            {!task.assigneeMemberId && (
                                              <button
                                                type="button"
                                                className="task-claim-btn"
                                                disabled={!!busy}
                                                onClick={() => void claimTask(task.id)}
                                              >
                                                <UserCheck size={12} />
                                                认领待办
                                              </button>
                                            )}
                                            {canManagePlan && workspaceMembers.length > 1 && (
                                              <select
                                                className="task-assign-select"
                                                aria-label={`指派任务${task.title}`}
                                                value={task.assigneeMemberId || ''}
                                                disabled={!!busy}
                                                onChange={(e) =>
                                                  void patchTask(task.id, {
                                                    assigneeMemberId: e.target.value || null,
                                                  })
                                                }
                                              >
                                                <option value="">未指派</option>
                                                {workspaceMembers.map((m) => (
                                                  <option key={m.memberId} value={m.memberId}>
                                                    指派：{m.displayName}
                                                  </option>
                                                ))}
                                              </select>
                                            )}
                                          </div>
                                        </div>
                                        {canManagePlan && (
                                          <button
                                            className="icon-button"
                                            onClick={() => setEditTask({ ...task })}
                                            aria-label={`编辑任务${task.title}`}
                                          >
                                            <Pencil size={14} />
                                          </button>
                                        )}
                                      </article>
                                    );
                                  })}
                                </div>
                              )}
                              <div className="task-actions">
                                {canManagePlan && (
                                  <button
                                    className="button primary small"
                                    disabled={!!busy}
                                    onClick={() =>
                                      run('正在确认清单', async () =>
                                        update(
                                          await api<Workspace>(
                                            `workspaces/${current.id}/confirm-tasks`,
                                            {
                                              method: 'POST',
                                              body: '{}',
                                            },
                                          ),
                                        ),
                                      )
                                    }
                                  >
                                    <CheckCheck size={15} />
                                    确认当前清单
                                  </button>
                                )}
                                <a
                                  className={`button secondary small ${current.tasks.some((task) => task.confirmed && task.date) ? '' : 'disabled'}`}
                                  href={`/api/workspaces/${current.id}/calendar`}
                                >
                                  <ArrowDownToLine size={15} />
                                  导出已确认日历
                                </a>
                              </div>
                              <p className="subtle-note">
                                仅导出已确认且带日期的任务。全天节点会按全天事件导入。
                              </p>
                            </>
                          );
                        })()
                      )}
                    </div>
                  )}

                  {/* 原文列表支持回看和重新整理，重试不覆盖人工已确认要求。 */}
                  {tab === 'voice' && status.user && (
                    <VoiceNotesPanel
                      key={`${status.user.id}:${current.id}:${canManagePlan}`}
                      workspaceId={current.id}
                      canManage={canManagePlan}
                      onApplied={update}
                    />
                  )}
                  {tab === 'documents' && (
                    <div className="panel-body">
                      <div className="task-toolbar">
                        <div>
                          <h3>通知原文</h3>
                          <p>可关联同一事项的补充通知。</p>
                        </div>
                        {isOwner && (
                          <button
                            className="button secondary small"
                            onClick={() => openUpload(true)}
                            disabled={!!busy}
                          >
                            <Plus size={14} />
                            关联通知
                          </button>
                        )}
                      </div>
                      {docs.length > 0 && (
                        <div className="document-list">
                          {docs.map((doc) => (
                            <article key={doc.id} className="document-card">
                              <button
                                className="document-row"
                                onClick={() =>
                                  showSource({
                                    documentId: doc.id,
                                    name: doc.name,
                                    page: 1,
                                    quote: '',
                                  })
                                }
                              >
                                <span className="document-icon">
                                  <FileText size={20} />
                                </span>
                                <div className="document-info">
                                  <strong>{doc.name}</strong>
                                  <p>
                                    <span>{doc.pages.length} 页</span>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {doc.sourceKind === 'meeting-note'
                                        ? '会议速记（补充来源）'
                                        : doc.mode === 'web'
                                          ? doc.retrieval === 'browser'
                                            ? '浏览器网页快照'
                                            : '网页正文快照'
                                          : doc.mode === 'ocr'
                                            ? '文字识别'
                                            : doc.mode === 'vision'
                                              ? '图片识别'
                                              : '文字提取'}
                                    </span>
                                  </p>
                                </div>
                              </button>
                              <div className="document-card-actions">
                                <button
                                  className="button secondary small"
                                  onClick={() =>
                                    showSource({
                                      documentId: doc.id,
                                      name: doc.name,
                                      page: 1,
                                      quote: '',
                                    })
                                  }
                                >
                                  {doc.sourceKind === 'meeting-note' ? '查看速记' : '打开原文'}
                                  <ArrowUpRight size={13} />
                                </button>
                                {isOwner && (
                                  <button
                                    className="button secondary small"
                                    disabled={!!busy}
                                    onClick={() =>
                                      run('正在重新整理', async () => {
                                        update(
                                          await api<Workspace>(
                                            `workspaces/${current.id}/reanalyze/${doc.id}`,
                                            { method: 'POST', body: '{}' },
                                          ),
                                        );
                                        // 说明重试保留了人工已确认内容和待办状态。
                                        setNotice('已重新整理，已确认要求和待办保留。');
                                      })
                                    }
                                  >
                                    <RefreshCw size={13} />
                                    重新整理
                                  </button>
                                )}
                              </div>
                            </article>
                          ))}
                        </div>
                      )}
                      {!docs.length && (
                        <div className="small-empty">导入通知后，原文件会保存在这里。</div>
                      )}
                    </div>
                  )}

                  {/* 材料清单与缺口提醒按事项 ID 重建，附件与四态由后端管理。 */}
                  {tab === 'materials' && (
                    <MaterialsPanel
                      key={current.id}
                      workspace={current}
                      isOwner={isOwner}
                      onSource={showSource}
                      onSummaryChange={setMaterialSummary}
                    />
                  )}

                  {/* 材料包一键生成、版本导出与审核批注。 */}
                  {tab === 'packs' && (
                    <PacksPanel
                      key={current.id}
                      workspace={current}
                      teamHasLeader={currentTeamHasLeader}
                      onSource={showSource}
                    />
                  )}

                  {/* 团队成员与指导教师（由队伍自动同步，无单事项邀请码）。 */}
                  {tab === 'members' && status.user && (
                    <MembersPanel
                      key={current.id}
                      workspace={current}
                      currentUserId={status.user.id}
                      onMembersLoaded={setWorkspaceMembers}
                      onOpenTeams={() => openJoin('team')}
                      onLeftWorkspace={async () => {
                        await load();
                        setTab('overview');
                        setNotice('你已退出该协作事项。');
                      }}
                    />
                  )}

                  {/* 问答组件仅负责人可用，按事项 ID 重建，切换事项时旧请求会取消。 */}
                  {tab === 'chat' && isOwner && (
                    <ChatPanel
                      key={current.id}
                      workspace={current}
                      onWorkspace={update}
                      onSource={showSource}
                    />
                  )}
                </section>
              )}
            </div>

            <aside className="right-column" key={current?.id || 'empty'}>
              <section className="timeline-card">
                <div className="section-heading">
                  <h3>
                    <CalendarDays size={17} />
                    重要时间
                  </h3>
                  <span>当前事项</span>
                </div>
                {timelineItems.length ? (
                  <div className="timeline">
                    {timelineItems.map((entry, index) => (
                      <button
                        key={entry.key}
                        className={`timeline-item ${entry.done ? 'is-done' : ''}`}
                        onClick={() => {
                          if (entry.source) {
                            showSource(entry.source);
                          } else if (entry.task) {
                            setTab('tasks');
                            if (canManagePlan) setEditTask({ ...entry.task });
                          }
                        }}
                      >
                        <span className={`timeline-dot ${index === 0 ? 'first' : ''}`} />
                        <div>
                          <div className="timeline-time-row">
                            <time>{prettyDate(entry.date)}</time>
                            {entry.done ? (
                              <em className="timeline-badge is-done">已完成</em>
                            ) : entry.confirmed ? (
                              <em className="timeline-badge is-confirmed">已确认</em>
                            ) : null}
                            {entry.fromTask && <em className="timeline-badge">同步自待办</em>}
                          </div>
                          <strong>{entry.title}</strong>
                          <span>
                            {entry.source ? '查看来源' : '前往行动清单'}
                            <ArrowUpRight size={11} />
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="timeline-empty">
                    <CalendarDays size={28} />
                    <p>
                      导入通知后，
                      <br />
                      重要时间会出现在这里。
                    </p>
                  </div>
                )}
                <div className="timeline-footer">
                  <Clock3 size={12} />
                  日期精度以通知原文为准
                </div>
              </section>
              {isOwner && current && current.documents.length > 0 && tab !== 'chat' ? (
                <section className="ask-card">
                  <div className="ask-orbit">
                    <Sparkles size={23} />
                  </div>
                  <h3>通知问答</h3>
                  <p>按原文回答，保留引用。</p>
                  <button onClick={() => selectNav('chat')}>
                    开始提问
                    <ArrowRight size={16} />
                  </button>
                </section>
              ) : current && tab === 'chat' ? (
                <section className="ask-card side-context-card">
                  <div className="side-context-head">
                    <ShieldCheck size={17} />
                    <h3>问答依据与快捷入口</h3>
                  </div>
                  <p>
                    当前基于 <strong>{docs.length}</strong> 份归档原文与{' '}
                    <strong>{current.fields.length}</strong>{' '}
                    条提取要求作答，每条回答均保留页码引用。
                  </p>
                  <div className="side-context-actions">
                    <button type="button" onClick={() => selectNav('documents')}>
                      查看原文
                      <ArrowUpRight size={14} />
                    </button>
                    <button type="button" onClick={() => selectNav('materials')}>
                      材料缺口
                      <ArrowRight size={14} />
                    </button>
                  </div>
                </section>
              ) : (
                <section className="ask-card side-context-card">
                  <div className="side-context-head">
                    <Sparkles size={17} />
                    <h3>快速开始</h3>
                  </div>
                  <p>支持上传 PDF、图片、纯文本或公开网页，自动整理关键时间与必交材料。</p>
                  <div className="side-context-actions">
                    <button type="button" onClick={() => openUpload()}>
                      导入通知
                      <ArrowRight size={14} />
                    </button>
                    <button type="button" onClick={() => openJoin('class')}>
                      比赛 / 队伍
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                </section>
              )}
            </aside>
          </div>
        </main>
      </div>

      {/* 导入弹窗根据模式提交文件、正文或链接，由服务器统一校验。 */}
      {upload && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setUpload(false);
          }}
        >
          <section
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="upload-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h2 id="upload-title">导入通知</h2>
              </div>
              <button
                className="icon-button"
                aria-label="关闭导入"
                disabled={!!busy}
                onClick={() => {
                  setUploadError('');
                  setUpload(false);
                }}
              >
                <X size={20} />
              </button>
            </div>
            <form onSubmit={importNotice}>
              <label>
                事项名称
                <input
                  placeholder={attach ? current?.title : '例如：校园创新挑战赛'}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={120}
                  disabled={attach}
                />
              </label>
              {current && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={attach}
                    onChange={(e) => setAttach(e.target.checked)}
                  />
                  关联到当前事项「{current.title}」
                </label>
              )}
              {!attach && leaderTeams.length > 1 && (
                <label>
                  共享给我的队伍（新建事项自动同步全队）
                  <select
                    value={uploadTeamId}
                    onChange={(e) => setUploadTeamId(e.target.value)}
                    disabled={!!busy}
                  >
                    {leaderTeams.map((team) => (
                      <option key={team.id} value={team.id}>
                        {team.name}（{team.memberCount} 人）
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {/* 模式切换按钮不会提交表单，实际导入统一由表单底部按钮触发。 */}
              <div className="segmented" aria-label="通知导入方式">
                {(
                  [
                    { id: 'file', label: '上传文件' },
                    { id: 'text', label: '粘贴正文' },
                    { id: 'url', label: '网页链接' },
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={uploadMode === mode.id}
                    disabled={!!busy}
                    className={uploadMode === mode.id ? 'selected' : ''}
                    onClick={() => {
                      setUploadError('');
                      setUploadErrorFromUrl(false);
                      setUploadMode(mode.id);
                    }}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
              {uploadMode === 'file' ? (
                <label
                  className="drop-zone"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    // 拖入文件时阻止浏览器直接导航打开文件。
                    e.preventDefault();
                    // 每次导入只选择拖入的第一份文件。
                    setFile(e.dataTransfer.files[0]);
                  }}
                >
                  <UploadCloud size={34} />
                  <strong>{file ? file.name : '点击选择，或拖入通知文件'}</strong>
                  <span>PDF、PNG、JPEG、TXT · 最大 20 MB · PDF 不限页数</span>
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.txt,.md"
                    onChange={(e) => setFile(e.target.files?.[0])}
                  />
                </label>
              ) : uploadMode === 'url' ? (
                <div className="url-import">
                  <span className="url-import-icon">
                    <Link2 size={26} />
                  </span>
                  <label>
                    通知网页链接
                    <input
                      type="url"
                      inputMode="url"
                      placeholder="https://学校官网/通知详情"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      maxLength={4096}
                      required
                      disabled={!!busy}
                    />
                  </label>
                  <p>读取网页正文，提取日期、材料和资格要求。</p>
                  <small>支持公开通知网页；PDF、图片请下载后上传。</small>
                </div>
              ) : (
                <label>
                  通知正文
                  <textarea
                    rows={8}
                    placeholder="将完整通知粘贴到这里，保留日期、材料与资格要求…"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    maxLength={80000}
                  />
                </label>
              )}
              <div className="upload-tip">
                <ShieldCheck size={15} />
                {uploadMode === 'url' ? '保存正文快照和来源链接。' : '保留原文件，支持引用回查。'}
              </div>
              {/* 导入失败仅在弹窗内展示，不污染外层主页面；网页失败提供一键切粘贴正文/上传文件引导。 */}
              {uploadError && (
                <div className="alert error modal-upload-alert" role="alert">
                  <div className="teacher-import-alert-main">
                    <AlertCircle size={15} />
                    <span>{uploadError}</span>
                  </div>
                  {uploadErrorFromUrl && (
                    <div className="url-error-guidance">
                      {safeExternalUrl(url) && (
                        <a
                          href={safeExternalUrl(url)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="button secondary small"
                        >
                          <ExternalLink size={13} />
                          在新窗口打开原网页
                        </a>
                      )}
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => {
                          setUploadError('');
                          setUploadErrorFromUrl(false);
                          setUploadMode('text');
                        }}
                      >
                        <FileText size={13} />
                        改用粘贴正文
                      </button>
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => {
                          setUploadError('');
                          setUploadErrorFromUrl(false);
                          setUploadMode('file');
                        }}
                      >
                        <UploadCloud size={13} />
                        改用上传文件
                      </button>
                    </div>
                  )}
                </div>
              )}
              {/* 异步操作展示真实进度文案，按钮同时禁用重复操作。 */}
              {busy && (
                <p className="processing">
                  <LoaderCircle size={15} className="spin" />
                  {busy}
                </p>
              )}
              <button
                className="button primary full"
                disabled={
                  !!busy ||
                  (uploadMode === 'file'
                    ? !file
                    : uploadMode === 'url'
                      ? !url.trim()
                      : text.trim().length < 10)
                }
              >
                {busy ? '正在整理，请稍候…' : '开始整理通知'}
                <ArrowRight size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {/* 只有引用文档仍属于当前事项时才打开原文抽屉。 */}
      {source && sourceDoc && (
        <div className="drawer-backdrop" onClick={() => setSource(undefined)}>
          <section
            className="source-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="原文依据"
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <div>
                <h2>通知原文</h2>
              </div>
              <button
                className="icon-button"
                aria-label="关闭原文"
                onClick={() => setSource(undefined)}
              >
                <X size={20} />
              </button>
            </header>
            <div className="source-file">
              <FileText size={19} />
              <strong>{sourceDoc.name}</strong>
              {sourceDoc.sourceKind === 'meeting-note' && <small>会议速记（补充来源）</small>}
            </div>
            {sourceDoc.url && (
              <div className="web-source">
                <a href={sourceDoc.url} target="_blank" rel="noopener noreferrer">
                  <Link2 size={14} />
                  <span>打开原网页</span>
                  <ArrowUpRight size={14} />
                </a>
                <span>{sourceDoc.url}</span>
                {sourceDoc.fetchedAt && (
                  <small>
                    {sourceDoc.retrieval === 'browser' ? '浏览器网页快照' : '正文快照'} ·{' '}
                    {new Date(sourceDoc.fetchedAt).toLocaleString('zh-CN', {
                      timeZone: 'Asia/Shanghai',
                    })}{' '}
                    抓取
                  </small>
                )}
              </div>
            )}
            {/* 翻页只改变原始页码，清空上一页引文，防止错误定位。 */}
            <div className="source-toolbar">
              <button
                onClick={() =>
                  setSource({
                    ...source,
                    page: Math.max(1, source.page - 1),
                    quote: '',
                  })
                }
                disabled={source.page <= 1}
              >
                上一页
              </button>
              <span>
                第 {source.page} / {sourceDoc.pages.length} 页
              </span>
              <button
                onClick={() =>
                  setSource({
                    ...source,
                    page: Math.min(sourceDoc.pages.length, source.page + 1),
                    quote: '',
                  })
                }
                disabled={source.page >= sourceDoc.pages.length}
              >
                下一页
              </button>
            </div>
            {(sourceDoc as { hasOriginalFile?: boolean }).hasOriginalFile !== false && (
              <div className="segmented">
                <button
                  className={sourceView === 'recognized' ? 'selected' : ''}
                  onClick={() => setSourceView('recognized')}
                >
                  识别正文
                </button>
                <button
                  className={sourceView === 'original' ? 'selected' : ''}
                  onClick={() => setSourceView('original')}
                >
                  {sourceDoc.url ? '网页快照' : '原始文件'}
                </button>
              </div>
            )}
            {/* 用户从要求或回答点击来源时，单独展示本次真实引用。 */}
            {source.quote && (
              <blockquote>
                <small>本次引用</small>
                {source.quote}
              </blockquote>
            )}
            {/* PDF 和图片通过鉴权接口预览，文本按原页序显示；无原文件快照时仅展示识别正文。 */}
            <div className="source-content">
              {sourceView === 'original' &&
              (sourceDoc as { hasOriginalFile?: boolean }).hasOriginalFile !== false &&
              sourceDoc.mime === 'application/pdf' ? (
                <iframe
                  title="PDF 原始通知"
                  src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}#page=${source.page}`}
                />
              ) : sourceView === 'original' &&
                (sourceDoc as { hasOriginalFile?: boolean }).hasOriginalFile !== false &&
                sourceDoc.mime.startsWith('image/') ? (
                <img
                  alt="通知原始图片"
                  src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}`}
                />
              ) : (
                <pre>{sourceDoc.pages[source.page - 1]}</pre>
              )}
            </div>
            <p className="source-footnote">
              {sourceDoc.url
                ? '导入时的正文快照。网页附件和图片未自动读取。'
                : '识别内容请与原文件核对。'}
            </p>
          </section>
        </div>
      )}

      {/* 任务编辑使用副本，确认后才请求服务器保存并标记已核对。 */}
      {editTask && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setEditTask(undefined);
          }}
        >
          <section
            className="modal compact"
            role="dialog"
            aria-modal="true"
            aria-label="编辑任务"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>确认这一步</h2>
              <button
                className="icon-button"
                aria-label="关闭任务编辑"
                onClick={() => setEditTask(undefined)}
              >
                <X size={20} />
              </button>
            </div>
            <form
              onSubmit={(event) => {
                // 表单改为异步提交，不刷新整页或丢失当前编辑状态。
                event.preventDefault();
                // 提交时固定当前编辑副本，后续异步响应不读取变化中的编辑状态。
                const task = editTask;
                run('正在保存', async () => {
                  update(
                    await api<Workspace>(`workspaces/${current?.id}/tasks/${task.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({
                        title: task.title,
                        date: task.date,
                        status: task.status,
                        confirmed: true,
                      }),
                    }),
                  );
                  // 关闭待办编辑副本，避免在新事项中提交旧任务。
                  setEditTask(undefined);
                });
              }}
            >
              <label>
                任务内容
                <textarea
                  rows={3}
                  value={editTask.title}
                  onChange={(e) => setEditTask({ ...editTask, title: e.target.value })}
                  required
                  maxLength={600}
                />
              </label>
              <label>
                任务状态
                <select
                  value={editTask.status}
                  onChange={(e) =>
                    setEditTask({
                      ...editTask,
                      status: e.target.value as Task['status'],
                    })
                  }
                >
                  <option value="todo">待完成</option>
                  <option value="doing">进行中</option>
                  <option value="done">已完成</option>
                </select>
              </label>
              <label>
                准备或截止日期
                <input
                  type="date"
                  value={editTask.date.slice(0, 10)}
                  onChange={(e) => setEditTask({ ...editTask, date: e.target.value })}
                />
              </label>
              {editTask.date.length > 10 && (
                <p className="subtle-note">
                  原日期包含时间 {prettyDate(editTask.date)}
                  。修改日期后按全天任务保存。
                </p>
              )}
              <p className="subtle-note">请核对通知中的节点类型，以及你计划完成准备的日期。</p>
              <button className="button primary full" disabled={!!busy}>
                确认并保存
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {/* 要求核对同时保留原引文，允许修订识别正文但不改原始文件。 */}
      {editField && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setEditField(undefined);
          }}
        >
          <section
            className="modal compact"
            role="dialog"
            aria-modal="true"
            aria-label="核对要求"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>核对通知要求</h2>
              <button
                className="icon-button"
                aria-label="关闭要求编辑"
                onClick={() => setEditField(undefined)}
              >
                <X size={20} />
              </button>
            </div>
            <p className="subtle-note">原文依据</p>
            <blockquote>{editField.source.quote}</blockquote>
            <form
              onSubmit={(event) => {
                // 表单改为异步提交，不刷新整页或丢失当前编辑状态。
                event.preventDefault();
                run('正在保存核对结果', async () => {
                  update(
                    await api<Workspace>(`workspaces/${current?.id}/fields/${editField.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({
                        value: editField.value,
                        confirmed: true,
                      }),
                    }),
                  );
                  // 关闭要求编辑副本，后续核对需要重新选择。
                  setEditField(undefined);
                });
              }}
            >
              {editField.type === 'date' && (
                <label>
                  快捷设定明确日期（同步更新右侧重要时间）
                  <input
                    type="date"
                    value={(editField.date || '').slice(0, 10)}
                    onChange={(e) => {
                      const nextDate = e.target.value;
                      setEditField({
                        ...editField,
                        date: nextDate,
                        value: nextDate || editField.value,
                      });
                    }}
                  />
                </label>
              )}
              <label>
                确认后的要求
                <textarea
                  rows={5}
                  value={editField.value}
                  onChange={(e) => setEditField({ ...editField, value: e.target.value })}
                  required
                  maxLength={600}
                />
              </label>
              <button className="button primary full" disabled={!!busy}>
                已核对原文，保存
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}

      {joinDialog && (
        <JoinDialog
          initialMode={joinDialogMode}
          initialTeamId={joinInitialTeamId}
          identity={status.identity}
          notifications={accountNotifications}
          onNotificationsChanged={loadNotifications}
          onClose={() => setJoinDialog(false)}
          onWorkspaceClaimed={async (workspace) => {
            update(workspace);
            setActiveId(workspace.id);
            setTab('overview');
            setNotice(`已领取教师通知「${workspace.title}」，结构化要求与待办已就绪。`);
          }}
          onJoinedWorkspace={async () => {
            await load();
            setNotice('队伍与共享事项已同步至工作台。');
          }}
        />
      )}
      <AccountSecurityDialog
        open={securityDialog}
        userId={status.user?.id}
        avatar={avatar}
        onAvatarChanged={setUpdatedAvatar}
        canUploadAvatar={
          !status.user?.isAdmin &&
          (!status.user?.teacherStatus ||
            status.user.teacherStatus === 'none' ||
            status.user.teacherStatus === 'verified')
        }
        username={status.user?.username || ''}
        identity={status.identity}
        isAdmin={status.user?.isAdmin}
        onClose={() => setSecurityDialog(false)}
        onUpdated={onSessionChanged}
      />
      {/* 个人条件只使用当前账号资料，保存后触发资格结果指纹刷新。 */}
      {profileDialog && profile && (
        <ProfileDialog
          profile={profile}
          onSaved={setProfile}
          onClose={() => setProfileDialog(false)}
        />
      )}
      {/* 修改密码必须验证原密码，新密码使用前后端共用长度规则。 */}
      {passwordDialog && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setPasswordDialog(false);
          }}
        >
          <section
            className="modal compact"
            role="dialog"
            aria-modal="true"
            aria-label="修改密码"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>修改密码</h2>
              <button
                className="icon-button"
                aria-label="关闭修改密码"
                onClick={() => setPasswordDialog(false)}
                disabled={!!busy}
              >
                <X size={20} />
              </button>
            </div>
            <form
              onSubmit={(event) => {
                // 表单改为异步提交，不刷新整页或丢失当前编辑状态。
                event.preventDefault();
                run('正在更新密码', async () => {
                  // 修改密码提交原密码和新密码，后端负责哈希与撤销旧会话。
                  await api('auth/change-password', {
                    method: 'POST',
                    body: JSON.stringify({
                      currentPassword,
                      password: newPassword,
                    }),
                  });
                  // 更新成功后关闭密码弹窗。
                  setPasswordDialog(false);
                  // 清空原密码内存状态，不保留上次输入。
                  setCurrentPassword('');
                  // 清空新密码内存状态。
                  setNewPassword('');
                  // 明确说明密码更新同时撤销了其他设备旧会话。
                  setNotice('密码已更新，其他设备已退出登录。');
                });
              }}
            >
              <label>
                原密码
                <input
                  type="password"
                  autoComplete="current-password"
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  required
                  maxLength={EXISTING_PASSWORD_MAX_LENGTH}
                />
              </label>
              <label>
                新密码
                <input
                  type="password"
                  autoComplete="new-password"
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  placeholder={PASSWORD_PLACEHOLDER}
                  minLength={PASSWORD_MIN_LENGTH}
                  maxLength={PASSWORD_MAX_LENGTH}
                  required
                />
              </label>
              {/* 未读队伍与队长通知横幅（教师拉人入队、暂无队长提示、任命/变更队长、移队/移除） */}
              {unreadNotifCount > 0 && (
                <section className="home-notif-strip" role="region" aria-label="队伍与队长通知">
                  <div className="home-notif-strip-head">
                    <strong>
                      <Bell size={15} />
                      你有 {unreadNotifCount} 条未读队伍与队长通知
                    </strong>
                    <div className="home-notif-strip-actions">
                      <button
                        type="button"
                        className="button primary small"
                        onClick={() => {
                          const firstUnread = accountNotifications.find((n) => !n.readAt);
                          openJoin('team', firstUnread?.teamId || undefined);
                        }}
                      >
                        <Crown size={13} />
                        查看我的队伍 / 申请队长
                      </button>
                      <button
                        type="button"
                        className="button secondary small"
                        onClick={() => void markNotificationsRead()}
                      >
                        全部标为已读
                      </button>
                    </div>
                  </div>
                  <ul className="home-notif-strip-list">
                    {accountNotifications
                      .filter((n) => !n.readAt)
                      .slice(0, 3)
                      .map((item) => (
                        <li key={item.id}>
                          <span>{item.message}</span>
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => {
                              openJoin('team', item.teamId || undefined);
                              void markNotificationsRead([item.id]);
                            }}
                          >
                            立即查看 →
                          </button>
                        </li>
                      ))}
                  </ul>
                </section>
              )}

              {/* 无队长共享事项管理权限限制提示 */}
              {current && !currentTeamHasLeader && (
                <div role="status" className="alert warning">
                  <Crown size={16} />
                  <span>
                    当前事项所属队伍「{currentTeam?.name || current.teamName || ''}
                    」暂无队长：提交材料包、管理共享事项等队长权限操作已禁用，需先申请队长；普通队员仍可查看与准备草稿。
                  </span>
                  <button
                    type="button"
                    className="button primary small"
                    onClick={() => openJoin('team', currentTeam?.id)}
                  >
                    去申请队长
                  </button>
                </div>
              )}

              {/* 当前操作失败提示，只有存在错误时才占用布局。 */}
              {error && (
                <p role="alert" className="error-text">
                  {error}
                </p>
              )}
              <button className="button primary full" disabled={!!busy}>
                更新密码
                <Check size={16} />
              </button>
            </form>
          </section>
        </div>
      )}
      {/* 删除确认固定显示所选事项，确认后才删除关联通知、待办和历史。 */}
      {deleteTarget && (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (!busy) setDeleteTarget(undefined);
          }}
        >
          <section
            className="modal compact"
            role="dialog"
            aria-modal="true"
            aria-label="删除事项"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>删除这个事项？</h2>
              <button
                className="icon-button"
                aria-label="关闭删除确认"
                disabled={!!busy}
                onClick={() => setDeleteTarget(undefined)}
              >
                <X size={20} />
              </button>
            </div>
            <p className="subtle-note">
              将删除「{deleteTarget.title}」及其关联通知、待办和问答记录。
            </p>
            {/* 未读队伍与队长通知横幅（教师拉人入队、暂无队长提示、任命/变更队长、移队/移除） */}
            {unreadNotifCount > 0 && (
              <section className="home-notif-strip" role="region" aria-label="队伍与队长通知">
                <div className="home-notif-strip-head">
                  <strong>
                    <Bell size={15} />
                    你有 {unreadNotifCount} 条未读队伍与队长通知
                  </strong>
                  <div className="home-notif-strip-actions">
                    <button
                      type="button"
                      className="button primary small"
                      onClick={() => {
                        const firstUnread = accountNotifications.find((n) => !n.readAt);
                        openJoin('team', firstUnread?.teamId || undefined);
                      }}
                    >
                      <Crown size={13} />
                      查看我的队伍 / 申请队长
                    </button>
                    <button
                      type="button"
                      className="button secondary small"
                      onClick={() => void markNotificationsRead()}
                    >
                      全部标为已读
                    </button>
                  </div>
                </div>
                <ul className="home-notif-strip-list">
                  {accountNotifications
                    .filter((n) => !n.readAt)
                    .slice(0, 3)
                    .map((item) => (
                      <li key={item.id}>
                        <span>{item.message}</span>
                        <button
                          type="button"
                          className="text-link-btn"
                          onClick={() => {
                            openJoin('team', item.teamId || undefined);
                            void markNotificationsRead([item.id]);
                          }}
                        >
                          立即查看 →
                        </button>
                      </li>
                    ))}
                </ul>
              </section>
            )}

            {/* 无队长共享事项管理权限限制提示 */}
            {current && !currentTeamHasLeader && (
              <div role="status" className="alert warning">
                <Crown size={16} />
                <span>
                  当前事项所属队伍「{currentTeam?.name || current.teamName || ''}
                  」暂无队长：提交材料包、管理共享事项等队长权限操作已禁用，需先申请队长；普通队员仍可查看与准备草稿。
                </span>
                <button
                  type="button"
                  className="button primary small"
                  onClick={() => openJoin('team', currentTeam?.id)}
                >
                  去申请队长
                </button>
              </div>
            )}

            {/* 当前操作失败提示，只有存在错误时才占用布局。 */}
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            <div className="modal-actions">
              <button
                className="button secondary"
                disabled={!!busy}
                onClick={() => setDeleteTarget(undefined)}
              >
                保留事项
              </button>
              <button
                className="button danger"
                disabled={!!busy}
                onClick={() =>
                  run('正在删除', async () => {
                    // 用户确认后才删除所选事项及其关联资料。
                    await api(`workspaces/${deleteTarget.id}`, {
                      method: 'DELETE',
                    });
                    // 删除成功后关闭确认弹窗。
                    setDeleteTarget(undefined);
                    // 关闭旧原文定位，避免切换事项后显示上一份通知。
                    setSource(undefined);
                    // 删除后重新载入当前账号事项，并修正已失效的选中 ID。
                    await load();
                  })
                }
              >
                删除事项
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
  return (
    <OwnAvatar.Provider value={{ userId: status.user?.id, avatar }}>{content}</OwnAvatar.Provider>
  );
}
