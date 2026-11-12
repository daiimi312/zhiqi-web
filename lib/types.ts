export type Source = { documentId: string; name: string; page: number; quote: string };
export type Field = {
  id: string; type: 'date' | 'eligibility' | 'material' | 'contact' | 'other';
  label: string; value: string; date?: string; source: Source; confirmed: boolean;
};
export type NoticeDocument = {
  id: string; name: string; mime: string; path: string; pages: string[];
  createdAt: string; mode: 'text' | 'ocr' | 'vision' | 'web';
  url?: string; fetchedAt?: string;
};
export type Task = {
  id: string; title: string; date: string; status: 'todo' | 'doing' | 'done';
  source?: Source; fieldId?: string; suggested: boolean; confirmed: boolean;
};
export type WorkflowStep = { id: string; label: string; status: 'running' | 'done' | 'error'; detail?: string };
export type Message = { id: string; role: 'user' | 'assistant'; text: string; sources?: Source[]; mode?: string; steps?: WorkflowStep[]; proposals?: Task[]; adopted?: boolean };
export type PersonalProfile = {
  school: string; major: string; education: string; studyMode: string; enrollment: string; grade: string;
  teamSize: number | null; advisorCount: number | null; sameSchool: boolean | null; updatedAt: string;
};
export type EligibilityStatus = 'match' | 'mismatch' | 'missing' | 'review';
export type EligibilityCheck = { label: string; field: string; actual: string; expected: string; status: EligibilityStatus; source: Source };
export type EligibilityResult = { fingerprint: string; checkedAt: string; mode: 'ai' | 'rules'; status: EligibilityStatus; warning?: string; selection?: { state: 'matched' | 'missing' | 'none' | 'ambiguous'; label?: string; missing?: string[] }; groups: { label: string; status: EligibilityStatus; checks: EligibilityCheck[] }[] };
export type Workspace = {
  id: string; title: string; category: string; createdAt: string; updatedAt: string;
  documents: NoticeDocument[]; fields: Field[]; tasks: Task[]; messages: Message[];
  analysisWarning?: string;
  eligibility?: EligibilityResult;
  extractionMode: 'rules' | 'ai';
};
export type Chunk = { id: string; documentId: string; page: number; text: string; vector?: number[] };
export type Status = { ai: boolean; vision: boolean; embeddings: boolean; auth: boolean; model: string; ocr: boolean; user?: { id: string; username: string; contactVerified?: boolean } | null; delivery?: { email: boolean }; unverifiedRegistration?: boolean };
