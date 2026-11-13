'use client';

import { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import {
  ArrowDownToLine,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CalendarDays,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock3,
  FileText,
  FolderOpen,
  LayoutGrid,
  LoaderCircle,
  MessageCircle,
  Plus,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  UploadCloud,
  X,
  AlertCircle,
  Pencil,
  Trash2,
  Link2,
  LogOut,
  KeyRound,
  Settings,
} from 'lucide-react';
import type { Field, Source, Status, Task, Workspace, PersonalProfile } from '@/lib/types';
import { conflictingDates, dateDisplayLabel } from '@/lib/notice-rules';
import { browserRetryCodes, publicTrack, readBrowserSnapshot } from '@/lib/browser-web';
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_PLACEHOLDER,
  EXISTING_PASSWORD_MAX_LENGTH,
} from '@/lib/password-policy';
import AuthPanel from './auth-panel';
// 首次部署与发件配置按需加载，普通工作台不必下载维护表单。
const SetupPanel = dynamic(() => import('./setup-panel'));
const MailSettingsDialog = dynamic(() => import('./mail-settings-dialog'));
const ModelSettingsDialog = dynamic(() => import('./model-settings-dialog'));
import ProfileDialog from './profile-dialog';
import EligibilityPanel from './eligibility-panel';
// 问答组件按需加载，首次打开工作台时不必下载全部问答交互代码。
const ChatPanel = dynamic(() => import('./chat-panel'), {
  loading: () => <div className="small-empty">正在打开通知问答…</div>,
});

// 四个标签分别对应要求、清单、原文和问答。
type Tab = 'overview' | 'tasks' | 'documents' | 'chat';
// 标签 ID 与显示名称集中维护，内容区域按同一 ID 切换。
const tabs: { id: Tab; name: string }[] = [
  { id: 'overview', name: '要求总览' },
  { id: 'tasks', name: '行动清单' },
  { id: 'documents', name: '通知原文' },
  { id: 'chat', name: '问知期' },
];
// 顶部路径与侧栏共用栏目名称，避免内容已切换但路径仍显示工作台。
const navigationLabels: Record<Tab, string> = {
  overview: '我的工作台',
  tasks: '行动清单',
  documents: '通知资料',
  chat: '通知问答',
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
  const [status, setStatus] = useState<Status>();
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
      const config = await api<Status>('status');
      // 仅最新版本的请求可以写入根组件状态。
      if (version === refreshVersion.current) {
        // 使用当前服务器会话决定显示登录页还是工作台。
        setStatus(config);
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
  // 服务要求认证或没有有效用户时渲染账号表单。
  if (status.auth || !status.user)
    return (
      <AuthPanel
        delivery={status.delivery || { email: false }}
        allowUnverified={!!status.unverifiedRegistration}
        onAuthenticated={sessionChanged}
      />
    );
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
  status: Status;
  onSessionChanged: () => Promise<void>;
}) {
  // 仅保存当前登录账号的事项，账号切换时组件整体卸载重建。
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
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
  const [mailSettings, setMailSettings] = useState(false);
  // 只有部署管理员可打开服务配置，普通账号不显示厂商或 Key 设置。
  const [modelSettings, setModelSettings] = useState(false);
  // 控制通知导入弹窗。
  const [upload, setUpload] = useState(false);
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
  // 根据选中 ID 找当前事项，找不到时渲染空状态。
  const current = workspaces.find((item) => item.id === activeId);
  // 统计当前账号全部事项中已确认且尚未完成的待办。
  const totalTasks = workspaces
    .flatMap((item) => item.tasks)
    .filter((task) => task.confirmed && task.status !== 'done');
  // 右侧时间线只展示当前事项提取的日期字段。
  const pendingDates = current?.fields.filter((field) => field.type === 'date') || [];
  // 通知列表固定取当前事项，未选中时为空数组。
  const docs = current?.documents || [];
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

  // 服务器返回一个事项时只替换该 ID，其他事项仍保留。
  function update(workspace: Workspace) {
    // 更新事项移到最近位置，同 ID 旧项删除以免重复。
    setWorkspaces((items) => [workspace, ...items.filter((item) => item.id !== workspace.id)]);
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
  // 并行读取当前账号的事项和个人条件。
  async function load() {
    // 两个读取互不依赖，可以同时发起以减少首屏等待。
    const [items, personal] = await Promise.all([
      api<Workspace[]>('workspaces'),
      api<PersonalProfile>('profile'),
    ]);
    // 使用服务器返回的个人资料更新资格核对输入。
    setProfile(personal);
    // 以当前账号完整列表替换旧列表。
    setWorkspaces(items);
    // 原选中事项仍存在则保留，否则选最近一项或进入空状态。
    setActiveId((previous) =>
      items.some((item) => item.id === previous) ? previous : items[0]?.id || '',
    );
  }
  useEffect(() => {
    // 首次挂载时载入工作台，不反复读取整个列表。
    run('正在打开工作台', load);
  }, []); // 首次挂载时加载；后续操作仅更新受影响的事项。
  // 事项切换时关闭旧原文和编辑器，迟到的写入响应只更新所属事项的数据。
  useEffect(() => {
    // 关闭旧原文定位，避免切换事项后显示上一份通知。
    setSource(undefined);
    // 关闭待办编辑副本，避免在新事项中提交旧任务。
    setEditTask(undefined);
    // 关闭要求编辑副本，后续核对需要重新选择。
    setEditField(undefined);
  }, [activeId]);

  // 每次打开导入都从干净表单开始，并明确是否关联现有事项。
  function openUpload(existing = false) {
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
    // 重新打开时默认显示文件上传。
    setUploadMode('file');
    // 所有输入重置后再打开弹窗。
    setUpload(true);
  }
  // 按选择模式导入通知，必要时先创建全空事项。
  async function importNotice(event: React.FormEvent) {
    // 表单改为异步提交，不刷新整页或丢失当前编辑状态。
    event.preventDefault();
    await run(uploadMode === 'url' ? '正在读取网页正文…' : '正在整理通知…', async () => {
      // 优先记住当前事项 ID，是否复用由关联选项决定。
      let id = current?.id;
      // 记录本次新建事项，导入失败时只尝试清理本次空项。
      let createdId: string | undefined;
      // 未选择关联或没有当前事项时先创建新事项。
      if (!attach || !id) {
        // 新事项名称依次取用户填写、文件名或默认名称。
        const created = await api<Workspace>('workspaces', {
          method: 'POST',
          body: JSON.stringify({
            title:
              name.trim() ||
              (uploadMode === 'file'
                ? file?.name.replace(/\.[^.]+$/, '')
                : uploadMode === 'url'
                  ? '网页通知'
                  : '') ||
              '新的校园事项',
          }),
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
      // 导入成功后关闭弹窗。
      setUpload(false);
      // 切换到事项要求总览。
      setTab('overview');
      // 整理完成仍提示人工核对，不自动标记要求已确认。
      setNotice('通知已整理，请逐项查看原文并确认。');
    });
  }
  // 从当前事项要求生成尚未存在的待办草稿。
  async function generateTasks() {
    // 没有当前事项时不发出带空 ID 的请求。
    if (!current) return;
    await run('正在整理行动清单', async () => {
      update(
        await api<Workspace>(`workspaces/${current.id}/tasks`, { method: 'POST', body: '{}' }),
      );
      // 生成完成或用户导航时显示行动清单。
      setTab('tasks');
    });
  }
  // 任务更新固定在当前事项路径内，服务器还会再次检查归属。
  async function patchTask(id: string, patch: Partial<Task>) {
    // 没有当前事项时不发出带空 ID 的请求。
    if (!current) return;
    await run('正在保存任务', async () =>
      update(
        await api<Workspace>(`workspaces/${current.id}/tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }),
      ),
    );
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
        原文 · 第 {value.page} 页<ArrowUpRight size={12} />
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
            <button
              className="icon-button edit-control"
              aria-label={`核对${field.label}`}
              onClick={() => setEditField({ ...field })}
            >
              <Pencil size={14} />
            </button>
          </article>
        ))}
      </section>
    );
  }

  return (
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
            知期<small>ZHIQI</small>
          </span>
        </a>
        <div className="workspace-label">个人工作空间 </div>
        {/* 导航只切换当前页面栏目，不改变账号或事项归属。 */}
        <nav aria-label="主导航">
          <button
            className={tab === 'overview' || tab === 'chat' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              // 切换到事项要求总览。
              setTab('overview');
              // 完成导航后收起小屏菜单，恢复正文可见区域。
              setMobileNav(false);
            }}
          >
            <LayoutGrid size={17} />
            {navigationLabels.overview}
            <span className="nav-dot" />
          </button>
          <button
            className={tab === 'tasks' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              // 生成完成或用户导航时显示行动清单。
              setTab('tasks');
              // 完成导航后收起小屏菜单，恢复正文可见区域。
              setMobileNav(false);
            }}
          >
            <CheckCheck size={17} />
            {navigationLabels.tasks}
            <span className="nav-count">{totalTasks.length}</span>
          </button>
          <button
            className={tab === 'documents' ? 'nav-item active' : 'nav-item'}
            onClick={() => {
              setTab('documents');
              // 完成导航后收起小屏菜单，恢复正文可见区域。
              setMobileNav(false);
            }}
          >
            <FolderOpen size={17} />
            {navigationLabels.documents}
          </button>
        </nav>
        <div className="sidebar-section">
          最近事项
          <button aria-label="新建事项" onClick={() => openUpload()}>
            <Plus size={16} />
          </button>
        </div>
        {/* 最近事项只展示当前账号列表，每项删除先经过确认。 */}
        <div className="recent-list">
          {workspaces.slice(0, 8).map((item) => (
            <div key={item.id} className={`recent-entry ${item.id === activeId ? 'selected' : ''}`}>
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
                }}
              >
                <span className="mini-square" />
                <span>{item.title}</span>
              </button>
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
            </div>
          ))}
          {!workspaces.length && <span className="sidebar-muted">你的下一个计划，从这里开始</span>}
        </div>
        {/* 账号区域提供个人条件、改密和退出入口，凭据不显示在页面。 */}
        <div className="sidebar-bottom">
          <div className="profile">
            <span className="avatar">{status.user?.username.slice(0, 1).toUpperCase()}</span>
            <div>
              <strong>{status.user?.username} 的工作空间</strong>
            </div>
            <button
              className="icon-button"
              aria-label="个人条件"
              title="个人条件"
              disabled={!profile}
              onClick={() => setProfileDialog(true)}
            >
              <ShieldCheck size={15} />
            </button>
            <button
              className="icon-button"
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
              <KeyRound size={15} />
            </button>
            {status.user?.isAdmin && (
              <button
                className="icon-button"
                aria-label="模型服务设置"
                title="模型服务设置"
                onClick={() => setModelSettings(true)}
              >
                <Settings size={15} />
              </button>
            )}
            {status.user?.isAdmin && (
              <button
                className="icon-button"
                aria-label="发件邮箱设置"
                title="发件邮箱设置"
                onClick={() => setMailSettings(true)}
              >
                <Settings size={15} />
              </button>
            )}
            <button
              className="icon-button"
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
              <LogOut size={15} />
            </button>
          </div>
        </div>
      </aside>

      {mailSettings && status.user?.isAdmin && (
        <MailSettingsDialog onClose={() => setMailSettings(false)} onSaved={onSessionChanged} />
      )}
      {modelSettings && status.user?.isAdmin && (
        <ModelSettingsDialog onClose={() => setModelSettings(false)} />
      )}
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
              <h1>我的校园事项</h1>
              <p>整理通知与待办。</p>
            </div>
            <button className="button primary" onClick={() => openUpload()} disabled={!!busy}>
              <Plus size={17} />
              导入通知
            </button>
          </section>

          {/* 统计完全来自当前账号已加载数据，不混入其他用户资料。 */}
          <section className="stats" aria-label="事项统计">
            <div className="stat-card">
              <span className="stat-icon violet">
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
              <span className="stat-icon blue">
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
                        }}
                      >
                        <FolderOpen size={14} />
                        <span>{item.title}</span>
                        <small>{item.documents.length} 份通知</small>
                      </button>
                    ))}
                </div>
              )}
              {/* 没有选中事项时展示导入空状态，不插入预置演示资料。 */}
              {!current ? (
                <section className="empty-workspace">
                  <div className="empty-art">
                    <div className="art-paper">
                      <FileText size={35} />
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
                  <h2>还没有通知</h2>
                  <p>上传文件、粘贴正文或导入网页链接。</p>
                  <button className="button primary" onClick={() => openUpload()}>
                    <UploadCloud size={17} />
                    导入第一份通知
                  </button>
                  <span className="file-hint">PDF · PNG · JPEG · 文本，单文件最大 20 MB</span>
                </section>
              ) : (
                <section className="notice-panel" key={current.id}>
                  <div className="notice-heading">
                    <div>
                      <div className="notice-meta">
                        <span className="pill">{current.category}</span>
                        <span>{current.documents.length} 份关联通知</span>
                      </div>
                      <h2>{current.title}</h2>
                      <p>核对通知要求，生成待办。</p>
                    </div>
                    <div className="notice-heading-actions">
                      <button
                        className="button secondary small"
                        onClick={generateTasks}
                        disabled={!!busy}
                      >
                        <CheckCheck size={15} />
                        生成清单
                      </button>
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
                    </div>
                  </div>
                  {/* 四个标签共用当前事项，切换不会清除已有通知和待办。 */}
                  <div className="tabs" role="tablist">
                    {tabs.map((item) => (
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
                            <span>请核对通知中的要求和时间</span>
                            <button onClick={() => openUpload(true)}>
                              补充通知
                              <Plus size={13} />
                            </button>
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
                          <EligibilityPanel
                            key={current.id}
                            workspace={current}
                            profile={profile}
                            onEdit={() => setProfileDialog(true)}
                            onWorkspace={update}
                            onSource={showSource}
                          />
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
                          <p>先核对内容和日期，再确认保存。</p>
                        </div>
                        <button
                          className="button secondary small"
                          onClick={generateTasks}
                          disabled={!!busy}
                        >
                          <Plus size={14} />
                          整理待办
                        </button>
                      </div>
                      {current.tasks.length === 0 ? (
                        <div className="small-empty">
                          <CheckCheck size={30} />
                          <p>从通知的材料要求与时间节点生成行动清单。</p>
                          <button
                            className="button primary small"
                            onClick={generateTasks}
                            disabled={!!busy}
                          >
                            生成行动清单
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="progress-line">
                            <span>准备进度</span>
                            <div>
                              <i style={{ width: `${progress}%` }} />
                            </div>
                            <strong>{progress}%</strong>
                          </div>
                          {current.tasks.map((task) => (
                            <article
                              key={task.id}
                              className={`task-row ${task.status === 'done' ? 'done' : ''}`}
                            >
                              <button
                                className="task-check"
                                disabled={!!busy}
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
                                  <CheckCircle2 size={21} />
                                ) : (
                                  <Circle size={21} />
                                )}
                              </button>
                              <div>
                                <h4>{task.title}</h4>
                                <p>
                                  <CalendarDays size={12} />
                                  {prettyDate(task.date)}
                                  {task.status === 'doing' && <span>进行中</span>}
                                  <span
                                    className={task.confirmed ? 'task-confirmed' : 'task-draft'}
                                  >
                                    {task.confirmed ? '已确认' : '待确认'}
                                  </span>
                                  {task.suggested && <span>准备日期建议</span>}
                                </p>
                                {task.source && sourceButton(task.source)}
                              </div>
                              <button
                                className="icon-button"
                                onClick={() => setEditTask({ ...task })}
                                aria-label={`编辑任务${task.title}`}
                              >
                                <Pencil size={14} />
                              </button>
                            </article>
                          ))}
                          <div className="task-actions">
                            <button
                              className="button primary small"
                              disabled={!!busy}
                              onClick={() =>
                                run('正在确认清单', async () =>
                                  update(
                                    await api<Workspace>(`workspaces/${current.id}/confirm-tasks`, {
                                      method: 'POST',
                                      body: '{}',
                                    }),
                                  ),
                                )
                              }
                            >
                              <CheckCheck size={15} />
                              确认当前清单
                            </button>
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
                      )}
                    </div>
                  )}

                  {/* 原文列表支持回看和重新整理，重试不覆盖人工已确认要求。 */}
                  {tab === 'documents' && (
                    <div className="panel-body">
                      <div className="task-toolbar">
                        <div>
                          <h3>通知原文</h3>
                          <p>可关联同一事项的补充通知。</p>
                        </div>
                        <button
                          className="button secondary small"
                          onClick={() => openUpload(true)}
                          disabled={!!busy}
                        >
                          <Plus size={14} />
                          关联通知
                        </button>
                      </div>
                      {docs.map((doc) => (
                        <div key={doc.id}>
                          <button
                            className="document-row"
                            key={doc.id}
                            onClick={() =>
                              showSource({ documentId: doc.id, name: doc.name, page: 1, quote: '' })
                            }
                          >
                            <span className="document-icon">
                              <FileText size={21} />
                            </span>
                            <div>
                              <strong>{doc.name}</strong>
                              <p>
                                {doc.pages.length} 页 ·{' '}
                                {doc.mode === 'web'
                                  ? doc.retrieval === 'browser'
                                    ? '浏览器网页快照'
                                    : '网页正文快照'
                                  : doc.mode === 'ocr'
                                    ? '文字识别'
                                    : doc.mode === 'vision'
                                      ? '图片识别'
                                      : '文字提取'}
                              </p>
                            </div>
                            <ArrowUpRight size={16} />
                          </button>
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
                            重新整理
                          </button>
                        </div>
                      ))}
                      {!docs.length && (
                        <div className="small-empty">导入通知后，原文件会保存在这里。</div>
                      )}
                    </div>
                  )}

                  {/* 问答组件按事项 ID 重建，切换事项时旧请求会取消。 */}
                  {tab === 'chat' && (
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
                {pendingDates.length ? (
                  <div className="timeline">
                    {pendingDates.map((field, index) => (
                      <button
                        key={field.id}
                        className="timeline-item"
                        onClick={() => showSource(field.source)}
                      >
                        <span className={`timeline-dot ${index === 0 ? 'first' : ''}`} />
                        <div>
                          <time>{prettyDate(field.date || '')}</time>
                          <strong>{dateDisplayLabel(field, docs)}</strong>
                          <span>
                            查看来源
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
              {current && current.documents.length > 0 && tab !== 'chat' && (
                <section className="ask-card">
                  <div className="ask-orbit">
                    <Sparkles size={23} />
                  </div>
                  <h3>通知问答</h3>
                  <p>按原文回答，保留引用。</p>
                  <button onClick={() => setTab('chat')}>
                    开始提问
                    <ArrowRight size={16} />
                  </button>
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
                onClick={() => setUpload(false)}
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
                    onClick={() => setUploadMode(mode.id)}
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
              {/* 当前操作失败提示，只有存在错误时才占用布局。 */}
              {error && (
                <p className="error-text" role="alert">
                  {error}
                </p>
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
                  setSource({ ...source, page: Math.max(1, source.page - 1), quote: '' })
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
            {/* 用户从要求或回答点击来源时，单独展示本次真实引用。 */}
            {source.quote && (
              <blockquote>
                <small>本次引用</small>
                {source.quote}
              </blockquote>
            )}
            {/* PDF 和图片通过鉴权接口预览，文本按原页序显示。 */}
            <div className="source-content">
              {sourceView === 'original' && sourceDoc.mime === 'application/pdf' ? (
                <iframe
                  title="PDF 原始通知"
                  src={`/api/workspaces/${current?.id}/files/${sourceDoc.id}#page=${source.page}`}
                />
              ) : sourceView === 'original' && sourceDoc.mime.startsWith('image/') ? (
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
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="编辑任务">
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
                    setEditTask({ ...editTask, status: e.target.value as Task['status'] })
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
                  原日期包含时间 {prettyDate(editTask.date)}。修改日期后按全天任务保存。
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
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="核对要求">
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
                      body: JSON.stringify({ value: editField.value, confirmed: true }),
                    }),
                  );
                  // 关闭要求编辑副本，后续核对需要重新选择。
                  setEditField(undefined);
                });
              }}
            >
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
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="修改密码">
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
                    body: JSON.stringify({ currentPassword, password: newPassword }),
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
        <div className="modal-backdrop">
          <section className="modal compact" role="dialog" aria-modal="true" aria-label="删除事项">
            <h2>删除这个事项？</h2>
            <p className="subtle-note">
              将删除「{deleteTarget.title}」及其关联通知、待办和问答记录。
            </p>
            {/* 当前操作失败提示，只有存在错误时才占用布局。 */}
            {error && (
              <p role="alert" className="error-text">
                {error}
              </p>
            )}
            <div className="task-actions">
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
                    await api(`workspaces/${deleteTarget.id}`, { method: 'DELETE' });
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
}
