#!/bin/bash
set -eu
profile="$HOME/.config/liulanqi"
wall="$HOME/.config/wallpaper.png"
logs="$HOME/.cache/desktop"
mkdir -p "$profile" "$logs" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

browser() {
  # 只有这个容器用这份资料。停机时先让 Chromium 写完会话，再关 X。
  if [[ ! -e $profile/Default/Preferences && $# == 0 ]]; then
    set -- about:blank
  fi
  setsid chromium --proxy-server=http://127.0.0.1:3128 --no-sandbox --user-data-dir="$profile" --restore-last-session \
    --no-first-run --no-default-browser-check --disable-background-networking \
    --password-store=basic --window-size=1180,720 --window-position=50,35 \
    "$@" </dev/null >>"$logs/browser.log" 2>&1 &
}

if [[ $(basename "$0") == liulanqi ]]; then
  unset PC_TOKEN
  browser "$@"
  exit
fi

shutdown() {
  local lock pid
  if lock=$(readlink "$profile/SingletonLock"); then
    pid=${lock##*-}
    if [[ $pid =~ ^[0-9]+$ ]] && kill -TERM "$pid" 2>/dev/null; then
      while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
    fi
  fi
  exit 0
}

case "${1:-}" in
  start)
    trap shutdown TERM INT
    token=$PC_TOKEN
    unset PC_TOKEN
    node /opt/pc/network.js desktop &
    rm -f /tmp/.X99-lock /tmp/.X11-unix/X99 "$XDG_RUNTIME_DIR/bus" "$profile"/Singleton{Lock,Cookie,Socket}
    Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -noreset &
    until xdpyinfo >/dev/null 2>&1; do sleep 0.1; done
    dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --fork --nopidfile
    openbox >"$logs/openbox.log" 2>&1 &
    if [[ ! -f $wall ]]; then
      convert -size 1280x800 gradient:'#173c40-#87ab94' "$wall"
    fi
    feh --no-fehbg --bg-fill "$wall"
    x11vnc -display "$DISPLAY" -localhost -rfbport 5900 -nopw -forever -shared \
      -viewonly -noclipboard -quiet >"$logs/vnc.log" 2>&1 &
    websockify --web=/usr/share/novnc 6080 127.0.0.1:5900 >"$logs/web.log" 2>&1 &
    browser
    xdotool search --sync --onlyvisible --class chromium >/dev/null
    PC_TOKEN=$token node /opt/pc/server.js &
    server=$!
    unset token
    wait "$server"
    ;;
  wallpaper)
    convert "$2" "$wall.new.png"
    mv "$wall.new.png" "$wall"
    feh --no-fehbg --bg-fill "$wall"
    ;;
  take) x11vnc -sync -R noviewonly ;;
  view) x11vnc -sync -R viewonly ;;
  status) x11vnc -Q viewonly ;;
  *) echo 'desktop wallpaper 图片路径 | take | view | status' >&2; exit 1 ;;
esac
