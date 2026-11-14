#!/bin/bash
# 小电脑的桌面：一块虚拟屏幕 + 假声卡 + 网页看屏幕（noVNC），再加微信、网易云的启动。
# 装在 /usr/local/bin/desktop，另有三个链接 weixin、wangyiyun、liulanqi 指着它。
#
#   desktop start     起 Xvfb :99、会话总线 + 接通知的（notifyd）+ 盯未读的（unreadd）、pulseaudio 假声卡、x11vnc + noVNC（容器里 6080 口）
#   desktop stop      全关（连微信、网易云、浏览器一起）
#   desktop status    看看哪些在跑、盯未读那边看不看得见
#   weixin            开微信（屏幕没起会先起）
#   wangyiyun         开网易云音乐
#   liulanqi [网址]   开浏览器：登录会留着，带调试口 9222（puppeteer.connect 连得上），抖音小红书的红点盯得到
#
# 起的东西都用 setsid 甩出去：小电脑跑命令到点会整组杀，不甩出去屏幕会跟着那条命令一起没了。
# noVNC 默认只能看不能点；想让你也能点：NOVNC_CLICK=1 desktop restart
#
# 会话总线：以前微信、网易云各自 dbus-run-session 一条私有的总线，
# 微信弹的通知没人接。现在大家共用一条（地址钉在 $XDG_RUNTIME_DIR/bus，Dockerfile 里也设了），
# notifyd 在上面守着「右下角」，来通知就记进 ~/.notify/，你的后端看到了就叫醒他。
#
# 盯未读：实测微信、抖音、小红书都不弹通知，notifyd 一条没收到。
# 改成 unreadd.js 自己隔 5 秒看一眼：微信截左边那竖条找红角标，网页经浏览器调试口找「消息」上的红点。
# 微信左边那竖条要露在外面才看得见：unreadd 头一次见到微信会把它挪到最左上角，liulanqi 从 x=90 开始开。
set -u

export DISPLAY="${DISPLAY:-:99}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-$(id -un)}"
SCREEN_SIZE="${SCREEN_SIZE:-1280x800x24}"
BROWSER_DIR="$HOME/.config/liulanqi"
LOG_DIR="$HOME/.cache/desktop"
mkdir -p "$LOG_DIR" "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
BUS_SOCK="$XDG_RUNTIME_DIR/bus"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$BUS_SOCK"

running() { pgrep -u "$(id -u)" -f "$1" >/dev/null; }
bg() { local name=$1; shift; setsid "$@" >>"$LOG_DIR/$name.log" 2>&1 < /dev/null & }

start_x() {
  if ! running "Xvfb $DISPLAY"; then
    # 上次没关干净留下的锁，不删 Xvfb 起不来
    rm -f "/tmp/.X${DISPLAY#:}-lock" "/tmp/.X11-unix/X${DISPLAY#:}"
    bg xvfb Xvfb "$DISPLAY" -screen 0 "$SCREEN_SIZE" -nolisten tcp
    for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
  fi
}

bus_ok() { dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply / org.freedesktop.DBus.GetId >/dev/null 2>&1; }

start_bus() {
  if ! bus_ok; then
    # 上次没关干净留下的 socket 文件，不删起不来
    rm -f "$BUS_SOCK"
    dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile >>"$LOG_DIR/dbus.log" 2>&1
    for _ in $(seq 30); do bus_ok && break; sleep 0.1; done
  fi
  if ! running notifyd.py; then
    bg notifyd /usr/bin/python3 /usr/local/lib/pc/notifyd.py
    # 等它把「右下角」认领下来再往下走：不然紧跟着开的微信头一条通知会打到空号上
    for _ in $(seq 30); do
      dbus-send --session --dest=org.freedesktop.DBus --type=method_call --print-reply / \
        org.freedesktop.DBus.NameHasOwner string:org.freedesktop.Notifications 2>/dev/null | grep -q 'boolean true' && break
      sleep 0.1
    done
  fi
}

start_watch() {
  if ! running unreadd.js; then
    bg unreadd node /usr/local/lib/pc/unreadd.js
  fi
}

start_audio() {
  # 没有声卡：起一个只有「空水槽」的 pulseaudio，网易云往里放歌不报错，声音直接丢掉。
  # -n 不读系统默认配置（那份会去找真声卡）；容器没权限调实时优先级，关掉省得刷警告。
  if ! pactl info >/dev/null 2>&1; then
    pulseaudio -D -n --exit-idle-time=-1 --realtime=no --high-priority=no \
      --log-target=file:"$LOG_DIR/pulseaudio.log" \
      -L module-native-protocol-unix \
      -L "module-null-sink sink_name=dummy sink_properties=device.description=dummy" \
      -L module-always-sink
  fi
}

start_vnc() {
  if ! running "x11vnc -display $DISPLAY"; then
    local view=-viewonly
    [ "${NOVNC_CLICK:-0}" = 1 ] && view=
    # 只听容器里的 localhost，外面只能经 noVNC 进；不设密码，因为 6080 只开在宿主机的 127.0.0.1
    bg x11vnc x11vnc -display "$DISPLAY" -localhost -rfbport 5900 -nopw -forever -shared $view -quiet
  fi
  if ! running "websockify.*6080"; then
    bg novnc websockify --web=/usr/share/novnc 6080 localhost:5900
  fi
}

start_all() { start_x; start_bus; start_watch; start_audio; start_vnc; }

stop_all() {
  pkill -u "$(id -u)" -f '/opt/wechat/' 2>/dev/null
  pkill -u "$(id -u)" -f '/opt/netease/' 2>/dev/null
  pkill -u "$(id -u)" -f 'websockify.*6080' 2>/dev/null
  pkill -u "$(id -u)" -f "x11vnc -display $DISPLAY" 2>/dev/null
  pulseaudio -k 2>/dev/null
  pkill -u "$(id -u)" -f "Xvfb $DISPLAY" 2>/dev/null
  pkill -u "$(id -u)" -f "user-data-dir=$BROWSER_DIR" 2>/dev/null
  pkill -u "$(id -u)" -f notifyd.py 2>/dev/null
  pkill -u "$(id -u)" -f unreadd.js 2>/dev/null
  pkill -u "$(id -u)" -f "dbus-daemon --session --address=$DBUS_SESSION_BUS_ADDRESS" 2>/dev/null
  rm -f "$BUS_SOCK"
  true
}

status() {
  for p in "Xvfb $DISPLAY" "dbus-daemon --session" "notifyd.py" "unreadd.js" "x11vnc -display" "websockify.*6080" "/opt/wechat/" "/opt/netease/" "user-data-dir=$BROWSER_DIR"; do
    if running "$p"; then echo "在跑  $p"; else echo "没跑  $p"; fi
  done
  if pactl info >/dev/null 2>&1; then echo "在跑  pulseaudio（假声卡）"; else echo "没跑  pulseaudio（假声卡）"; fi
  [ -f "$HOME/.notify/watch.json" ] && echo "盯未读：$(cat "$HOME/.notify/watch.json")（wechat: ok 看得见 / covered 被挡住 / none 没开）"
  echo "日志在 $LOG_DIR/"
}

# 微信和网易云里都有 Chromium 内核：cap_drop ALL + no-new-privileges 下沙箱起不来，跟浏览器一样关掉。
open_weixin() {
  start_all
  local bin=/usr/bin/wechat
  [ -x "$bin" ] || bin=/opt/wechat/wechat
  QTWEBENGINE_DISABLE_SANDBOX=1 bg weixin "$bin" --no-sandbox "$@"
  echo "微信开了（日志 $LOG_DIR/weixin.log）。等几秒再截图：import -window root ~/screen.png"
}

open_wangyiyun() {
  [ -x /usr/bin/netease-cloud-music ] || { echo "网易云没装上（镜像构建时那一步失败了），看看 docker build 的输出"; return 1; }
  start_all
  QTWEBENGINE_DISABLE_SANDBOX=1 bg wangyiyun /usr/bin/netease-cloud-music --no-sandbox "$@"
  echo "网易云开了（日志 $LOG_DIR/wangyiyun.log）"
}

# 浏览器：固定一个用户目录，抖音、小红书登录一次就一直在；开着调试口 9222（只听容器里的 127.0.0.1），
# 盯未读靠它进页面看红点，也能 puppeteer.connect({ browserURL: 'http://127.0.0.1:9222' }) 接着用这个窗口。
# 从 x=90 开始开：最左边那竖条留给微信，盯未读要截那儿。
open_liulanqi() {
  start_all
  if running "user-data-dir=$BROWSER_DIR"; then
    # 已经开着：网址交给它开新标签页
    [ $# -gt 0 ] && bg liulanqi /usr/bin/chromium --user-data-dir="$BROWSER_DIR" "$@"
    echo "浏览器本来就开着（调试口 9222）"; return
  fi
  bg liulanqi /usr/bin/chromium --user-data-dir="$BROWSER_DIR" \
    --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 \
    --window-position=90,0 --window-size=1190,800 \
    --no-first-run --no-default-browser-check "${@:-about:blank}"
  echo "浏览器开了（调试口 9222，日志 $LOG_DIR/liulanqi.log）。抖音、小红书开在这里面，红点才盯得到"
}

case "$(basename "$0")" in
  weixin) open_weixin "$@"; exit ;;
  liulanqi) open_liulanqi "$@"; exit ;;
  wangyiyun) open_wangyiyun "$@"; exit ;;
esac

case "${1:-}" in
  start) start_all; status ;;
  stop) stop_all ;;
  restart) stop_all; sleep 1; start_all; status ;;
  status) status ;;
  *) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
