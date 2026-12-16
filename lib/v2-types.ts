import type { Source } from './types.ts';

export type VerificationVerdict = 'official' | 'unverified' | 'risk' | 'incomplete';
export type VerificationSeverity = 'info' | 'warning' | 'risk';

export type VerificationEvidence = {
  code: string;
  label: string;
  severity: VerificationSeverity;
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

export type MaterialFile = {
  id: string;
  name: string;
  mime: string;
  format: string;
  size: number;
  uploadedAt: string;
  /** Internal encrypted-storage basename. Never serialize this to the browser. */
  storageName: string;
};

export type MaterialReminderStage = 't3' | 't1';
export type MaterialReminder = {
  stage: MaterialReminderStage;
  createdAt: string;
  readAt: string | null;
};

export type MaterialItem = {
  id: string;
  fieldId: string;
  name: string;
  requirement: string;
  source: Source;
  required: boolean;
  submissionMethod: string | null;
  status: MaterialStatus;
  dueAt: string | null;
  constraints: {
    formats: string[];
    filenamePattern: string | null;
    copies: number | null;
    requiresSignature: boolean | null;
  };
  gapReasons: MaterialGapReason[];
  files: MaterialFile[];
  reminderEvents: MaterialReminder[];
  updatedAt: string;
};

export type MaterialFileView = Omit<MaterialFile, 'storageName'> & {
  downloadUrl: string;
};
export type MaterialReminderSummary = {
  unread: boolean;
  stagesSent: MaterialReminderStage[];
  nextAt: string | null;
};
export type MaterialItemView = Omit<MaterialItem, 'files' | 'reminderEvents'> & {
  files: MaterialFileView[];
  reminders: MaterialReminderSummary;
};
export type MaterialsSummary = {
  total: number;
  uploaded: number;
  gapCount: number;
  unreadReminderCount: number;
};
export type MaterialsPayload = {
  items: MaterialItemView[];
  summary: MaterialsSummary;
};
