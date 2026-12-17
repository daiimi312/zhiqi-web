import type { Source, Status, Task, Workspace } from '@/lib/types';

export type VoiceNote = {
  id: string;
  title: string;
  status: 'pending' | 'transcribing' | 'ready' | 'failed';
  error: string | null;
  transcript: string | null;
  durationMs: number | null;
  mime: string;
  size: number;
  createdAt: string;
  updatedAt: string;
  appliedDocumentId: string | null;
};

/** 来源核验四态结论：incomplete 绝不降级为 official。 */
export type VerificationVerdict = 'official' | 'unverified' | 'risk' | 'incomplete';

export type VerificationEvidence = {
  code: string;
  label: string;
  severity: 'info' | 'warning' | 'risk';
  detail: string;
  sourceUrl?: string;
};

export type VerificationReport = {
  id: string;
  documentId: string;
  sourceType: 'web' | 'text' | 'pdf' | 'image';
  verdict: VerificationVerdict;
  checkedAt: string;
  evidence: VerificationEvidence[];
  limitations: string[];
};

export type MaterialStatus = 'not_started' | 'preparing' | 'uploaded' | 'revisions_needed';

export type MaterialGapReason =
  | 'required_not_ready'
  | 'format_mismatch'
  | 'filename_mismatch'
  | 'overdue'
  | 'signature_missing'
  | 'copies_insufficient';

export type MaterialAttachment = {
  id: string;
  name: string;
  mime?: string;
  format?: string;
  size: number;
  uploadedAt: string;
  downloadUrl?: string;
};

export type MaterialItem = {
  id: string;
  fieldId?: string;
  name: string;
  requirement: string;
  source?: Source;
  required?: boolean;
  submissionMethod?: string | null;
  status: MaterialStatus;
  dueAt: string | null;
  constraints: {
    formats: string[];
    filenamePattern: string | null;
    copies: number | null;
    requiresSignature: boolean | null;
  };
  gapReasons: MaterialGapReason[];
  files?: MaterialAttachment[];
  attachments?: MaterialAttachment[];
  reminders: {
    unread: boolean;
    stagesSent: ('t3' | 't1')[];
    nextAt: string | null;
  };
  updatedAt: string;
};

export type MaterialsSummary = {
  total: number;
  uploaded: number;
  gapCount: number;
  unreadReminderCount: number;
};

export type MaterialsPayload = {
  items: MaterialItem[];
  summary: MaterialsSummary;
};

/* ---------------- P1 教师工作台、队员协作与材料包 DTO ---------------- */

export type MembershipRole = 'owner' | 'leader' | 'member';

export type P1Workspace = Workspace & {
  membershipRole?: 'owner' | 'leader' | 'member';
  canUsePrivateWorkspace?: boolean;
  noticeId?: string;
  teamId?: string | null;
  sharedWithTeam?: boolean;
  teamName?: string | null;
};

export type P1Task = Task & {
  assigneeMemberId?: string | null;
};

export type WorkspaceMember = {
  memberId: string;
  userId: string;
  role: MembershipRole;
  displayName: string;
  joinedAt: string;
};

export type InvitationCode = {
  code: string;
  expiresAt: string;
  maxUses: number;
};

export type PackSection = {
  id: string;
  title: string;
  content: string;
  sourceRefs: Source[];
};

export type PackSummary = {
  id: string;
  title: string;
  status: 'draft' | 'submitted' | 'reviewed';
  version: number;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
};

export type PackDetail = PackSummary & {
  sections: PackSection[];
};

export type PackExportResult = {
  version: number;
  createdAt: string;
  downloadUrl: string;
};

export type PackAnnotation = {
  id: string;
  version: number;
  sectionId: string | null;
  authorId: string;
  authorRole: 'teacher' | 'student' | string;
  body: string;
  createdAt: string;
};

/* ---------------- 比赛 / 队伍模型 v2 全量 DTO（docs/v2-competition-team-api.md） ---------------- */

export type CompetitionSummary = {
  id: string;
  name: string;
  description: string;
  role: 'owner' | 'collaborator';
  automatic?: boolean;
  teamCount: number;
  noticeCount: number;
  pendingReviewCount: number;
  createdAt: string;
};

export type TeamAdvisor = {
  userId: string;
  username?: string;
  realName?: string;
  department?: string;
  addedAt: string;
};

export type AdvisedTeamSummary = {
  id?: string;
  teamId?: string;
  name?: string;
  teamName?: string;
  leaderName?: string;
  leader?: {
    userId?: string;
    username?: string;
    realName?: string;
    studentNumber?: string | null;
  } | null;
  memberCount?: number;
  competitions?: { id: string; name: string }[];
  addedAt?: string;
  createdAt?: string;
};

export type TeacherCompetitionContext = {
  user: { id: string; username: string; isAdmin: boolean };
  capabilities: { canCreateCompetition: boolean; canPublish: boolean };
  competitions: CompetitionSummary[];
  advisedTeams?: AdvisedTeamSummary[];
};

export type CompetitionTeacher = {
  userId: string;
  username?: string;
  role: 'owner' | 'collaborator';
  joinedAt: string;
};

export type CompetitionTeamBrief = {
  id: string;
  name: string;
  leader:
    | {
        memberId?: string;
        realName: string;
        studentNumber: string | null;
      }
    | string;
  memberCount: number;
  status: string;
  joinedAt: string;
};

export type TeamCompetitionLink = {
  id: string;
  name: string;
  status: string;
  joinedAt: string;
};

export type TeamSummary = {
  id: string;
  name: string;
  myRole: 'leader' | 'member';
  memberCount: number;
  competitions: TeamCompetitionLink[];
  createdAt?: string;
};

export type TeamMember = {
  id: string;
  userId: string;
  role: 'leader' | 'member';
  realName: string;
  studentNumber: string | null;
  joinedAt: string;
};

export type TeamDetail = {
  id: string;
  name: string;
  myRole: 'leader' | 'member';
  createdAt: string;
  members: TeamMember[];
  teachers?: TeamAdvisor[];
};

export type MyCompetitionNoticeBrief = {
  id: string;
  title?: string;
  dueAt?: string | null;
  claimed: boolean;
  workspaceId: string | null;
  confirmedAt: string | null;
};

export type MyCompetitionSummary = {
  id: string;
  name: string;
  teamId: string;
  teamName: string;
  myRole: 'leader' | 'member';
  notices: MyCompetitionNoticeBrief[];
};

export type CompetitionNoticeTeamState = {
  teamId: string;
  workspaceId: string | null;
  claimedAt: string | null;
  confirmedAt: string | null;
  canClaim: boolean;
};

export type CompetitionNoticeItem = {
  id: string;
  title: string;
  dueAt: string | null;
  requirePack: boolean;
  createdAt: string;
  teams?: CompetitionNoticeTeamState[];
  teamId?: string;
  workspaceId?: string | null;
  claimedAt?: string | null;
  confirmedAt?: string | null;
  canClaim?: boolean;
  claimed?: boolean;
};

export type TeacherCompetitionNotice = {
  id: string;
  competitionId: string;
  workspaceId: string;
  title: string;
  dueAt: string | null;
  requirePack: boolean;
  createdAt: string;
  stats?: {
    totalTeams?: number;
    claimedTeams?: number;
    readCount?: number;
    confirmedCount?: number;
    gapTeams?: number;
    submittedPacks?: number;
    reviewedPacks?: number;
  };
};

export type TeacherTemplate = {
  id: string;
  competitionId: string;
  name: string;
  body?: string;
  createdAt: string;
  updatedAt?: string;
};

export type TeacherDashboardMaterialMatrix = {
  materialKey: string;
  label: string;
  required: boolean;
  uploadedTeams: number;
  gapTeams: number;
  revisionsNeededTeams: number;
  source?: string;
};

export type TeacherCompetitionDashboard = {
  competition: {
    id: string;
    name: string;
    description?: string;
  };
  notices: TeacherCompetitionNotice[];
  selectedNoticeId: string | null;
  summary: {
    teamCount: number;
    memberCount: number;
    readCount: number;
    readRate: number;
    confirmedCount: number;
    confirmedRate: number;
    gapTeamCount: number;
    gapRate: number;
    packSubmissions: {
      submitted: number;
      reviewed: number;
      pending: number;
    };
  };
  materialsMatrix: TeacherDashboardMaterialMatrix[];
};

export type TeacherTeamMemberDrilldown = {
  memberId: string;
  realName: string;
  studentNumber: string | null;
  role: 'leader' | 'member';
  readAt: string | null;
  confirmedAt: string | null;
};

export type TeacherTeamMaterialDrilldown = {
  materialId: string;
  label: string;
  status: MaterialStatus;
  gapReasons: MaterialGapReason[];
  updatedAt: string;
};

export type TeacherTeamLatestSubmission = {
  workspaceId: string;
  packId: string;
  version: number;
  submittedAt: string | null;
  reviewedAt: string | null;
  annotationCount: number;
};

export type TeacherCompetitionTeamRow = {
  teamId: string;
  teamName: string;
  leaderName: string;
  leaderStudentNumber: string | null;
  claimStatus: 'claimed' | 'unclaimed' | string;
  claimedAt?: string | null;
  members: TeacherTeamMemberDrilldown[];
  materials: TeacherTeamMaterialDrilldown[];
  latestSubmission: TeacherTeamLatestSubmission | null;
  packSubmissions?: TeacherTeamLatestSubmission[];
};

export type TeacherReviewQueueSubmission = {
  workspaceId: string;
  packId: string;
  packTitle: string;
  version: number;
  teamId: string;
  teamName: string;
  leaderName: string;
  noticeId: string;
  noticeTitle: string;
  submittedAt: string;
  status: 'pending' | 'reviewed' | 'submitted' | string;
  annotationCount: number;
  latestAnnotationAt: string | null;
};

/* ---------------- 教师学校邮箱认证与管理员审核 DTO ---------------- */

export type TeacherAuthStatus = 'none' | 'pending' | 'verified' | 'rejected' | 'expired';

export type TeacherStatusUser = NonNullable<Status['user']> & {
  teacherStatus?: TeacherAuthStatus | null;
  teacherReviewDeadline?: string | null;
  teacherRejectReason?: string | null;
  isAdmin?: boolean;
};

export type ExtendedStatus = Omit<Status, 'user'> & {
  user: TeacherStatusUser | null;
  adminAuthenticated?: boolean;
};

export type TeacherRegisterPayload = {
  challengeId: string;
  code: string;
  contact: string;
  username: string;
  password: string;
  realName: string;
  department: string;
  employeeNo: string;
};

export type TeacherRegisterResult = {
  username: string;
  teacherStatus: 'pending' | TeacherAuthStatus;
  reviewDeadline: string | null;
};

export type TeacherApplyPayload = {
  challengeId: string;
  code: string;
  contact: string;
  realName: string;
  department: string;
  employeeNo: string;
};

export type TeacherApplyResult = {
  teacherStatus: 'pending' | TeacherAuthStatus;
  reviewDeadline: string | null;
};

export type AdminTeacherApplication = {
  userId: string;
  username: string;
  realName: string;
  schoolEmail: string;
  department: string;
  employeeNo: string;
  teacherStatus: TeacherAuthStatus;
  submittedAt: string | null;
  reviewDeadline: string | null;
  reviewedAt: string | null;
  reviewedBy: string | null;
  rejectReason: string | null;
};

export type AdminTeachersListResponse = {
  applications: AdminTeacherApplication[];
  nextCursor?: string | null;
};

export type AdminTeacherReviewResponse = {
  teacherStatus: 'verified' | 'rejected' | TeacherAuthStatus;
  reviewedAt: string;
};

/* ---------------- 站点管理后台控制台 DTO（/admin） ---------------- */

export type AdminOverviewStats = {
  users: number;
  admins: number;
  students: number;
  teachersTotal: number;
  teachersVerified: number;
  teachersPending: number;
  teachersRejected: number;
  teachersExpired: number;
  teams: number;
  competitions: number;
  notices: number;
  registeredToday: number;
  registered7d: number;
};

export type AdminRecentUser = {
  id: string;
  username: string;
  role: string;
  isAdmin?: boolean;
  teacherStatus: TeacherAuthStatus;
  createdAt: string;
};

export type AdminOverviewResponse = {
  stats: AdminOverviewStats;
  recentUsers: AdminRecentUser[];
};

export type AdminUserRow = {
  id: string;
  username: string;
  role: string;
  isAdmin: boolean;
  teacherStatus: TeacherAuthStatus;
  createdAt: string;
  realName?: string | null;
  department?: string | null;
  employeeNo?: string | null;
  schoolEmail?: string | null;
};

export type AdminUsersListResponse = {
  users: AdminUserRow[];
  nextCursor?: string | null;
};

export type AdminTeamMemberBrief = {
  id?: string;
  userId?: string;
  username?: string;
  role?: 'leader' | 'member' | string;
  realName?: string;
  studentNumber?: string | null;
  joinedAt?: string;
};

export type AdminTeamRow = {
  id: string;
  name: string;
  createdAt: string;
  dissolvedAt?: string | null;
  leader: {
    userId?: string;
    username?: string;
    realName?: string;
    studentNumber?: string | null;
  } | null;
  memberCount: number;
  members: AdminTeamMemberBrief[];
  teachers: TeamAdvisor[];
  competitions: { id: string; name: string }[];
};

export type AdminTeamsListResponse = {
  teams: AdminTeamRow[];
  nextCursor?: string | null;
};

/** 仅用于展示服务端返回的截止日期（北京时间 YYYY-MM-DD），不在前端自行计算截止时间。 */
export function formatBeijingDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value || '';
  const m = parts.find((p) => p.type === 'month')?.value || '';
  const d = parts.find((p) => p.type === 'day')?.value || '';
  return y && m && d ? `${y}-${m}-${d}` : iso.slice(0, 10);
}

/** 北京时间精确到分钟展示（YYYY-MM-DD HH:mm）。 */
export function formatBeijingDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
