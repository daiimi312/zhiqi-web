import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: '知期 · 让校园通知成为行动',
  description: '有据可查的校园通知助手，从读懂通知到安排下一步。',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
