import type { NextConfig } from 'next';

// 统一声明框架配置和全站响应头，不在这里填写服务密钥。
const config: NextConfig = {
  // 关闭 Next.js 开发悬浮标，避免遮挡侧栏底部按钮或误触英文调试面板。
  devIndicators: false,
  // PDF/OCR 依赖包含 native canvas 与本地模型文件，保持 Node 服务端加载，不交给 Turbopack 打包。
  serverExternalPackages: [
    'pdfjs-dist',
    '@napi-rs/canvas',
    'sharp',
    'tesseract.js',
    '@tesseract.js-data/chi_sim',
    '@tesseract.js-data/eng',
  ],
  // 容器单独输出可搬运的服务端程序，原有本机和 systemd 发布方式保持不变。
  ...(process.env.DOCKER_BUILD === '1' ? { output: 'standalone' as const } : {}),
  // 为表单请求保留二十兆文件及少量表单开销，实际文件限制仍由接口校验。
  experimental: { serverActions: { bodySizeLimit: '22mb' } },
  // 为所有页面和接口设置通用浏览器安全响应头。
  async headers() {
    return [
      {
        // 这些头覆盖所有路径，不只覆盖首页。
        source: '/:path*',
        headers: [
          // 禁止浏览器把声明的内容类型擅自嗅探为其他可执行类型。
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          // 跨站跳转不携带本站完整来源地址。
          { key: 'Referrer-Policy', value: 'same-origin' },
          // 只允许同源页面嵌入本站内容，兼容站内原文件预览。
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
        ],
      },
    ];
  },
};
// 导出配置供框架构建和启动读取。
export default config;
