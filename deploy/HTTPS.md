# HTTPS 部署参考

在自己的 DNS 服务商配置站点域名，例如 example.com。申请适用的 TLS 证书，再把 HTTPS 流量经 Nginx 转发至 http://127.0.0.1:3000，传递 Host 和 X-Forwarded-Proto。录音和文件上传需要允许至少 22 MiB 的请求体。Docker Compose 初始化步骤见[项目 README](../README.md)。

启用 HTTPS 示例前，按自己的反向代理位置调整证书路径、域名与环回目标，运行 nginx -t 后按发行版服务管理方式重载。在启用 SELinux 的主机上，根据服务策略核查 Nginx 到上游的网络访问权限。SNI、证书续期和代理防火墙需在目标环境验证。[RHEL 9 Nginx 反向代理与 SELinux 参考](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/9/html-single/deploying_web_servers_and_reverse_proxies/deploying_web_servers_and_reverse_proxies)
