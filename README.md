# yan-pc

给一个 AI Agent 开一台常驻的私有虚拟电脑：一个不带多余依赖的 MCP + HTTP 服务，跑在你自己一直开着的机器上的 Docker 容器里，带 run / job / read_file / write_file / screenshot / status 六件工具，还能装微信、网易云一类的桌面应用，自动盯未读消息、有新消息就实时叫醒你的后端。

## 结构

```
Agent（经远程 HTTP MCP 连）
        │
        │  你自己的隧道 / 反向代理（公网 HTTPS → 本机端口）
        ▼
你自己的电脑（常驻、不睡眠，装了 Docker）
        │
        ▼
Docker 容器 pc（非 root，独立卷 + 独立网络）
  ├─ server.js    MCP + HTTP 服务：run/job/read_file/write_file/screenshot/status，
  │                顺带开 /health /inbox /inbox/stream /file /screen 几个 HTTP 口子
  ├─ desktop.sh   虚拟屏幕 Xvfb:99 + noVNC(6080) + 假声卡 + 微信/网易云/浏览器
  ├─ notifyd.py   接桌面弹的通知 → 记进 ~/.notify/notify.jsonl
  └─ unreadd.js   盯微信/抖音/小红书的红色未读角标 → 记进同一份 notify.jsonl
```

容器只看得见自己那块卷（`/home/pc`），宿主机上的其他文件、其他容器都看不见。玩坏了 `docker compose down` 再 `up` 就是「恢复出厂」。

## 前提

- 你的 Agent 能连一个**远程 HTTP MCP**（不是本地 stdio 那种）。
- 有一台 24 小时开着、装了 Docker 的电脑。
- 有一条自己的隧道或反向代理，能把这台电脑上的某个端口原样转发到公网 HTTPS（Cloudflare Tunnel、frp、nginx 反代都行）。

## 五步搭建

1. **装 Docker**：桌面系统装 Docker Desktop；Linux 直接装 `docker` + `docker compose` 插件。
2. **拿到代码**：把这个仓库整个拷到电脑上能找到的地方（`server.js`、`docker-compose.yml` 等都直接在仓库根目录，没有单独的 `pc/` 子目录）。
3. **生成一把钥匙**：随便用什么方式生成一串够长够随机的字符串（`openssl rand -hex 32` 或类似工具都行，至少 24 位）。把 `.env.example` 复制一份改名叫 `.env`，填入：
   ```
   PC_TOKEN=刚生成的那串
   ```
4. **开机**：在仓库根目录（`docker-compose.yml` 所在的那个目录）下敲 `docker compose up -d --build`（第一次要下载、编译，几分钟）。跑完验一下：
   ```
   curl http://127.0.0.1:8701/health
   ```
   回 `{"ok":true,"owner":"...","version":"..."}` 就对了。
5. **接到公网**：在你的隧道/反代里加一条「某个子域名 → `http://localhost:8701`」，然后把这个地址和第 3 步的钥匙填进你自己后端的配置里（通常是两个变量，比如 `PC_URL` / `PC_TOKEN`），Agent 就能经公网 HTTP MCP 连上这台小电脑了。

## 工具列表

| 工具 | 作用 |
|---|---|
| `run` | 在容器里用 bash 跑一条命令，前台最多等 10 分钟；长任务加 `background: true` 丢后台，立刻拿到任务号 |
| `job` | 看后台任务：不带 id 列最近的，带 id 看状态和输出尾部，`kill: true` 能停掉 |
| `read_file` | 读一个文本文件（给目录就列清单），遇到图片直接按图片格式交回去 |
| `write_file` | 写一个文本文件，`append: true` 是追加，目录不存在会自动建 |
| `screenshot` | 截一张虚拟屏幕（`:99`）的图，可以裁一块区域、缩放 |
| `status` | 看硬盘、内存、后台任务数 |

## 盯未读与叫醒

微信、抖音、小红书这类产品普遍不走桌面通知，所以 `unreadd.js` 自己每几秒看一眼红色未读角标，和 `notifyd.py` 收到的桌面通知一起写进同一份 `~/.notify/notify.jsonl`。你的后端有两种方式拿这些记录：

- **轮询 `/inbox`**：带着 `after=<上次见过的最大 id>` 去问，拿到的是这之后的新记录，适合每隔一段时间（比如一分钟）问一次当兜底。
  ```bash
  curl -s -H "Authorization: Bearer $PC_TOKEN" \
    "https://your-pc.example.com/inbox?after=0"
  ```
  支持分页：带 `limit`（默认 50，上限 500）控制每页条数；返回里的 `cursor` 是这页最后一条的 id，`has_more` 为
  `true` 说明还有下一页——拿 `cursor` 当下次的 `after` 继续翻，直到 `has_more` 变 `false` 为止，避免积压太多时漏掉旧消息。
- **长连接 `/inbox/stream`**（SSE）：一有新记录就立刻推一个 `new` 事件，告诉你「该去 `/inbox` 拿了」；每 25 秒发��次心跳，防止网关/隧道把看起来空闲的连接悄悄掐断。断线后按退避重连，重连期间靠轮询兜底。
  ```bash
  curl -N -H "Authorization: Bearer $PC_TOKEN" \
    "https://your-pc.example.com/inbox/stream"
  ```
  连上先收到一条 `hello`（带当前最大 id，用来补上断线期间漏掉的），之后每来一条新记录收到一条 `new`，中间穿插 `: beat` 心跳行。

## 安全设计

- **非 root**：容器里跑服务的是普通用户 `pc`（UID 1001），不是 root。
- **一人一卷一网**：要给多个 Agent 各开一台，照 `docker-compose.yml` 里的一个服务块复制改名即可——各自一块卷（互相看不见硬盘）、各自一张网（互相连不上）。
- **端口只绑 127.0.0.1**：MCP/HTTP 口子和 noVNC 口子都只监听本机地址，局域网里别的设备连不进来，只有你自己的隧道/反代能摸到。
- **`cap_drop: [ALL]` + `no-new-privileges`**：容器拿不到任何额外特权，连带后果是浏览器/微信自带的沙箱起不来，启动时要加 `--no-sandbox`。
- **owner 门牌校验**：`/health` 会报自己的身份标签（`PC_OWNER`），隧道/反代配置接错了的话，这一层能让后端发现「连到的不是预期的那台」，不是靠信任配置本身。

## 常见坑

1. `PC_TOKEN` 不足 24 位，服务直接退出启动失败——没���「先裸跑着」这种模式。
2. 微信/网易云/Chromium 都带沙箱，`cap_drop ALL` 下起不来，必须用 `--no-sandbox`（已经写进 `desktop.sh`）。
3. noVNC 默认只能看不能点，想点就要 `NOVNC_CLICK=1 desktop restart`，注意这会把已经开着的程序一起关掉重开。
4. `/inbox/stream` 这类长连接经过某些隧道/网关，空闲一段时间会被悄悄掐断，没有心跳的话两边都会以为连接还活着——已经按 25 秒心跳处理，但如果你自己又加了一层代理，要确认它不会更早超时。
5. 开多台给不同 Agent 用时，端口、卷名、网名、`PC_TOKEN` 都要各自独立，复制 compose 配置时漏改一处就会冲突。
6. 没执行 `desktop start` 就不会拉起 `notifyd`/`unreadd`，`/inbox` 这时会提示「右下角没人守着」，微信/抖音/小红书来消息也不会被发现。
