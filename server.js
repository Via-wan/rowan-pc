#!/usr/bin/env node
// ---------- 小电脑：给 AI Agent 用的那台常驻 Linux ----------
//
// 给一个 AI Agent 开一台专属的私有虚拟电脑：常驻在你自己一直开着的机器上，
// 一人（或一个 Agent）一个 Docker 容器，这个文件就是容器里唯一常驻的东西——
// 一个不带任何依赖的 MCP 服务，你的后端经你自己的隧道/反代连过来。
//
// 为什么是容器、不是直接用宿主机：宿主机上大概率还有别的东西（你自己的文件、别的服务）。
// 容器只看得见自己那块卷（/home/pc），玩坏了删掉重建就是「恢复出厂」。
// 隔离靠的是 docker-compose.yml 里的配置（不挂宿主机的真实盘、各自一张网、限 CPU 和内存），
// 不靠这份代码写对。
//
// 这份代码只管三件事：认钥匙、把命令交给 bash、把结果交回去。
// 「哪条命令弹给谁看、一轮几条」不在这儿管，由你自己的后端去做——
// 闸门要握在后端那一侧，不能握在被管的机器里。
//
// 环境变量：
//   PC_OWNER   随便起的身份标签（只拿来报身份，/health 和 status 里看得见）
//   PC_TOKEN   钥匙，至少 24 个字符；没有就不启动（不存在「先裸跑着」）
//   PORT       默认 8700
//   PC_HOME    默认 /home/pc（卷挂在这儿）

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const OWNER = String(process.env.PC_OWNER || '').trim();
const TOKEN = String(process.env.PC_TOKEN || '').trim();
const PORT = Number(process.env.PORT || 8700);
const HOME = path.resolve(String(process.env.PC_HOME || '/home/pc'));
const JOBS_DIR = path.join(HOME, '.jobs');
const LEDGER_DIR = path.join(HOME, '.ledger');
// notifyd.py（desktop start 拉起来的）把桌面通知记在这儿，/inbox 读它
const NOTIFY_DIR = path.join(HOME, '.notify');
const NOTIFY_LOG = path.join(NOTIFY_DIR, 'notify.jsonl');
const NOTIFY_ALIVE_MS = 90 * 1000;   // 它每 30 秒摸一下 alive，90 秒没摸就当没人守着
// unreadd.js（盯红色未读角标的）每 5 秒写一次 watch.json：盯着什么、微信看不看得见
const NOTIFY_WATCH = path.join(NOTIFY_DIR, 'watch.json');
const VERSION = '1.5.0';
// /file 交出去的文件最多这么大：Telegram 的 bot 一次最多收 50MB，再大取过去也发不出去
const FILE_OUT_MAX = 50 * 1024 * 1024;

const OUT_MAX = 30000;          // 交回去的输出最多这么多字：再多就是把上下文塞满
const READ_MAX = 60000;         // read_file 一次最多给这么多字
const WRITE_MAX = 2 * 1024 * 1024;
const RUN_DEFAULT_SEC = 120;
const RUN_MAX_SEC = 600;        // 前台一条最多等 10 分钟，再长就该用 background
const JOB_MAX_SEC = 6 * 3600;   // 后台任务最多跑 6 小时
const JOBS_RUNNING_MAX = 3;     // 同时最多 3 个后台任务：宿主机大概率还要跑别的东西

function die(msg) { console.error(`小电脑起不来：${msg}`); process.exit(1); }

// ---------- 时间（按东八区记账，想换时区改这一个函数） ----------
function bj(ms) { return new Date((ms == null ? Date.now() : ms) + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19); }

// ---------- 小电脑自己的一本账 ----------
// 你的后端那边通常也会单独记一本账（那本才是用来查、限流用的）。这本是给小电脑自己翻的：
// 在小电脑里 cat ~/.ledger/… 就能看到自己这台上跑过什么。
function ledger(kind, text) {
  try {
    fs.mkdirSync(LEDGER_DIR, { recursive: true });
    const day = bj().slice(0, 10);
    const flat = String(text).replace(/\r?\n/g, ' ⏎ ').slice(0, 2000);
    fs.appendFileSync(path.join(LEDGER_DIR, `${day}.txt`), `[${bj().slice(11)}] ${kind} ${flat}\n`);
  } catch {}
}

// ---------- 认钥匙 ----------
function authed(req) {
  const h = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 跑命令时的环境：钥匙不给他。命令里 env 一下就能看见的东西，迟早会被打进日志。
function childEnv() {
  const env = { ...process.env, HOME, PWD: HOME };
  delete env.PC_TOKEN;
  return env;
}

// 路径：相对路径从家目录算起。不限制在家目录里——这是他自己的电脑，
// 容器外面的东西本来就看不见，这一层不是闸。
function resolvePath(p) {
  const s = String(p || '').trim();
  if (!s) throw new Error('没给路径');
  if (s === '~') return HOME;
  if (s.startsWith('~/')) return path.join(HOME, s.slice(2));
  return path.resolve(HOME, s);
}

function clip(text, max) {
  const s = String(text || '');
  if (s.length <= max) return s;
  // 留头留尾：命令的报错多半在最后，开头常常是它在干什么
  const head = Math.floor(max * 0.3);
  const tail = max - head;
  return s.slice(0, head) + `\n…（中间省略 ${s.length - max} 字）…\n` + s.slice(-tail);
}

// ---------- 工具：run ----------
function runForeground(command, cwd, sec) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let out = '';
    let size = 0;
    const child = spawn('bash', ['-lc', command], { cwd, env: childEnv(), detached: true });
    const take = (d) => {
      size += d.length;
      // 留最后 4 倍上限的量就够了，别让一条 yes 把内存吃光
      out += d.toString('utf8');
      if (out.length > OUT_MAX * 4) out = out.slice(-OUT_MAX * 4);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }, sec * 1000);
    child.on('error', (e) => { out += `\n（起不来：${e.message}）`; });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const head = timedOut
        ? `⏱ 超过 ${sec} 秒，整组进程已经杀掉了（跑了 ${secs} 秒）。长任务用 background: true。`
        : `退出码 ${code ?? signal}，用时 ${secs} 秒`;
      resolve({ text: `${head}\n${clip(out, OUT_MAX) || '（没有输出）'}`, isError: timedOut || code !== 0 });
    });
  });
}

function jobMetaPath(id) { return path.join(JOBS_DIR, `${id}.json`); }
function jobLogPath(id) { return path.join(JOBS_DIR, `${id}.log`); }
function readMeta(id) { try { return JSON.parse(fs.readFileSync(jobMetaPath(id), 'utf8')); } catch { return null; } }
function writeMeta(meta) { fs.writeFileSync(jobMetaPath(meta.id), JSON.stringify(meta)); }

const running = new Map(); // id → child

function runBackground(command, cwd, sec) {
  if (running.size >= JOBS_RUNNING_MAX) {
    return { text: `后台已经有 ${running.size} 个任务在跑了（上限 ${JOBS_RUNNING_MAX}）。等一个跑完，或者用 job 看看哪个可以 kill。`, isError: true };
  }
  fs.mkdirSync(JOBS_DIR, { recursive: true });
  const id = bj().slice(5, 16).replace(/[- :]/g, '') + '-' + crypto.randomBytes(2).toString('hex');
  const fd = fs.openSync(jobLogPath(id), 'a');
  const child = spawn('bash', ['-lc', command], { cwd, env: childEnv(), detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const meta = { id, command, cwd, pid: child.pid, started: Date.now(), state: 'running', limitSec: sec };
  writeMeta(meta);
  running.set(id, child);
  const timer = setTimeout(() => {
    meta.killedForTime = true;
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }, sec * 1000);
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    running.delete(id);
    const m = readMeta(id) || meta;
    m.state = 'done';
    m.code = code;
    m.signal = signal || null;
    m.ended = Date.now();
    if (meta.killedForTime) m.killedForTime = true;
    try { writeMeta(m); } catch {}
    ledger('后台结束', `${id} 退出码 ${code ?? signal}`);
  });
  child.on('error', () => {});
  child.unref();
  return { text: `已经放到后台了，任务号 ${id}。\n用 job（id: "${id}"）看进度和输出；最多跑 ${Math.round(sec / 60)} 分钟。\n输出写在 ${jobLogPath(id)}。` };
}

async function toolRun(args) {
  const command = String(args.command || '').trim();
  if (!command) return { text: '没给命令。', isError: true };
  let cwd = HOME;
  if (args.cwd) {
    try { cwd = resolvePath(args.cwd); } catch (e) { return { text: e.message, isError: true }; }
    if (!fs.existsSync(cwd)) return { text: `目录 ${cwd} 不存在。`, isError: true };
  }
  const bg = args.background === true;
  const cap = bg ? JOB_MAX_SEC : RUN_MAX_SEC;
  const sec = Math.max(1, Math.min(cap, Number(args.timeout_sec) || (bg ? JOB_MAX_SEC : RUN_DEFAULT_SEC)));
  ledger(bg ? '后台' : '跑', command);
  return bg ? runBackground(command, cwd, sec) : runForeground(command, cwd, sec);
}

// ---------- 工具：job ----------
function tailFile(p, maxChars) {
  try {
    const st = fs.statSync(p);
    const len = Math.min(st.size, maxChars * 4);
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const s = buf.toString('utf8');
    return s.length > maxChars ? '…' + s.slice(-maxChars) : s;
  } catch { return ''; }
}

function describeJob(m) {
  const age = (t) => `${Math.round((Date.now() - t) / 60000)} 分钟前`;
  if (m.state === 'running') {
    const alive = running.has(m.id);
    return alive
      ? `${m.id} 🟢 还在跑（${age(m.started)}开始）：${m.command.slice(0, 120)}`
      : `${m.id} ❔ 记录说在跑，但这台服务重启过，已经不归它管了（多半是被重启打断了）：${m.command.slice(0, 120)}`;
  }
  const how = m.killedForTime ? `超时被杀` : `退出码 ${m.code ?? m.signal}`;
  return `${m.id} ${m.code === 0 ? '✅' : '❌'} ${how}，${age(m.ended || m.started)}结束：${m.command.slice(0, 120)}`;
}

function toolJob(args) {
  const id = String(args.id || '').trim();
  if (!id) {
    let ids = [];
    try { ids = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch {}
    const metas = ids.map(readMeta).filter(Boolean).sort((a, b) => b.started - a.started).slice(0, 15);
    if (!metas.length) return { text: '还没有后台任务。' };
    return { text: metas.map(describeJob).join('\n') };
  }
  if (!/^[0-9a-z-]{4,40}$/i.test(id)) return { text: `「${id}」不像任务号。`, isError: true };
  const m = readMeta(id);
  if (!m) return { text: `没有 ${id} 这个任务。不带 id 调 job 可以列出最近的。`, isError: true };
  if (args.kill === true) {
    const child = running.get(id);
    if (!child) return { text: `${id} 已经不在跑了。\n${describeJob(m)}` };
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    ledger('kill', id);
    return { text: `${id} 已经杀掉。` };
  }
  const n = Math.max(500, Math.min(OUT_MAX, Number(args.tail_chars) || 6000));
  return { text: `${describeJob(m)}\n—— 输出最后一段 ——\n${tailFile(jobLogPath(id), n) || '（还没有输出）'}` };
}

// ---------- 工具：read_file / write_file ----------
async function toolRead(args) {
  let p;
  try { p = resolvePath(args.path); } catch (e) { return { text: e.message, isError: true }; }
  let st;
  try { st = fs.statSync(p); } catch { return { text: `${p} 不存在。`, isError: true }; }
  if (st.isDirectory()) {
    const names = fs.readdirSync(p, { withFileTypes: true }).slice(0, 300)
      .map((d) => d.name + (d.isDirectory() ? '/' : ''));
    return { text: `${p} 是个目录（${names.length} 项）：\n${names.join('\n') || '（空的）'}` };
  }
  // 先 stat 再按需读：不管文件多大，只读要看的那一段，不整份塞进内存
  let fd;
  try { fd = fs.openSync(p, 'r'); } catch (e) { return { text: `打不开：${e.message}`, isError: true }; }
  try {
    const headLen = Math.min(16, st.size);
    const head = Buffer.alloc(headLen);
    if (headLen) fs.readSync(fd, head, 0, headLen, 0);
    const mime = imageType(head);
    if (mime) {
      if (st.size > IMG_READ_MAX) return { text: `${p} 是图片，但有 ${Math.round(st.size / 1048576)}MB，太大了。先用 run 跑 convert 缩一下再读。`, isError: true };
      return readImage(p, fs.readFileSync(p), mime);
    }
    // 判断是不是二进制只看开头一段，不管文件多大都不整份读
    const sniffLen = Math.min(st.size, 8000);
    const sniff = Buffer.alloc(sniffLen);
    if (sniffLen) fs.readSync(fd, sniff, 0, sniffLen, 0);
    if (sniff.includes(0)) {
      return { text: `${p} 是二进制文件（${st.size} 字节），读不成文字。要看内容用 run 跑 file / xxd / python。` };
    }
    if (st.size === 0) return { text: '（空文件）' };
    const from = Math.max(0, Number(args.offset_chars) || 0);
    if (from >= st.size) return { text: `${p} 只有 ${st.size} 字节，offset_chars 超出文件长度了。` };
    // UTF-8 一个字符最多 4 字节，多读一点再按字符数截断；读的量跟 offset 无关，
    // 始终只是 READ_MAX 这一档，不会因为文件大就吃更多内存
    const wantBytes = Math.min(st.size - from, READ_MAX * 4);
    const buf = Buffer.alloc(wantBytes);
    const n = fs.readSync(fd, buf, 0, wantBytes, from);
    const s = buf.subarray(0, n).toString('utf8');
    const piece = s.slice(0, READ_MAX);
    const consumedBytes = Buffer.byteLength(piece, 'utf8');
    const hasMore = from + consumedBytes < st.size;
    const more = hasMore
      ? `\n…（文件有 ${st.size} 字节，这次只读了一段，offset_chars 设成 ${from + consumedBytes} 接着读）`
      : '';
    return { text: piece + more };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function toolWrite(args) {
  let p;
  try { p = resolvePath(args.path); } catch (e) { return { text: e.message, isError: true }; }
  const content = String(args.content ?? '');
  if (Buffer.byteLength(content) > WRITE_MAX) return { text: `内容超过 ${WRITE_MAX / 1048576}MB 了，大文件用 run 去下载或者生成。`, isError: true };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (args.append === true) fs.appendFileSync(p, content); else fs.writeFileSync(p, content);
  } catch (e) { return { text: `写不进去：${e.message}`, isError: true }; }
  ledger(args.append ? '追加' : '写', `${p}（${content.length} 字）`);
  return { text: `${args.append ? '追加到' : '写好了'} ${p}（${content.length} 字）` };
}

// ---------- 工具：status ----------
function toolStatus() {
  const gb = (n) => (n / 1073741824).toFixed(1) + 'G';
  let disk = '（读不到）';
  try {
    const s = fs.statfsSync(HOME);
    disk = `剩 ${gb(s.bavail * s.bsize)} / 共 ${gb(s.blocks * s.bsize)}`;
  } catch {}
  let memLimit = '';
  try {
    const raw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (/^\d+$/.test(raw)) memLimit = `，这台的上限 ${gb(Number(raw))}`;
  } catch {}
  return {
    text: [
      `这是「${OWNER}」的小电脑（服务版本 ${VERSION}）`,
      `家目录：${HOME}（卷上，容器重建也不丢）`,
      `硬盘：${disk}`,
      `内存：空闲 ${gb(os.freemem())}${memLimit}`,
      `服务已经开了 ${Math.round(process.uptime() / 60)} 分钟`,
      `后台任务在跑：${running.size} 个（上限 ${JOBS_RUNNING_MAX}）`,
    ].join('\n'),
  };
}

// ---------- 图片：screenshot 和 read_file 共用 ----------
// 小电脑里开了微信一类的桌面程序，要看屏幕。以前截图只能存成文件，文件在小电脑上，调用方看不见；
// 现在按 MCP 的 image 类型交回去，那边的模型直接就是一张图。
// 屏幕是 desktop start 起的 Xvfb（DISPLAY 在 Dockerfile 里钉成 :99）。
const IMG_TIMEOUT_MS = 15000;
const IMG_MAX = 1024 * 1024;           // 交回去的图超过这么大就先缩：太大的图那边会拒
const IMG_READ_MAX = 50 * 1024 * 1024; // read_file 读图最多读这么大的文件

function execBuf(cmd, args, input) {
  return new Promise((resolve) => {
    const out = [];
    let err = '';
    const child = spawn(cmd, args, { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, IMG_TIMEOUT_MS);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { err += e.message; });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, buf: Buffer.concat(out), err: err.trim() }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input || undefined);
  });
}

// 认图看文件头，不看扩展名：改���名的图也认得出，叫 .png 的文本也不会被当成图
function imageType(buf) {
  if (buf.length >= 8 && buf.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) return 'image/gif';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function imageSize(buf) {
  const r = await execBuf('identify', ['-format', '%w %h\\n', '-'], buf);
  const m = /^(\d+) (\d+)/.exec(r.buf.toString());
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

// 裁、缩、压到 IMG_MAX 以内。返回 { buf, mime, scale }，scale 是最后实际缩到的比例（坐标换算要用）。
// 不用动就原样返回，不白白重新编码一遍。
async function fitImage(buf, mime, { crop = null, scale = 1, jpeg = false } = {}) {
  let s = scale;
  let toJpeg = jpeg;
  for (let i = 0; i < 6; i++) {
    if (!crop && s === 1 && !toJpeg && buf.length <= IMG_MAX) return { buf, mime, scale: 1 };
    const args = ['-[0]'];   // [0]：gif 只要第一帧
    if (crop) args.push('-crop', `${crop.w}x${crop.h}+${crop.x}+${crop.y}`, '+repage');
    if (s < 1) args.push('-resize', `${(s * 100).toFixed(2)}%`);
    args.push(...(toJpeg ? ['-quality', '80', 'jpeg:-'] : ['png:-']));
    const r = await execBuf('convert', args, buf);
    if (r.code !== 0 || !r.buf.length) throw new Error(`裁剪/缩放失败：${r.err.slice(0, 300)}`);
    if (r.buf.length <= IMG_MAX) return { buf: r.buf, mime: toJpeg ? 'image/jpeg' : 'image/png', scale: s };
    // 还是太大：先换 jpeg（截图换 jpeg 通常就小一大截），还不够再按面积比例往下缩
    if (!toJpeg) { toJpeg = true; continue; }
    s = Math.max(0.05, s * Math.sqrt(IMG_MAX / r.buf.length) * 0.9);
  }
  throw new Error(`图太大，缩了几轮还是超过 ${IMG_MAX / 1048576}MB`);
}

function parseRegion(v) {
  if (v == null || v === '') return null;
  let a = v;
  if (typeof v === 'string') a = v.split(/[\s,，x×+]+/).filter(Boolean);
  else if (!Array.isArray(v) && typeof v === 'object') a = [v.x, v.y, v.width ?? v.w, v.height ?? v.h];
  const n = (Array.isArray(a) ? a : []).map(Number);
  if (n.length !== 4 || !n.every((k) => Number.isInteger(k) && k >= 0) || !n[2] || !n[3]) {
    throw new Error('region 要四个非负整数：x,y,宽,高（比如 "100,200,400,300"）');
  }
  return { x: n[0], y: n[1], w: n[2], h: n[3] };
}

// ---------- 工具：screenshot ----------
async function toolScreenshot(args) {
  let crop;
  try { crop = parseRegion(args.region); } catch (e) { return { text: e.message, isError: true }; }
  const display = String(process.env.DISPLAY || ':99');
  const shot = await execBuf('import', ['-display', display, '-window', 'root', 'png:-']);
  if (shot.code !== 0 || imageType(shot.buf) !== 'image/png') {
    return {
      text: `屏幕没开，先 desktop start（${display} 上截不到图${shot.err ? `：${shot.err.slice(0, 200)}` : ''}）`,
      isError: true,
    };
  }
  const screen = { w: shot.buf.readUInt32BE(16), h: shot.buf.readUInt32BE(20) };
  if (crop) {
    if (crop.x >= screen.w || crop.y >= screen.h) {
      return { text: `region 起点 (${crop.x},${crop.y}) 在屏幕外面了，屏幕是 ${screen.w}x${screen.h}。`, isError: true };
    }
    crop.w = Math.min(crop.w, screen.w - crop.x);
    crop.h = Math.min(crop.h, screen.h - crop.y);
  }
  const scale = Math.max(0.1, Math.min(1, Number(args.scale) || 1));
  let img;
  try { img = await fitImage(shot.buf, 'image/png', { crop, scale, jpeg: args.format === 'jpeg' }); }
  catch (e) { return { text: `截到了，但${e.message}`, isError: true }; }

  const x0 = crop ? crop.x : 0;
  const y0 = crop ? crop.y : 0;
  const pct = `${Math.round(img.scale * 1000) / 10}%`;
  const what = crop ? `截的是 (${x0},${y0}) 起 ${crop.w}x${crop.h} 这一块` : '截的是整块屏幕';
  let coord;
  if (img.scale === 1 && !crop) coord = '图上的像素坐���就是 xdotool mousemove 的坐标。';
  else if (img.scale === 1) coord = `图上的 (px,py) 对应屏幕 (${x0}+px, ${y0}+py)，xdotool 用屏幕坐标。`;
  else coord = `图缩到了 ${pct}（${img.scale < scale ? '超过 1MB 自动缩的' : '按你给的 scale'}）：`
    + `图上的 (px,py) 对应屏幕 (${x0}+px/${+img.scale.toFixed(4)}, ${y0}+py/${+img.scale.toFixed(4)})，xdotool 用屏幕坐标。`;
  if (img.mime === 'image/jpeg' && args.format !== 'jpeg') coord += 'PNG 超过 1MB，自动换成了 jpeg，小字可能有点糊，看不清就用 region 截一小块。';
  ledger('截图', `${display}${crop ? ` 区域 ${x0},${y0},${crop.w},${crop.h}` : ''}${img.scale < 1 ? ` 缩到 ${pct}` : ''}`);
  return {
    text: `${display} 屏幕 ${screen.w}x${screen.h}，${what}，${Math.round(img.buf.length / 1024)}KB。${coord}`,
    image: { data: img.buf.toString('base64'), mimeType: img.mime },
  };
}

// read_file 碰到图片：按 image 类型交回去，不再说「读不成文字」
async function readImage(p, buf, mime) {
  let img;
  try { img = await fitImage(buf, mime); }
  catch (e) { return { text: `${p} 是图片（${mime}，${Math.round(buf.length / 1024)}KB），但${e.message}`, isError: true }; }
  const size = await imageSize(img.buf);
  const dims = size ? `${size.w}x${size.h}` : '';
  const note = img.buf === buf
    ? `${p}（${mime}${dims ? `，${dims}` : ''}，${Math.round(buf.length / 1024)}KB）`
    : `${p}（原图 ${mime} ${Math.round(buf.length / 1024)}KB 超过 1MB${mime === 'image/gif' ? '或是动图' : ''}，`
      + `缩到 ${Math.round(img.scale * 100)}% 的 ${img.mime}${dims ? ` ${dims}` : ''} 再给你${mime === 'image/gif' ? '，动图只给第一帧' : ''}）`;
  return { text: note, image: { data: img.buf.toString('base64'), mimeType: img.mime } };
}

// ---------- 通知：/inbox ----------
// 你的后端每隔一段时间带钥匙来问一次「after 之后有没有新通知」，有就去叫醒你。
// 不做成 MCP 工具：这是后端自己来拿的，不经过 Agent 的手，也不算它的条数。
// last 是文件里最大的 id——后端刚启动时拿它当起点，不把旧通知当新的再敲一遍。
const INBOX_PAGE_DEFAULT = 50;
const INBOX_PAGE_MAX = 500;

// after：游标，上次见过的最大 id；limit：这页最多给几条（默认 50，上限 500）。
// 以前是掂最后 50 条，积压超过 50 条就把前面部分漏掉了。
// 现在按 id 从小到大只给下一页，返回的 cursor/has_more 让客户端能一页页接下去，直到补完为止。
function readInbox(after, limit) {
  let lines = [];
  try { lines = fs.readFileSync(NOTIFY_LOG, 'utf8').split('\n'); } catch {}
  const all = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const r = JSON.parse(l);
      if (Number.isFinite(r.id)) all.push(r);
    } catch {}
  }
  all.sort((a, b) => a.id - b.id);
  const last = all.reduce((m, r) => Math.max(m, r.id), 0);
  const pending = all.filter((r) => r.id > after);
  const pageSize = Math.max(1, Math.min(INBOX_PAGE_MAX, Number(limit) || INBOX_PAGE_DEFAULT));
  const items = pending.slice(0, pageSize);
  const cursor = items.length ? items[items.length - 1].id : after;
  const hasMore = pending.length > items.length;
  let listening = false;
  try { listening = Date.now() - fs.statSync(path.join(NOTIFY_DIR, 'alive')).mtimeMs < NOTIFY_ALIVE_MS; } catch {}
  // 真正管用的是 unreadd（微信、抖音、小红书都不弹通知）：它活着才算有人守着
  let watch = null;
  try {
    const w = JSON.parse(fs.readFileSync(NOTIFY_WATCH, 'utf8'));
    if (w && Date.now() - Number(w.at) < NOTIFY_ALIVE_MS) watch = { wechat: String(w.wechat || ''), web: Array.isArray(w.web) ? w.web.map(String) : [] };
  } catch {}
  if (watch) listening = true;
  return { ok: true, owner: OWNER || null, last, cursor, has_more: hasMore, listening, watch, items };
}

// ---------- 通知：/inbox/stream（实时推送）----------
// 轮询「每隔一段时间问一次」总归有延迟，想要「有消息就立刻敲一下」可以挂一条长连接。
// 这儿挂一条 SSE：notify.jsonl 一变（unreadd/notifyd 刚记了一条）就推一声 new，
// 后端听到了立刻来 /inbox 拿——推的只是「有新的了」，东西还是走 /inbox 拿，起点、过滤都不用重做。
// 每 25 秒发一句心跳：大多数隧道/网关空闲一段时间会悄悄掐线，心跳让两边都能认出「这条线还活着」
//（吃过亏：SSE 不发心跳被网关悄悄掐断，两边都以为还连着）。
const STREAM_BEAT_MS = 25 * 1000;
const streams = new Set();
let notifyWatched = false;

function sse(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch {}
}

function watchNotify() {
  if (notifyWatched) return;
  notifyWatched = true;
  // watchFile 是定时看一眼文件的修改时间：文件还没有、被整个重写（notifyd 截短）都不怕
  fs.watchFile(NOTIFY_LOG, { interval: 500, persistent: false }, (cur, prev) => {
    if (!cur.size || (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size)) return;
    const last = readInbox(Number.MAX_SAFE_INTEGER).last;
    for (const res of streams) sse(res, 'new', { last });
  });
}

function openStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  // 一连上先报门牌和现在最大的 id：那边拿 hello 当「补问一次」，断线那会儿漏掉的也拿得回来
  sse(res, 'hello', { owner: OWNER || null, last: readInbox(Number.MAX_SAFE_INTEGER).last });
  streams.add(res);
  watchNotify();
  const beat = setInterval(() => { try { res.write(': beat\n\n'); } catch {} }, STREAM_BEAT_MS);
  if (beat.unref) beat.unref();
  req.on('close', () => { clearInterval(beat); streams.delete(res); });
}

// ---------- 取文件：把小电脑上的东西发出去用 ----------
//
// 小电脑上截了图、下了视频、做了文件，以前只有 Agent 自己看得见（read_file 交给模型），
// 发不到你常用的聊天工具/手机上。这里只开一个「把文件原样交出去」的口子；**怎么发不在这儿管**——
// 发给谁、用什么身份发、落哪本日志，都交给你自己的后端去做（比如一个小脚本：
// 带钥匙来 /file 取，再推到你自己的 IM/机器人）。
// 跟 run 那些一样要钥匙；回包头里带门牌（X-PC-Owner），那边对不上就不发——隧道/反代接反了的话，
// 发出去的会是别的容器上的东西。
function sendFile(res, url) {
  let p;
  try { p = resolvePath(url.searchParams.get('path')); } catch (e) { return send(res, 400, { error: e.message }); }
  let st;
  try { st = fs.statSync(p); } catch { return send(res, 404, { error: `${p} 不存在` }); }
  if (st.isDirectory()) return send(res, 400, { error: `${p} 是个目录，要发得给一个文件（一堆东西先 zip 成一个）` });
  if (!st.isFile()) return send(res, 400, { error: `${p} 不是普通文件` });
  if (st.size === 0) return send(res, 400, { error: `${p} 是空的（0 字节）` });
  if (st.size > FILE_OUT_MAX) {
    return send(res, 413, { error: `${p} 有 ${(st.size / 1048576).toFixed(1)}MB，超过 Telegram 的 50MB。视频用 ffmpeg 压一下，别的拆开或者压缩再发` });
  }
  ledger('交出去', `${p}（${Math.round(st.size / 1024)}KB，转发出去用）`);
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': st.size,
    'X-PC-Owner': OWNER,
    'X-File-Name': encodeURIComponent(path.basename(p)),
  });
  fs.createReadStream(p).on('error', () => res.destroy()).pipe(res);
}

// 截一张整屏直接交出去（png）。跟 screenshot 工具同一条命令，只是不缩、不交给模型
async function sendScreen(res) {
  const display = String(process.env.DISPLAY || ':99');
  const shot = await execBuf('import', ['-display', display, '-window', 'root', 'png:-']);
  if (shot.code !== 0 || imageType(shot.buf) !== 'image/png') {
    return send(res, 409, { error: `屏幕没开，先 desktop start（${display} 上截不到图）` });
  }
  ledger('交出去', `屏幕截图（${Math.round(shot.buf.length / 1024)}KB，转发出去用）`);
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': shot.buf.length,
    'X-PC-Owner': OWNER,
    'X-File-Name': encodeURIComponent(`screen-${bj().replace(/[-: ]/g, '').slice(0, 14)}.png`),
  });
  res.end(shot.buf);
}

// ---------- MCP ----------
const TOOLS = [
  {
    name: 'run',
    description: '在你的小电脑上用 bash 跑一条命令（工作目录默认是家目录 /home/pc）。'
      + '前台最多等 10 分钟；更长的活（下载、训练、渲染）设 background: true 放到后台，立刻返回任务号，再用 job 查。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要跑的命令，整段交给 bash -lc' },
        cwd: { type: 'string', description: '在哪个目录跑，相对路径从家目录算' },
        timeout_sec: { type: 'number', description: '最多等几秒。前台默认 120、最多 600；后台默认也是上限 21600（6 小时）' },
        background: { type: 'boolean', description: 'true = 放后台跑，不等结果' },
      },
      required: ['command'],
    },
  },
  {
    name: 'job',
    description: '看后台任务。不带 id 列出最近的；带 id 看它的状态和输出的最后一段；kill: true 停掉它。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        tail_chars: { type: 'number', description: '输出看最后多少字，默认 6000' },
        kill: { type: 'boolean' },
      },
    },
  },
  {
    name: 'read_file',
    description: '读小电脑上的一个文本文件（给目录就列出里面有什么）。一次最多 6 万字，长的用 offset_chars 接着读。'
      + '读到图片（png / jpg / gif / webp）直接作为图片返回，超过 1MB 会自动缩。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, offset_chars: { type: 'number' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: '在小电脑上写一个文本文件（目录不存在会自动建）。append: true 是追加。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' }, append: { type: 'boolean' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'screenshot',
    description: '截一张小电脑虚拟屏幕（:99）的图，直接作为图片返回。屏幕要先用 desktop start 起好。'
      + '不裁不缩时图上的像素坐标就是 xdotool 的坐标；裁了、缩了，返回的文字里会说怎么换算回屏幕坐标。'
      + '超过 1MB 会自动缩。只看不动，不算条数。',
    inputSchema: {
      type: 'object',
      properties: {
        region: { type: 'string', description: '只截一块：x,y,宽,高（屏幕坐标），比如 "100,200,400,300"' },
        scale: { type: 'number', description: '缩放比例 0.1～1，默认 1（原尺寸）' },
        format: { type: 'string', enum: ['png', 'jpeg'], description: '默认 png；jpeg 更小，看文字会糊一点' },
      },
    },
  },
  {
    name: 'status',
    description: '看看小电脑现在怎么样：硬盘、内存、后台任务。',
    inputSchema: { type: 'object', properties: {} },
  },
];

const HANDLERS = { run: toolRun, job: toolJob, read_file: toolRead, write_file: toolWrite, screenshot: toolScreenshot, status: toolStatus };

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (method === 'initialize') {
    return reply({
      protocolVersion: params?.protocolVersion || '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: `${OWNER || 'pc'}-pc`, version: VERSION },
    });
  }
  if (typeof method === 'string' && method.startsWith('notifications/')) return null;
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: TOOLS });
  if (method === 'tools/call') {
    const fn = HANDLERS[params?.name];
    if (!fn) return fail(-32602, `没有 ${params?.name} 这个工具`);
    try {
      const r = await fn(params.arguments || {});
      const content = [{ type: 'text', text: r.text }];
      if (r.image) content.unshift({ type: 'image', data: r.image.data, mimeType: r.image.mimeType });
      return reply({ content, isError: !!r.isError });
    } catch (e) {
      return reply({ content: [{ type: 'text', text: `出错了：${e.message}` }], isError: true });
    }
  }
  return fail(-32601, `不认识 ${method}`);
}

function send(res, code, obj, headers = {}) {
  const body = obj == null ? '' : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function createServer() {
  function route(req, res, url) {
    // 健康探测不要钥匙：你的后端可以隔一会儿敲一下，只回「活着、是谁的」，别的一概不说
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, owner: OWNER || null, version: VERSION });
    }
    if (url.pathname === '/inbox/stream') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' }, { Allow: 'GET' });
      return openStream(req, res);
    }
    if (url.pathname === '/inbox') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' }, { Allow: 'GET' });
      return send(res, 200, readInbox(Number(url.searchParams.get('after')) || 0, Number(url.searchParams.get('limit'))));
    }
    if (url.pathname === '/file' || url.pathname === '/screen') {
      if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
      if (req.method !== 'GET') return send(res, 405, { error: 'GET only' }, { Allow: 'GET' });
      if (url.pathname === '/screen') return sendScreen(res).catch((e) => { try { send(res, 500, { error: e.message }); } catch {} });
      return sendFile(res, url);
    }
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });
    if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { Allow: 'POST' });
    let raw = '';
    let tooBig = false;
    req.on('data', (d) => {
      try {
        raw += d;
        if (raw.length > WRITE_MAX * 2) { tooBig = true; req.destroy(); }
      } catch { tooBig = true; try { req.destroy(); } catch {} }
    });
    req.on('end', async () => {
      try {
        if (tooBig) return;
        let msg;
        try { msg = JSON.parse(raw); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析不了' } }); }
        const safeRpc = (m) => handleRpc(m).catch((e) => ({ jsonrpc: '2.0', id: (m && m.id) ?? null, error: { code: -32603, message: e.message } }));
        if (Array.isArray(msg)) {
          const out = (await Promise.all(msg.map(safeRpc))).filter(Boolean);
          return out.length ? send(res, 200, out) : send(res, 202, null);
        }
        const out = await safeRpc(msg);
        return out ? send(res, 200, out) : send(res, 202, null);
      } catch (e) {
        try { send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32603, message: `处理坏了：${e.message}` } }); } catch {}
      }
    });
  }

  const server = http.createServer((req, res) => {
    // 畸形请求、客户端半路断线都会让 req/res 这两个流报 error；没人接的话会冒成未接的异常，
    // 直接把进程带崩——这儿接住，最多丢这一条请求，服务继续活着。
    req.on('error', () => { try { res.destroy(); } catch {} });
    res.on('error', () => {});
    let url;
    try {
      url = new URL(req.url, 'http://x');
    } catch (e) {
      return send(res, 400, { error: `请求行解析不了：${e.message}` });
    }
    try {
      route(req, res, url);
    } catch (e) {
      try { send(res, 400, { error: `请求处理出错：${e.message}` }); } catch {}
    }
  });
  // 协议级别的坏请求（断头的 chunked、离谱的 header 等）Node 自己的 HTTP 解析器就拒了，
  // 会走这儿而不是走到上面的 request 回调；不接的话默认行为也是回 400 再断开，
  // 接上只是让回包更干净，顺手避免这条路子变成没人接的异常。
  server.on('clientError', (err, socket) => {
    try { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch {}
    try { socket.destroy(); } catch {}
  });
  return server;
}

if (require.main === module) {
  // 兜底：不管哪儿漏接了异常（某个工具跑出同步异常、某个 Promise 没人 catch），
  // 都只打一行日志，绝不让进程退出——这是常驻服务，退出就是整台小电脑挂了。
  process.on('uncaughtException', (e) => { console.error('没接住的异常（进程继续活着）：', (e && e.stack) || e); });
  process.on('unhandledRejection', (e) => { console.error('没接住的 promise 异常（进程继续活着）：', e); });
  if (TOKEN.length < 24) die('PC_TOKEN 没设或者太短（至少 24 个字符）。不存在「先不设钥匙跑着」这一说。');
  if (!OWNER) die('PC_OWNER 没设（随便起个身份标签，比如 owner1）。');
  try { fs.mkdirSync(HOME, { recursive: true }); } catch {}
  // 上一次活着时没跑完的后台任务：标成「被重启打断」，不留一个永远「在跑」的假记录
  try {
    for (const f of fs.readdirSync(JOBS_DIR)) {
      if (!f.endsWith('.json')) continue;
      const m = readMeta(f.slice(0, -5));
      if (m && m.state === 'running') { m.state = 'done'; m.code = null; m.signal = '服务重启打断'; m.ended = Date.now(); writeMeta(m); }
    }
  } catch {}
  createServer().listen(PORT, () => console.log(`${OWNER} 的小电脑开着：端口 ${PORT}，家目录 ${HOME}`));
}

module.exports = { createServer, handleRpc, TOOLS, resolvePath, clip, readInbox, NOTIFY_LOG, streams };
