#!/usr/bin/env node
'use strict';
/*
 * 按对决规则统计各档位 AI 之间的胜率：两边用同一个随机种子，你走一步我走一步，先合成目标的赢。
 * 页面上"目标"一栏下面的说明用的就是这里的数据。
 *
 *   node tools/duel-rate.js [种子数=10] [--pair=最强一档,另一档]
 *
 * 搜索不带时限，结果完全可复现。一局要走到 2048（950 步上下），最强档每步都要算一阵子，
 * 默认 10 个种子、三组对阵全部跑完要二十分钟左右；等不及就少给几个种子，或者用 --pair 只跑一组。
 */
const path = require('node:path');
const E = require(path.join(__dirname, '..', 'engine.js'));

for (const p of Object.values(E.PRESETS)) p.timeMs = 0;

const LABEL = { fast: '快速', strong: '均衡', max: '最强' };
const TARGETS = [512, 1024, 2048];
// [先走的一方, 后走的一方]
const PAIRS = [['max', 'fast'], ['max', 'strong'], ['strong', 'fast']];

const pairArg = process.argv.find((a) => a.startsWith('--pair='));
const pairs = pairArg ? [pairArg.slice(7).split(',')] : PAIRS;
for (const pair of pairs) {
  if (pair.length !== 2 || pair.some((id) => !LABEL[id])) {
    console.error('看不懂的对阵：' + pairArg + '。可以用的档位：fast、strong、max，例如 --pair=max,fast');
    process.exit(1);
  }
}

// 下一局。返回 { result, moves }：result 站在先走的一方说是 'win' / 'lose' / 'draw'
function play(a, b, seed, target) {
  const me = new E.Game({ rng: E.makeRng(seed) }), ai = new E.Game({ rng: E.makeRng(seed) });
  const byScore = () => (me.score === ai.score ? 'draw' : me.score > ai.score ? 'win' : 'lose');
  for (;;) {
    const m = E.bestMove(me.rows, E.PRESETS[a]);
    if (m.dir < 0) return { result: 'lose', moves: me.moves }; // 先走的一方先无路可走
    me.step(m.dir);
    const o = E.bestMove(ai.rows, E.PRESETS[b]);
    if (o.dir >= 0) ai.step(o.dir);
    const meHit = me.maxTile() >= target, aiHit = ai.maxTile() >= target;
    if (meHit || aiHit) return { result: meHit && aiHit ? byScore() : meHit ? 'win' : 'lose', moves: me.moves };
    if (me.over || ai.over) return { result: me.over && ai.over ? byScore() : me.over ? 'lose' : 'win', moves: me.moves };
  }
}

// 种子数写错了就报错，不能悄悄换成默认值：默认要跑二十分钟，写错的人等到的是一场没打算跑的长跑
const seeds = process.argv[2] === undefined ? 10 : Number(process.argv[2]);
if (!Number.isInteger(seeds) || seeds < 1) {
  console.error('种子数要是正整数：' + process.argv[2]);
  process.exit(1);
}
const started = Date.now();
console.log(`对决胜率：${seeds} 个种子，不带时限。每格是"先走的一方胜-负-平"，最后一行是分出胜负时的平均步数。`);
console.log('');
console.log('             ' + TARGETS.map((t) => String(t).padStart(12)).join(''));
for (const [a, b] of pairs) {
  const cells = [], steps = [];
  for (const target of TARGETS) {
    const tally = { win: 0, lose: 0, draw: 0 }, moves = [];
    for (let seed = 1; seed <= seeds; seed++) {
      const r = play(a, b, seed, target);
      tally[r.result]++;
      moves.push(r.moves);
    }
    cells.push(`${tally.win}-${tally.lose}-${tally.draw}`.padStart(12));
    steps.push(String(Math.round(moves.reduce((x, y) => x + y, 0) / moves.length)).padStart(12));
  }
  console.log((LABEL[a] + '对' + LABEL[b]).padEnd(12, '　') + cells.join(''));
  console.log('  平均步数  ' + steps.join(''));
}
console.log('');
console.log(`用时 ${Math.round((Date.now() - started) / 1000)} 秒`);
