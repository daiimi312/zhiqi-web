'use client';

import UserAvatar from '../user-avatar';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Archive,
  Building2,
  CheckCircle2,
  Clock3,
  Edit3,
  Eye,
  LoaderCircle,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatBeijingDateTime,
  formatCooldownRemaining,
  type AdminAccountDeletionRow,
  type AdminArchivedCompetitionDetail,
  type AdminArchivedCompetitionSummary,
  type AdminOrgNode,
  type AdminOrgNodeKind,
  type AdminUserRow,
  type OrganizationSchoolOption,
  type PublicOrganizationsResponse,
} from '../v2-types';

async function adminApi<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (res.status === 401 && data.code === 'ADMIN_AUTH_REQUIRED') {
    window.location.replace('/admin/login');
    throw new Error('管理员会话已过期，请重新登录');
  }
  if (!res.ok) throw new Error(data.error || `操作失败（HTTP ${res.status}）`);
  return data;
}

/* ============================================================================
 * 1. 组织架构管理（学校 → 系部 → 班级 增改停用 / 引用保护删除）
 * ============================================================================ */

export function AdminOrganizationsPanel() {
  const [nodes, setNodes] = useState<AdminOrgNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [selectedSchoolId, setSelectedSchoolId] = useState('');
  const [selectedDeptId, setSelectedDeptId] = useState('');

  const [newSchoolName, setNewSchoolName] = useState('');
  const [newDeptName, setNewDeptName] = useState('');
  const [newClassName, setNewClassName] = useState('');

  const [editingId, setEditingId] = useState('');
  const [editingName, setEditingName] = useState('');

  const loadNodes = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await adminApi<{ nodes: AdminOrgNode[] }>('/api/admin/organizations', {
        method: 'GET',
      });
      const list = Array.isArray(res.nodes) ? res.nodes : [];
      setNodes(list);
      const firstSchool = list.find((n) => n.kind === 'school');
      setSelectedSchoolId((prev) =>
        list.some((n) => n.id === prev && n.kind === 'school') ? prev : firstSchool?.id || '',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载组织架构失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  const schools = useMemo(() => nodes.filter((n) => n.kind === 'school'), [nodes]);
  const departments = useMemo(
    () => nodes.filter((n) => n.kind === 'department' && n.parentId === selectedSchoolId),
    [nodes, selectedSchoolId],
  );

  useEffect(() => {
    setSelectedDeptId((prev) =>
      departments.some((d) => d.id === prev) ? prev : departments[0]?.id || '',
    );
  }, [departments]);

  const classes = useMemo(
    () => nodes.filter((n) => n.kind === 'class' && n.parentId === selectedDeptId),
    [nodes, selectedDeptId],
  );

  async function createNode(kind: AdminOrgNodeKind, name: string, parentId?: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy('正在新增组织节点…');
    setError('');
    setNotice('');
    try {
      const res = await adminApi<{ node: AdminOrgNode }>('/api/admin/organizations', {
        method: 'POST',
        body: JSON.stringify({ kind, name: trimmed, ...(parentId ? { parentId } : {}) }),
      });
      if (kind === 'school') {
        setNewSchoolName('');
        setSelectedSchoolId(res.node.id);
      } else if (kind === 'department') {
        setNewDeptName('');
        setSelectedDeptId(res.node.id);
      } else {
        setNewClassName('');
      }
      await loadNodes();
      setNotice(`已新增「${res.node.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '新增失败');
    } finally {
      setBusy('');
    }
  }

  async function saveRename(id: string) {
    if (!editingName.trim()) return;
    setBusy('正在保存名称…');
    setError('');
    try {
      await adminApi(`/api/admin/organizations/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: editingName.trim() }),
      });
      setEditingId('');
      setEditingName('');
      await loadNodes();
      setNotice('节点名称已更新。');
    } catch (err) {
      setError(err instanceof Error ? err.message : '修改名称失败');
    } finally {
      setBusy('');
    }
  }

  async function toggleActive(node: AdminOrgNode) {
    setBusy('正在切换启用状态…');
    setError('');
    try {
      await adminApi(`/api/admin/organizations/${encodeURIComponent(node.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !node.active }),
      });
      await loadNodes();
      setNotice(`已${node.active ? '停用' : '重新启用'}「${node.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换状态失败');
    } finally {
      setBusy('');
    }
  }

  async function deleteNode(node: AdminOrgNode) {
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确定删除「${node.name}」吗？存在子节点或用户引用时后端将拒绝删除。`)
    ) {
      return;
    }
    setBusy('正在删除节点…');
    setError('');
    try {
      await adminApi(`/api/admin/organizations/${encodeURIComponent(node.id)}`, {
        method: 'DELETE',
      });
      await loadNodes();
      setNotice(`已删除「${node.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setBusy('');
    }
  }

  function renderNodeRow(node: AdminOrgNode, selected: boolean, onSelect?: () => void) {
    const isEditing = editingId === node.id;
    return (
      <li key={node.id} className={`admin-org-row ${selected ? 'selected' : ''}`}>
        {isEditing ? (
          <div className="admin-org-edit-inline">
            <input
              value={editingName}
              onChange={(e) => setEditingName(e.target.value)}
              maxLength={80}
              disabled={!!busy}
            />
            <button
              type="button"
              className="button primary small"
              disabled={!!busy}
              onClick={() => void saveRename(node.id)}
            >
              保存
            </button>
            <button
              type="button"
              className="button secondary small"
              onClick={() => setEditingId('')}
            >
              取消
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              className="admin-org-select-btn"
              onClick={onSelect}
              disabled={!onSelect}
            >
              <strong>{node.name}</strong>
              <span className="admin-org-meta">
                <span className={`pill-soft ${node.active ? 'is-ok' : 'is-required'}`}>
                  {node.active ? '启用' : '停用'}
                </span>
                <span>引用 {node.references}</span>
              </span>
            </button>
            <div className="admin-org-row-actions">
              <button
                type="button"
                className="button secondary small"
                disabled={!!busy}
                onClick={() => {
                  setEditingId(node.id);
                  setEditingName(node.name);
                }}
              >
                <Edit3 size={12} />
                改名
              </button>
              <button
                type="button"
                className="button secondary small"
                disabled={!!busy}
                onClick={() => void toggleActive(node)}
              >
                {node.active ? '停用' : '启用'}
              </button>
              <button
                type="button"
                className="button secondary small"
                disabled={!!busy || node.references > 0}
                title={
                  node.references > 0 ? '已有子节点或账号引用，不可删除，仅可停用' : '删除节点'
                }
                onClick={() => void deleteNode(node)}
              >
                <Trash2 size={12} />
                删除
              </button>
            </div>
          </>
        )}
      </li>
    );
  }

  return (
    <section className="teacher-card">
      <div className="teacher-card-head">
        <div>
          <h3>
            <Building2 size={17} />
            组织架构字典（学校 → 系部 → 班级）
          </h3>
          <p className="subtle-note">
            学生与教师仅可从启用节点中选择学校、系部与班级；被子节点或用户引用的节点受保护不可删除，可按需改名或停用。
          </p>
        </div>
        <button
          type="button"
          className="button secondary small"
          disabled={loading || !!busy}
          onClick={() => void loadNodes()}
        >
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
          刷新字典
        </button>
      </div>

      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={15} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="alert success">
          <CheckCircle2 size={15} />
          <span>{notice}</span>
        </div>
      )}

      {loading ? (
        <p className="subtle-note">正在加载组织架构…</p>
      ) : (
        <div className="admin-org-three-cols">
          {/* 学校列 */}
          <div className="admin-org-col">
            <h4>1. 学校（{schools.length}）</h4>
            <form
              className="inline-create-form"
              onSubmit={(e) => {
                e.preventDefault();
                void createNode('school', newSchoolName);
              }}
            >
              <input
                placeholder="新增学校名称"
                value={newSchoolName}
                onChange={(e) => setNewSchoolName(e.target.value)}
                disabled={!!busy}
              />
              <button type="submit" className="button primary small" disabled={!!busy}>
                <Plus size={13} />
                添加
              </button>
            </form>
            <ul className="admin-org-list">
              {schools.map((s) =>
                renderNodeRow(s, s.id === selectedSchoolId, () => setSelectedSchoolId(s.id)),
              )}
              {schools.length === 0 && <li className="subtle-note">暂无学校节点</li>}
            </ul>
          </div>

          {/* 系部列 */}
          <div className="admin-org-col">
            <h4>2. 系部（{departments.length}）</h4>
            <form
              className="inline-create-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (selectedSchoolId) void createNode('department', newDeptName, selectedSchoolId);
              }}
            >
              <input
                placeholder={selectedSchoolId ? '新增系部名称' : '请先在左侧选择学校'}
                value={newDeptName}
                onChange={(e) => setNewDeptName(e.target.value)}
                disabled={!!busy || !selectedSchoolId}
              />
              <button
                type="submit"
                className="button primary small"
                disabled={!!busy || !selectedSchoolId}
              >
                <Plus size={13} />
                添加
              </button>
            </form>
            <ul className="admin-org-list">
              {departments.map((d) =>
                renderNodeRow(d, d.id === selectedDeptId, () => setSelectedDeptId(d.id)),
              )}
              {departments.length === 0 && <li className="subtle-note">当前学校暂无系部</li>}
            </ul>
          </div>

          {/* 班级列 */}
          <div className="admin-org-col">
            <h4>3. 班级（{classes.length}）</h4>
            <form
              className="inline-create-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (selectedDeptId) void createNode('class', newClassName, selectedDeptId);
              }}
            >
              <input
                placeholder={selectedDeptId ? '新增班级名称' : '请先在中间选择系部'}
                value={newClassName}
                onChange={(e) => setNewClassName(e.target.value)}
                disabled={!!busy || !selectedDeptId}
              />
              <button
                type="submit"
                className="button primary small"
                disabled={!!busy || !selectedDeptId}
              >
                <Plus size={13} />
                添加
              </button>
            </form>
            <ul className="admin-org-list">
              {classes.map((c) => renderNodeRow(c, false))}
              {classes.length === 0 && <li className="subtle-note">当前系部暂无班级</li>}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}

/* ============================================================================
 * 2. 管理员更正用户实名与组织资料弹窗（必填原因 + 审计日志确认）
 * ============================================================================ */

type UserIdentityModalProps = {
  user: AdminUserRow;
  onClose: () => void;
  onSaved: () => Promise<void>;
};

export function AdminUserIdentityModal({ user, onClose, onSaved }: UserIdentityModalProps) {
  const [details, setDetails] = useState<AdminUserRow | null>(null);
  const [detailError, setDetailError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/admin/users/${encodeURIComponent(user.id)}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = (await response.json()) as { user?: AdminUserRow; error?: string };
        if (!response.ok || !data.user) throw new Error(data.error || '读取用户详情失败');
        if (!controller.signal.aborted) setDetails(data.user);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setDetailError(error instanceof Error ? error.message : '读取用户详情失败');
      });
    return () => controller.abort();
  }, [user.id]);
  const isTeacher = user.identity?.role === 'teacher' || user.role === 'teacher';
  const profile = user.identity?.profile || {};
  const [orgs, setOrgs] = useState<OrganizationSchoolOption[]>([]);
  const [realName, setRealName] = useState(profile.realName || user.realName || '');
  const [studentNumber, setStudentNumber] = useState(profile.studentNumber || '');
  const [gender, setGender] = useState<'男' | '女' | ''>(profile.gender || '');
  const [schoolId, setSchoolId] = useState(profile.schoolId || '');
  const [departmentId, setDepartmentId] = useState(profile.departmentId || '');
  const [classId, setClassId] = useState(profile.classId || '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/organizations')
      .then((res) => res.json())
      .then((data: PublicOrganizationsResponse) => {
        setOrgs(Array.isArray(data.schools) ? data.schools : []);
      })
      .catch(() => undefined);
  }, []);

  const selectedSchool = orgs.find((s) => s.id === schoolId) || null;
  const departments = selectedSchool?.departments || [];
  const selectedDepartment = departments.find((d) => d.id === departmentId) || null;
  const classes = selectedDepartment?.classes || [];

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError('');
    if (!reason.trim()) {
      setError('请填写更正原因（系统将记录管理员审计日志）');
      return;
    }
    setBusy(true);
    try {
      const payload = isTeacher
        ? {
            schoolId,
            departmentId,
            ...(realName.trim() ? { realName: realName.trim() } : {}),
            reason: reason.trim(),
          }
        : {
            realName: realName.trim(),
            studentNumber: studentNumber.trim(),
            schoolId,
            departmentId,
            classId,
            gender,
            reason: reason.trim(),
          };
      await adminApi(`/api/admin/users/${encodeURIComponent(user.id)}/identity`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '更正身份资料失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="管理员更正身份资料">
      <div className="modal account-security-modal">
        <div className="modal-header">
          <div>
            <h2 className="avatar-inline">
              <UserAvatar
                userId={user.id}
                username={user.username}
                realName={details?.realName ?? user.realName}
                avatarUrl={details ? details.avatarUrl : user.avatarUrl}
                size="md"
              />
              更正身份资料 · @{user.username}
            </h2>
            {detailError && (
              <p role="status" className="subtle-note">
                {detailError}
              </p>
            )}
            <p className="subtle-note">
              本次更正将覆写用户锁定的实名与组织资料，并永久写入管理员审计日志。
            </p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        <form className="account-gate-form" onSubmit={submit}>
          <div className="auth-two-col">
            <label>
              真实姓名
              <input
                value={realName}
                onChange={(e) => setRealName(e.target.value)}
                required={!isTeacher}
                maxLength={20}
                disabled={busy}
              />
            </label>
            {!isTeacher && (
              <label>
                学号
                <input
                  value={studentNumber}
                  onChange={(e) => setStudentNumber(e.target.value)}
                  required
                  maxLength={60}
                  disabled={busy}
                />
              </label>
            )}
          </div>

          {!isTeacher && (
            <label>
              性别
              <select
                value={gender}
                onChange={(e) => setGender(e.target.value as '男' | '女' | '')}
                required
                disabled={busy}
              >
                <option value="">请选择性别</option>
                <option value="男">男</option>
                <option value="女">女</option>
              </select>
            </label>
          )}

          <div className={isTeacher ? 'auth-two-col' : 'account-org-grid'}>
            <label>
              学校
              <select
                value={schoolId}
                onChange={(e) => {
                  setSchoolId(e.target.value);
                  setDepartmentId('');
                  setClassId('');
                }}
                required
                disabled={busy}
              >
                <option value="">请选择学校</option>
                {orgs.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              系部
              <select
                value={departmentId}
                onChange={(e) => {
                  setDepartmentId(e.target.value);
                  setClassId('');
                }}
                required
                disabled={busy || !schoolId}
              >
                <option value="">请选择系部</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </label>
            {!isTeacher && (
              <label>
                班级
                <select
                  value={classId}
                  onChange={(e) => setClassId(e.target.value)}
                  required
                  disabled={busy || !departmentId}
                >
                  <option value="">请选择班级</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <label>
            更正原因（必填，记入审计日志）
            <textarea
              rows={2}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例如：学生转专业/分班调整或原填学号有误，经院系核实更正"
              required
              maxLength={1000}
              disabled={busy}
            />
          </label>

          {error && (
            <p role="alert" className="error-text">
              {error}
            </p>
          )}

          <div className="account-gate-actions">
            <button type="button" className="button secondary" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="submit" className="button primary" disabled={busy}>
              {busy ? '正在保存…' : '确认更正并写入审计'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ============================================================================
 * 3. 待注销账号列表与教师注销归档比赛只读查看
 * ============================================================================ */

export function AdminDeletionsArchivesPanel() {
  const [deletions, setDeletions] = useState<AdminAccountDeletionRow[]>([]);
  const [archivedComps, setArchivedComps] = useState<AdminArchivedCompetitionSummary[]>([]);
  const [selectedArchive, setSelectedArchive] = useState<AdminArchivedCompetitionDetail | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState('');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [delRes, archRes] = await Promise.all([
        adminApi<{ deletions: AdminAccountDeletionRow[] }>('/api/admin/account-deletions', {
          method: 'GET',
        }),
        adminApi<{ competitions: AdminArchivedCompetitionSummary[] }>(
          '/api/admin/archived-competitions',
          { method: 'GET' },
        ),
      ]);
      setDeletions(Array.isArray(delRes.deletions) ? delRes.deletions : []);
      setArchivedComps(Array.isArray(archRes.competitions) ? archRes.competitions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载注销与归档数据失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function openArchiveDetail(id: string) {
    setDetailLoading(true);
    setError('');
    try {
      const detail = await adminApi<AdminArchivedCompetitionDetail>(
        `/api/admin/archived-competitions/${encodeURIComponent(id)}`,
        { method: 'GET' },
      );
      setSelectedArchive(detail);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载归档比赛详情失败');
    } finally {
      setDetailLoading(false);
    }
  }

  return (
    <div className="teacher-section-stack">
      {error && (
        <div role="alert" className="alert error">
          <AlertCircle size={15} />
          <span>{error}</span>
        </div>
      )}

      <section className="teacher-card">
        <div className="teacher-card-head">
          <div>
            <h3>
              <Clock3 size={17} />
              待注销账号冷静期队列（{deletions.length}）
            </h3>
            <p className="subtle-note">
              处于 72
              小时冷静期或即将自动清理的账号列表；到期由服务端数据库时间自动彻底清理并释放用户名/邮箱/学号。
            </p>
          </div>
          <button
            type="button"
            className="button secondary small"
            disabled={loading}
            onClick={() => void loadAll()}
          >
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
            刷新
          </button>
        </div>

        {loading ? (
          <p className="subtle-note">正在加载…</p>
        ) : deletions.length === 0 ? (
          <p className="subtle-note">当前没有处于注销冷静期的账号。</p>
        ) : (
          <div className="teacher-table-wrap">
            <table className="teacher-table">
              <thead>
                <tr>
                  <th>用户名 / UUID</th>
                  <th>状态</th>
                  <th>申请时间</th>
                  <th>预计清理时间</th>
                  <th>剩余冷静期</th>
                </tr>
              </thead>
              <tbody>
                {deletions.map((item) => (
                  <tr key={item.userId}>
                    <td>
                      <div className="teacher-team-cell">
                        <strong>@{item.username}</strong>
                        <code className="admin-uuid-mini">{item.userId}</code>
                      </div>
                    </td>
                    <td>
                      <span
                        className={`pill-soft ${item.status === 'due' ? 'is-required' : 'is-pending'}`}
                      >
                        {item.status === 'due' ? '到期清理中' : '冷静期内'}
                      </span>
                    </td>
                    <td>{formatBeijingDateTime(item.requestedAt)}</td>
                    <td>{formatBeijingDateTime(item.deleteAt)}</td>
                    <td>{formatCooldownRemaining(item.deleteAt - Date.now())}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="teacher-card">
        <div className="teacher-card-head">
          <div>
            <h3>
              <Archive size={17} />
              归档比赛与软归档队伍只读档案（{archivedComps.length}）
            </h3>
            <p className="subtle-note">
              教师注销后自动归档的比赛及有提交/审核记录的软归档队伍仅在此处对管理员只读保留，已去身份化标识原负责人与批注作者。
            </p>
          </div>
        </div>

        {loading ? (
          <p className="subtle-note">正在加载…</p>
        ) : archivedComps.length === 0 ? (
          <p className="subtle-note">当前暂无归档比赛或软归档队伍记录。</p>
        ) : (
          <div className="teacher-table-wrap">
            <table className="teacher-table">
              <thead>
                <tr>
                  <th>比赛名称</th>
                  <th>负责人标签</th>
                  <th>归档状态 / 时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {archivedComps.map((comp) => (
                  <tr key={comp.id}>
                    <td>
                      <strong>{comp.name}</strong>
                      {comp.description && <div className="subtle-note">{comp.description}</div>}
                    </td>
                    <td>{comp.ownerName || '已注销教师'}</td>
                    <td>
                      {comp.archivedAt
                        ? `整赛归档 · ${formatBeijingDateTime(comp.archivedAt)}`
                        : '含软归档队伍'}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={detailLoading}
                        onClick={() => void openArchiveDetail(comp.id)}
                      >
                        <Eye size={13} />
                        只读查看
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {detailLoading && (
          <p className="subtle-note" style={{ marginTop: 12 }}>
            <LoaderCircle size={14} className="spin" /> 正在加载归档详情…
          </p>
        )}

        {selectedArchive && (
          <div className="admin-archive-detail-box">
            <div className="teacher-card-head">
              <div>
                <h4>
                  归档详情（只读）：{selectedArchive.competition.name}（负责人：
                  {selectedArchive.competition.ownerName}）
                </h4>
              </div>
              <button
                type="button"
                className="button secondary small"
                onClick={() => setSelectedArchive(null)}
              >
                收起详情
              </button>
            </div>

            <div className="admin-archive-section">
              <strong>归档队伍（{selectedArchive.teams.length}）</strong>
              {selectedArchive.teams.length === 0 ? (
                <p className="subtle-note">无归档队伍</p>
              ) : (
                <ul>
                  {selectedArchive.teams.map((t) => (
                    <li key={t.id}>
                      <strong>{t.name}</strong>（{t.status} · {t.members.length} 人）：
                      {t.members.map((m) => m.displayName || m.realName).join('、') || '无成员'}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="admin-archive-section">
              <strong>历史通知（{selectedArchive.notices.length}）</strong>
              {selectedArchive.notices.length === 0 ? (
                <p className="subtle-note">无历史通知</p>
              ) : (
                <ul>
                  {selectedArchive.notices.map((n) => (
                    <li key={n.id}>
                      {n.title} · 发布于 {formatBeijingDateTime(n.createdAt)}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="admin-archive-section">
              <strong>保留的材料包提交与批注（{selectedArchive.submissions.length}）</strong>
              {selectedArchive.submissions.length === 0 ? (
                <p className="subtle-note">无保留提交记录</p>
              ) : (
                <ul>
                  {selectedArchive.submissions.map((sub) => (
                    <li key={`${sub.packId}-${sub.version}`}>
                      <div>
                        <strong>
                          {sub.title}（v{sub.version} · {sub.status}）
                        </strong>{' '}
                        · {formatBeijingDateTime(sub.createdAt)}
                      </div>
                      {sub.annotations.length > 0 && (
                        <ul className="admin-archive-ann-list">
                          {sub.annotations.map((ann) => (
                            <li key={ann.id}>
                              [{ann.authorName} · {formatBeijingDateTime(ann.createdAt)}] {ann.body}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
