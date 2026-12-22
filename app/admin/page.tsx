'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import { LoaderCircle } from 'lucide-react';
import AdminConsole, { type AdminNavKey } from './admin-console';

function AdminPageContent() {
  const params = useSearchParams();
  const rawTab = params.get('tab');
  const initialTab: AdminNavKey =
    rawTab === 'users' || rawTab === 'teachers' || rawTab === 'teams' || rawTab === 'avatars'
      ? rawTab
      : 'overview';
  return <AdminConsole initialTab={initialTab} />;
}

export default function AdminPage() {
  return (
    <Suspense
      fallback={
        <main className="login-page">
          <div className="small-empty">
            <LoaderCircle size={24} className="spin" />
            <p>正在打开知期管理后台…</p>
          </div>
        </main>
      }
    >
      <AdminPageContent />
    </Suspense>
  );
}
