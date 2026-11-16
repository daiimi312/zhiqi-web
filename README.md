# 知期

校园通知工作台：归档通知、核对报名条件和时间、整理待办、查看原文依据。

## 本地开发

需要 Node.js 24。服务器使用 MySQL 8，本地开发使用独立 SQLite 数据目录，不连接生产数据库。

```bash
npm ci
npm run dev
```

浏览器打开 `http://127.0.0.1:3000`。本机配置在 `.env.local`，业务数据在 `.data`，两者均不进入 Git。空站点先显示初始化页面，没有默认账号。

运行 `npm run setup:token` 获取部署密钥，再在页面创建首个账号密码，并必填自己的模型服务、模型名及 API Key；通过 JSON、工具调用和流式验证后才完成初始化。此账号暂不需要邮箱。登录后点击账号旁的“发件邮箱设置”，选择服务商并填写授权信息。详细步骤见 [首次部署与验收](docs/首次部署与验收.md)。

本地未配置发信服务时，可在 `.env.local` 中显式设置 `ALLOW_UNVERIFIED_REGISTRATION=1` 进行开发。正式站点要求邮箱验证码，不启用此开关。

发件邮箱可在网页选择服务商，也支持自定义 SMTP 和 OAuth2。网页配置加密保存在 MySQL，未保存时兼容原有环境配置。步骤见 [邮箱配置](docs/邮箱配置.md)，连接与认证检查使用 `npm run mail:check`。收件邮箱不限制服务商。

## 提交和发布

独立网页手册见 [部署指南.html](docs/部署指南.html)，双击打开，不挂在知期网站中。Docker 打包及独立 MySQL 部署见 [Docker 部署](docs/Docker部署.md)。

已经配置私有远端 `deploy`，地址为 `deploy-server:/srv/git/example-app.git`。SSH 专用密钥位于本机 `~/.ssh/id_ed25519_zhiqi_deploy`，不放入项目。

```bash
git add .
git commit -m "优化代码"
npm run deploy
```

`npm run deploy` 先检查工作区已提交，再通过 Git 上传当前提交，最后要求服务器发布同一版本。也可以只传代码而不发布：

```bash
git push deploy HEAD:main
```

查询最近一次发布状态：

```bash
npm run deploy:status
```

服务器在独立目录安装依赖、检查格式和类型、执行测试、构建。以上步骤成功后才短暂停止服务并替换程序；启动失败会恢复上一构建。构建失败后可直接重新运行发布命令，不必额外制造提交。

发布不修改服务器 `.env.local` 和 `.data`。数据库连接与加密密钥保存在运行环境，网页保存的发信及模型配置加密保存在数据库；不能把这些配置填进源码或 `.env.example`。

## 代码检查

```bash
npm run format
npm run format:check
npm run typecheck
npm test
```

本机缺少 Poppler 或专用 MySQL 测试库时，对应检查会明确跳过。发布服务器提供这些依赖，测试通过 `TEST_MYSQL_URL` 连接独立 `_test` 数据库，不能使用生产库做测试。

## 目录

| 位置                                       | 内容                                               |
| ------------------------------------------ | -------------------------------------------------- |
| `app/page.tsx`                             | 会话切换、事项导航、上传、待办和原文抽屉           |
| `app/api/[...parts]/route.ts`              | 业务接口、登录校验与用户范围                       |
| `lib/auth.ts`                              | 注册、会话、邮箱验证和密码找回                     |
| `lib/mail.ts`                              | 发件服务选择、SMTP 授权和邮件提交                  |
| `lib/installation.ts`、`lib/mail-admin.ts` | 首次部署、部署管理员权限与网页邮箱配置             |
| `lib/site-settings.ts`                     | 站点配置加密读写                                   |
| `lib/model-*.ts`、`app/model-*.tsx`        | 模型厂商选项、初始化验证、运行配置隔离与管理员设置 |
| `docs/部署指南.html`                       | 独立 HTML 部署教程，不随网站发布                   |
| `lib/store.ts`、`lib/crypto.ts`            | 用户隔离、事务和数据加密                           |
| `lib/parse.ts`、`lib/pdf.ts`、`lib/web.ts` | 文件与公开网页读取                                 |
| `lib/eligibility.ts`                       | 分组匹配与资格逐项比较                             |
| `lib/core.ts`                              | 日期、待办与日历导出                               |
| `lib/workflow.ts`、`lib/llm.ts`            | 通知核对流程与服务端请求                           |
| `deploy/`                                  | 受限 Git 入口、发布检查和服务配置                  |
| `scripts/deploy.mjs`                       | 本机发布命令                                       |

业务函数旁的注释说明输入来源、权限边界、事务范围和失败处理，修改时应一起维护。

## 清空数据

没有初始化账号或示例事项。清空后，用户需重新注册，旧会话无法继续使用。

以下是维护命令，必须先停止应用；数据库名称需要与环境配置一致：

```bash
node --env-file=.env.local scripts/reset-data.mjs --all-user-data --database=zhiqi
```

命令删除网站全部账号、会话、邮箱验证记录、个人条件、事项、索引和上传文件，不生成包含旧资料的新备份。仅清空当前数据目录；若曾另外保存业务备份，管理员也需清理对应副本。全局服务配置保留。

开发环境清空本地数据使用 `--database=local`。不要用此维护命令代替正常的事项删除功能。

## 微信小程序

知期随手办位于 [miniprogram](miniprogram/README.md)，复用当前后端、账号与 MySQL。支持网页、PDF、图片和文字导入，以及要求核对、待办和原文问答。小程序接入与检查步骤见该目录说明；AppID、正式 HTTPS 域名和订阅消息需由部署者配置。
