# HTTPS 入口与证书维护

当前入口：`https://example.com:5675`。路由器将公网 TCP 5675 转发至 `192.168.1.10:443`，Nginx 再代理到同机 `127.0.0.1:3000`。网站与小程序共用原有账号和 MySQL；原 HTTP 入口保持可用。

当前证书由 Let's Encrypt 签发，到期日为 2027 年 2 月 14 日。服务器证书位于 `/etc/pki/tls/zhiqi/current/`，私钥权限为 `0600`，SELinux 保持开启。证书、签发账户私钥及邮件、模型配置均不进入 Git 或源码包。

## 签发方式

公网 80、443 不可用，因此采用 DNS-01 验证。`certificate-dns.mjs` 仅支持部署者明确指定的单个域名，要求先同意签发机构协议。客户端会输出 `_acme-challenge` TXT 记录，等待解析生效后再提交验证。

维护目录安装独立依赖 `acme-client@5.4.0`；网站本身无需增加此依赖。签发使用 Node.js 24 的标准 Fetch 传输，保留正常 TLS 校验及三十秒请求超时。

本次在当前电脑的 `/Users/exampleuser/.config/zhiqi-acme/` 完成签发，通过 SSH 安装到服务器。该目录权限为 `0700`，不在项目内。以后续期可在此目录复用签发账户；请同时备份此维护目录和服务器证书目录，备份也应限制访问。

## 人工 DNS 续期

当前未提供 DNS API 权限，续期需要维护人员更新 TXT 记录。应在到期前三十天执行；现有代码不会宣称或依赖无人值守自动续期。

在当前电脑执行，先将最新维护脚本复制到独立目录，再运行：

```bash
cp deploy/certificate-dns.mjs /Users/exampleuser/.config/zhiqi-acme/certificate-dns.mjs
ACME_DOMAIN=example.com \
ACME_AGREE_TOS=1 \
ACME_STATE_DIR=/Users/exampleuser/.config/zhiqi-acme/state \
ACME_CERT_DIR=/Users/exampleuser/.config/zhiqi-acme/certificates \
ACME_INSTALL_NGINX=0 \
node /Users/exampleuser/.config/zhiqi-acme/certificate-dns.mjs
```

`ACME_AGREE_TOS=1` 表示部署者已经阅读并同意签发机构当前协议。协议地址从 Let's Encrypt 的公开 ACME directory 获取；首次部署或协议变化时应先阅读。不要在未确认时机械执行该设置。

命令运行后，在阿里云 `example.com` 解析设置中，将 `_acme-challenge.zhiqi` 的 TXT 值更新为本次命令输出的值，保留其他域名和邮箱记录。等待命令明确显示证书已保存；若证书仍有三十天以上有效期，命令会直接退出。

## 安装与检查

将本机 `certificates/current` 指向的完整版本目录通过 SSH 传到服务器的 `/etc/pki/tls/zhiqi/versions/`。目录权限使用 `0700`，私钥使用 `0600`。核对证书域名、完整信任链及私钥配对后，再用临时链接加原子重命名切换服务器的 `current`，避免证书和私钥来自不同版本。

恢复安全标签并检查配置，再重载 Nginx：

```bash
restorecon -RF /etc/pki/tls/zhiqi
nginx -t
systemctl reload nginx
```

检查失败时恢复旧的 `current` 链接，不停止现有网站。其他部署者可参考 `https-server.conf.example` 配置自己的入口域名和证书路径，将它包含在 Nginx 的 `http` 块内。

从外部电脑验证真实入口，命令中不要添加跳过证书验证的参数：

```bash
curl --max-time 15 -s -o /dev/null -w '%{http_code} %{ssl_verify_result}\n' https://example.com:5675/
curl --max-time 15 -s -o /dev/null -w '%{http_code}\n' https://example.com:5675/api/mobile/workspaces
```

首页预期为 `200 0`，未登录的事项接口预期为 `401`。还应验证原账号登录、资料读取、退出登录和跨站来源拒绝。微信正式发布仍需真实 AppID、对应的合法域名配置及平台要求的备案等资料。
