'use strict';
/* 引擎测试：npm test（node --test） */
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine.js');

/* ---------- 参考实现（指数表示，0 = 空），故意写得和引擎不一样 ---------- */

function nextIndex(i, dir) {
  const r = i >> 2, c = i & 3;
  if (dir === E.LEFT) return c > 0 ? i - 1 : -1;
  if (dir === E.RIGHT) return c < 3 ? i + 1 : -1;
  if (dir === E.UP) return r > 0 ? i - 4 : -1;
  return r < 3 ? i + 4 : -1;
}

// 像"一个数字一个数字推"那样模拟：离终点近的先走，每个数字滑到尽头，能合并就合并一次
function refMove(cells, dir) {
  const g = cells.slice(), merged = new Set();
  let gained = 0, moved = false;
  const rank = [(i) => i & 3, (i) => i >> 2, (i) => 3 - (i & 3), (i) => 3 - (i >> 2)][dir];
  const order = Array.from({ length: 16 }, (_, i) => i).sort((a, b) => rank(a) - rank(b));
  for (const i of order) {
    const k = g[i];
    if (k === 0) continue;
    let pos = i, next = nextIndex(i, dir);
    while (next >= 0 && g[next] === 0) {
      pos = next;
      next = nextIndex(next, dir);
    }
    if (next >= 0 && g[next] === k && !merged.has(next)) {
      const nk = Math.min(k + 1, E.MAX_EXP); // 与引擎的约定一致：超过 32768 截断
      g[next] = nk;
      gained += 2 ** nk;
      merged.add(next);
      g[i] = 0;
      moved = true;
    } else if (pos !== i) {
      g[pos] = k;
      g[i] = 0;
      moved = true;
    }
  }
  return moved ? { cells: g, gained } : null;
}

// 朴素的 expectimax：没有置换表、没有概率截断、没有时限
function refValue(cells, depth) {
  let best = 0;
  for (let dir = 0; dir < 4; dir++) {
    const m = refMove(cells, dir);
    if (!m) continue;
    const v = refChance(m.cells, depth);
    if (v > best) best = v;
  }
  return best;
}

function refChance(cells, depth) {
  if (depth <= 0) return E.evaluate(toRows(cells));
  const empties = [];
  for (let i = 0; i < 16; i++) if (cells[i] === 0) empties.push(i);
  let expect = 0;
  for (const i of empties) {
    const a = cells.slice();
    a[i] = 1;
    expect += 0.9 * refValue(a, depth - 1);
    const b = cells.slice();
    b[i] = 2;
    expect += 0.1 * refValue(b, depth - 1);
  }
  return expect / empties.length;
}

/* ---------- 小工具 ---------- */

function toRows(cells) {
  const rows = new Int32Array(4);
  cells.forEach((k, i) => { rows[i >> 2] |= k << ((3 - (i & 3)) * 4); });
  return rows;
}

function toCells(rows) {
  const out = new Array(16);
  for (let i = 0; i < 16; i++) out[i] = (rows[i >> 2] >>> ((3 - (i & 3)) * 4)) & 15;
  return out;
}

function randomCells(rng, filled, maxK) {
  const cells = new Array(16).fill(0);
  const idx = Array.from({ length: 16 }, (_, i) => i);
  for (let i = 15; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  for (let n = 0; n < filled; n++) cells[idx[n]] = 1 + Math.floor(rng() * maxK);
  return cells;
}

// 造一个局面受控、随机数受控的对局（构造函数会先消耗随机数，所以事后再换）
function stagedGame(rows, rng) {
  const game = new E.Game({ rng: E.makeRng(1) });
  game.rng = rng;
  game.rows.set(rows);
  return game;
}

/* ---------- 走子 ---------- */

test('行表：65536 种行向左、向右推的结果和得分与参考实现完全一致', () => {
  for (let r = 0; r < 65536; r++) {
    const cells = new Array(16).fill(0);
    cells[12] = (r >>> 12) & 15;
    cells[13] = (r >>> 8) & 15;
    cells[14] = (r >>> 4) & 15;
    cells[15] = r & 15;
    for (const dir of [E.LEFT, E.RIGHT]) {
      const rows = toRows(cells);
      const gained = E.tableMove(rows, dir);
      const ref = refMove(cells, dir);
      if (ref === null) {
        assert.equal(gained, -1, `行 ${r} 方向 ${dir}：不该有得分`);
      } else {
        assert.equal(gained, ref.gained, `行 ${r} 方向 ${dir}：得分`);
        assert.deepEqual(toCells(rows), ref.cells, `行 ${r} 方向 ${dir}：结果`);
      }
    }
  }
});

test('查表走子：随机棋盘四个方向都与参考实现一致（含上下，走转置路径）', () => {
  const rng = E.makeRng(42);
  for (let n = 0; n < 3000; n++) {
    const cells = randomCells(rng, 1 + Math.floor(rng() * 16), 1 + Math.floor(rng() * 6));
    for (let dir = 0; dir < 4; dir++) {
      const rows = toRows(cells);
      const gained = E.tableMove(rows, dir);
      const ref = refMove(cells, dir);
      if (ref === null) assert.equal(gained, -1);
      else {
        assert.equal(gained, ref.gained);
        assert.deepEqual(toCells(rows), ref.cells);
      }
    }
  }
});

test('转置：转两次回到原样，且逐格对应', () => {
  const rng = E.makeRng(7);
  for (let n = 0; n < 2000; n++) {
    const rows = toRows(randomCells(rng, 16, 8));
    const t = new Int32Array(4), back = new Int32Array(4);
    E.transpose(rows, t);
    const a = toCells(rows), b = toCells(t);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) assert.equal(b[c * 4 + r], a[r * 4 + c]);
    }
    E.transpose(t, back);
    assert.deepEqual(Array.from(back), Array.from(rows));
  }
});

test('hasMoves：与"四个方向逐个试"完全一致', () => {
  const rng = E.makeRng(99);
  for (let n = 0; n < 5000; n++) {
    const cells = randomCells(rng, 10 + Math.floor(rng() * 7), 3);
    const expected = [0, 1, 2, 3].some((d) => refMove(cells, d) !== null);
    assert.equal(E.hasMoves(toRows(cells)), expected);
  }
});

/* ---------- 对局规则 ---------- */

test('新对局：恰好两个数字，都是 2 或 4，分数为 0', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const g = new E.Game({ rng: E.makeRng(seed) });
    const tiles = g.cells().filter((k) => k > 0);
    assert.equal(tiles.length, 2);
    for (const k of tiles) assert.ok(k === 1 || k === 2, '只能是 2 或 4');
    assert.equal(g.score, 0);
    assert.equal(g.moves, 0);
    assert.equal(g.over, false);
  }
});

test('Game.step：走子结果、得分、位移记录都与参考实现一致', () => {
  const rng = E.makeRng(2024);
  for (let n = 0; n < 2000; n++) {
    const cells = randomCells(rng, 2 + Math.floor(rng() * 14), 5);
    const dir = Math.floor(rng() * 4);
    const game = stagedGame(toRows(cells), E.makeRng(n));
    const res = game.step(dir);
    const ref = refMove(cells, dir);

    if (ref === null) {
      assert.equal(res.moved, false);
      assert.equal(res.spawn, null);
      assert.equal(game.moves, 0);
      assert.equal(game.score, 0);
      continue;
    }
    assert.equal(res.moved, true);
    assert.equal(res.gained, ref.gained);
    assert.equal(game.score, ref.gained);
    assert.equal(game.moves, 1);

    // 新数字只出现在走完之后的空格；把它拿掉以后，棋盘应当正好等于参考实现的结果
    const after = toCells(game.rows);
    assert.equal(after[res.spawn.at], res.spawn.value === 2 ? 1 : 2);
    assert.equal(ref.cells[res.spawn.at], 0, '新数字只能生成在走完之后的空格');
    assert.ok(res.spawn.value === 2 || res.spawn.value === 4);
    const rebuilt = after.slice();
    rebuilt[res.spawn.at] = 0;
    assert.deepEqual(rebuilt, ref.cells);

    // 位移记录能还原出走子后的棋盘
    const layout = new Array(16).fill(0);
    for (const t of res.transitions) {
      assert.equal(2 ** cells[t.from], t.value, '位移记录里的数字应等于原格子的数字');
      if (!t.merge) layout[t.to] = cells[t.from];
    }
    for (const m of res.merges) layout[m.at] = Math.log2(m.value);
    assert.deepEqual(layout, ref.cells);
    assert.equal(res.merges.reduce((s, m) => s + m.value, 0), ref.gained, '合并产生的数字之和等于得分');
  }
});

test('生成概率：4 约占 10%，且从不出现在已有数字的格子上', () => {
  const rng = E.makeRng(555);
  let fours = 0, total = 0;
  for (let n = 0; n < 400; n++) {
    const g = new E.Game({ rng });
    while (!g.over) {
      const res = g.step(Math.floor(rng() * 4));
      if (res && res.moved) {
        total++;
        if (res.spawn.value === 4) fours++;
      }
    }
  }
  const ratio = fours / total;
  assert.ok(ratio > 0.08 && ratio < 0.12, `4 的比例应为 10% 左右，实测 ${(ratio * 100).toFixed(1)}%`);
});

test('死局判定：走完并生成新数字后，填满且无法合并才算结束', () => {
  //    2  4  8  _          2  4  8  4
  //    4  8 16  4    上    4  8 16  8     右下角生成 2：全盘没有相邻相等的数字 → 死局
  //    8 16 32  8   →     8 16 32 16     右下角生成 4：和左边的 4 可以合并   → 继续
  //   16 32  4 16         16 32  4  _
  const board = [1, 2, 3, 0, 2, 3, 4, 2, 3, 4, 5, 3, 4, 5, 2, 4];

  // 随机数依次决定：生成在第几个空格（只有一个空格，0.5 → 第 0 个）、生成的值（0.5 → 2）
  const dead = stagedGame(toRows(board), () => 0.5);
  const res = dead.step(E.UP);
  assert.equal(res.moved, true);
  assert.deepEqual(dead.cells(), [1, 2, 3, 2, 2, 3, 4, 3, 3, 4, 5, 4, 4, 5, 2, 1]);
  assert.equal(E.hasMoves(dead.rows), false);
  assert.equal(dead.over, true);
  assert.equal(dead.step(E.LEFT), null, '结束后不能再走');

  // 同一个局面，随机数给出 4（0.95 ≥ 0.9），就还有得走
  const alive = stagedGame(toRows(board), () => 0.95);
  assert.equal(alive.step(E.UP).moved, true);
  assert.deepEqual(alive.cells(), [1, 2, 3, 2, 2, 3, 4, 3, 3, 4, 5, 4, 4, 5, 2, 2]);
  assert.equal(alive.over, false, '生成 4 之后还能和左边的 4 合并');
});

test('死局判定：棋盘填满但仍可合并时对局继续', () => {
  const board = [2, 2, 1, 4, 4, 1, 2, 8, 8, 2, 1, 4, 4, 1, 2, 1];
  const game = stagedGame(toRows(board), () => 0);
  assert.equal(game.over, false);
  assert.equal(E.hasMoves(game.rows), true, '满盘，但第一行开头两个 4 可以合并');
  assert.equal(game.step(E.LEFT).moved, true);
  // 合并出的 8、2、16 靠左，空出的格子（下标 3）里生成一个 2
  assert.deepEqual(game.cells(), [3, 1, 4, 1, 4, 1, 2, 8, 8, 2, 1, 4, 4, 1, 2, 1]);
  assert.equal(game.over, false, '第二列开头两个 2 仍然可以合并');
});

/* ---------- 可复现 ---------- */

test('随机数：同一种子走出完全相同的对局；快照能精确回退', () => {
  // 关掉时限再比：带时限的搜索走到哪一层取决于当次的耗时，机器一忙两局就会走岔，那不是随机数的锅。
  // 时限本身另有测试（再紧也一定给出合法走法）。
  const fixed = { ...E.PRESETS.fast, timeMs: 0 };
  const play = (game, n, preset) => {
    const out = [];
    for (let i = 0; i < n && !game.over; i++) {
      const dir = E.bestMove(game.rows, preset).dir;
      game.step(dir);
      out.push(dir + ':' + Array.from(game.rows).join(','));
    }
    return out;
  };
  const a = new E.Game({ rng: E.makeRng(31337) });
  const b = new E.Game({ rng: E.makeRng(31337) });
  const traceA = play(a, 400, fixed);
  const traceB = play(b, 400, fixed);
  assert.deepEqual(traceA, traceB);
  assert.equal(a.score, b.score);

  // 回退后再走同样的步数，应当和没回退过一模一样
  const snap = a.snapshot();
  const fork = a.snapshot();
  play(a, 60, fixed);
  const ahead = Array.from(a.rows).join(',') + '|' + a.score + '|' + a.moves;
  a.restore(snap);
  assert.deepEqual(Array.from(a.rows), fork.rows);
  assert.equal(a.score, fork.score);
  assert.equal(a.moves, fork.moves);
  play(a, 60, fixed);
  assert.equal(Array.from(a.rows).join(',') + '|' + a.score + '|' + a.moves, ahead);
});

test('bestMove：不修改传入的棋盘', () => {
  const rng = E.makeRng(5);
  for (let n = 0; n < 50; n++) {
    const rows = toRows(randomCells(rng, 6 + Math.floor(rng() * 8), 6));
    const copy = Array.from(rows);
    E.bestMove(rows, 'strong');
    assert.deepEqual(Array.from(rows), copy);
  }
});

/* ---------- 搜索 ---------- */

test('搜索：带置换表/迭代加深的引擎，与朴素 expectimax 的数值一致', () => {
  const near = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  const rng = E.makeRng(2026);
  for (const [depth, boards] of [[1, 30], [2, 20], [3, 6]]) {
    for (let n = 0; n < boards; n++) {
      const cells = randomCells(rng, 7 + Math.floor(rng() * 4), 5);
      const rows = toRows(cells);
      const expected = refValue(cells, depth);

      // 关掉概率截断：必须和参考实现逐位一致（在浮点误差内）
      const exact = { minDepth: depth, maxDepth: depth, offset: 0, timeMs: 0, probCutoff: 0 };
      const r = E.bestMove(rows, exact);
      assert.ok(near(r.value, expected), `深度 ${depth}：引擎 ${r.value}，参考 ${expected}`);
      assert.equal(r.depth, depth, '没有时限时应当搜满目标深度');
      if (r.dir < 0) assert.equal(expected, 0, '只有死局才没有走法');
      else assert.notEqual(refMove(cells, r.dir), null, '返回的必须是合法走法');

      // 每个方向各自的估值：能走的等于参考实现对那个方向的估值，走不了的是 -Infinity
      for (let dir = 0; dir < 4; dir++) {
        const m = refMove(cells, dir);
        if (m === null) assert.equal(r.values[dir], -Infinity, `方向 ${dir} 走不了，应当是 -Infinity`);
        else assert.ok(near(r.values[dir], refChance(m.cells, depth)), `方向 ${dir} 的估值`);
      }
      assert.ok(near(r.value, Math.max(...r.values)), '最好方向的估值是四个方向里最大的');

      // 深度 ≤ 2 时概率截断不可能触发（概率乘积远高于 1/8192），默认设置也必须一致
      if (depth <= 2) {
        const d = E.bestMove(rows, { ...exact, probCutoff: undefined });
        assert.ok(near(d.value, expected), `深度 ${depth}（默认截断）：引擎 ${d.value}，参考 ${expected}`);
      }
    }
  }
});

test('时限：再紧的时限也一定给出合法走法；死局才返回 -1', () => {
  const rng = E.makeRng(77);
  const tiny = { minDepth: 8, maxDepth: 8, offset: 0, timeMs: 0.001 };
  for (let n = 0; n < 100; n++) {
    const cells = randomCells(rng, 4 + Math.floor(rng() * 9), 7);
    const r = E.bestMove(toRows(cells), tiny);
    assert.ok(r.depth >= 1, '第 1 层不能被时限打断');
    if (E.hasMoves(toRows(cells))) assert.notEqual(refMove(cells, r.dir), null);
    else assert.equal(r.dir, -1);
  }
  const dead = [1, 2, 1, 2, 2, 1, 2, 1, 1, 2, 1, 2, 2, 1, 2, 1];
  const none = E.bestMove(toRows(dead), 'max');
  assert.equal(none.dir, -1);
  assert.deepEqual(none.values, [-Infinity, -Infinity, -Infinity, -Infinity], '死局的四个方向都走不了');
});

test('AI 整局表现：快速档用固定种子打到 2048', () => {
  const r = E.playGame({ preset: 'fast', seed: 12345, stopAt: 2048 });
  assert.ok(r.maxTile >= 2048, `最大数字只有 ${r.maxTile}`);
  assert.equal(r.over, false, '应当是主动停在 2048，而不是死局');
  assert.ok(r.moves > 300 && r.moves < 2500, `到 2048 用了 ${r.moves} 步，不合常理`);
});
