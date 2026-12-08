ARG BASE_IMAGE=node:22-bookworm-slim
FROM $BASE_IMAGE
ARG APT_MIRROR=deb.debian.org

RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip python3-venv \
      git curl wget ca-certificates \
      ffmpeg unzip zip jq sqlite3 \
      procps less nano file xxd tree \
      build-essential \
      fonts-noto-cjk \
      chromium fonts-noto-color-emoji \
      xvfb x11-utils xauth openbox feh xterm dbus-x11 \
      imagemagick xdotool xclip x11vnc novnc websockify \
    && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 1001 -s /bin/bash pc \
    && mkdir -p /etc/chromium/policies/managed \
    && echo '{"RestoreOnStartup":1,"BackgroundModeEnabled":false}' > /etc/chromium/policies/managed/session.json
COPY --chmod=755 desktop.sh /usr/local/bin/desktop
RUN ln -s desktop /usr/local/bin/liulanqi
RUN install -d -o pc -g pc /run/pc-links
COPY server.js network.js /opt/pc/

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
    LANG=C.UTF-8
WORKDIR /home/pc
EXPOSE 8700 6080
CMD ["desktop", "start"]
