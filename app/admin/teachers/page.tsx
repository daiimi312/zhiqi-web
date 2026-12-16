'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { LoaderCircle } from 'lucide-react';

/** 兼容旧链接 /admin/teachers，自动重定向至管理后台的「教师授权」栏目。 */
export default function AdminTeachersRedirectPage() {
  const router = useRouter();

  useEffect(() => {
    router.replace('/admin?tab=teachers');
  }, [router]);

  return (
    <main className="login-page">
      <div className="small-empty">
        <LoaderCircle size={24} className="spin" />
        <p>正在前往管理后台 · 教师授权…</p>
      </div>
    </main>
  );
}
