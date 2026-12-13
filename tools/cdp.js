'use strict';
/*
 * 用 DevTools 协议驱动无头 Edge/Chrome：打开页面，按步骤执行 JS、按键、点击、截图。
 *
 *   node tools/cdp.js <url> '<steps-json>' [--w=1280] [--h=800] [--out=目录] [--flag=a,b]
 *
 * steps 的每一项可以是：
 *   {"eval":"表达式"}    执行 JS（可以返回 Promise），打印结果
 *   {"key":"ArrowLeft"}  发送真实的键盘按下和抬起
 *   {"click":"#btn-ai"}  对元素调用 click()
 *   {"sleep":500}        等待若干毫秒
 *   {"reload":true}      刷新页面
 *   {"shot":"a.png"}     截图存到 --out 目录
 *
 * 也可以在脚本里 require 它：run(url, steps, { width, height, out, flags }) 返回 { results, errors }。
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CANDIDATES = [
  process.env.BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].filter(Boolean);

function findBrowser() {
  return CANDIDATES.find((p) => fs.existsSync(p)) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(url, steps, opts = {}) {
  const browser = opts.browser || findBrowser();
  if (!browser) throw new Error('找不到 Edge 或 Chrome，可以用环境变量 BROWSER 指定浏览器可执行文件');
  const width = opts.width || 1280, height = opts.height || 800;
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), '2048-cdp-'));
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    // 全新的用户目录并不"干净"：Edge 会往里自动装扩展、弹欢迎页和同步确认页，
    // 这些页面一旦跑到前台，被测页面就成了后台标签页，定时器会被节流。
    '--disable-extensions', '--disable-sync', '--disable-popup-blocking', '--disable-component-update',
    ...(opts.flags || []).map((f) => '--' + f),
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, 'about:blank',
  ], { stdio: 'ignore' });
  const exited = new Promise((res) => proc.once('exit', res));

  let ws = null;
  try {
    let up = false;
    for (let i = 0; i < 600 && !up; i++) {
      try { up = (await fetch(`${base}/json/version`)).ok; } catch { await sleep(100); }
    }
    if (!up) throw new Error('无头浏览器没有启动');

    // 新开一个自己的标签页，不去拿标签页列表里碰巧排第一的那个
    const target = await fetch(`${base}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let id = 0, onLoad = null;
    const pending = new Map();
    const errors = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.method === 'Page.loadEventFired' && onLoad) {
        onLoad();
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        const msg = d.exception?.description || d.text;
        errors.push(msg);
        if (opts.onPageError) opts.onPageError(msg);
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        const msg = m.params.args.map((a) => a.value ?? a.description).join(' ');
        errors.push(msg);
        if (opts.onPageError) opts.onPageError(msg);
      }
    };
    const send = (method, params = {}) => new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) {
        throw new Error('页面脚本出错：' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      }
      return r.result.result.value;
    };
    const navigate = async (target) => {
      const loaded = new Promise((res) => { onLoad = res; });
      await send('Page.navigate', { url: target });
      await loaded;
      await send('Page.bringToFront'); // 保证被测页面在前台，不会被按后台页面节流
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await navigate(url);
    const href = await evaluate('location.href');
    if (!href.startsWith('file:') && !href.startsWith('http')) throw new Error('打开的不是被测页面：' + href);
    await sleep(300);

    const results = [];
    for (const s of steps) {
      if (s.eval !== undefined) {
        const v = await evaluate(s.eval);
        results.push(v);
        if (opts.onResult) opts.onResult(v);
      }
      if (s.click) await evaluate(`document.querySelector(${JSON.stringify(s.click)}).click()`);
      if (s.key) {
        const code = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 }[s.key] || 0;
        for (const type of ['keyDown', 'keyUp']) {
          await send('Input.dispatchKeyEvent', { type, key: s.key, code: s.key, windowsVirtualKeyCode: code });
        }
      }
      if (s.shot) {
        const r = await send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(opts.out || os.tmpdir(), s.shot), Buffer.from(r.result.data, 'base64'));
        results.push('截图 -> ' + s.shot);
      }
      if (s.reload) {
        await send('Page.reload'); // 刷新后 load 事件在脚本执行前就触发了，直接等页面重新初始化
        await evaluate(`new Promise((res) => { const tick = () => { if (document.getElementById('board').dataset.cells) res(); else setTimeout(tick, 20); }; tick(); })`);
        await send('Page.bringToFront');
        await sleep(300);
      }
      if (s.sleep) await sleep(s.sleep);
    }
    return { results, errors };
  } finally {
    if (ws) ws.close();
    proc.kill();
    await Promise.race([exited, sleep(3000)]);
    // 浏览器可能还要一会儿才释放文件，多试几次
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  }
}

module.exports = { run, findBrowser };

if (require.main === module) {
  const args = process.argv.slice(2);
  const url = args.find((a) => !a.startsWith('--'));
  const steps = JSON.parse(args[args.indexOf(url) + 1] || '[]');
  const opt = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')));
  run(url, steps, {
    width: Number(opt.w || 1280), height: Number(opt.h || 800), out: opt.out,
    flags: opt.flag ? opt.flag.split(',') : [],
    onResult: (v) => console.log(JSON.stringify(v)),
  })
    .then(({ errors }) => {
      console.log(errors.length ? '页面报错：' + String.fromCharCode(10) + errors.join(String.fromCharCode(10)) : '页面无报错');
      if (errors.length) process.exitCode = 1;
    })
    .catch((e) => {
      console.error('cdp.js 失败：' + e.message);
      process.exitCode = 1;
    });
}
