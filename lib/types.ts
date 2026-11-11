export type Source = { documentId: string; name: string; page: number; quote: string };
export type Field = {
  id: string; type: 'date' | 'eligibility' | 'material' | 'contact' | 'other';
  label: string; value: string; date?: string; source: Source; confirmed: boolean;
};
export type NoticeDocument = {
  id: string; name: string; mime: string; path: string; pages: string[];
  createdAt: string; mode: 'text' | 'ocr' | 'vision' | 'demo' | 'web';
  url?: string; fetchedAt?: string;
};
export type Task = {
  id: string; title: string; date: string; status: 'todo' | 'doing' | 'done';
  source?: Source; fieldId?: string; suggested: boolean; confirmed: boolean;
};
export type WorkflowStep = { id: string; label: string; status: 'running' | 'done' | 'error'; detail?: string };
export type Message = { id: string; role: 'user' | 'assistant'; text: string; sources?: Source[]; mode?: string; steps?: WorkflowStep[]; proposals?: Task[]; adopted?: boolean };
export type Workspace = {
  id: string; title: string; category: string; createdAt: string; updatedAt: string;
  documents: NoticeDocument[]; fields: Field[]; tasks: Task[]; messages: Message[];
  analysisWarning?: string;
  extractionMode: 'rules' | 'ai' | 'demo';
};
export type Chunk = { id: string; documentId: string; page: number; text: string; vector?: number[] };
export type Status = { ai: boolean; vision: boolean; embeddings: boolean; auth: boolean; model: string; ocr: boolean; user?: { id: string; username: string; contactVerified?: boolean } | null; delivery?: { email: boolean; phone: boolean }; unverifiedRegistration?: boolean };
