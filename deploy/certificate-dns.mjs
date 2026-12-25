// 在独立维护目录安装 acme-client@5.4.0 后运行；业务源码和发布包不保存证书私钥。
import acme from 'acme-client';
// 使用系统密码学实现检查签发域名及证书和私钥是否配对。
import { X509Certificate, createPublicKey, randomUUID } from 'node:crypto';
// DNS 验证不依赖公网 80 或 443 端口，适用于非标准端口的 HTTPS 入口。
import { resolveTxt } from 'node:dns/promises';
// 所有敏感文件仅由运行维护命令的系统账号读取。
import { mkdir, readFile, writeFile, symlink, rename, readlink, unlink } from 'node:fs/promises';
// 路径使用标准库组合，不把域名当成可执行命令。
import path from 'node:path';
// 固定的系统命令仅用于恢复证书安全标签以及检查、重载 Nginx。
import { execFileSync } from 'node:child_process';
// 限制新建文件默认权限，避免账户密钥被其他系统用户读取。
process.umask(0o077);
// 每次运行只签发部署者明确指定的单个域名。
const domain = process.env.ACME_DOMAIN || '';
// 拒绝通配符、路径及无效主机名，避免签发范围意外扩大。
if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
  throw new Error('请设置有效的 ACME_DOMAIN');
// 接受协议必须由部署者单独确认，代码本身不替部署者作出同意决定。
if (process.env.ACME_AGREE_TOS !== '1') throw new Error('签发前需要同意证书服务协议');
// ACME 账户与公开验证信息独立保存，不混入网站账号或通知资料。
const state = process.env.ACME_STATE_DIR || '/var/lib/example-acme';
// 证书放在系统标准 TLS 目录，便于 SELinux 按证书类型管理访问。
const certificates = process.env.ACME_CERT_DIR || '/etc/pki/tls/zhiqi';
// 在另一台维护电脑完成签发时只保存文件，由部署步骤通过 SSH 安装到服务器。
const installNginx = process.env.ACME_INSTALL_NGINX !== '0';
// Nginx 始终通过这个链接读取同一版本的证书和私钥。
const current = path.join(certificates, 'current');
// 未进入续期窗口的证书不重复签发，避免浪费证书服务额度。
try {
  const existing = new X509Certificate(await readFile(path.join(current, 'fullchain.pem')));
  if (
    existing.checkHost(domain) &&
    new Date(existing.validTo).getTime() > Date.now() + 30 * 86400000
  ) {
    console.log('证书仍有三十天以上有效期，无需续期。');
    process.exit(0);
  }
} catch (error) {
  // 只有首次签发缺少文件时继续，其他读取或解析错误需要先排查。
  if (error.code !== 'ENOENT') throw error;
}
// 维护目录只允许所属系统账号进入。
await mkdir(state, { recursive: true, mode: 0o700 });
// 每个部署保留固定 ACME 账户，避免续期时不断创建新账户。
const accountPath = path.join(state, 'account.pem');
let accountKey;
try {
  accountKey = await readFile(accountPath);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  accountKey = await acme.crypto.createPrivateEcdsaKey();
  await writeFile(accountPath, accountKey, { flag: 'wx', mode: 0o600 });
}
// TLS 验证保持启用；不通过代理劫持或关闭证书检查连接签发机构。
const client = new acme.Client({
  directoryUrl: acme.directory.letsencrypt.production,
  accountKey,
});
// 网络请求设置明确超时，连接异常时及时报错，不让签发命令无限等待。
acme.axios.defaults.timeout = 30000;
// 使用当前 Node.js 的标准 Fetch 传输，继续保留完整的 TLS 验证。
acme.axios.defaults.adapter = 'fetch';
// 每次签发生成新的网站私钥，账户密钥仍保持不变。
const [privateKey, csr] = await acme.crypto.createCsr({
  commonName: domain,
  altNames: [domain],
});
// DNS 挑战值是供公开解析的验证内容，不包含网站或 ACME 账户私钥。
const challengeFile = path.join(state, 'challenge.json');
// 此流程需要维护人员更新 DNS；没有 DNS API 权限时不声称自动续期。
const certificate = await client.auto({
  csr,
  termsOfServiceAgreed: true,
  challengePriority: ['dns-01'],
  challengeCreateFn: async (authorization, challenge, value) => {
    // 即使签发机构返回其他挑战，也不能误用需要公网标准端口的验证方式。
    if (authorization.identifier.value !== domain || challenge.type !== 'dns-01')
      throw new Error('证书验证域名或方式不匹配');
    const name = '_acme-challenge.' + domain;
    await writeFile(challengeFile, JSON.stringify({ name, type: 'TXT', value }), { mode: 0o600 });
    console.log('请在域名控制台添加以下 TXT 记录：');
    console.log(JSON.stringify({ name, type: 'TXT', value }));
    // 等待 DNS 实际生效后才通知签发机构验证，减少无效签发请求。
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      const records = await resolveTxt(name).catch(() => []);
      if (records.some((parts) => parts.join('') === value)) return;
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw new Error('DNS 验证等待超过三十分钟，请检查 TXT 记录后重试');
  },
  // DNS 由维护人员管理，不自动删除域名中的现有记录。
  challengeRemoveFn: async () => undefined,
});
// 安装前核对证书身份及有效期，不把异常签发结果交给 Nginx。
const parsed = new X509Certificate(certificate);
if (!parsed.checkHost(domain) || new Date(parsed.validTo).getTime() <= Date.now() + 7 * 86400000)
  throw new Error('签发结果的域名或有效期不符合要求');
// 比较公钥，防止证书与另一份私钥意外混用。
const publicKey = createPublicKey(privateKey).export({
  type: 'spki',
  format: 'der',
});
if (!parsed.publicKey.export({ type: 'spki', format: 'der' }).equals(publicKey))
  throw new Error('证书与私钥不匹配');
// 每次签发写入独立版本目录，完整写入后才切换正在使用的链接。
const version = path.join('versions', randomUUID());
const directory = path.join(certificates, version);
await mkdir(directory, { recursive: true, mode: 0o700 });
await writeFile(path.join(directory, 'privkey.pem'), privateKey, {
  mode: 0o600,
});
await writeFile(path.join(directory, 'fullchain.pem'), certificate, {
  mode: 0o644,
});
// 恢复系统标准证书标签，不关闭 SELinux 或扩大目录访问权限。
if (installNginx) execFileSync('/usr/sbin/restorecon', ['-RF', certificates]);
let previous;
try {
  previous = await readlink(current);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
// 用原子重命名同时切换证书和私钥，避免 Nginx 读取到不同版本。
const pending = path.join(certificates, 'pending-' + randomUUID());
await symlink(version, pending);
await rename(pending, current);
try {
  // 只有完整配置检查通过时才重载，不中断已有网站连接。
  if (installNginx) {
    execFileSync('/usr/sbin/nginx', ['-t'], { stdio: 'inherit' });
    execFileSync('/usr/bin/systemctl', ['reload', 'nginx'], {
      stdio: 'inherit',
    });
  }
} catch (error) {
  // 安装失败恢复旧链接，让运行中的 Nginx 继续使用旧证书。
  if (previous) {
    await symlink(previous, pending);
    await rename(pending, current);
  } else await unlink(current);
  throw error;
}
// 仅输出公开的证书元信息，私钥和账户密钥不会写入日志。
console.log(`证书已${installNginx ? '安装' : '保存'}：${domain}；到期时间：${parsed.validTo}`);
