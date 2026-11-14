#!/usr/bin/env python3
# 小电脑的「右下角」：微信来消息时会往桌面弹一条通知，
# 以前小电脑里没人接，那一下等于打到空号上——只有自己去截图才知道来没来消息。
#
# 这个小程序在会话总线上认领 org.freedesktop.Notifications（就是桌面右下角那块），
# 每收到一条通知就记一行进 ~/.notify/notify.jsonl。你的后端每隔一段时间经 /inbox 来问一次，
# 有新的就去叫醒他（攒多久一起叫、怎么叫，规矩都在你自己的后端那边）。
#
# 实测：Linux 微信（WeChatAppEx）不弹桌面通知，窗口标题也固定是「Weixin」不带未读数，
# 这里一条都没收到（原来那条「看窗口标题」的备用路子也就删了）。抖音、小红书网页也不弹。
# 真正管用的是 unreadd.js：自己隔几秒看一眼红色未读角标。这个留着接别的软件偶尔弹的通知
# （比如自己 notify-send 试），顺带守着 alive 心跳。
#
# 由 desktop start 拉起来，跟虚拟屏幕同生同死。日志在 ~/.cache/desktop/notifyd.log。

import json
import os
import re
import threading
import time

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

HOME = os.environ.get('HOME', '/home/pc')
DIR = os.path.join(HOME, '.notify')
LOG = os.path.join(DIR, 'notify.jsonl')
ALIVE = os.path.join(DIR, 'alive')
KEEP_BYTES = 1024 * 1024    # 超过 1MB 只留最后 500 条，别让它一直长
KEEP_LINES = 500
TEXT_MAX = 500

lock = threading.Lock()
last_id = 0


def write(rec):
    global last_id
    with lock:
        # id 用毫秒时间戳，同一毫秒来两条就往后挪一位：后端那边靠「比上次大」认新的
        nid = max(int(time.time() * 1000), last_id + 1)
        last_id = nid
        rec = {'id': nid, 'at': nid, **rec}
        os.makedirs(DIR, exist_ok=True)
        with open(LOG, 'a', encoding='utf-8') as f:
            f.write(json.dumps(rec, ensure_ascii=False) + '\n')
        try:
            if os.path.getsize(LOG) > KEEP_BYTES:
                with open(LOG, encoding='utf-8') as f:
                    lines = f.readlines()[-KEEP_LINES:]
                with open(LOG, 'w', encoding='utf-8') as f:
                    f.writelines(lines)
        except OSError:
            pass
    print('记下一条：', rec.get('app'), rec.get('summary'), flush=True)


class Notifications(dbus.service.Object):
    def __init__(self, bus):
        super().__init__(bus, '/org/freedesktop/Notifications')
        self.seq = 0

    @dbus.service.method('org.freedesktop.Notifications', in_signature='', out_signature='as')
    def GetCapabilities(self):
        return ['body', 'persistence']

    @dbus.service.method('org.freedesktop.Notifications', in_signature='susssasa{sv}i', out_signature='u')
    def Notify(self, app, replaces_id, icon, summary, body, actions, hints, timeout):
        self.seq += 1
        write({
            'kind': 'notify',
            'app': str(app)[:80],
            'summary': str(summary)[:TEXT_MAX],
            # 有的软件在正文里塞 <b> 这类标记，剥掉
            'body': re.sub(r'<[^>]+>', '', str(body))[:TEXT_MAX],
        })
        return int(replaces_id) or self.seq

    @dbus.service.method('org.freedesktop.Notifications', in_signature='u', out_signature='')
    def CloseNotification(self, nid):
        pass

    @dbus.service.method('org.freedesktop.Notifications', in_signature='', out_signature='ssss')
    def GetServerInformation(self):
        return ('xiao-diannao-notifyd', 'xiao-diannao', '1.0', '1.2')


def heartbeat():
    # /inbox 靠这个文件的修改时间判断「右下角有没有人守着」
    try:
        os.makedirs(DIR, exist_ok=True)
        with open(ALIVE, 'w') as f:
            f.write(str(int(time.time())))
    except OSError:
        pass
    return True


def main():
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    try:
        # 留着 name 这个引用：对象被回收，名字就跟着丢了
        name = dbus.service.BusName('org.freedesktop.Notifications', bus, do_not_queue=True)
    except dbus.exceptions.NameExistsException:
        print('右下角已经有别人占着了，不起第二个', flush=True)
        return
    Notifications(bus)
    heartbeat()
    GLib.timeout_add_seconds(30, heartbeat)
    print('右下角守着了：通知记进', LOG, flush=True)
    GLib.MainLoop().run()
    return name


if __name__ == '__main__':
    main()
