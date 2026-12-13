/*!
 * engine.js — 2048 核心 + Expectimax AI
 *
 * 无依赖。浏览器里挂为全局 E2048，Node 里通过 module.exports 导出。
 *
 * 棋盘编码：4 行 × 16 位，每格 4 位存"指数"（0 = 空，k 表示数字 2^k）。
 * 走子和评估全部查表，搜索过程中不分配内存。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.E2048 = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const LEFT = 0, UP = 1, RIGHT = 2, DOWN = 3;
  // 格子最大存 32768。两个 32768 合并只会出现在理论上，这里只做截断保护。
  const MAX_EXP = 15;

  const now = () => performance.now();

  /* ------------------------------------------------------------------
   * 预计算表：一行 16 位共 65536 种情况，全部提前算好
   * ------------------------------------------------------------------ */
  const ROW_LEFT = new Uint16Array(65536);
  const ROW_RIGHT = new Uint16Array(65536);
  const ROW_SCORE = new Uint32Array(65536);
  const ROW_HEUR = new Float64Array(65536);
  const ROW_EMPTY = new Uint8Array(65536);
  const ROW_MOVABLE = new Uint8Array(65536);
  const ROW_SEEN = new Uint16Array(65536); // 位掩码：这一行出现过哪些指数

  const unpack = (r) => [(r >>> 12) & 15, (r >>> 8) & 15, (r >>> 4) & 15, r & 15];
  const pack = (l) => (l[0] << 12) | (l[1] << 8) | (l[2] << 4) | l[3];

  // 把一条线向左推：先靠拢，再从左到右每对只合并一次
  function slideLine(line) {
    const out = [0, 0, 0, 0];
    let gained = 0, n = 0, mergedLast = false;
    for (let i = 0; i < 4; i++) {
      const v = line[i];
      if (v === 0) continue;
      if (!mergedLast && n > 0 && out[n - 1] === v) {
        const nv = Math.min(v + 1, MAX_EXP);
        out[n - 1] = nv;
        mergedLast = true;
        gained += 2 ** nv;
      } else {
        out[n++] = v;
        mergedLast = false;
      }
    }
    return [out, gained];
  }

  /* 评估一条线：空格多、可合并的对数多、单调（大数字靠边）、小数字少，都是好事 */
  const W_BASE = 200000, W_EMPTY = 270, W_MERGE = 700, W_MONO = 47, W_SUM = 11;

  function lineHeuristic(line) {
    let empty = 0, merges = 0, prev = 0, run = 0, sumPower = 0;
    for (let i = 0; i < 4; i++) {
      const v = line[i];
      sumPower += v ** 3.5;
      if (v === 0) {
        empty++;
        continue;
      }
      if (prev === v) run++;
      else {
        if (run > 0) merges += 1 + run;
        run = 0;
        prev = v;
      }
    }
    if (run > 0) merges += 1 + run;

    let monoL = 0, monoR = 0;
    for (let i = 1; i < 4; i++) {
      const a = line[i - 1] ** 4, b = line[i] ** 4;
      if (a > b) monoL += a - b;
      else monoR += b - a;
    }
    return W_BASE + W_EMPTY * empty + W_MERGE * merges -
      W_MONO * Math.min(monoL, monoR) - W_SUM * sumPower;
  }

  for (let r = 0; r < 65536; r++) {
    const line = unpack(r);
    const [left, gained] = slideLine(line);
    const [revLeft] = slideLine([line[3], line[2], line[1], line[0]]);
    ROW_LEFT[r] = pack(left);
    ROW_RIGHT[r] = pack([revLeft[3], revLeft[2], revLeft[1], revLeft[0]]);
    ROW_SCORE[r] = gained;
    ROW_HEUR[r] = lineHeuristic(line);
    ROW_EMPTY[r] = line.filter((v) => v === 0).length;
    ROW_MOVABLE[r] = line.some((v, i) => v === 0 || (i > 0 && line[i - 1] === v)) ? 1 : 0;
    ROW_SEEN[r] = line.reduce((m, v) => m | (1 << v), 0);
  }

  /* ------------------------------------------------------------------
   * 棋盘运算
   * ------------------------------------------------------------------ */
  function transpose(rows, out) {
    const r0 = rows[0], r1 = rows[1], r2 = rows[2], r3 = rows[3];
    out[0] = (r0 & 0xf000) | ((r1 & 0xf000) >>> 4) | ((r2 & 0xf000) >>> 8) | ((r3 & 0xf000) >>> 12);
    out[1] = ((r0 & 0x0f00) << 4) | (r1 & 0x0f00) | ((r2 & 0x0f00) >>> 4) | ((r3 & 0x0f00) >>> 8);
    out[2] = ((r0 & 0x00f0) << 8) | ((r1 & 0x00f0) << 4) | (r2 & 0x00f0) | ((r3 & 0x00f0) >>> 4);
    out[3] = ((r0 & 0x000f) << 12) | ((r1 & 0x000f) << 8) | ((r2 & 0x000f) << 4) | (r3 & 0x000f);
  }

  const moveScratch = new Int32Array(4);
  const colScratch = new Int32Array(4);

  // 原地走一步，返回本步得分；这一步什么都动不了则返回 -1
  function tableMove(rows, dir) {
    let gained = 0, moved = false;
    if (dir === LEFT || dir === RIGHT) {
      const table = dir === LEFT ? ROW_LEFT : ROW_RIGHT;
      for (let i = 0; i < 4; i++) {
        const r = rows[i], n = table[r];
        rows[i] = n;
        gained += ROW_SCORE[r];
        if (n !== r) moved = true;
      }
    } else {
      transpose(rows, moveScratch);
      const table = dir === UP ? ROW_LEFT : ROW_RIGHT;
      for (let i = 0; i < 4; i++) {
        const r = moveScratch[i], n = table[r];
        moveScratch[i] = n;
        gained += ROW_SCORE[r];
        if (n !== r) moved = true;
      }
      transpose(moveScratch, rows);
    }
    return moved ? gained : -1;
  }

  // 棋盘是否还有任何合法走法
  function hasMoves(rows) {
    for (let i = 0; i < 4; i++) if (ROW_MOVABLE[rows[i]]) return true;
    transpose(rows, colScratch);
    for (let i = 0; i < 4; i++) if (ROW_MOVABLE[colScratch[i]]) return true;
    return false;
  }

  function popcount16(x) {
    x = x - ((x >>> 1) & 0x5555);
    x = (x & 0x3333) + ((x >>> 2) & 0x3333);
    return ((x + (x >>> 4)) & 0x0f0f) % 255;
  }

  /* ------------------------------------------------------------------
   * AI：expectimax 搜索
   * 轮到自己走 → 取各种走法里的最大值；
   * 随机生成新数字 → 按每种情况的出现概率加权取期望。
   * ------------------------------------------------------------------ */
  const PROB_CUTOFF = 1 / 8192; // 默认截断阈值：出现概率低于此值的分支不再展开，直接估值

  // 目标深度 = clamp(场上不同数字的种数 + offset, minDepth, maxDepth)：
  // 数字种类越多局面越危险，就搜得越深。
  // timeMs 是单步思考时限：从浅到深迭代，超时就沿用上一层已经算完的结果。
  const PRESETS = {
    fast: { id: 'fast', minDepth: 1, maxDepth: 3, offset: -5, timeMs: 8 },
    strong: { id: 'strong', minDepth: 2, maxDepth: 4, offset: -4, timeMs: 25 },
    max: { id: 'max', minDepth: 3, maxDepth: 6, offset: -3, timeMs: 120 },
  };

  // 置换表：开放寻址，按"代"作废，每步搜索不用清空
  const TT_BITS = 20, TT_SIZE = 1 << TT_BITS, TT_MASK = TT_SIZE - 1, TT_PROBES = 16;
  const ttStamp = new Uint32Array(TT_SIZE);
  const ttLo = new Int32Array(TT_SIZE);
  const ttHi = new Int32Array(TT_SIZE);
  const ttVal = new Float64Array(TT_SIZE);
  const ttDepth = new Int8Array(TT_SIZE);
  let stamp = 0, nodes = 0, deadline = Infinity, probCutoff = PROB_CUTOFF;

  const ABORT = {}; // 超时信号
  const R = new Int32Array(4); // 本步的原始棋盘
  const B = new Int32Array(4); // 搜索中的棋盘
  const evalT = new Int32Array(4); // 评估用的转置缓存

  function hashIndex(lo, hi) {
    let h = Math.imul(lo, 0x27d4eb2d) ^ Math.imul(hi ^ (lo >>> 16), 0x165667b1);
    h ^= h >>> 15;
    h = Math.imul(h, 0x2545f491);
    h ^= h >>> 13;
    return h & TT_MASK;
  }

  // 命中且剩余深度相同 → 返回值，否则 -1。
  // 不借用"搜得更深"的旧结果：同一个棋盘可能在不同层出现（一步生成 4，或两步生成两个 2 再合并），
  // 深度混用会让数值偏离 expectimax 的定义。
  function ttGet(lo, hi, depth) {
    let i = hashIndex(lo, hi);
    for (let n = 0; n < TT_PROBES; n++, i = (i + 1) & TT_MASK) {
      if (ttStamp[i] !== stamp) return -1; // 空位：后面不可能有
      if (ttLo[i] === lo && ttHi[i] === hi) return ttDepth[i] === depth ? ttVal[i] : -1;
    }
    return -1;
  }

  function ttPut(lo, hi, depth, value) {
    const home = hashIndex(lo, hi);
    let i = home, n = 0;
    for (; n < TT_PROBES; n++, i = (i + 1) & TT_MASK) {
      if (ttStamp[i] !== stamp) break; // 空位
      if (ttLo[i] === lo && ttHi[i] === hi) break; // 同一棋盘：按这次的深度覆盖
    }
    if (n === TT_PROBES) i = home; // 探测链太长：直接覆盖原位，保证均摊 O(1)
    ttStamp[i] = stamp;
    ttLo[i] = lo;
    ttHi[i] = hi;
    ttDepth[i] = depth;
    ttVal[i] = value;
  }

  function evaluate(rows) {
    transpose(rows, evalT);
    return ROW_HEUR[rows[0]] + ROW_HEUR[rows[1]] + ROW_HEUR[rows[2]] + ROW_HEUR[rows[3]] +
      ROW_HEUR[evalT[0]] + ROW_HEUR[evalT[1]] + ROW_HEUR[evalT[2]] + ROW_HEUR[evalT[3]];
  }

  // B 是刚走完一步、还没生成新数字的棋盘
  function searchChance(depth, cprob) {
    if (depth <= 0 || cprob < probCutoff) return evaluate(B);

    const r0 = B[0], r1 = B[1], r2 = B[2], r3 = B[3];
    const n = ROW_EMPTY[r0] + ROW_EMPTY[r1] + ROW_EMPTY[r2] + ROW_EMPTY[r3];
    const p = cprob / n;
    let expect = 0;
    for (let i = 0; i < 4; i++) {
      const r = B[i];
      if (r === 0xffff) continue;
      for (let shift = 12; shift >= 0; shift -= 4) {
        if ((r >>> shift) & 15) continue;
        B[i] = r | (1 << shift); // 生成 2（概率 0.9）
        expect += 0.9 * searchMax(depth - 1, p * 0.9);
        B[i] = r | (2 << shift); // 生成 4（概率 0.1）
        expect += 0.1 * searchMax(depth - 1, p * 0.1);
      }
      B[i] = r;
    }
    return expect / n;
  }

  // B 是轮到 AI 走的棋盘；无路可走时返回 0（死局最差）
  function searchMax(depth, cprob) {
    if ((++nodes & 2047) === 0 && now() > deadline) throw ABORT;
    const lo = (B[0] << 16) | B[1];
    const hi = (B[2] << 16) | B[3];
    const hit = ttGet(lo, hi, depth);
    if (hit >= 0) return hit;

    let best = 0;
    const s0 = B[0], s1 = B[1], s2 = B[2], s3 = B[3];
    for (let dir = 0; dir < 4; dir++) {
      if (tableMove(B, dir) < 0) continue;
      const v = searchChance(depth, cprob);
      if (v > best) best = v;
      B[0] = s0; B[1] = s1; B[2] = s2; B[3] = s3;
    }
    ttPut(lo, hi, depth, best);
    return best;
  }

  // 以固定深度把四个方向各搜一遍；中途超时返回 null。
  // values 记下每个方向各自的估值，走不了的方向是 -Infinity。
  function searchRoot(depth) {
    let bestDir = -1, bestVal = -Infinity;
    const values = [-Infinity, -Infinity, -Infinity, -Infinity];
    for (let dir = 0; dir < 4; dir++) {
      B.set(R);
      if (tableMove(B, dir) < 0) continue;
      let v;
      try {
        v = searchChance(depth, 1);
      } catch (e) {
        if (e !== ABORT) throw e;
        return null;
      }
      values[dir] = v;
      if (v > bestVal) {
        bestVal = v;
        bestDir = dir;
      }
    }
    return { dir: bestDir, value: bestVal, values };
  }

  const NO_MOVE = [-Infinity, -Infinity, -Infinity, -Infinity];

  // 给一个棋盘，返回 AI 认为最好的走法。不会修改传入的 rows。
  function bestMove(rows, preset) {
    const p = typeof preset === 'string' ? PRESETS[preset] : preset || PRESETS.strong;
    R.set(rows);
    let seen = 0;
    for (let i = 0; i < 4; i++) seen |= ROW_SEEN[rows[i]];
    const distinct = popcount16(seen) - 1; // 去掉"空"这一种
    const target = Math.min(p.maxDepth, Math.max(p.minDepth, distinct + p.offset));

    if (++stamp === 0) { // Uint32 回绕：把表作废一遍
      ttStamp.fill(0);
      stamp = 1;
    }
    nodes = 0;
    probCutoff = p.probCutoff ?? PROB_CUTOFF;
    const t0 = now();

    let result = { dir: -1, value: -Infinity, values: NO_MOVE }, reached = 0, iterStart = t0;
    for (let d = 1; d <= target; d++) {
      // 第 1 层永远不算超时：它只要几十微秒，却决定了"到底还能不能走"
      deadline = p.timeMs && d > 1 ? t0 + p.timeMs : Infinity;
      const r = searchRoot(d);
      if (!r) break; // 超时：沿用上一层
      result = r;
      reached = d;
      // 每深一层至少多花几倍时间，明显来不及就不开工
      const iterMs = now() - iterStart;
      iterStart = now();
      if (d < target && iterStart + iterMs * 3 > deadline) break;
    }
    return { dir: result.dir, value: result.value, values: result.values, depth: reached, target, distinct, nodes };
  }

  /* ------------------------------------------------------------------
   * 对局：带可复现的随机数，走子时顺带产出动画需要的位移信息
   * ------------------------------------------------------------------ */
  function makeRng(seed) {
    let s = seed >>> 0; // mulberry32
    const rng = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    rng.getState = () => s;
    rng.setState = (v) => { s = v >>> 0; };
    return rng;
  }

  // 以"移动方向的远端为终点"给格子编号：line 是第几条线，pos=0 是最靠近终点的一格
  function indexOf(dir, line, pos) {
    switch (dir) {
      case LEFT: return line * 4 + pos;
      case RIGHT: return line * 4 + (3 - pos);
      case UP: return pos * 4 + line;
      default: return (3 - pos) * 4 + line; // DOWN
    }
  }

  // 朴素走子（指数表示）。与 tableMove 等价，但会记录每个数字从哪走到哪。
  function moveCells(cells, dir) {
    const out = new Array(16).fill(0);
    const transitions = []; // { from, to, value, merge }
    const merges = []; // { at, value }
    let gained = 0, moved = false;

    for (let line = 0; line < 4; line++) {
      let write = 0, lastK = 0, lastAt = -1, lastMerged = false;
      for (let read = 0; read < 4; read++) {
        const from = indexOf(dir, line, read), k = cells[from];
        if (k === 0) continue;
        if (k === lastK && !lastMerged) {
          const nk = Math.min(k + 1, MAX_EXP);
          out[lastAt] = nk;
          lastK = nk;
          lastMerged = true;
          gained += 2 ** nk;
          transitions.push({ from, to: lastAt, value: 2 ** k, merge: true });
          merges.push({ at: lastAt, value: 2 ** nk });
        } else {
          const to = indexOf(dir, line, write++);
          out[to] = k;
          lastK = k;
          lastAt = to;
          lastMerged = false;
          if (to !== from) moved = true;
          transitions.push({ from, to, value: 2 ** k, merge: false });
        }
      }
    }
    return { cells: out, transitions, merges, gained, moved: moved || merges.length > 0 };
  }

  class Game {
    constructor(opts = {}) {
      this.rng = opts.rng || Math.random;
      this.rows = new Int32Array(4);
      this.score = 0;
      this.moves = 0;
      this.over = false;
      this.won = false; // 是否已经合成过 2048
      this.spawn();
      this.spawn();
    }

    cell(i) {
      return (this.rows[i >> 2] >>> ((3 - (i & 3)) * 4)) & 15;
    }

    setCell(i, k) {
      const sh = (3 - (i & 3)) * 4, r = i >> 2;
      this.rows[r] = (this.rows[r] & ~(15 << sh)) | (k << sh);
    }

    cells() {
      const out = new Array(16);
      for (let i = 0; i < 16; i++) out[i] = this.cell(i);
      return out;
    }

    maxTile() {
      let m = 0;
      for (let i = 0; i < 16; i++) if (this.cell(i) > m) m = this.cell(i);
      return 2 ** m;
    }

    // 在随机空格生成一个 2（90%）或 4（10%）
    spawn() {
      const empties = [];
      for (let i = 0; i < 16; i++) if (this.cell(i) === 0) empties.push(i);
      if (empties.length === 0) return null;
      const at = empties[Math.floor(this.rng() * empties.length)];
      const k = this.rng() < 0.9 ? 1 : 2;
      this.setCell(at, k);
      return { at, value: 2 ** k };
    }

    // 走一步。返回 null 表示对局已结束；moved=false 表示这个方向动不了
    step(dir) {
      if (this.over || dir < 0 || dir > 3) return null;
      const m = moveCells(this.cells(), dir);
      if (!m.moved) {
        return { moved: false, dir, transitions: [], merges: [], gained: 0, spawn: null, over: false, won: this.won };
      }
      let maxK = 0;
      for (let i = 0; i < 16; i++) {
        this.setCell(i, m.cells[i]);
        if (m.cells[i] > maxK) maxK = m.cells[i];
      }
      this.score += m.gained;
      this.moves++;
      if (maxK >= 11) this.won = true;

      const spawn = this.spawn();
      const full = !ROW_EMPTY[this.rows[0]] && !ROW_EMPTY[this.rows[1]] &&
        !ROW_EMPTY[this.rows[2]] && !ROW_EMPTY[this.rows[3]];
      if (full && !hasMoves(this.rows)) this.over = true;
      return { moved: true, dir, transitions: m.transitions, merges: m.merges, gained: m.gained, spawn, over: this.over, won: this.won };
    }

    snapshot() {
      return {
        rows: Array.from(this.rows),
        score: this.score,
        moves: this.moves,
        over: this.over,
        won: this.won,
        rng: this.rng.getState ? this.rng.getState() : null,
      };
    }

    restore(s) {
      this.rows.set(s.rows);
      this.score = s.score;
      this.moves = s.moves;
      this.over = s.over;
      this.won = s.won;
      if (s.rng !== null && this.rng.setState) this.rng.setState(s.rng);
    }
  }

  /* ------------------------------------------------------------------
   * 让 AI 从头打完一局（或打出 stopAt 这个数字为止），返回统计
   * ------------------------------------------------------------------ */
  function playGame(opts = {}) {
    const preset = opts.preset || 'strong';
    const stopAt = opts.stopAt || Infinity;
    const game = new Game({ rng: makeRng(opts.seed ?? 1) });
    const moveMs = []; // 每一步的思考时间
    const reach = Object.create(null); // 各数字首次出现时：已走步数、已用时间
    let nodes = 0, depthSum = 0, maxDepth = 0, timeMs = 0, lastMax = game.maxTile();

    while (!game.over) {
      const t0 = now();
      const r = bestMove(game.rows, preset);
      const ms = now() - t0;
      if (r.dir < 0) break;
      game.step(r.dir);
      nodes += r.nodes;
      depthSum += r.depth;
      if (r.depth > maxDepth) maxDepth = r.depth;
      moveMs.push(ms);
      timeMs += ms;

      const max = game.maxTile();
      if (max > lastMax) {
        for (let t = lastMax * 2; t <= max; t *= 2) reach[t] = { moves: game.moves, timeMs };
        lastMax = max;
      }
      if (opts.onMove) opts.onMove(game, r, ms);
      if (max >= stopAt) break;
    }

    const sorted = moveMs.slice().sort((a, b) => a - b);
    const pct = (q) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : 0;
    return {
      score: game.score,
      moves: game.moves,
      maxTile: game.maxTile(),
      over: game.over, // false 表示是打到 stopAt 主动停的
      nodes,
      timeMs,
      maxDepth,
      avgDepth: depthSum / Math.max(1, game.moves),
      p50Ms: pct(0.5),
      p99Ms: pct(0.99),
      worstMs: sorted.length ? sorted[sorted.length - 1] : 0,
      reach,
    };
  }

  return {
    LEFT, UP, RIGHT, DOWN, MAX_EXP, PRESETS,
    Game, makeRng, bestMove, playGame, evaluate,
    tableMove, transpose, hasMoves, moveCells, indexOf,
  };
});
