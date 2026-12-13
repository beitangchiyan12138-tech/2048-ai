#!/usr/bin/env node
'use strict';
/*
 * 跑分：多线程并行让 AI 打完整局，统计各数字的达成率、步数和耗时。
 *
 *   node bench.js                               三档棋力各打 24 局，打到 16384 或死局
 *   node bench.js --preset strong --games 60    只跑一档
 *   node bench.js --stop 0                      一直打到死局
 *   node bench.js --custom t1:3,6,-3,120        自定义：名字:最小深度,最大深度,偏移,单步时限ms
 */
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const os = require('node:os');
const E = require('./engine.js');

if (!isMainThread) {
  const { preset, seed, stopAt } = workerData;
  parentPort.postMessage(E.playGame({ preset, seed, stopAt }));
} else {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}

function parseArgs(argv) {
  const a = { preset: Object.keys(E.PRESETS), games: 24, stop: 16384, workers: 0, seed: 1000, custom: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--preset': a.preset = v.split(','); i++; break;
      case '--games': a.games = Number(v); i++; break;
      case '--stop': a.stop = Number(v); i++; break;
      case '--workers': a.workers = Number(v); i++; break;
      case '--seed': a.seed = Number(v); i++; break;
      case '--custom': a.custom.push(v); i++; break;
      default: throw new Error('不认识的参数：' + k);
    }
  }
  return a;
}

function parseCustom(spec) {
  const m = /^([a-zA-Z0-9_-]+):(-?\d+),(-?\d+),(-?\d+),(\d+)$/.exec(spec);
  if (!m) throw new Error('自定义格式应为 名字:最小深度,最大深度,偏移,时限ms，收到：' + spec);
  return {
    id: m[1], minDepth: Math.max(1, +m[2]), maxDepth: +m[3], offset: +m[4], timeMs: +m[5],
  };
}

// 轮流开线程，每个线程打完一局再领下一局
async function runJobs(jobs, width, onDone) {
  let next = 0;
  const lane = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      const result = await new Promise((resolve, reject) => {
        const w = new Worker(__filename, { workerData: job });
        w.once('message', resolve);
        w.once('error', reject);
      });
      onDone(job, result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, lane));
}

const fmt = (n) => Math.round(n).toLocaleString('en-US');
const pct = (x) => (x * 100).toFixed(x > 0 && x < 0.1 ? 1 : 0) + '%';
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

function summarize(preset, rs) {
  const tiles = [2048, 4096, 8192, 16384, 32768];
  const rate = {}, to2048 = { moves: [], timeMs: [] };
  for (const t of tiles) rate[t] = rs.filter((r) => r.reach[t]).length / rs.length;
  for (const r of rs) if (r.reach[2048]) {
    to2048.moves.push(r.reach[2048].moves);
    to2048.timeMs.push(r.reach[2048].timeMs);
  }
  return {
    id: preset.id, n: rs.length,
    avgScore: mean(rs.map((r) => r.score)), medScore: median(rs.map((r) => r.score)),
    rate, to2048,
    msPerMove: mean(rs.map((r) => r.timeMs / r.moves)),
    p99: mean(rs.map((r) => r.p99Ms)),
    worst: Math.max(...rs.map((r) => r.worstMs)),
    nodesPerSec: rs.reduce((a, r) => a + r.nodes, 0) / rs.reduce((a, r) => a + r.timeMs, 0) * 1000,
    avgDepth: mean(rs.map((r) => r.avgDepth)), maxDepth: Math.max(...rs.map((r) => r.maxDepth)),
    died: rs.filter((r) => r.over).length,
  };
}

function describe(p) {
  return `深度 clamp(数字种类${p.offset >= 0 ? '+' : '−'}${Math.abs(p.offset)}, ${p.minDepth}..${p.maxDepth})，单步时限 ${p.timeMs}ms`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const presets = [
    ...args.preset.filter((id) => id !== 'none').map((id) => {
      if (!E.PRESETS[id]) throw new Error('没有这档棋力：' + id);
      return E.PRESETS[id];
    }),
    ...args.custom.map(parseCustom),
  ];
  const stopAt = args.stop > 0 ? args.stop : Infinity;
  const workers = args.workers || Math.max(1, Math.min(args.games * presets.length, os.cpus().length - 2));
  const jobs = [];
  if (presets.length === 0) throw new Error('至少指定一档棋力（--preset 或 --custom）');
  // 各档交替排队，让每个线程分到的快局和慢局差不多多
  for (let i = 0; i < args.games; i++) {
    for (const preset of presets) jobs.push({ preset, seed: args.seed + i, stopAt });
  }

  console.log(`CPU：${os.cpus()[0].model.trim()}（${os.cpus().length} 线程）  Node ${process.version}`);
  console.log(`每档 ${args.games} 局，${stopAt === Infinity ? '打到死局' : '打出 ' + stopAt + ' 或死局'}，${workers} 线程并行\n`);

  const t0 = Date.now();
  const results = new Map(presets.map((p) => [p.id, []]));
  const done = new Map(presets.map((p) => [p.id, 0]));
  await runJobs(jobs, workers, (job, r) => {
    results.get(job.preset.id).push(r);
    const id = job.preset.id;
    done.set(id, done.get(id) + 1);
    process.stderr.write(`\r${id} ${done.get(id)}/${args.games}  `);
  });
  const wall = (Date.now() - t0) / 1000;
  process.stderr.write('\r'.padEnd(40) + '\r');

  const rows = [];
  for (const p of presets) {
    const s = summarize(p, results.get(p.id));
    rows.push(s);
    const r = s.rate;
    console.log(`■ ${s.id}  ${describe(p)}`);
    console.log(`  ${s.n} 局 · 平均分 ${fmt(s.avgScore)} · 中位数 ${fmt(s.medScore)} · 打到死局 ${s.died} 局`);
    console.log(`  达成率  2048 ${pct(r[2048]).padStart(4)}   4096 ${pct(r[4096]).padStart(4)}   8192 ${pct(r[8192]).padStart(4)}   16384 ${pct(r[16384]).padStart(4)}   32768 ${pct(r[32768]).padStart(4)}`);
    if (s.to2048.moves.length) {
      console.log(`  首次 2048：平均 ${fmt(mean(s.to2048.moves))} 步，思考时间累计 ${(mean(s.to2048.timeMs) / 1000).toFixed(1)} 秒`);
    }
    console.log(`  每步耗时：平均 ${s.msPerMove.toFixed(1)}ms · 99 分位 ${s.p99.toFixed(0)}ms · 最慢 ${s.worst.toFixed(0)}ms`);
    console.log(`  搜索速度 ${(s.nodesPerSec / 1e6).toFixed(1)}M 节点/秒 · 平均深度 ${s.avgDepth.toFixed(2)}（最深 ${s.maxDepth}）\n`);
  }

  console.log('汇总');
  console.log('棋力      平均分      2048   4096   8192  16384  每步ms  节点/秒');
  for (const s of rows) {
    const r = s.rate;
    console.log(
      s.id.padEnd(10) + fmt(s.avgScore).padStart(9) + '  ' +
      [r[2048], r[4096], r[8192], r[16384]].map((x) => pct(x).padStart(5)).join('  ') +
      s.msPerMove.toFixed(1).padStart(8) + (s.nodesPerSec / 1e6).toFixed(1).padStart(8),
    );
  }
  console.log(`\n总用时 ${wall.toFixed(0)} 秒`);
}
