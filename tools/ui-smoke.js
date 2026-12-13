#!/usr/bin/env node
'use strict';
/*
 * 界面冒烟测试：用无头浏览器打开 index.html，用真实的按键和点击走一遍，
 * 每一步之后逐格核对画面上的数字块与对局状态（棋盘元素的 data-cells）是否一致。
 * 音效没法听，但可以量：让音频免手势启动，在输出端并联一个分析仪读振幅（第 2、5、10 段）。
 *
 *   npm run smoke
 *   node tools/ui-smoke.js --only=5,10    只跑第 5、10 段
 *
 * 不属于 npm test：需要安装 Edge 或 Chrome，而且要跑几分钟。
 */
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { run, findBrowser } = require('./cdp.js');

const PAGE = pathToFileURL(path.resolve(__dirname, '..', 'index.html')).href;
const ONLY = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean).map(Number);
const skip = (n) => ONLY.length > 0 && !ONLY.includes(n);
// 测音效的几段用这个启动参数：让音频在没有用户手势时也能启动（无头浏览器里没有人去点页面）
const AUDIO = { flags: ['autoplay-policy=no-user-gesture-required'] };

// 注入页面的小工具：逐格核对画面与状态；等某个条件成立（带超时）
const INJECT = `
  window.__moves = () => Number(document.getElementById('st-moves').textContent.replace(/,/g, ''));
  window.__until = (cond, ms) => new Promise((res) => {
    const t0 = Date.now();
    const tick = () => { if (cond() || Date.now() - t0 > ms) res(cond()); else setTimeout(tick, 30); };
    tick();
  });
  window.__doc = () => {
    const d = document.documentElement;
    return { sw: d.scrollWidth, sh: d.scrollHeight, iw: innerWidth, ih: innerHeight };
  };
  window.__cells = (id) => document.getElementById(id).dataset.cells.split(',').map(Number);
  // 逐格核对：画面上每个数字块的位置和数字，要和棋盘元素 data-cells 里记的对局状态一致
  window.__check = async (id) => {
    const board = document.getElementById(id);
    const sample = () => {
      const cells = __cells(id);
      const seen = {};
      for (const el of board.querySelectorAll('.tile')) {
        const n = el.style.translate.match(/[0-9]+/g);
        const i = Number(n[1]) * 4 + Number(n[0]);
        (seen[i] = seen[i] || []).push(el.textContent);
      }
      const bad = [];
      for (let i = 0; i < 16; i++) {
        const dom = (seen[i] || []).map(Number);
        if (dom.length > 1 || (dom[0] || 0) !== (cells[i] ? 2 ** cells[i] : 0)) {
          bad.push('格子 ' + i + ' 应为 ' + (cells[i] ? 2 ** cells[i] : '空') + '，画的是 ' + ((seen[i] || []).join('+') || '空'));
        }
      }
      const overlay = board.querySelector('.overlay');
      return {
        ok: bad.length === 0, bad, tiles: Object.keys(seen).length,
        dialog: overlay.classList.contains('show') && !overlay.classList.contains('as-tag'),
        tag: overlay.classList.contains('as-tag') ? board.querySelector('.tag').textContent : '',
        title: board.querySelector('.dialog h2').textContent,
        text: board.querySelector('.dialog p').textContent,
      };
    };
    // 这一步的数字块是不是还在滑。只看位置过渡：新数字冒出来、合并后放大一下是点缀，
    // 下一步开始之后还会接着放，但不改变画面上有哪些数字块、各在哪里。
    const sliding = () => board.getAnimations({ subtree: true }).some((a) =>
      a.playState === 'running' && a.transitionProperty && a.effect.target && a.effect.target.classList.contains('tile'));
    let s = sample();
    // 滑到一半时画面还没到最终状态；AI 连着走的时候更是几乎一直在动。对不上就等这一步滑完再采。
    for (let i = 0; i < 20 && !s.ok; i++) {
      await new Promise((res) => {
        const t0 = performance.now();
        const tick = () => { if (!sliding() || performance.now() - t0 > 400) res(); else requestAnimationFrame(tick); };
        tick();
      });
      await new Promise((res) => setTimeout(res, 10)); // 滑动结束的定时器和动画是同一个时长，让它先跑完
      s = sample();
    }
    return s;
  };
  window.__press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  // 侧栏里某种模式的控件现在显示着几个
  window.__shown = (only) => [...document.querySelectorAll('[data-only]')].filter((el) => !el.hidden && el.dataset.only === only).length;
  window.__pick = (seg, i) => { document.querySelectorAll('#' + seg + ' button')[i].click(); return true; };`;

// 量音效：页面里的声音最后都要"接到扬声器"（context.destination）才出得了声。把这一步拦下来，
// 在旁边并联一个分析仪，一直记着信号的最大振幅；__peak() 读数，__reset() 归零。
// 这样不用真的听，也知道有没有声音出来、关掉音效之后是不是真的静了。
const TAP = `
  (() => {
    const taps = (window.__taps = []);
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (dest, ...rest) {
      const r = connect.call(this, dest, ...rest);
      try {
        if (dest instanceof AudioDestinationNode && !this.__tapped) {
          this.__tapped = true;
          const an = this.context.createAnalyser();
          an.fftSize = 2048;
          connect.call(this, an);
          const buf = new Float32Array(an.fftSize);
          const rec = { peak: 0, state: this.context.state };
          setInterval(() => {
            an.getFloatTimeDomainData(buf);
            for (let i = 0; i < buf.length; i++) { const v = Math.abs(buf[i]); if (v > rec.peak) rec.peak = v; }
          }, 8);
          taps.push(rec);
        }
      } catch (e) { window.__tapError = String(e); }
      return r;
    };
    window.__peak = () => (taps[0] ? Math.round(taps[0].peak * 1000) / 1000 : null);
    window.__reset = () => { if (taps[0]) taps[0].peak = 0; return true; };
    return true;
  })();`;

let failed = 0;
const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
const expect = (cond, msg, actual) => {
  console.log((cond ? '  ok   ' : '  FAIL ') + msg);
  if (!cond) {
    failed++;
    if (actual !== undefined) console.log('       实际：' + show(actual));
  }
};
const noScroll = (d) => d.sw <= d.iw && d.sh <= d.ih;

(async () => {
  if (!findBrowser()) {
    console.log('跳过：找不到 Edge 或 Chrome（可用环境变量 BROWSER 指定浏览器可执行文件）');
    return;
  }
  const pageErrors = [];
  const onPageError = (m) => { pageErrors.push(m); console.log('  页面异常：' + m); };
  const common = { onPageError };

  if (!skip(1)) {
    console.log('1. 经典：人手操作、撤销、连按、AI 接管再接管回来');
    const { results: r } = await run(PAGE + '?seed=12345&speed=fast', [
      { eval: INJECT + ' __check("board")' },
      { key: 'ArrowRight' }, { key: 'ArrowDown' }, { key: 'ArrowLeft' }, { key: 'ArrowUp' }, { sleep: 300 },
      { eval: '__check("board")' },
      { click: '#btn-undo' }, { click: '#btn-undo' }, { sleep: 200 },
      { eval: '__check("board")' },
      // 连按：让上一步动画还没放完就开始下一步，专门压渲染的收尾逻辑
      ...['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']
        .flatMap((k) => [{ key: k }, { sleep: 30 }]),
      { sleep: 400 },
      { eval: '__check("board")' },
      { click: '#btn-ai' },
      { eval: '__until(() => __moves() >= 300, 120000)' },
      { eval: '__check("board").then((c) => Object.assign(c, { btn: document.getElementById("btn-ai").textContent.trim(), picks: document.querySelectorAll("#mind-solo .dir.pick").length }))' },
      { click: '#btn-ai' },
      { eval: '__check("board").then((c) => Object.assign(c, { btn: document.getElementById("btn-ai").textContent.trim(), picks: document.querySelectorAll("#mind-solo .dir.pick").length }))' },
      { eval: 'new Promise((res) => { const a = __moves(); setTimeout(() => res(a === __moves()), 600); })' },
      { key: 'ArrowDown' },
      { eval: 'new Promise((res) => { const a = __moves(); setTimeout(() => res({ before: a, after: __moves(), undo: !document.getElementById("btn-undo").disabled }), 600); })' },
      { eval: '__check("board")' },
      { eval: '__doc()' },
    ], common);

    const [start, keys, undo, rapid, reached, running, stopped, idle, takeover, afterTakeover, layout] = r;
    expect(start.ok && start.tiles === 2, '开局：两个数字块，画面与状态一致', start.bad);
    expect(keys.ok, '按四个方向键之后，画面与状态一致', keys.bad);
    expect(undo.ok, '撤销两次之后，画面与状态一致', undo.bad);
    expect(rapid.ok, '连按十次（动画互相打断）之后，画面与状态一致', rapid.bad);
    expect(reached === true, 'AI 两分钟内走到 300 步');
    expect(running.ok && running.btn === '■ 停止' && running.picks === 1, 'AI 走到 300 步：画面与状态一致，按钮是"停止"，想法条标出了它选的方向', running);
    expect(stopped.ok && stopped.btn === '▶ AI 接管' && stopped.picks === 0, 'AI 停下后画面与状态一致，按钮复位，想法条收起', stopped);
    expect(idle === true, 'AI 停止后不再自己走');
    expect(takeover.after <= takeover.before + 1 && takeover.undo, '按方向键接管：至多走一步，撤销可用', takeover);
    expect(afterTakeover.ok, '接管后画面与状态一致', afterTakeover.bad);
    expect(noScroll(layout), '1280×800 下不出滚动条', layout);
  }

  if (!skip(2)) {
    console.log('2. 经典：AI 打完整局，结算与战绩');
    const { results: r } = await run(PAGE + '?auto=1&level=fast&speed=turbo&seed=777', [
      { eval: INJECT + TAP },
      // AI 自己打的时候没人碰键盘，平时是点「AI 接管」那一下把音频叫醒的。这里用开关代劳：关再开一下。
      // 开关那一声要等它响完再归零，不然量到的是它而不是结束音
      { eval: '(() => { const b = document.getElementById("tg-sound"); b.click(); b.click(); return true; })()' }, { sleep: 500 },
      { eval: '__reset()' },
      { eval: '__until(() => document.querySelector("#board .overlay").classList.contains("show"), 300000)' },
      { sleep: 300 },
      { eval: '__check("board").then((c) => Object.assign(c, { record: document.getElementById("record").innerText, who: document.querySelector("#say-solo .who").textContent, peak: __peak(), audio: window.__taps[0] ? window.__taps[0].state : null }))' },
      // 结算卡片上现在只露着「再来一局」一个按钮
      { eval: '(() => { document.querySelector("#board .dialog .row .btn:not([hidden])").click(); return true; })()' }, { sleep: 300 },
      { eval: '__check("board").then((c) => Object.assign(c, { shown: document.querySelector("#board .overlay").classList.contains("show"), score: document.getElementById("score").textContent }))' },
    ], { ...common, ...AUDIO });
    const over = r[3], end = r[4], again = r[6];

    expect(over === true, '打到死局，弹出结算');
    expect(end.ok && end.tiles === 16 && end.title === '无路可走', '终局画面与状态一致，16 格全满', end.bad);
    expect(/共 [0-9,]+ 步$/.test(end.text) && end.record.includes('共 1 局'), '结算文案带千分位，战绩记了一局', { text: end.text, record: end.record });
    expect(end.peak > 0.01, '打完一局响了结束音（量到了信号，振幅峰值 ' + end.peak + '）', { peak: end.peak, audio: end.audio });
    expect(again.ok && !again.shown && again.score === '0', '再来一局后全部归零', { ok: again.ok, shown: again.shown, score: again.score });
  }

  if (!skip(3)) {
    console.log('3. 经典：开着教练自己走，AI 点评并统计默契度');
    const dirs = ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'];
    const { results: r } = await run(PAGE + '?coach=1&seed=5&speed=normal', [
      { eval: INJECT + ' __check("board")' },
      ...dirs.flatMap((_, i) => [{ key: dirs[(i * 3 + (i >> 2)) % 4] }, { sleep: 200 }]),
      ...dirs.flatMap((_, i) => [{ key: dirs[(i * 3 + (i >> 2) + 2) % 4] }, { sleep: 200 }]),
      ...dirs.flatMap((_, i) => [{ key: dirs[(i + 1) % 4] }, { sleep: 200 }]),
      { sleep: 300 },
      { eval: '__check("board").then((c) => Object.assign(c, { agree: document.getElementById("st-agree").textContent, picks: document.querySelectorAll("#mind-solo .dir.pick").length, said: document.querySelector("#say-solo .text").textContent.length, seed: document.getElementById("seed-label").textContent + document.getElementById("seed").textContent, doc: __doc() }))' },
      { click: '#tg-coach' }, { sleep: 200 },
      { eval: '({ btn: document.getElementById("tg-coach").textContent, idle: document.getElementById("mind-solo").classList.contains("idle") })' },
    ], common);
    const [start, after, toggle] = r;

    expect(start.ok, '开局画面与状态一致', start.bad);
    expect(after.ok && after.picks === 1, '走了十二步：画面与状态一致，想法条标出了 AI 的建议', after);
    const m = /^(\d+)%（(\d+)\/(\d+)）$/.exec(after.agree);
    expect(m && Number(m[2]) > 0, '默契度有统计：' + after.agree);
    expect(after.said > 0, 'AI 开口点评了');
    expect(after.seed === '本局随机种子5', '棋盘下面写着这一局的种子：' + after.seed);
    expect(noScroll(after.doc), '1280×800 下不出滚动条', after.doc);
    expect(toggle.btn === '教练：关' && toggle.idle, '关掉教练后按钮和想法条都回到关闭状态', toggle);
  }

  if (!skip(4)) {
    console.log('4. 手机宽度（经典）');
    const { results: r } = await run(PAGE + '?seed=88', [
      { eval: INJECT + ' (async () => { const d = __doc(); const b = document.getElementById("board").getBoundingClientRect(); const c = await __check("board"); return { ...d, hint: document.querySelector("#hint").innerText, square: Math.abs(b.width - b.height) < 1 && b.height > 250, ok: c.ok && c.tiles === 2 }; })()' },
    ], { ...common, width: 390, height: 844 });
    expect(r[0].sw <= r[0].iw, '390 宽下不出现横向滚动', r[0]);
    expect(r[0].hint.includes('滑动'), '提示语换成触屏说法', r[0].hint);
    expect(r[0].square && r[0].ok, '棋盘是撑满宽度的正方形，画面与状态一致', r[0]);
  }

  if (!skip(5)) {
    console.log('5. 对决：人（随机乱走）对 AI');
    const { results: r } = await run(PAGE + '?mode=duel&foe=fast&target=512&seed=9', [
      { eval: INJECT + TAP + ` (async () => {
        const dirs = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];
        const arena = document.getElementById('duel-arena');
        for (let i = 0; i < 600 && !arena.dataset.result; i++) {
          __press(dirs[(i * 7 + (i >> 2)) % 4]);
          await new Promise((res) => setTimeout(res, 110));
        }
        await new Promise((res) => setTimeout(res, 500));
        const me = await __check('board-me'), ai = await __check('board-ai');
        return {
          result: arena.dataset.result, meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves),
          meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad, title: me.title, text: me.text, tag: ai.tag,
          record: document.getElementById('duel-record').innerText, doc: __doc(), peak: __peak(),
        };
      })()` },
    ], { ...common, ...AUDIO });
    const d = r[0];

    expect(d.result !== '', '对决分出了胜负：' + d.result + '（' + d.text + '）');
    expect(d.meOk && d.aiOk, '结束时两个棋盘的画面都与状态一致', d.meBad.concat(d.aiBad));
    expect(d.meMoves === d.aiMoves, '结束时两边步数一样（' + d.meMoves + ' 对 ' + d.aiMoves + '）');
    expect(d.title === { win: '你赢了！', lose: 'AI 赢了', draw: '平局' }[d.result], '结算标题和结果对应：' + d.title);
    expect(d.record.includes('对快速') && /[0-9]胜[0-9]负/.test(d.record), '对决战绩记上了一局：' + d.record.split(String.fromCharCode(10)).pop());
    expect(d.peak > 0.01, '对决全程有声音：回应、胜负的音乐（振幅峰值 ' + d.peak + '）', d.peak);
    expect(noScroll(d.doc), '1280×800 下不出滚动条', d.doc);
  }

  if (!skip(6)) {
    console.log('6. 对决：同一个 AI 同样的种子打自己，必须步步相同、平局收场（公平性）');
    const { results: r } = await run(PAGE + '?mode=duel&pilot=fast&foe=fast&target=512&speed=turbo&notimelimit&seed=5', [
      { eval: INJECT + ' __until(() => document.getElementById("duel-arena").dataset.result !== "", 240000)' },
      { sleep: 300 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        const a = __cells('board-me'), b = __cells('board-ai');
        return {
          result: arena.dataset.result, meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves),
          same: a.join(',') === b.join(','), meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad,
          meMax: Math.max(...a), aiMax: Math.max(...b), title: me.title, doc: __doc(),
        };
      })()` },
      // 页面是用 ?mode=duel 直接打开的，还没有经典对局：点「回到经典」应当新开一局，而不是出错
      { eval: '(() => { document.querySelector("#board-me .dialog .row .btn:not([hidden])").click(); return true; })()' },
      { sleep: 300 },
      { eval: '(async () => { const s = await __check("board"); return { solo: __shown("solo"), duel: __shown("duel"), ok: s.ok, tiles: s.tiles, doc: __doc() }; })()' },
    ], common);
    const [, x, , fresh] = r;

    expect(r[0] === true, '对决结束');
    expect(x.result === 'draw' && x.same && x.meMoves === x.aiMoves, '两边棋盘完全相同，平局收场（' + x.meMoves + ' 步，最大 ' + x.meMax + '）', x);
    expect(x.meOk && x.aiOk, '结束时两个棋盘的画面都与状态一致', (x.meBad || []).concat(x.aiBad || []));
    expect(noScroll(x.doc), '1280×800 下不出滚动条', x.doc);
    expect(fresh.solo === 6 && fresh.duel === 0 && fresh.ok && fresh.tiles === 2, '点结算卡片上的「回到经典」：切回经典并新开一局', fresh);
    expect(noScroll(fresh.doc), '1280×800 下不出滚动条', fresh.doc);
  }

  if (!skip(7)) {
    console.log('7. 对决：两个不同档位的 AI（均衡 对 快速），以及结算后改设置');
    const { results: r } = await run(PAGE + '?mode=duel&pilot=strong&foe=fast&target=512&speed=turbo&notimelimit&seed=3', [
      { eval: INJECT + ' __until(() => document.getElementById("duel-arena").dataset.result !== "", 300000)' },
      { sleep: 300 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        return {
          result: arena.dataset.result, meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves),
          meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad,
          picks: document.querySelectorAll('#mind-ai .dir.pick').length + document.querySelectorAll('#mind-me .dir.pick').length,
          title: me.title, text: me.text, labelMe: document.getElementById('label-me').textContent,
          buttons: [...document.querySelectorAll('#board-me .dialog .btn')].filter((b) => !b.hidden).map((b) => b.textContent).join('|'),
          doc: __doc(),
        };
      })()` },
      // 上一局已经结束：改目标会直接开一局新的
      { eval: '__pick("seg-target", 1)' }, { sleep: 300 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        return { result: arena.dataset.result, moves: arena.dataset.meMoves + '/' + arena.dataset.aiMoves,
          meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad, dialog: me.dialog,
          target: document.getElementById('d-target').textContent, on: document.querySelector('#seg-target .on').textContent };
      })()` },
      // 新的一局正在进行：改我方只提示下一局生效，这一局不停
      { eval: '__pick("seg-pilot", 0)' }, { sleep: 300 },
      { eval: `(() => {
        const arena = document.getElementById('duel-arena');
        return { nameMe: document.getElementById('name-me').textContent, result: arena.dataset.result, meMoves: arena.dataset.meMoves,
          on: document.querySelector('#seg-pilot .on').textContent, say: document.querySelector('#say-duel .text').textContent };
      })()` },
      { click: '#btn-duel-new' }, { sleep: 300 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        return { nameMe: document.getElementById('name-me').textContent, moves: arena.dataset.meMoves + '/' + arena.dataset.aiMoves,
          meOk: me.ok && me.tiles === 2, aiOk: ai.ok && ai.tiles === 2, meBad: me.bad, aiBad: ai.bad,
          say: document.querySelector('#say-duel .text').textContent, hint: document.getElementById('hint').innerText,
          note: document.getElementById('duel-note').textContent };
      })()` },
    ], common);
    const [, d, , t, , p, n] = r;

    expect(r[0] === true, '对决结束');
    expect(d.result === 'win' && d.meMoves === d.aiMoves, '均衡先到 512，两边步数一致（' + d.meMoves + ' 步）', { result: d.result, meMoves: d.meMoves, aiMoves: d.aiMoves });
    expect(d.meOk && d.aiOk, '结束时两个棋盘的画面都与状态一致', d.meBad.concat(d.aiBad));
    expect(d.picks === 2, '两个棋盘下面都标出了各自的走法', d.picks);
    expect(d.labelMe === '均衡', '顶栏左边写的是代打那一档的名字，不是"你"：' + d.labelMe);
    expect(d.buttons === '回到经典|再来一局', '结算卡片上有「回到经典」和「再来一局」', d.buttons);
    expect(noScroll(d.doc), '1280×800 下不出滚动条', d.doc);
    expect(t.result === '' && t.moves !== '0/0' && t.meOk && t.aiOk && !t.dialog && t.target === '1,024' && t.on === '1,024',
      '结束后改目标：马上开一局新的', t);
    expect(p.nameMe === '均衡' && p.on === '我来' && p.result === '' && Number(p.meMoves) > 0 && p.say.includes('下一局你来下'),
      '进行中改我方：只提示下一局生效，这一局不受影响', p);
    expect(n.nameMe === '你' && n.moves === '0/0' && n.meOk && n.aiOk && n.say.includes('你先请') && n.hint.includes('走一步') && n.note.length > 4,
      '点「新对决」后换成你来下', n);
  }

  if (!skip(8)) {
    console.log('8. 手机宽度（对决）');
    const { results: r } = await run(PAGE + '?mode=duel&seed=88', [
      { eval: INJECT + ` (async () => {
        const d = __doc();
        const w = (id) => document.getElementById(id).getBoundingClientRect();
        const a = w('board-me'), b = w('board-ai');
        const me = await __check('board-me'), ai = await __check('board-ai');
        const square = (x) => Math.abs(x.width - x.height) < 1 && x.height > 250;
        return {
          ...d, stacked: b.top >= a.bottom - 1, fit: Math.max(a.right, b.right) <= innerWidth + 0.5, square: square(a) && square(b),
          meOk: me.ok && me.tiles === 2, aiOk: ai.ok && ai.tiles === 2,
          bars: document.querySelector('#mind-me .track').getBoundingClientRect().width, mindWidth: document.getElementById('mind-me').getBoundingClientRect().width,
        };
      })()` },
    ], { ...common, width: 390, height: 844 });
    expect(r[0].sw <= r[0].iw && r[0].fit, '390 宽下不出现横向滚动，两块棋盘都在屏内', r[0]);
    expect(r[0].stacked && r[0].square, '两块棋盘上下排列，都是撑满宽度的正方形', r[0]);
    expect(r[0].meOk && r[0].aiOk && r[0].bars * 4 > r[0].mindWidth * 0.8, '两个棋盘画面与状态一致，想法条四根铺满棋盘宽度', r[0]);
  }

  if (!skip(9)) {
    console.log('9. 侧栏切换模式：两边的对局各管各的，切回来还是原样');
    const { results: r } = await run(PAGE + '?seed=12345&speed=fast', [
      { key: 'ArrowLeft' }, { key: 'ArrowUp' }, { sleep: 300 },
      { eval: INJECT + ' (() => { const cells = __cells("board").join(","); __pick("seg-mode", 1); return cells; })()' },
      { sleep: 300 },
      { eval: `(async () => {
        const me = await __check('board-me'), ai = await __check('board-ai');
        return {
          solo: __shown('solo'), duel: __shown('duel'), meOk: me.ok && me.tiles === 2, aiOk: ai.ok && ai.tiles === 2,
          meBad: me.bad, aiBad: ai.bad, result: document.getElementById('duel-arena').dataset.result,
          say: document.querySelector('#say-duel .text').textContent, nameMe: document.getElementById('name-me').textContent,
          target: document.getElementById('d-target').textContent,
          seed: document.getElementById('seed-label').textContent + document.getElementById('seed').textContent, doc: __doc(),
        };
      })()` },
      // 开局只有两个数字块，有的方向走不动：一个个方向试，直到走出一步
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        for (const k of ['ArrowDown', 'ArrowRight', 'ArrowUp', 'ArrowLeft']) {
          __press(k);
          await new Promise((res) => setTimeout(res, 300));
          if (arena.dataset.meMoves === '1') break;
        }
        const me = await __check('board-me'), ai = await __check('board-ai');
        return { meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves), meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad };
      })()` },
      { eval: '__pick("seg-foe", 2)' }, { sleep: 200 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        return { meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves), meOk: me.ok, aiOk: ai.ok, meBad: me.bad, aiBad: ai.bad,
          on: document.querySelector('#seg-foe .on').textContent, say: document.querySelector('#say-duel .text').textContent, result: arena.dataset.result };
      })()` },
      { click: '#btn-duel-new' }, { sleep: 300 },
      { eval: `(async () => {
        const arena = document.getElementById('duel-arena');
        const me = await __check('board-me'), ai = await __check('board-ai');
        return { meMoves: Number(arena.dataset.meMoves), aiMoves: Number(arena.dataset.aiMoves),
          meOk: me.ok && me.tiles === 2, aiOk: ai.ok && ai.tiles === 2, meBad: me.bad, aiBad: ai.bad, result: arena.dataset.result };
      })()` },
      // 点结算卡片上的「回到经典」：经典那局还在，一步没动
      { eval: '(() => { document.querySelectorAll("#board-me .dialog .row .btn")[0].click(); return true; })()' },
      { sleep: 300 },
      { eval: '(async () => ({ solo: __shown("solo"), duel: __shown("duel"), ok: (await __check("board")).ok, cells: __cells("board").join(","), btn: document.getElementById("btn-ai").textContent.trim(), doc: __doc() }))()' },
    ], common);
    const [soloCells, entered, moved, , foe, restarted, , back] = r;

    expect(entered.solo === 0 && entered.duel === 5 && entered.meOk && entered.aiOk && entered.result === '', '切到对决：经典模式的控件全收起，对决的都显示出来', entered);
    expect(entered.nameMe === '你' && entered.target === '2,048' && /^两边共用的随机种子[0-9]+$/.test(entered.seed), '我方是你，默认目标 2,048，对决有自己的种子：' + entered.seed, entered);
    expect(entered.say.includes('你先请'), 'AI 开口请你先走', entered.say);
    expect(noScroll(entered.doc), '1280×800 下不出滚动条', entered.doc);
    expect(moved.meMoves === 1 && moved.aiMoves === 1 && moved.meOk && moved.aiOk, '你走一步，AI 跟一步，两个棋盘画面与状态一致', moved);
    expect(foe.on === '最强' && foe.say.includes('下一局换最强当对手') && foe.meMoves === 1 && foe.aiMoves === 1 && foe.result === '',
      '进行中改对手：只提示下一局生效，这一局不受影响', foe);
    expect(restarted.meMoves === 0 && restarted.aiMoves === 0 && restarted.meOk && restarted.aiOk && restarted.result === '', '点「新对决」：两边各两个数字块，从头开始', restarted);
    expect(back.solo === 6 && back.duel === 0 && back.ok && back.cells === soloCells && back.btn === '▶ AI 接管', '回到经典：还是刚才那一局，AI 没有自己开跑', back);
    expect(noScroll(back.doc), '1280×800 下不出滚动条', back.doc);
  }

  if (!skip(10)) {
    console.log('10. 音效：量输出端的信号，开关真的能静音');
    const dirs = ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'].map((k) => ({ key: k }));
    const wait = (ms) => ({ eval: `new Promise((res) => setTimeout(res, ${ms}))` });
    const sound = `({ peak: __peak(), audio: window.__taps[0] ? window.__taps[0].state : null, err: window.__tapError || null,
      solo: document.getElementById('tg-sound').textContent, duel: document.getElementById('tg-sound-duel').textContent })`;
    const { results: r } = await run(PAGE + '?seed=12345&speed=normal', [
      { eval: INJECT + TAP },
      { eval: '(() => { const b = document.getElementById("tg-sound"); b.click(); b.click(); return true; })()' }, wait(500),
      { eval: sound },
      { eval: '__reset()' }, ...dirs, wait(500),
      { eval: sound },
      { eval: '__reset()' },
      { eval: '(() => { document.getElementById("tg-sound").click(); return true; })()' }, ...dirs, wait(500),
      { eval: sound },
      { eval: '(() => { document.getElementById("tg-sound-duel").click(); __reset(); return true; })()' }, ...dirs, wait(500),
      { eval: sound },
    ], { ...common, ...AUDIO });
    // 等待也是一步、也占一个结果位，所以按下标取
    const on = r[3], moving = r[6], off = r[10], again = r[13];

    expect(on.audio === 'running' && on.err === null && on.peak > 0.05, '打开音效会响一声（振幅峰值 ' + on.peak + '）', on);
    expect(on.solo === '音效：开' && on.duel === '音效：开', '两个模式里的音效开关是同一个设置，标签一致', on);
    expect(moving.peak > 0.05, '走子有声音（峰值 ' + moving.peak + '）', moving.peak);
    expect(off.peak === 0 && off.solo === '音效：关' && off.duel === '音效：关', '关掉音效后走子完全没声音，两个开关都显示"关"', off);
    expect(again.peak > 0.05 && again.solo === '音效：开', '在对决那边的开关上重新打开，经典模式里又有声音了', again);
  }

  expect(pageErrors.length === 0, '全程没有页面异常' + (pageErrors.length ? '：' + pageErrors[0] : ''));
  console.log(String.fromCharCode(10) + (failed ? failed + ' 项失败' : '全部通过'));
  process.exitCode = failed ? 1 : 0;
})().catch((e) => {
  console.error('冒烟测试没能跑完：' + e.message);
  process.exitCode = 1;
});
