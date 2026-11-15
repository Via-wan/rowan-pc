#!/usr/bin/env node
// 小电脑的「盯未读」。每 5 秒看一眼（要的是实时：有消息就立刻敲一下，不等轮询攒一会儿）。
//
// notifyd.py 是等软件弹桌面通知，但实测：Linux 微信（WeChatAppEx）根本不弹，
// 窗口标题也一直是「Weixin」不带数字，发了消息，notify.jsonl 里 0 条。
// 抖音、小红书网页也一样：允许了通知，可它们不弹，只在页面上「消息」那儿冒个红点。
// 所以不等它们开口了，改成自己隔一会儿看一眼有没有红点：
//
//   · 微信：截微信主窗口左边那一竖条（「聊天」图标上的红色未读角标在那儿），
//     找角标大小的红块；冒出来一个新的（或者数字变了、形状就变了）就记一条。
//     截的是屏幕上真看得见的像素：微信被别的窗口挡住、缩没了就看不到，会在状态里写「被挡住」。
//     所以第一次看见微信主窗口时把它挪到最左上角，liulanqi 开的浏览器从 x=90 开始，不挡那一竖条。
//     自己在点微信（鼠标在动）时角标变了不算：多半是在看消息，角标在变少。
//   · 网页（抖音、小红书）：经浏览器的调试口（DevTools）进页面，找页面上顶栏/左栏里
//     又小又红的那种角标（含 ::after 画的红点），连同旁边的字（「消息」「通知」）和数字一起拿回来。
//     新冒出一个、或者数字变大了，就记一条。数字变小（他看过了）不算。
//     这个不看屏幕，标签页在后面、窗口被挡住都照样看得到。
//     调试口靠 DevToolsActivePort 文件找：liulanqi 开的、他自己 puppeteer.launch 开的都找得到。
//
// 记的地方跟 notifyd 一样：~/.notify/notify.jsonl（kind=unread），后面的路一点没变：
// server.js 的 /inbox 交出去 → 你的后端隔一会儿来问 → 决定怎么叫醒你。
// 状态（盯着什么、微信是不是被挡住）写在 ~/.notify/watch.json，/inbox 一起交出去。
//
// 由 desktop start 拉起来。日志在 ~/.cache/desktop/unreadd.log。

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = process.env.HOME || '/home/pc';
const DIR = path.join(HOME, '.notify');
const LOG = path.join(DIR, 'notify.jsonl');
const WATCH = path.join(DIR, 'watch.json');
const SHOTS = path.join(DIR, 'shots');
const TICK_MS = Math.max(5, Number(process.env.UNREAD_TICK_SEC || 5)) * 1000;
const KEEP_SHOTS = 10;
// 要盯的网站，逗号隔开，认域名尾巴
const SITES = String(process.env.UNREAD_SITES || 'douyin.com,xiaohongshu.com')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const SITE_NAME = { 'douyin.com': '抖音', 'xiaohongshu.com': '小红书' };

// 微信主窗口左边那一竖条有多宽。4.x 的左栏大约 60 像素，多截一点。
const STRIP_W = 80;

// 自己的运行日志（desktop.sh 用 >> 接到这个路径，每 5 秒一轮，只增不减）。
// 用 copy-truncate 而不是 rename 来轮转：rename 会让 desktop.sh 那边已经打开的 >> 描述符
// 继续往"改名后的旧文件"里写，原路径下只会多出一个空文件，并不会真的限住大小；
// 原地 truncate 不会打断已经打开的描述符，下一次 write 自然就从头开始。
const RUN_LOG = path.join(HOME, '.cache', 'desktop', 'unreadd.log');
const RUN_LOG_MAX_BYTES = 5 * 1024 * 1024;

function rotateRunLog() {
  try {
    const st = fs.statSync(RUN_LOG);
    if (st.size <= RUN_LOG_MAX_BYTES) return;
    fs.copyFileSync(RUN_LOG, RUN_LOG + '.1');   // 最多留 2 份：当前这份 + 这一份老的
    fs.truncateSync(RUN_LOG, 0);
  } catch {}
}

// ---------- 记一条 ----------

// id 跟 notifyd 一样用毫秒时间戳；两个程序往同一个文件里写，就先看看文件里最后一条是多少，比它大
function lastIdInFile() {
  try {
    const fd = fs.openSync(LOG, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 8192);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        try { const id = Number(JSON.parse(lines[i]).id); if (Number.isFinite(id)) return id; } catch {}
      }
    } finally { fs.closeSync(fd); }
  } catch {}
  return 0;
}

let lastId = 0;
function write(rec) {
  const id = Math.max(Date.now(), lastId + 1, lastIdInFile() + 1);
  lastId = id;
  const line = JSON.stringify({ id, at: id, kind: 'unread', ...rec });
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(LOG, line + '\n');
  console.log('记下一条：', line);
  return id;
}

// ---------- 红色 ----------

// 微信角标 #FA5151，抖音 #FE2C55，小红书 #FF2442：红通道高、绿通道低
function isRed(r, g, b) { return r >= 200 && g <= 130 && b <= 140 && r - g >= 100; }

// 在一块 RGB 原始像素里找「角标大小的红块」：4 连通，像素不太少，外框不太大
// （太大的是红色头像、红色按钮，那种不会变，就算框进来也只是一直在那儿，不会被当成新的）
function redBlobs(buf, w, h) {
  const seen = new Uint8Array(w * h);
  const red = (i) => isRed(buf[i * 3], buf[i * 3 + 1], buf[i * 3 + 2]);
  const blobs = [];
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || !red(start)) continue;
    seen[start] = 1;
    stack.push(start);
    let n = 0; let x0 = w; let y0 = h; let x1 = 0; let y1 = 0; let sx = 0; let sy = 0;
    while (stack.length) {
      const i = stack.pop();
      const x = i % w; const y = (i - x) / w;
      n++; sx += x; sy += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
        if (j >= 0 && !seen[j] && red(j)) { seen[j] = 1; stack.push(j); }
      }
    }
    const bw = x1 - x0 + 1; const bh = y1 - y0 + 1;
    if (n >= 12 && bw >= 4 && bh >= 4 && bw <= 44 && bh <= 30) {
      blobs.push({ x: Math.round(sx / n), y: Math.round(sy / n), w: bw, h: bh, n });
    }
  }
  return blobs;
}

// 一个红块的「样子」：位置粗一点（差两三个像素算同一个），像素数精确（数字从 3 变 4，红的那部分就变了）
function blobKey(b) { return `${Math.round(b.x / 6)}:${Math.round(b.y / 6)}:${b.n}`; }

// 上一眼没有、这一眼有的红块
function newBlobs(prev, now) {
  const had = new Set(prev.map(blobKey));
  return now.filter((b) => !had.has(blobKey(b)));
}

// ---------- 微信 ----------

function sh(cmd, args, opt = {}) {
  return execFileSync(cmd, args, { timeout: 8000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], ...opt });
}

function geometry(id) {
  const t = sh('xwininfo', ['-id', String(id)]).toString();
  const num = (re) => Number((re.exec(t) || [])[1]);
  return {
    x: num(/Absolute upper-left X:\s+(-?\d+)/), y: num(/Absolute upper-left Y:\s+(-?\d+)/),
    w: num(/Width:\s+(\d+)/), h: num(/Height:\s+(\d+)/),
    viewable: /Map State:\s+IsViewable/.test(t),
  };
}

// 微信主窗口：在屏幕上、够大的那个里最大的一个（登录框、小弹窗不算）
function findWechat() {
  let ids = [];
  try { ids = sh('xdotool', ['search', '--onlyvisible', '--class', 'wechat|weixin']).toString().split(/\s+/).filter(Boolean); } catch { return null; }
  let best = null;
  for (const id of ids) {
    let g;
    try { g = geometry(id); } catch { continue; }
    if (!g.viewable || g.w < 500 || g.h < 400) continue;
    if (!best || g.w * g.h > best.w * best.h) best = { id: Number(id), ...g };
  }
  return best;
}

// xwininfo -root -children 的顺序是从最上面往下（在 Xvfb 上试过：后开的、windowraise 过的排在前面）。
// 排在微信前面、又压在那一竖条上、又是可见的，就是挡住了。
function parseChildren(text) {
  const out = [];
  for (const m of String(text).matchAll(/^\s+(0x[0-9a-f]+)\s.*?\s(\d+)x(\d+)\+(-?\d+)\+(-?\d+)\s+\+(-?\d+)\+(-?\d+)\s*$/gim)) {
    out.push({ id: parseInt(m[1], 16), w: +m[2], h: +m[3], x: +m[6], y: +m[7] });
  }
  return out;
}

function overlaps(a, b) { return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h; }

function coveredBy(win, strip) {
  let kids;
  try { kids = parseChildren(sh('xwininfo', ['-root', '-children']).toString()); } catch { return null; }
  for (const k of kids) {
    if (k.id === win.id) return null;
    if (!overlaps(k, strip)) continue;
    try { if (geometry(k.id).viewable) return k; } catch {}
  }
  return null;
}

function grab(r) {
  return sh('import', ['-window', 'root', '-crop', `${r.w}x${r.h}+${r.x}+${r.y}`, '+repage', '-depth', '8', 'rgb:-']);
}

function saveShot(win, id) {
  try {
    fs.mkdirSync(SHOTS, { recursive: true });
    const file = path.join(SHOTS, `${id}.png`);
    sh('import', ['-window', 'root', '-crop', `${win.w}x${win.h}+${win.x}+${win.y}`, '+repage', file]);
    const old = fs.readdirSync(SHOTS).filter((f) => f.endsWith('.png')).sort();
    for (const f of old.slice(0, Math.max(0, old.length - KEEP_SHOTS))) fs.rmSync(path.join(SHOTS, f), { force: true });
    return file;
  } catch { return ''; }
}

function mouse() {
  try { return sh('xdotool', ['getmouselocation']).toString().trim(); } catch { return ''; }
}

const wx = { blobs: null, winId: 0, moved: new Set(), mouse: '', state: 'none', lastLog: '' };

function wechatTick() {
  const win = findWechat();
  if (!win) { wx.blobs = null; wx.state = 'none'; return; }
  // 头一次见到这个主窗口：挪到左上角，跟 liulanqi（从 x=90 开始）错开
  if (!wx.moved.has(win.id)) {
    wx.moved.add(win.id);
    if (win.x !== 0 || win.y !== 0) {
      try { sh('xdotool', ['windowmove', String(win.id), '0', '0']); win.x = 0; win.y = 0; } catch {}
    }
  }
  const strip = { x: Math.max(0, win.x), y: Math.max(0, win.y), w: Math.min(STRIP_W, win.w), h: win.h };
  const cover = coveredBy(win, strip);
  if (cover) { wx.state = 'covered'; return; }   // 挡住了：上一眼的留着，露出来再接着比
  let buf;
  try { buf = grab(strip); } catch { wx.state = 'error'; return; }
  if (buf.length < strip.w * strip.h * 3) { wx.state = 'error'; return; }
  const now = redBlobs(buf, strip.w, strip.h);
  const m = mouse();
  const busy = !!wx.mouse && m !== wx.mouse;    // 两眼之间鼠标动过：他在用
  wx.mouse = m;
  wx.state = 'ok';
  const prev = wx.winId === win.id ? wx.blobs : null;
  wx.winId = win.id;
  wx.blobs = now;
  const fresh = prev ? newBlobs(prev, now) : now;
  if (!fresh.length) return;
  if (prev && busy) { console.log('微信角标变了，但鼠标在动（他在用），不记'); return; }
  const id = Math.max(Date.now(), lastId + 1);
  const shot = saveShot(win, id);
  write({
    app: '微信',
    summary: prev ? '左边冒出新的红色未读角标' : '左边有红色未读角标（刚开始盯时就有）',
    body: shot ? `微信窗口截图：${shot}` : '',
  });
}

// ---------- 网页（经 DevTools 调试口） ----------

// 找开着调试口的浏览器：Chromium 开调试口时会在它的用户目录里写一个 DevToolsActivePort，第一行是端口
function devtoolsPorts() {
  const ports = new Set();
  for (const p of String(process.env.UNREAD_DEVTOOLS_PORTS || '9222').split(',')) if (Number(p) > 0) ports.add(Number(p));
  // ~/.config/某个浏览器/、~/某个目录/、/tmp/puppeteer_dev_chrome_profile-xxx/ 这几层里找
  const dirs = [];
  for (const base of [path.join(HOME, '.config'), HOME, '/tmp']) {
    try {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (e.isDirectory() && !(base !== path.join(HOME, '.config') && e.name.startsWith('.'))) dirs.push(path.join(base, e.name));
      }
    } catch {}
  }
  for (const d of dirs) {
    try { const n = Number(fs.readFileSync(path.join(d, 'DevToolsActivePort'), 'utf8').split('\n')[0]); if (n > 0) ports.add(n); } catch {}
  }
  return [...ports];
}

function siteOf(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  return SITES.find((s) => host === s || host.endsWith('.' + s)) || null;
}

// 在页面里跑的那段：顶栏（上面 140 像素）或左栏（左边 300 像素）里，
// 又小又红的元素、或者 ::after/::before 画出来的小红点，连同旁边的字一起拿回来。
// 不认具体网站的 class 名：它们一改版就失灵，「小红块」这件事不会变。
const DETECT = `(() => {
  const RED = (c) => {
    const m = /rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:\\s*[,/]\\s*([\\d.]+))?/.exec(c || '');
    if (!m) return false;
    const r = +m[1], g = +m[2], b = +m[3], a = m[4] === undefined ? 1 : +m[4];
    return a > 0.5 && r >= 200 && g <= 130 && b <= 140 && r - g >= 100;
  };
  const H = innerHeight, W = innerWidth;
  const label = (el) => {
    for (let e = el, i = 0; e && i < 5; e = e.parentElement, i++) {
      const t = String(e.innerText || e.getAttribute('aria-label') || e.title || '').replace(/\\d+\\+?/g, '').replace(/\\s+/g, ' ').trim();
      if (t) return t.slice(0, 12);
    }
    return '';
  };
  // 抖音：「消息」入口（data-e2e=im-entry）、私信会话条目（conversation-item）里的角标打上标记，
  // 标签写死，不去读旁边的字——以前 label() 往上爬会把会话预览（对方发的话）读进日志
  // 兜底：万一红点不长在 im-entry 里面，旁边的字以「消息」开头也算（只拿来判断，不往外交）
  const where = (el) => el.closest('[data-e2e="im-entry"]') ? 'im' : el.closest('[data-e2e="conversation-item"]') ? 'conv'
    : (location.hostname.endsWith('douyin.com') && /^消息/.test(label(el))) ? 'im' : '';
  const IMLABEL = { im: '消息', conv: '私信会话' };
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom < 0 || r.right < 0 || r.top > H || r.left > W) continue;
    if (!(r.top < 140 || r.left < 300) || r.width > 300 || r.height > 120) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    if (r.width >= 4 && r.height >= 4 && r.width <= 44 && r.height <= 28 && RED(cs.backgroundColor)) {
      const w = where(el);
      const tx = String(el.innerText || '').trim().slice(0, 6);
      out.push({ label: w ? IMLABEL[w] : label(el.parentElement || el), text: w ? tx.replace(/[^0-9+]/g, '') : tx, im: w });
      continue;
    }
    for (const p of ['::after', '::before']) {
      const ps = getComputedStyle(el, p);
      if (!ps.content || ps.content === 'none' || !RED(ps.backgroundColor)) continue;
      const w = parseFloat(ps.width), h = parseFloat(ps.height);
      if (w >= 4 && w <= 30 && h >= 4 && h <= 24) {
        const w = where(el);
        out.push({ label: w ? IMLABEL[w] : label(el), text: ps.content.replace(/^["']|["']$/g, '').trim().slice(0, 6), im: w });
      }
    }
  }
  const t = /^\\((\\d+\\+?)\\)/.exec(document.title);
  if (t) out.push({ label: '标签页标题', text: t[1] });
  // 抖音私信对话框（data-e2e=im-dialog）开着时，对话里来新消息「消息」不冒红点（实测漏过）。
  // 只拿结构：每条气泡那一行的 React key（消息 uuid，不是内容）+ 是对方发的还是自己发的
  // （自己发的那一行里有一层 flex-direction: row-reverse，靠右）。data-index 0 是最新那条。
  let chat = null;
  const dlg = document.querySelector('[data-e2e="im-dialog"]');
  if (dlg) {
    const keyOf = (e) => {
      const fk = Object.keys(e).find((k) => k.startsWith('__reactFiber'));
      for (let f = fk && e[fk], i = 0; f && i < 4; f = f.return, i++) if (f.key != null) return String(f.key).slice(0, 64);
      return '';
    };
    const rows = [];
    for (const row of dlg.querySelectorAll('[data-index]')) {
      const c = row.querySelector('[data-e2e="msg-item-content"]');
      if (!c) continue;
      let mine = false;
      for (let e = c; e && e !== row; e = e.parentElement) if (getComputedStyle(e).flexDirection === 'row-reverse') { mine = true; break; }
      rows.push({ i: +row.getAttribute('data-index'), k: keyOf(row), peer: !mine });
    }
    rows.sort((a, b) => a.i - b.i);
    chat = rows.filter((r) => r.k).slice(0, 40).map(({ k, peer }) => ({ k, peer }));
  }
  return { title: document.title.slice(0, 60), badges: out.slice(0, 20), chat };
})()`;

async function getJson(url, ms = 3000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { signal: ctl.signal }); return r.ok ? await r.json() : null; } catch { return null; } finally { clearTimeout(t); }
}

function evalIn(wsUrl, expr, ms = 8000) {
  return new Promise((resolve) => {
    let ws;
    const done = (v) => { clearTimeout(timer); try { ws && ws.close(); } catch {} resolve(v); };
    const timer = setTimeout(() => done(null), ms);
    try { ws = new WebSocket(wsUrl); } catch { return done(null); }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id === 1) done(m.result && m.result.result ? m.result.result.value : null);
    };
    ws.onerror = () => done(null);
  });
}

// 一个角标的数字：「3」→ 3，「99+」→ 99，红点没数字 → 0
function badgeNum(t) { const m = /\d+/.exec(String(t || '')); return m ? Number(m[0]) : 0; }

// 同一个网站的几个标签页并在一起，同一处（按旁边的字认）留数字最大的那个
function mergeBadges(list) {
  const by = new Map();
  for (const b of list) {
    const k = String(b.label || '');
    const old = by.get(k);
    if (!old || badgeNum(b.text) > badgeNum(old.text)) by.set(k, { label: k, text: String(b.text || '') });
  }
  return [...by.values()];
}

// 该记的：上一眼没有的那一处，或者数字变大了的。变小、消失 = 他看过了，不记。
function webFresh(prev, now) {
  const old = new Map(prev.map((b) => [b.label, b]));
  return now.filter((b) => !old.has(b.label) || badgeNum(b.text) > badgeNum(old.get(b.label).text));
}

function badgeText(b) {
  return `${b.label || '某处'}${b.text ? ` ${b.text}` : ' 红点'}`;
}

const web = {};   // site → { badges, seen }
const chats = {}; // 标签页 id → { site, rows }：私信对话框上一眼的样子

// 抖音只认私信（「消息」入口 im、私信会话列表 conv），小游戏 / 精选 / 通知那些红点不算。
// 别的网站照旧全收。交出去的只有 label 和 text。
function keepBadges(site, badges) {
  const list = site === 'douyin.com' ? badges.filter((b) => b && (b.im === 'im' || b.im === 'conv')) : badges;
  return list.map((b) => ({ label: b.label, text: b.text }));
}

// 私信对话框里新来的对方消息有几条。rows 是最新在前的 [{ k, peer }]。
// 拿上一眼还在的最新那条当「锚」：锚前面（更新）的对方气泡就是新来的。
// 上一眼的一条都找不到了 = 换了个会话 / 整个重画了，只重新认起点，不叫（宁可漏一次，也不乱叫）。
function chatFresh(prev, now) {
  if (!prev || !prev.length || !now || !now.length) return 0;
  const had = new Set(prev.map((r) => r.k));
  const at = now.findIndex((r) => had.has(r.k));
  if (at <= 0) return 0;
  return now.slice(0, at).filter((r) => r.peer).length;
}

async function webTick() {
  const bySite = {};
  const chatNow = {};   // 标签页 id → 私信对话框里的气泡（只有 key 和是不是对方的）
  for (const port of devtoolsPorts()) {
    const list = await getJson(`http://127.0.0.1:${port}/json/list`);
    if (!Array.isArray(list)) continue;
    for (const t of list) {
      if (t.type !== 'page' || !t.webSocketDebuggerUrl) continue;
      const site = siteOf(t.url);
      if (!site) continue;
      const v = await evalIn(t.webSocketDebuggerUrl, DETECT);
      if (!v || !Array.isArray(v.badges)) continue;
      (bySite[site] = bySite[site] || []).push(...keepBadges(site, v.badges));
      if (Array.isArray(v.chat)) chatNow[t.id] = { site, rows: v.chat };
    }
  }
  for (const [tid, c] of Object.entries(chatNow)) {
    const n = chatFresh(chats[tid] ? chats[tid].rows : null, c.rows);
    chats[tid] = c;
    if (!n) continue;
    write({
      app: SITE_NAME[c.site] || c.site,
      summary: `私信对话框开着，对方发来 ${n} 条新消息`,
      body: '对话框一直开着时「消息」不冒红点，这条是数对话里新出现的对方气泡数出来的（没读内容）',
    });
  }
  for (const tid of Object.keys(chats)) if (!chatNow[tid]) delete chats[tid];   // 对话框关了：下次开了重新认起点
  for (const site of SITES) {
    if (!bySite[site]) { delete web[site]; continue; }   // 页面关了：下次开了重新认起点
    const now = mergeBadges(bySite[site]);
    const prev = web[site] ? web[site].badges : null;
    web[site] = { badges: now };
    const fresh = prev ? webFresh(prev, now) : now;
    if (!fresh.length) continue;
    write({
      app: SITE_NAME[site] || site,
      summary: `${prev ? '' : '（刚开始盯时就有）'}${fresh.map(badgeText).join('、')}`,
      body: `现在页面上的角标：${now.map(badgeText).join('、')}`,
    });
  }
}

// ---------- 主循环 ----------

function writeWatch() {
  const st = {
    at: Date.now(),
    wechat: wx.state,
    web: Object.keys(web).map((s) => SITE_NAME[s] || s),
  };
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(WATCH + '.tmp', JSON.stringify(st));
    fs.renameSync(WATCH + '.tmp', WATCH);
  } catch {}
  const key = `${st.wechat}|${st.web.join(',')}`;
  if (key !== wx.lastLog) {
    wx.lastLog = key;
    console.log(`盯着：微信 ${({ ok: '看得见', covered: '被别的窗口挡住了', none: '没开（或者缩没了）', error: '截图出错' })[st.wechat] || st.wechat}；网页 ${st.web.join('、') || '没有'}`);
  }
}

async function tick() {
  rotateRunLog();
  try { wechatTick(); } catch (e) { wx.state = 'error'; console.error('微信那边出错：', e.message); }
  try { await webTick(); } catch (e) { console.error('网页那边出错：', e.message); }
  writeWatch();
}

async function main() {
  console.log(`盯未读开始了：每 ${TICK_MS / 1000} 秒看一眼；网站 ${SITES.join('、')}`);
  lastId = lastIdInFile();
  for (;;) {
    await tick();
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (require.main === module) main();

module.exports = {
  isRed, redBlobs, blobKey, newBlobs, parseChildren, overlaps, siteOf,
  badgeNum, mergeBadges, webFresh, badgeText, evalIn, DETECT, WATCH, LOG,
  webTick, wechatTick, devtoolsPorts, web, wx, chatFresh, chats, keepBadges,
  rotateRunLog, RUN_LOG, RUN_LOG_MAX_BYTES,
};
