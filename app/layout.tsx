import type { Metadata } from 'next';
// 全站基础样式在根布局引入，页面和弹窗共享同一套配色与间距。
import './globals.css';

// 浏览器标题和页面描述由根布局统一声明。
export const metadata: Metadata = {
  title: '知期 · 让校园通知成为行动',
  description: '有据可查的校园通知助手，从读懂通知到安排下一步。',
};
// 根布局只提供文档结构，登录和业务数据由页面按会话读取。
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
