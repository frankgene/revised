# Revised · Ubuntu 离线部署

安装包内置 Linux 版 Node.js 24.24.0、服务端依赖、前端页面、Harper.js、英美拼写词典和科研词表、PDF 阅读器和导出字体。服务器无需安装 Docker、Node.js 或 npm，无需在线下载依赖。建议使用 Ubuntu Server 22.04 或 24.04，使用系统自带的 Bash、tar、flock 和标准运行库。外部 AI 接口及用户自行插入的网络图片仍需网络连接。

英文校对在浏览器本地执行。首次使用会从当前服务器加载约 24 MB 的校对资源。如果使用反向代理，请确保原样转发 `/assets/` 下的 WASM、JS 和压缩词典。红色波浪线提示拼写问题，蓝色波浪线提示语法和标点建议，点击即可查看和选择替换内容。

## 已部署的 Ubuntu 服务器更新

已有离线版和可用的 `./revised` 启停工具时，两个架构都可以使用 `revised-ubuntu-update.tar.gz`。请先通知成员保存，备份数据和旧版程序。示例使用原有部署目录，将更新包与 `SHA256SUMS` 放在其上级目录。下面的命令适用于通过 `./revised start` 启动的服务。

```bash
cd /opt/lyc
grep '  revised-ubuntu-update.tar.gz$' SHA256SUMS | sha256sum -c - &&
cd revised &&
./revised stop &&
tar -xzf ../revised-ubuntu-update.tar.gz --strip-components=1 &&
./revised start
```

更新包仅含页面、服务端代码和应用依赖，不包含数据目录、运行时、端口配置和启动脚本。不要重新初始化。若使用 systemd，请改用 `sudo systemctl stop revised` 和 `sudo systemctl start revised`。重启后请刷新页面并重新登录。旧回复无需重新上传图片，已经下载的 Word 文件需要重新导出。

## 全新安装

在目标服务器运行 `uname -m`。输出 `x86_64` 时选择 `revised-ubuntu-x64.tar.gz`，输出 `aarch64` 时选择 `revised-ubuntu-arm64.tar.gz`。把匹配的压缩包和同目录的 `SHA256SUMS` 复制到服务器。以下示例使用普通用户执行，目标目录应为空且可写。

```bash
sha256sum --ignore-missing -c SHA256SUMS
tar -xzf revised-ubuntu-x64.tar.gz
cd revised
cp revised.env.example revised.env
```

校验应显示所选压缩包为 OK。ARM64 服务器替换解压命令中的文件名。请在 Ubuntu 上直接解压以保留执行权限。

## 首次使用

默认只监听本机。若要在可信内网直接访问，先把 `revised.env` 中的 `HOST=127.0.0.1` 改为 `HOST=0.0.0.0`，仅向可信来源开放 4174 端口。外网部署请使用下文的 HTTPS 方案。不要在此配置文件中填写密码或模型密钥。

```bash
./revised init
./revised start
./revised status
```

按提示设置管理员姓名和至少 6 位的初始密码，输入密码时不回显。新的正式工作区仅有这一个账号，项目列表为空。重复初始化会被拒绝。已有工作区请跳过 init，按下文迁移。

本机浏览器打开 `http://127.0.0.1:4174`。内网直连时将地址中的 127.0.0.1 换为服务器 IP。也可维持默认监听，在自己的电脑运行 `ssh -N -L 4174:127.0.0.1:4174 用户名@服务器IP` 后访问本机地址。登录后，管理员可在右上角账号菜单打开「模型设置」配置模型服务，或在下方的「AI润色提示词」中编辑回复模板。

## 日常管理

```bash
./revised start
./revised status
./revised logs
./revised restart
./revised stop
```

启动后可退出 SSH。重复启动和停止不会额外创建进程。停止时最多等待 30 秒让正在处理的请求完成，超时后关闭连接。请在停止或重启前通知成员保存草稿、发送批注并等待上传结束。重启后需要重新登录。状态检查在未运行时返回非零退出码。

默认数据目录是解压目录下的 `data/`，后台日志为 `data/revised.log`。修改端口、访问地址后执行 `./revised restart`。要更改 `WORKSPACE_DATA_DIR`，先用原配置停止服务，再移动数据、改配置并启动。配置路径相对于解压目录，也可用绝对路径。已导出的同名环境变量优先。每个数据目录仅运行一个服务，建议放在本地磁盘并将目录权限设为 700。

## 从旧机器迁移或升级

1. 在原机器上让成员保存工作，停止原服务，备份完整数据目录。不能在写入过程中复制。保留 `workspace.json`、`files/`、`images/` 和 `ai-settings/`（含本地加密密钥，如存在）。不要复制运行中的套接字文件。旧版 Windows 项目的默认数据目录是项目根目录下的 `data`。
2. 安全传输数据到新服务器，设置为运行用户所有且仅该用户可读写。可将其放到解压目录的 `data/` 下，或将 `WORKSPACE_DATA_DIR` 指向包含 `workspace.json` 的目录。不要再套一层 data。勿将数据或密钥放进 `dist/`。
3. 跳过初始化。运行 `./revised start`，用原账号登录并核对任务、图片、共享文件及模型设置。若访问域名或 IP 已变更，请更新分享地址并重新发送链接。原项目的分享码保持不变。
4. 升级时解压至新的空目录，保留旧版及备份。停止旧版后让新版使用同一数据目录和经核对的配置。确认新版正常后再处理旧版文件。

## HTTPS 与反向代理

公网使用时保持 `HOST=127.0.0.1`，由同机 HTTPS 网关转发到 4174。配置 `WORKSPACE_PUBLIC_ORIGIN=https://revised.example.org` 并将 `SECURE_COOKIE=1`。仅使用 HTTP 时不要开启安全 Cookie。站点部署在域名根路径，网关要保留 Host、支持 300 MB 上传和长连接。以下片段放入已配置 TLS 的 Nginx server 块。

```nginx
location / {
    proxy_pass http://127.0.0.1:4174;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 300m;
    proxy_read_timeout 1300s;
    proxy_send_timeout 1300s;
    proxy_buffering off;
    proxy_request_buffering off;
}
```

## 可选的开机自启

包中附带 `revised.service`。先用 `./revised stop` 停止后台模式。示例假定解压后的目录为 `/opt/revised`，系统已创建同名普通用户和组 `revised`，该用户可以执行程序并读写已初始化的数据目录。实际用户和路径不同时先修改服务文件。若配置需要自定义数据目录，请把绝对路径写入 `revised.env`。

```bash
sudo install -m 644 revised.service /etc/systemd/system/revised.service
sudo systemctl daemon-reload
sudo systemctl enable --now revised
sudo systemctl status revised
```

启用后统一用 `sudo systemctl stop revised`、`sudo systemctl start revised`、`sudo systemctl restart revised` 管理，使用 `sudo journalctl -u revised -n 80` 查看日志。后台模式与 systemd 模式任选其一。
