import type { Metadata } from 'next';
// 全站基础样式在根布局引入，页面和弹窗共享同一套配色与间距。
import './globals.css';
import './theme-v2.css';

// 浏览器标题和页面描述由根布局统一声明。
export const metadata: Metadata = {
  title: '知期 · 让通知成为行动',
  description: '有据可查的通知与比赛行动助手，从读懂通知到安排下一步。',
};

// 首帧渲染前同步识别 Apple 平台（macOS / iOS / iPadOS），避免液态玻璃样式闪动。
const appleDetectScript = `(function(){try{var p=navigator.platform||'';var u=navigator.userAgent||'';var isApple=/Mac|iPhone|iPad|iPod/i.test(p)||/Macintosh|iPhone|iPad|iPod/i.test(u)||(p==='MacIntel'&&navigator.maxTouchPoints>1);if(isApple){document.documentElement.dataset.platform='apple';}}catch(e){}})();`;

// 根布局只提供文档结构，登录和业务数据由页面按会话读取。
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: appleDetectScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
