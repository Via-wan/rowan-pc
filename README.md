# 枝间 · rowan-pc

基于 [Yan & Maomao 的 yan-pc](https://github.com/maomaoyan0606/yan-pc)（[MIT](LICENSE)）。这版在 Apple 芯片上原生跑 Debian arm64，去掉 x86 微信、网易云音乐、通知进程和 `/inbox`。开机自动进入 Openbox 桌面和有界面的 Chromium。新增鼠标、键盘、中文粘贴、换壁纸、在线切换只看和接手，以及一个和 Mac 双向读写的「电脑桌」。启动脚本可以一起备份卷和电脑桌。

## 第一次开机

Mac 先打开 Docker Desktop。在仓库目录执行：

```sh
./rowan-pc up
```

脚本在首次运行时用 OpenSSL 生成 32 字节随机钥匙，存在本地 `.env`（权限 600）。以后沿用原钥匙。镜像只复制服务、网络和桌面脚本。构建默认用 Docker Hub 的 `node:22-bookworm-slim` 和 `deb.debian.org`。若所在网络需要国内源，可单独执行：

```sh
docker compose build --build-arg BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim --build-arg APT_MIRROR=mirrors.ustc.edu.cn && docker compose up -d --wait
```

项目名、容器名和主机名都是 `rowan-pc`，服务名 `pc`。服务以普通用户 pc（1001）运行，撤掉所有 Linux capabilities，禁止提权。Chromium 沿用上游的 `--no-sandbox`，隔离依靠容器。桌面容器使用 `network_mode: none`，只有自身回环。即使清掉代理变量、自己开套接字，也没有通往 Mac、Docker 网段或局域网的路由。

浏览器和支持代理的命令行程序经 `http://127.0.0.1:3128` 上网。独立的 `gateway` 通过 Unix 套接字转发 HTTP 和 HTTPS CONNECT，使用 Google 公共 DNS 的 HTTPS 接口查询 A 记录，只连接校验过的公网 IPv4 数字地址。拒绝私网、回环、链路本地、Docker 内部域名和保留网段。IPv6、裸 TCP 直连、UDP 及不使用代理的程序无法直接上网。容器自己的本地开发服务可照常使用。

出口只挂传递套接字的 `pc-links` 卷，接触不到家目录、电脑桌和 MCP 钥匙。Mac 上的 8701 和 6080 仍只听回环地址，经出口转回桌面。已有安装在仓库里执行 `git pull --rebase && ./rowan-pc up` 即可换用新配置。

## 看和接手

打开 [本机屏幕](http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale)。默认由 x11vnc 禁止输入。运行 `./rowan-pc take` 后可以点和打字，完成后运行 `./rowan-pc view`。`./rowan-pc status` 查开关，`viewonly:1` 是只看。每次启动回到只看。切换只影响 VNC 客户端，接手前先暂停通过 MCP 的操作。VNC 与 Mac 的剪贴板同步已关闭。

虚拟屏幕 1280×800，能展开常见桌面网页，整屏约一百万像素。窗口可拖动，Alt+Tab 切换窗口。容器内用 `liulanqi` 重新打开浏览器，`desktop wallpaper ~/电脑桌/风景.jpg` 将图片另存为持久壁纸。关闭浏览器时直接关窗口，逐个关掉的标签会被当成主动关闭。

## 接口

`GET http://127.0.0.1:8701/health` 返回身份和版本。其余接口使用 `Authorization: Bearer <PC_TOKEN>`，由客户端从本地配置取值。`POST /mcp` 接收 JSON-RPC，支持 initialize、tools/list 和 tools/call。`GET /screen` 取原尺寸 PNG，`GET /file?path=...` 取文件。

- `run`、`job` 跑命令和管理后台任务。工作目录默认是 `/home/pc`。
- `read_file`、`write_file` 读写文件。读目录可列内容，读图返回图片。
- `status` 看磁盘、内存和后台任务。
- `screenshot` 可传 `region`、`scale`、`format`。返回图和 `frame`，六个数依次为屏幕起点、所截区域宽高、实际图片宽高。
- `input` 的 `action` 可选 `move`、`click`、`right`、`double`、`drag`、`scroll`、`key`、`type`。传图上 `x,y`，拖动另传 `to_x,to_y`。滚轮 `ticks` 正下负上。`key` 用 `ctrl+l` 等组合键，`type` 用 `text` 走容器剪贴板。任一动作可加 `screenshot: true` 取新整屏。

例如截 `region="100,100,800,400"` 并设 `scale=0.5`，下面的参数会点到屏幕 (300,270)：

```json
{"action":"click","x":100,"y":85,"frame":"100,100,800,400,400,200","screenshot":true}
```

## 资料和恢复

- Docker 卷 `rowan-pc_pc-home` 挂在 `/home/pc`。其中 `.config/liulanqi` 存浏览器资料，`Downloads` 放下载，`.config/wallpaper.png` 放壁纸，其他个人文件也放在家目录。登录能维持多久由网站决定。网站保存在本地存储里的草稿能随卷保留，未保存的表单文字取决于网站。
- 唯一的 Mac 目录映射在 `docker-compose.yml` 的 `volumes` 中。`~/Rowan/rowan-agent/desk/枝间` 对应 `/home/pc/电脑桌`，可用 `PC_DESK` 指定别的绝对路径。两边的修改和删除会直接互相影响。
- `docker compose down` 保留卷。**不要执行 `docker compose down -v` 或在 Docker Desktop 删除该卷，会丢掉浏览器和个人文件。** 平时更新用 `git pull --rebase && ./rowan-pc up`。

备份前先停下对电脑桌的写入。在仓库目录执行：

```sh
./rowan-pc backup "$HOME/rowan-pc-$(date +%Y%m%d-%H%M%S).tar.gz"
```

脚本停机，把家目录连同电脑桌写进同一份压缩包，检查目录清单后开机。备份包含登录资料，请私下保存。`.env` 单独保管。恢复前确认目标是新机器或空环境，旧卷和原文件要另外保存。将下面的文件名换成实际备份：

```sh
./rowan-pc restore "$HOME/rowan-pc-日期-时间.tar.gz" && ./rowan-pc up
```

已有同名卷或电脑桌非空时会停止恢复。新机器如果没有带回 `.env`，脚本会生成新钥匙，客户端需要同步更新。
