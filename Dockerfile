# 这台小电脑的样子：一台 Debian，装好常用的家伙。
# 容器里是普通用户 pc（不是 root），装 Python / Node 的包用 pip / npm 装进自己家目录就行；
# 要装系统软件（apt 那种）就改这个文件、重新 docker compose up -d --build。
# 默认走国内镜像（部分地区连不上 Docker 官方源、Debian 官方源）。
# 在能直连官方源的机器上：
#   docker compose build --build-arg BASE_IMAGE=node:22-bookworm-slim --build-arg APT_MIRROR=deb.debian.org
ARG BASE_IMAGE=docker.m.daocloud.io/library/node:22-bookworm-slim
FROM ${BASE_IMAGE}
ARG APT_MIRROR=mirrors.ustc.edu.cn

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip python3-venv \
      git curl wget ca-certificates \
      ffmpeg unzip zip jq sqlite3 \
      procps less nano file xxd tree \
      build-essential \
      fonts-noto-cjk \
      chromium \
    && rm -rf /var/lib/apt/lists/*

# 浏览器：/usr/bin/chromium，自己 npm 装 puppeteer-core 去调（executablePath: '/usr/bin/chromium'）。
# 容器是 cap_drop ALL + no-new-privileges，Chromium 自带的沙箱起不来，不加 --no-sandbox 一启动就退。
# /usr/bin/chromium 是个脚本，会读 /etc/chromium.d/ 里的东西，所以在这儿统一加上，调用时不用再记着传。
RUN echo 'export CHROMIUM_FLAGS="$CHROMIUM_FLAGS --no-sandbox"' > /etc/chromium.d/pc-container

# ---- 桌面：微信、网易云音乐 ----
# 用法：desktop start（或者自己 Xvfb :99 &）→ weixin → import -window root 截图拿登录二维码 → xdotool 点、打字。
# 要在浏览器里看屏幕：http://localhost:6080/vnc.html（见 docker-compose.yml 里的端口映射）。
#   xvfb            虚拟屏幕；x11-utils 里有 xdpyinfo / xwininfo
#   imagemagick     import 截图；xdotool 点鼠标、打字；xclip 往剪贴板塞中文（xdotool type 打中文常常不灵，塞剪贴板再 ctrl+v 稳）
#   pulseaudio      没有声卡，起一个空水槽（null sink）骗网易云
#   x11vnc + novnc  把虚拟屏幕变成网页
#   dbus            两个软件都要一条会话总线，没有会刷错甚至起不来
#   python3-dbus/gi notifyd.py 用：在总线上接桌面弹的通知；libnotify-bin 里的 notify-send 拿来自己试
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11-utils xauth \
      imagemagick xdotool xclip \
      pulseaudio pulseaudio-utils libasound2-plugins \
      x11vnc novnc websockify \
      dbus dbus-x11 \
      python3-dbus python3-gi libnotify-bin \
      fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# 微信官方 Linux 版（linux.weixin.qq.com）。用 apt 装本地 deb，它声明的依赖会自己拉；
# 下面先列的是它常缺、没写进依赖的那几个（Qt 的 xcb 插件要用）。
ARG WECHAT_DEB_URL=https://dldir1v6.qq.com/weixin/Universal/Linux/WeChatLinux_x86_64.deb
RUN apt-get update && apt-get install -y --no-install-recommends \
      libatomic1 libxkbcommon-x11-0 libxcb-icccm4 libxcb-image0 libxcb-keysyms1 \
      libxcb-render-util0 libxcb-xinerama0 libxcb-randr0 libxcb-shape0 libxcb-xkb1 libxcb-cursor0 \
      libnss3 libgbm1 libasound2 libxss1 libxtst6 libsecret-1-0 libnotify4 \
    && wget -q -O /tmp/wechat.deb "$WECHAT_DEB_URL" \
    && apt-get install -y --no-install-recommends /tmp/wechat.deb \
    && rm -f /tmp/wechat.deb && rm -rf /var/lib/apt/lists/*

# 网易云音乐 Linux 版：官方就这一版 1.2.1（2019），Qt 和 CEF 自己带着（/opt/netease/netease-cloud-music/libs），
# 放歌走 VLC，所以要 libvlc + 插件。
# 这版是给 Ubuntu 18.04 打的包，在 Debian 12 上装不上也不能连累整台机器重建：装失败只打一句话、接着往下走，
# 进去以后 wangyiyun 会说「没装上」。
ARG NETEASE_DEB_URL=https://d1.music.126.net/dmusic/netease-cloud-music_1.2.1_amd64_ubuntu_20190428.deb
RUN apt-get update && apt-get install -y --no-install-recommends \
      libvlc5 vlc-plugin-base libgtk2.0-0 \
    && { wget -q -O /tmp/netease.deb "$NETEASE_DEB_URL" \
         && apt-get install -y --no-install-recommends /tmp/netease.deb \
         || echo '!!! 网易云音乐没装上，微信不受影响'; } \
    && rm -f /tmp/netease.deb && rm -rf /var/lib/apt/lists/*

COPY desktop.sh /usr/local/bin/desktop
COPY notifyd.py /usr/local/lib/pc/notifyd.py
# 盯未读：微信、抖音、小红书都不弹桌面通知，改成自己看红角标。用的都是上面装过的（xdotool、xwininfo、import、node）
COPY unreadd.js /usr/local/lib/pc/unreadd.js
RUN chmod 755 /usr/local/bin/desktop \
    && ln -s desktop /usr/local/bin/weixin \
    && ln -s desktop /usr/local/bin/wangyiyun \
    && ln -s desktop /usr/local/bin/liulanqi

RUN useradd -m -u 1001 -s /bin/bash pc

WORKDIR /opt/pc
COPY server.js /opt/pc/server.js

USER pc
ENV HOME=/home/pc \
    PC_HOME=/home/pc \
    PORT=8700 \
    PIP_USER=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    NPM_CONFIG_PREFIX=/home/pc/.npm-global \
    PATH=/home/pc/.local/bin:/home/pc/.npm-global/bin:/usr/local/bin:/usr/bin:/bin \
    TZ=Asia/Shanghai \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/tmp/runtime-pc \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/runtime-pc/bus \
    LANG=C.UTF-8 \
    PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple \
    NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
WORKDIR /home/pc

EXPOSE 8700 6080
CMD ["node", "/opt/pc/server.js"]
