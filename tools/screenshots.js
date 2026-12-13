#!/usr/bin/env node
'use strict';
/*
 * 重新生成 screenshots/ 里的截图（需要 Edge 或 Chrome，无头运行）。
 *
 *   node tools/screenshots.js
 *
 * 数字是固定的种子加固定的按键顺序，所以每次生成的画面基本一样。
 */
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { run, findBrowser } = require('./cdp.js');

const PAGE = pathToFileURL(path.resolve(__dirname, '..', 'index.html')).href;
const OUT = path.resolve(__dirname, '..', 'screenshots');
const DIRS = ['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'];

// 和冒烟测试第 3 段一样的十二步：四个方向轮着来，不至于一步都走不动
const TWELVE = DIRS.flatMap((_, i) => [
  DIRS[(i * 3 + (i >> 2)) % 4],
  DIRS[(i * 3 + (i >> 2) + 2) % 4],
  DIRS[(i + 1) % 4],
]);
const keys = (seq, gap) => seq.flatMap((k) => [{ key: k }, { sleep: gap }]);
const wait = (ms) => ({ eval: `new Promise((res) => setTimeout(res, ${ms}))` });

// 截图之前先把画面定住：等这一步的数字块滑完，再把所有动画收到结束状态（新数字、放大都停在最
// 后的样子），之后不再动。不然截到的是动画放到一半的画面，数字块互相压着，看不出好坏。
const STILL = `new Promise((res) => {
  const sliding = () => document.getAnimations().some((a) =>
    a.playState === 'running' && a.transitionProperty && a.effect.target && a.effect.target.classList.contains('tile'));
  const t0 = performance.now();
  const tick = () => {
    if (sliding() && performance.now() - t0 < 3000) { requestAnimationFrame(tick); return; }
    requestAnimationFrame(() => {
      for (const a of document.getAnimations()) { try { a.finish(); } catch (e) { /* 无穷循环的动画收不了尾，随它去 */ } }
      document.head.insertAdjacentHTML('beforeend', '<style>* { animation-play-state: paused !important; transition: none !important; }</style>');
      res(true);
    });
  };
  tick();
})`;

// 经典模式里等 AI 合出一个 512 或更大的数字，就在那一步把画面定格：
// 所有动画停到 40% 的地方（数字块放大到一半、粒子飞到一半、连合提示最亮），再把 AI 停下。
// 定格要晚一拍：粒子是在合并收尾的最后才生成的，比"发现大数字"的时刻晚一点点。
// 粒子是伪元素上的动画，页面脚本拿不到，所以用样式直接把它们停在飞到 40% 的地方（负的延迟 = 从中途开始）
const FREEZE = `(() => {
  const board = document.getElementById('board');
  const big = () => [...board.querySelectorAll('.tile.pop-big')].some((el) => Number(el.textContent) >= 512);
  const freeze = () => {
    window.__frozen = true;
    document.head.insertAdjacentHTML('beforeend',
      '<style>.board * { transition: none !important; } #board .fx i::after { animation-delay: -.24s !important; animation-play-state: paused !important; }</style>');
    setTimeout(() => {
      // 只定住数字块自己的动画；火花是伪元素上的，交给上面那条样式
      for (const a of board.getAnimations({ subtree: true })) {
        if (a.effect.pseudoElement) continue;
        const t = a.effect.getComputedTiming();
        a.pause();
        a.currentTime = ((t.delay || 0) + (Number(t.duration) || 0)) * 0.4;
      }
      document.getElementById('btn-ai').click();
    }, 0);
  };
  new MutationObserver(() => { if (!window.__frozen && big()) freeze(); })
    .observe(board, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  return true;
})()`;

(async () => {
  if (!findBrowser()) {
    console.log('跳过：找不到 Edge 或 Chrome（可用环境变量 BROWSER 指定浏览器可执行文件）');
    return;
  }
  const shot = (name, url, steps, size = {}) =>
    run(url, steps.concat({ shot: name }), { out: OUT, ...size })
      .then(() => console.log('截图 -> screenshots/' + name));

  await shot('desktop.png', PAGE + '?coach=1&seed=5&speed=normal', [...keys(TWELVE, 200), { sleep: 300 }, { eval: STILL }]);
  await shot('duel.png', PAGE + '?mode=duel&foe=fast&target=512&seed=9', [...keys([...TWELVE, ...TWELVE, ...TWELVE], 110), { eval: STILL }]);
  await shot('duel-ai.png', PAGE + '?mode=duel&pilot=strong&foe=fast&target=512&speed=fast&seed=3', [wait(9000), { eval: STILL }]);
  await shot('effects.png', PAGE + '?auto=1&level=fast&speed=normal&seed=12345', [
    { eval: FREEZE },
    { eval: 'new Promise((res) => { const t0 = Date.now(); const tick = () => { if (window.__frozen || Date.now() - t0 > 180000) res(!!window.__frozen); else setTimeout(tick, 50); }; tick(); })' },
    { sleep: 400 },
  ]);
  await shot('mobile.png', PAGE + '?coach=1&seed=5&speed=normal', [...keys(TWELVE, 200), { sleep: 300 }, { eval: STILL }], { width: 390, height: 844 });
  await shot('mobile-duel.png', PAGE + '?mode=duel&foe=fast&target=512&seed=9', [...keys(TWELVE, 110), { eval: STILL }], { width: 390, height: 844 });
})().catch((e) => {
  console.error('截图失败：' + e.message);
  process.exitCode = 1;
});
