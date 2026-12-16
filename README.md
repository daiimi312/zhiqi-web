# 知期源代码

详细部署步骤见[部署.md](../部署.md)，项目与参赛摘要见[说明.md](../说明.md)。

一键部署：在本目录执行bash 一键部署.sh。源码包含Dockerfile、Compose和空值环境模板，首次部署自己创建管理员并填写模型API。

本地开发用 `npm run dev` 启动时会自动检查并准备 PDF.js、Canvas 与简体中文/英文 OCR 依赖。文本 PDF 使用 PDF.js 提取，扫描 PDF 和图片使用随 npm 安装的本地 OCR 模型，无需 Homebrew、Poppler、Tesseract 或外部模型 Key。依赖自动准备失败时，在项目目录执行 `npm install` 后重新启动。

app为网站和接口，lib为共用业务模块，scripts为维护命令，tests为自动化检查，deploy为部署配置。miniprogram为原生微信客户端。

完整开发历史保存在本目录隐藏的.git中，可直接连接自己的GitHub仓库推送；尚未配置远程仓库。学校、队员姓名和组别按实际报名信息补齐。
