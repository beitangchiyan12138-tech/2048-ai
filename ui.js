(() => {
  'use strict';
  const E = window.E2048;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const fmt = (n) => n.toLocaleString('en-US');
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ARROWS = ['←', '↑', '→', '↓'];
  const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

  /* ---------- 选项 ---------- */
  const SPEEDS = [
    { id: 'slow', label: '慢', wait: 420, anim: 170 },
    { id: 'normal', label: '中', wait: 140, anim: 120 },
    { id: 'fast', label: '快', wait: 25, anim: 30 },
    { id: 'turbo', label: '极速', wait: 0, anim: 0 },
  ];
  // AI 连着走时每一步的节奏：等"速度"规定的间隔；有动画的话，还要等它放完再留一小段安静时间。
  // 不这样的话（快速档的间隔比动画还短）下一步会在上一步收尾之前开始，动画每次都被掐断，
  // 画面上就没有一个时刻是"这一步放完了"的样子。极速档没有动画，不多等。
  const SETTLE_GAP = 20;
  const pace = (view, wait) =>
    Promise.all([sleep(wait), view.whenSettled().then((anim) => sleep(anim > 0 ? SETTLE_GAP : 0))]);
  // 说明里的数字来自 bench.js 的实测（每档 24 局，见 bench-results.txt），换台机器会有出入
  const LEVELS = [
    { id: 'fast', label: '快速', note: '每步约 3ms；92% 能合成 2048' },
    { id: 'strong', label: '均衡', note: '每步约 13ms；2048 全成，83% 到 8192' },
    { id: 'max', label: '最强', note: '每步约 65ms；96% 到 8192，67% 到 16384' },
  ];
  // 对决先合成哪个数算赢。说明里的步数和胜负来自 tools/duel-rate.js（10 个种子，不带时限）：
  // 目标越小一局越短，但越看手气；到 2048 棋力差距才明显。
  const TARGETS = [512, 1024, 2048].map((n) => ({
    id: String(n), value: n, label: fmt(n),
    note: { 512: '平均 250 步见分晓，比较看手气', 1024: '平均 480 步见分晓', 2048: '平均 950 步见分晓，最见真功夫' }[n],
  }));
  const PILOTS = [{ id: 'human', label: '我来' }, ...LEVELS.map((l) => ({ id: l.id, label: l.label }))];
  const byId = (list, id) => list.find((x) => x.id === id) || null;

  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem('2048ai.' + key);
        return v === null ? fallback : JSON.parse(v);
      } catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('2048ai.' + key, JSON.stringify(value)); } catch { /* 存不了就算了 */ }
    },
  };

  const state = {
    mode: params.get('mode') === 'duel' ? 'duel' : 'solo',
    speed: byId(SPEEDS, params.get('speed')) || SPEEDS[1],
    level: byId(LEVELS, params.get('level')) || LEVELS[1], // 经典模式里 AI 和教练的棋力
    foe: byId(LEVELS, params.get('foe')) || LEVELS[1], // 对决：对手的棋力
    pilot: byId(PILOTS, params.get('pilot')) || PILOTS[0], // 对决：我方由谁来下
    target: byId(TARGETS, params.get('target')) || byId(TARGETS, '2048'), // 对决：先合成这个数的赢
    best: store.get('best', 0),
    record: store.get('record', null),
    duelRecord: store.get('duelRecord', {}),
    coach: params.has('coach') || store.get('coach', false),
    sound: store.get('sound', true),
  };

  /* ---------- 点评的分寸 ---------- */
  // 下面的阈值来自对 2000 个局面的统计（搜索深度 3，比较的是估值的相对差距）：
  //   最好与次好方向的差距：中位数 0.062%，90 分位 0.39%
  //   随机走一个合法方向的损失：中位数 0.20%，75 分位 1.06%
  //   走最差方向的损失：中位数 1.47%
  const TIE = 0.0002; // 差距小于它：两个方向难分高下
  const SURE = 0.004; // 差距大于它：这一步很明确
  const SMALL_LOSS = 0.003; // 亏得不超过它：差不多
  const BIG_LOSS = 0.015; // 亏得超过它：亏大了

  // 用 preset 给"走之前的棋盘"打分，算出走 dir 比最好的方向亏了多少（相对值）
  function review(rowsBefore, dir, preset) {
    const r = E.bestMove(rowsBefore, preset);
    const mine = r.values[dir];
    return { r, loss: mine === -Infinity ? Infinity : (r.value - mine) / r.value };
  }

  const emptyCount = (game) => game.cells().filter((k) => k === 0).length;

  // AI 自己走完一步之后说的话。大多数时候闭嘴，只在值得一提的时候开口。
  function aiThought(r, game, gainedTile) {
    const legal = r.values.filter((v) => v > -Infinity).sort((a, b) => b - a);
    const gap = legal.length >= 2 ? (legal[0] - legal[1]) / legal[0] : Infinity;
    const empties = emptyCount(game);
    if (gainedTile >= 128) return { text: `合成 ${fmt(gainedTile)}，继续。`, force: true };
    if (legal.length === 1) return { text: '只有一条路，没得选。' };
    if (empties <= 2) return { text: `只剩 ${empties} 个空格了，这几步得当心。` };
    if (r.depth < r.target) return { text: `这步没算完，只算了 ${r.depth} 层，先这么走。` };
    if (gap < TIE) return { text: `两个方向难分高下……就${ARROWS[r.dir]}吧。` };
    if (gap > SURE) return { text: `这步很明确：${ARROWS[r.dir]}。` };
    return null;
  }

  // 人走完一步之后说的话。streak 是连续和 AI 想到一块的步数。
  function onHumanMove({ r, loss }, streak) {
    if (loss === Infinity) return { text: '这个方向动不了。' };
    if (loss <= TIE) {
      if (streak >= 5 && streak % 5 === 0) return { text: `连着 ${streak} 步和我想的一样，有点东西。`, force: true };
      return Math.random() < 0.12 ? { text: pick(['嗯，我也是这么走的。', '这步不错。', '跟我想的一样。']) } : null;
    }
    const better = `换我会走${ARROWS[r.dir]}`;
    if (loss <= SMALL_LOSS) return Math.random() < 0.4 ? { text: `差不多，不过${better}。` } : null;
    if (loss <= BIG_LOSS) return { text: `${better}，这步有点亏。` };
    return { text: `${better}，这步亏大了。`, force: true };
  }

  /* ---------- 音效（WebAudio 现场合成，没有音频文件） ---------- */
  const sfx = (() => {
    let ctx = null, out = null;
    const api = {
      on: state.sound,
      // 浏览器规定用户操作过页面之后才能出声，所以每次按键和点击都试着解锁一下
      unlock() {
        if (!api.on) return;
        if (!ctx) {
          const AC = window.AudioContext || window.webkitAudioContext;
          if (!AC) return;
          ctx = new AC();
          out = ctx.createGain();
          out.gain.value = 0.7;
          out.connect(ctx.destination);
        }
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      },
      tone(freq, { type = 'sine', dur = 0.1, gain = 0.2, at = 0, slide = 1 } = {}) {
        if (!api.on || !ctx || ctx.state !== 'running') return;
        const t = ctx.currentTime + at;
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = type;
        o.frequency.setValueAtTime(freq, t);
        o.frequency.exponentialRampToValueAtTime(Math.max(30, freq * slide), t + dur);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        o.connect(g);
        g.connect(out);
        o.start(t);
        o.stop(t + dur + 0.03);
      },
      move() { api.tone(240, { type: 'triangle', dur: 0.06, gain: 0.07, slide: 0.7 }); },
      reply() { api.tone(180, { type: 'triangle', dur: 0.05, gain: 0.04, slide: 0.8 }); },
      deny() { api.tone(110, { type: 'square', dur: 0.07, gain: 0.035, slide: 0.8 }); },
      // 合成的数字越大，音越高；at 用来把一步里的几次合并错开
      merge(k, at = 0) {
        if (!Number.isFinite(k)) return;
        const f = 196 * 2 ** ((Math.min(k, 14) - 3) / 4);
        api.tone(f, { type: 'sine', dur: 0.12, gain: 0.2, at, slide: 1.5 });
        if (k >= 7) api.tone(f * 1.5, { type: 'triangle', dur: 0.16, gain: 0.1, at: at + 0.03, slide: 1.25 });
      },
      fanfare() { [523, 659, 784, 1047].forEach((f, i) => api.tone(f, { type: 'triangle', dur: 0.22, gain: 0.16, at: i * 0.09 })); },
      win() { [392, 523, 659, 784, 1047, 1319].forEach((f, i) => api.tone(f, { type: 'triangle', dur: 0.26, gain: 0.15, at: i * 0.1 })); },
      lose() {
        api.tone(220, { type: 'sawtooth', dur: 0.3, gain: 0.07, slide: 0.6 });
        api.tone(165, { type: 'sawtooth', dur: 0.45, gain: 0.07, at: 0.22, slide: 0.6 });
      },
    };
    return api;
  })();

  function playSounds(result) {
    sfx.move();
    result.merges.forEach((m, i) => sfx.merge(Math.log2(m.value), i * 0.04));
  }

  /* ---------- 棋盘 ---------- */
  const tileClass = (v) => (v <= 16384 ? 't' + v : 'tbig');
  const digitClass = (v) => 'd' + Math.min(String(v).length, 6);

  class BoardView {
    // buttons：结算卡片上的按钮 [{ label, primary, hidden, always, onclick }]。
    // 第一个按钮是"继续下"的意思，只在 canContinue 时出现；写了 always 的不受这个限制。
    constructor(board, buttons) {
      board.innerHTML = '<div class="grid"></div><div class="tiles"></div><div class="fx"></div>' +
        '<div class="combo"></div><div class="toast"></div>' +
        '<div class="overlay"><div class="tag"></div><div class="dialog"><h2></h2><p></p><div class="row"></div></div></div>';
      this.board = board;
      this.layer = board.querySelector('.tiles');
      this.fx = board.querySelector('.fx');
      this.toastEl = board.querySelector('.toast');
      this.comboEl = board.querySelector('.combo');
      this.overlayEl = board.querySelector('.overlay');
      this.tagEl = board.querySelector('.tag');
      this.dTitle = board.querySelector('.dialog h2');
      this.dText = board.querySelector('.dialog p');
      this.defs = buttons;
      this.buttons = buttons.map((b) => {
        const el = document.createElement('button');
        el.className = 'btn' + (b.primary ? ' primary' : '');
        el.textContent = b.label;
        el.hidden = !!b.hidden;
        el.onclick = b.onclick;
        board.querySelector('.row').appendChild(el);
        return el;
      });
      this.tiles = new Array(16).fill(null); // 每个格子上的数字块元素
      this.timer = 0;
      this.finish = null; // 上一步动画结束时要做的收尾
      this.waiters = []; // 等这一步动画放完的回调（AI 连着走的时候用）
      const grid = board.querySelector('.grid');
      for (let i = 0; i < 16; i++) {
        const el = document.createElement('i');
        el.style.translate = this.pos(i);
        grid.appendChild(el);
      }
    }

    pos(i) {
      const c = i & 3, r = i >> 2;
      return `calc(${c} * (var(--unit) + var(--gap))) calc(${r} * (var(--unit) + var(--gap)))`;
    }

    make(i, value, cls) {
      const el = document.createElement('div');
      el.className = `tile ${cls} ${tileClass(value)} ${digitClass(value)}`;
      el.textContent = value;
      el.style.translate = this.pos(i);
      this.layer.appendChild(el);
      return el;
    }

    // 把没放完的动画立刻放到结束状态，保证画面和对局状态一致
    finalize() {
      clearTimeout(this.timer);
      const f = this.finish;
      this.finish = null;
      if (f) f();
      const waiting = this.waiters;
      this.waiters = [];
      for (const res of waiting) res(this.settledAnim);
    }

    // 上一步动画（合并收尾、新数字）放完之后兑现，给出那一步的动画时长；没有动画在放就立刻兑现
    whenSettled() {
      if (!this.finish) return Promise.resolve(0);
      return new Promise((res) => this.waiters.push(res));
    }

    reset(game) {
      this.finalize();
      this.layer.replaceChildren();
      this.fx.replaceChildren();
      this.tiles.fill(null);
      for (let i = 0; i < 16; i++) {
        const k = game.cell(i);
        if (k) this.tiles[i] = this.make(i, 2 ** k, 'spawn');
      }
      this.close();
    }

    // fx=false 时只做滑动，不放粒子、震屏和连合提示（极速模式下用）
    show(result, anim, fx = true) {
      this.finalize();
      this.board.classList.toggle('no-anim', anim <= 0);
      this.board.style.setProperty('--dur', anim + 'ms');
      const fancy = fx && anim > 0;

      const merges = []; // [被吃掉的块, 留下来的块]，顺序与 result.merges 一致
      for (const t of result.transitions) {
        const el = this.tiles[t.from];
        this.tiles[t.from] = null;
        el.style.translate = this.pos(t.to);
        if (t.merge) merges.push([el, this.tiles[t.to]]);
        else this.tiles[t.to] = el;
      }

      const done = () => {
        for (const m of result.merges) {
          const [gone, keep] = merges.shift();
          gone.remove();
          keep.textContent = m.value;
          keep.className = `tile pop ${tileClass(m.value)} ${digitClass(m.value)}`;
          if (fancy) {
            if (m.value >= 128) keep.classList.add('pop-big');
            if (m.value >= 512) this.burst(m.at, m.value);
            if (m.value >= 1024) this.shake();
          }
        }
        const s = result.spawn;
        if (s) this.tiles[s.at] = this.make(s.at, s.value, 'spawn');
        if (fancy && result.merges.length >= 2) this.combo(result.merges.length);
      };
      if (anim > 0) {
        this.finish = done;
        this.timer = setTimeout(() => this.finalize(), anim); // 由 finalize 统一清引用，收尾只做一次
        this.settledAnim = anim;
      } else {
        done();
      }
    }

    shake() {
      this.board.classList.remove('shake');
      void this.board.offsetWidth; // 重新触发动画
      this.board.classList.add('shake');
    }

    // 从某个格子里溅出几粒小火花，颜色跟数字块一样。飞多远是随机的，但要飞得出放大中的数字块
    burst(i, value) {
      for (let n = 0; n < 10; n++) {
        const a = Math.random() * Math.PI * 2, d = 0.55 + Math.random() * 0.75;
        const p = document.createElement('i');
        p.className = tileClass(value);
        p.style.translate = this.pos(i);
        p.style.setProperty('--dx', (Math.cos(a) * d).toFixed(2));
        p.style.setProperty('--dy', (Math.sin(a) * d).toFixed(2));
        p.addEventListener('animationend', () => p.remove());
        this.fx.appendChild(p);
      }
    }

    combo(n) {
      const el = this.comboEl;
      el.textContent = n >= 3 ? '三连合！' : '双合！';
      el.classList.remove('show');
      void el.offsetWidth;
      el.classList.add('show');
    }

    toast(msg) {
      const el = this.toastEl;
      el.textContent = msg;
      el.classList.remove('show');
      void el.offsetWidth;
      el.classList.add('show');
    }

    // kind：'win' / 'lose' / ''，决定标题颜色；canContinue：要不要显示第一个按钮
    dialog(title, text, kind = '', canContinue = false) {
      this.overlayEl.classList.remove('as-tag');
      this.dTitle.textContent = title;
      this.dTitle.className = kind;
      this.dText.textContent = text;
      if (this.buttons[0]) this.buttons[0].hidden = !canContinue && !this.defs[0].always;
      this.overlayEl.classList.add('show');
    }

    tag(text) {
      this.tagEl.textContent = text;
      this.overlayEl.classList.add('as-tag', 'show');
    }

    close() {
      this.overlayEl.classList.remove('show');
    }
  }

  function createBoard(el, buttons) {
    return new BoardView(el, buttons);
  }

  const views = { solo: null, me: null, ai: null };

  /* ---------- AI 的想法：四个方向各一根条 ---------- */
  function buildMind(el) {
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'AI 的想法';
    const dirs = document.createElement('div');
    dirs.className = 'dirs';
    for (const a of ARROWS) {
      dirs.insertAdjacentHTML('beforeend',
        `<div class="dir" title=""><div class="track"><i class="fill"></i></div><span class="arrow">${a}</span></div>`);
    }
    el.prepend(title, dirs);
    return { root: el, dirs: [...dirs.children] };
  }

  const minds = { solo: null, me: null, ai: null };

  class Mind {
    constructor(el) {
      const m = buildMind(el);
      this.root = m.root;
      this.dirs = m.dirs;
      this.clear();
    }

    clear() {
      this.root.classList.add('idle');
      for (const el of this.dirs) {
        el.classList.remove('pick', 'dead');
        el.style.setProperty('--v', 0);
        el.title = '';
      }
    }

    // 四根条按"最差到最好"拉开。真实的差距通常不到千分之几，直接按数值画是看不出来的，
    // 所以这里画的是相对排序，鼠标悬停才显示真实差了多少。
    update(values, chosen) {
      this.root.classList.remove('idle');
      const legal = values.filter((v) => v > -Infinity);
      const max = Math.max(...legal), min = Math.min(...legal);
      this.dirs.forEach((el, d) => {
        const v = values[d];
        el.classList.toggle('dead', v === -Infinity);
        el.classList.toggle('pick', d === chosen);
        if (v === -Infinity) {
          el.style.setProperty('--v', 0);
          el.title = `${ARROWS[d]} 走不了`;
          return;
        }
        el.style.setProperty('--v', Math.round(max === min ? 100 : 18 + 82 * (v - min) / (max - min)));
        el.title = d === chosen ? `${ARROWS[d]}：选了这个方向` : `${ARROWS[d]}：比最好的差 ${((max - v) / max * 100).toFixed(2)}%`;
      });
    }
  }

  /* ---------- AI 的一句话 ---------- */
  let saidAt = 0;
  let holdUntil = 0; // 有一条提示正停留着让人读，到这个时刻之前普通的点评不往外冒
  // hold：这条话在气泡里至少停留多少毫秒（设置改动的提示用，不然下一步的点评马上就把它冲掉了）
  function say(msg, force = false, who = 'AI 说', hold = 0) {
    const now = performance.now();
    if (now < holdUntil && !hold) return;
    if (!force && now - saidAt < 1400) return; // 话别说太密
    if (hold) holdUntil = now + hold;
    saidAt = now;
    const el = state.mode === 'duel' ? $('say-duel') : $('say-solo');
    // AI 之间对决时人只是看着，署名用"观战"
    const speaker = who === 'AI 说' && state.mode === 'duel' && duel.pilot !== 'human' ? '观战' : who;
    el.querySelector('.who').textContent = speaker;
    const text = el.querySelector('.text');
    text.textContent = msg.text ?? msg;
    el.classList.remove('flash');
    void el.offsetWidth;
    el.classList.add('flash');
  }

  // 新开一局：气泡从头开始，之前停留着的提示让位
  function freshSay() { holdUntil = 0; }
  const SOLO_SAY_OFF = '打开「教练」，我会一边看你下，一边说说我怎么想。';
  const SOLO_SAY_ON = '你走，我看着。每走一步我都说说我怎么想。';

  function pulse(el) {
    el.classList.remove('tick');
    void el.offsetWidth; // 重新触发动画
    el.classList.add('tick');
  }

  function randomSeed() {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] % 1000000;
  }

  // 种子写在棋盘下面。经典模式是一局的种子；对决模式两边共用一个，也就是同一串随机数
  function showSeed(s, duelMode) {
    $('seed-label').textContent = duelMode ? '两边共用的随机种子' : '本局随机种子';
    $('seed').textContent = s;
  }

  /* ==========================================================
   * 经典模式：自己玩，或者让 AI 接管
   * ========================================================== */
  const solo = {
    game: null,
    history: [], // 撤销用的快照
    overlay: '', // '', 'win', 'over'
    ai: false,
    aiMoves: 0,
    token: 0,
    celebrated: 0, // 已经提示过的里程碑数字
    live: null, // AI 每步耗时和速度的累计平均
    stats: null, // 教练统计：{ total, match, streak }

    newGame(seed) {
      this.token++; // 让上一轮 AI 循环醒来后自己退出
      const s = seed ?? randomSeed();
      this.game = new E.Game({ rng: E.makeRng(s) });
      this.history = [];
      this.aiMoves = 0;
      this.celebrated = 0;
      this.live = null;
      this.overlay = '';
      this.stats = { total: 0, match: 0, streak: 0 };
      freshSay();
      views.solo.reset(this.game);
      minds.solo.clear();
      say(state.coach ? SOLO_SAY_ON : SOLO_SAY_OFF, true);
      this.render();
      this.renderLive();
      showSeed(s, false);

      // ?demo：摆出 2 到 32768 全部数字块，用来一眼检查样式
      if (params.has('demo')) {
        this.game.rows.set([0x1234, 0x5678, 0x9abc, 0xdef0]);
        views.solo.reset(this.game);
        this.render();
      }
      if (this.ai) this.loop();
    },

    tryMove(dir) {
      const g = this.game;
      if (g.over) return;
      if (this.overlay === 'win') {
        views.solo.close();
        this.overlay = '';
      }
      const before = g.snapshot();
      const result = g.step(dir);
      if (!result || !result.moved) {
        views.solo.shake();
        if (!this.ai) sfx.deny();
        return;
      }
      if (!this.ai) {
        this.history.push(before);
        playSounds(result);
        if (state.coach) this.review(Int32Array.from(before.rows), dir);
      } else if (state.speed.wait >= 140 && result.gained) {
        sfx.merge(Math.log2(Math.max(...result.merges.map((m) => m.value))), 0);
      }
      this.afterMove(result, null);
    },

    // 教练：看看这一步和 AI 想的一样不一样
    review(rowsBefore, dir) {
      const { r, loss } = review(rowsBefore, dir, E.PRESETS[state.level.id]);
      const st = this.stats;
      if (loss !== Infinity) {
        st.total++;
        if (loss <= TIE) {
          st.match++;
          st.streak++;
        } else {
          st.streak = 0;
        }
      }
      minds.solo.update(r.values, r.dir);
      const line = onHumanMove({ r, loss }, st.streak);
      if (line) say(line, line.force);
    },

    afterMove(result, ai) {
      const calm = !ai || state.speed.id !== 'turbo'; // 极速时只滑动，不放特效
      views.solo.show(result, ai ? state.speed.anim : 130, calm);
      if (result.gained) pulse($('score'));
      if (ai) this.renderLive(ai);
      this.render();
      const max = this.game.maxTile();
      if (max >= 2048 && max > this.celebrated) {
        this.celebrated = max;
        this.celebrate(max);
      }
      if (result.over) this.gameOver();
    },

    celebrate(tile) {
      const g = this.game;
      if (this.ai) {
        views.solo.toast(`合成 ${fmt(tile)}！`);
        sfx.fanfare();
        say(`合成 ${fmt(tile)} 了。`, true);
      } else if (tile === 2048) {
        sfx.fanfare();
        this.overlay = 'win';
        views.solo.dialog('合成 2048！', `用了 ${fmt(g.moves)} 步，拿到 ${fmt(g.score)} 分`, 'win', true);
      } else {
        views.solo.toast(`合成 ${fmt(tile)}！`);
        sfx.fanfare();
      }
    },

    gameOver() {
      const g = this.game;
      const byAi = this.aiMoves / Math.max(1, g.moves) >= 0.9; // 基本全是 AI 走的才算 AI 的战绩
      this.setAi(false);
      if (byAi) recordGame(g);
      sfx.lose();
      this.overlay = 'over';
      views.solo.dialog('无路可走', `本局 ${fmt(g.score)} 分，最大 ${fmt(g.maxTile())}，共 ${fmt(g.moves)} 步`);
    },

    undo() {
      const snap = this.history.pop();
      if (!snap) return;
      this.game.restore(snap); // 随机数状态也一起回退，重走会得到完全一样的结果
      views.solo.reset(this.game);
      minds.solo.clear();
      this.render();
    },

    /* ---------- AI ---------- */
    setAi(on) {
      if (on === this.ai) return;
      this.ai = on;
      $('btn-ai').textContent = on ? '■ 停止' : '▶ AI 接管';
      $('btn-ai').classList.toggle('on', on);
      if (on) {
        views.solo.close();
        this.overlay = '';
        if (this.game.over) this.newGame(); else this.loop();
      } else {
        this.token++;
        minds.solo.clear(); // 想法条是它上一步之前的估值，停下来就不再是"现在的想法"了
        this.render();
      }
    },

    async loop() {
      const token = this.token;
      const g = this.game;
      while (this.ai && !g.over) {
        const t0 = performance.now();
        const r = E.bestMove(g.rows, E.PRESETS[state.level.id]);
        const ms = performance.now() - t0;
        if (r.dir < 0) break;
        this.aiMoves++;
        const before = g.maxTile();
        const result = g.step(r.dir);
        const gained = g.maxTile() > before ? g.maxTile() : 0;
        if (state.speed.id !== 'turbo') {
          minds.solo.update(r.values, r.dir);
          const line = aiThought(r, g, gained);
          if (line) say(line, line.force);
        }
        this.afterMove(result, Object.assign({ ms }, r));
        await pace(views.solo, state.speed.wait);
        if (token !== this.token) return; // 对局换了，或者 AI 被停了
      }
      if (token === this.token && g.over) {
        say('……我无路可走了。', true);
        this.setAi(false);
      }
    },

    stop() {
      this.token++;
      this.ai = false;
      $('btn-ai').textContent = '▶ AI 接管';
      $('btn-ai').classList.remove('on');
    },

    /* ---------- 面板 ---------- */
    render() {
      const g = this.game;
      if (g.score > state.best) {
        state.best = g.score;
        store.set('best', state.best);
      }
      $('score').textContent = fmt(g.score);
      $('best').textContent = fmt(state.best);
      $('max-tile').textContent = fmt(g.maxTile());
      $('st-moves').textContent = fmt(g.moves);
      $('btn-undo').disabled = this.ai || this.history.length === 0;
      const st = this.stats;
      $('st-agree').textContent = state.coach && st.total ? `${Math.round(st.match / st.total * 100)}%（${st.match}/${st.total}）` : '—';
      views.solo.board.dataset.cells = g.cells().join(','); // 供自动化测试核对画面
    },

    // r 为空时清空面板；否则把这一步的耗时并入本局平均。
    // 节点速度只统计耗时 ≥ 1ms 的步：更短的搜索用 performance.now() 计时误差太大，算出来的速度是虚的。
    renderLive(r) {
      const live = this.live || (this.live = { ms: 0, n: 0, fastNodes: 0, fastMs: 0 });
      const meter = $('depth-meter').firstElementChild;
      if (r) {
        const k = live.n / (live.n + 1);
        live.ms = live.ms * k + (r.ms / (live.n + 1));
        live.n++;
        if (r.ms >= 1) {
          live.fastNodes += r.nodes;
          live.fastMs += r.ms;
        }
        $('st-depth').textContent = r.depth < r.target ? `${r.depth} / ${r.target}` : String(r.depth);
        meter.style.width = ((r.depth / Math.max(1, r.target)) * 100).toFixed(0) + '%';
      } else {
        $('st-depth').textContent = '—';
        meter.style.width = '0';
      }
      $('st-ms').textContent = live.n ? live.ms.toFixed(1) + ' ms' : '—';
      // 每毫秒节点数 ÷ 1000 = 每秒百万节点数
      $('st-nps').textContent = live.fastMs ? (live.fastNodes / live.fastMs / 1000).toFixed(2) + 'M 节点/秒' : '—';
    },
  };

  function recordGame(g) {
    const r = state.record || (state.record = { games: 0, reach: {}, totalScore: 0, bestTile: 0 });
    const max = g.maxTile();
    r.games++;
    r.totalScore += g.score;
    for (let t = 2048; t <= max; t *= 2) r.reach[t] = (r.reach[t] || 0) + 1;
    if (max > r.bestTile) r.bestTile = max;
    store.set('record', r);
    renderRecord();
  }

  function renderRecord() {
    const r = state.record;
    if (!r || !r.games) {
      $('record').innerHTML = '<p class="empty">还没有战绩。让 AI 打完一局（打到无路可走）就会记在这里。</p>';
      $('btn-reset-record').hidden = true;
      return;
    }
    const bars = [2048, 4096, 8192, 16384].map((t) => {
      const rate = (r.reach[t] || 0) / r.games;
      const text = (rate * 100).toFixed(rate > 0 && rate < 0.1 ? 1 : 0);
      return `<div class="bar"><span>${t}</span><div class="track"><i style="width:${(rate * 100).toFixed(1)}%"></i></div><b>${text}%</b></div>`;
    });
    $('record').innerHTML =
      `<p class="summary">共 ${r.games} 局 · 平均 ${fmt(Math.round(r.totalScore / r.games))} 分 · 最大 ${fmt(r.bestTile)}</p>${bars.join('')}`;
    $('btn-reset-record').hidden = false;
  }

  /* ==========================================================
   * 对决模式：两个棋盘用同一个随机种子，也就是同一串随机数。每走一步，新数字的值、
   * 落在第几个空格，都从这串数里取；两边棋盘相同的时候新数字的位置也相同，走法不同之后就未必。
   * 一边走一步，另一边也走一步，所以分出胜负的时候两边步数一定相同。
   * 谁先合成目标数谁赢；同一回合都合成，或者两边都无路可走，比分高的赢。
   * ========================================================== */
  const duel = {
    me: null, // 我方的对局
    ai: null, // 对手的对局
    target: 2048,
    pilot: 'human',
    owed: 0, // 我方已经走了、对手还没回应的步数
    over: false,
    result: '',
    token: 0,
    replyTimer: 0,
    lastSign: 0,
    streak: 0,

    start(seed) {
      this.stop();
      const s = seed ?? randomSeed();
      this.me = new E.Game({ rng: E.makeRng(s) });
      this.ai = new E.Game({ rng: E.makeRng(s) });
      this.target = state.target.value;
      this.pilot = state.pilot.id;
      this.owed = 0;
      this.over = false;
      this.result = '';
      this.lastSign = 0;
      this.streak = 0;
      freshSay();
      views.me.reset(this.me);
      views.ai.reset(this.ai);
      minds.me.clear();
      minds.ai.clear();
      this.render();
      showSeed(s, true);
      const goal = fmt(this.target);
      if (this.pilot === 'human') {
        say(`同样的运气，先合成 ${goal} 的赢。你先请。`, true);
      } else {
        const left = byId(LEVELS, this.pilot).label;
        say(`${left}对${state.foe.label}，同样的运气，先合成 ${goal} 的赢。`, true, '观战');
      }
      if (this.pilot !== 'human') this.pilotLoop();
    },

    get nameMe() { return this.pilot === 'human' ? '你' : byId(LEVELS, this.pilot).label; },

    // 我方走一步（人按键，或者代打的 AI 出招）
    move(dir, info) {
      if (this.over) return false;
      const me = this.me;
      if (me.over) { // 不该走到这里：棋盘结束时 judge 已经把对决结束了
        this.reply();
        this.judge();
        return false;
      }
      const before = me.snapshot();
      const result = me.step(dir);
      if (!result.moved) {
        views.me.shake();
        if (this.pilot === 'human') sfx.deny();
        return false;
      }
      views.me.show(result, this.pilot === 'human' ? 130 : state.speed.anim, true);
      if (this.pilot === 'human') {
        playSounds(result);
        // 点评用的是均衡档的眼光，不跟着对手的棋力变：对手再弱，指出的方向也不该是随手一想
        const { r, loss } = review(Int32Array.from(before.rows), dir, E.PRESETS.strong);
        if (loss !== Infinity) {
          if (loss <= TIE) this.streak++; else this.streak = 0;
        }
        const line = onHumanMove({ r, loss }, this.streak);
        if (line) say(line, line.force);
        this.owed++;
        this.replySoon(); // 让人先看到自己的数字块滑动，对手稍等一下再跟
      } else {
        minds.me.update(info.values, dir);
        this.owed++;
        this.reply();
        this.judge();
      }
      return true;
    },

    // 对手把欠下的步数补上
    reply() {
      clearTimeout(this.replyTimer);
      this.replyTimer = 0;
      const ai = this.ai;
      while (this.owed > 0 && !ai.over) {
        const before = ai.maxTile();
        const m = E.bestMove(ai.rows, E.PRESETS[state.foe.id]);
        if (m.dir < 0) break;
        const result = ai.step(m.dir);
        views.ai.show(result, this.pilot === 'human' ? 130 : state.speed.anim, true);
        minds.ai.update(m.values, m.dir);
        if (this.pilot === 'human') sfx.reply();
        const line = aiThought(m, ai, ai.maxTile() > before ? ai.maxTile() : 0);
        if (line) say(line, line.force);
        this.owed--;
      }
      this.owed = 0;
    },

    replySoon() {
      clearTimeout(this.replyTimer);
      this.replyTimer = setTimeout(() => {
        this.replyTimer = 0;
        this.reply();
        this.judge();
      }, 90);
    },

    // 看看分出胜负没有
    judge() {
      if (this.over) return;
      const me = this.me, ai = this.ai;
      const meHit = me.maxTile() >= this.target, aiHit = ai.maxTile() >= this.target;
      if (!meHit && !aiHit && !me.over && !ai.over) {
        this.render();
        this.watchLead();
        return;
      }
      const byScore = me.score === ai.score ? 'draw' : (me.score > ai.score ? 'win' : 'lose');
      let result, reason;
      if (meHit && aiHit) { result = byScore; reason = '同一回合都合成了目标，比分数'; }
      else if (meHit) { result = 'win'; reason = `先合成了 ${fmt(this.target)}`; }
      else if (aiHit) { result = 'lose'; reason = `AI 先合成了 ${fmt(this.target)}`; }
      else if (me.over && ai.over) { result = byScore; reason = '两边都无路可走，比分数'; }
      else if (me.over) { result = 'lose'; reason = '先无路可走'; }
      else { result = 'win'; reason = 'AI 先无路可走'; }
      this.finish(result, reason);
    },

    // 对决进行中，谁领先就说一声（换边的时候）
    watchLead() {
      if (this.pilot !== 'human') return;
      const lead = this.me.score - this.ai.score, sign = Math.sign(lead);
      if (sign !== 0 && sign !== this.lastSign && this.me.moves >= 8) {
        say(sign > 0 ? `你反超了，领先 ${fmt(lead)} 分。` : `我领先 ${fmt(-lead)} 分了。`, true);
      }
      if (sign !== 0) this.lastSign = sign;
    },

    finish(result, reason) {
      this.over = true;
      this.result = result;
      this.token++; // 代打的循环可以停了
      clearTimeout(this.replyTimer);
      this.render();
      const me = this.me, ai = this.ai;
      const human = this.pilot === 'human';
      const title = { win: `${this.nameMe}赢了！`, lose: `${this.nameAi} 赢了`, draw: '平局' }[result];
      views.me.dialog(title, `${this.nameMe} ${fmt(me.score)} 分 · ${this.nameAi} ${fmt(ai.score)} 分 · ${reason}`, result);
      views.ai.tag(ai.over ? `${this.nameAi} 无路可走` : (ai.maxTile() >= this.target ? `${this.nameAi} 已合成 ${fmt(this.target)}` : `${this.nameAi} 落败`));
      if (result === 'win') sfx.win();
      else if (result === 'lose') sfx.lose();
      else sfx.fanfare();
      if (human) {
        const lines = {
          win: pick(['这局运气一样，赢得没话说。', '行啊，这局是你赢。']),
          lose: pick(['承让。同样的运气，下次再战？', '这局我赢了，再来？']),
          draw: pick(['平局。一模一样的分数，少见。', '打平了。']),
        };
        say(lines[result], true);
        const rec = state.duelRecord[state.foe.id] || (state.duelRecord[state.foe.id] = { w: 0, l: 0, d: 0 });
        rec[{ win: 'w', lose: 'l', draw: 'd' }[result]]++;
        store.set('duelRecord', state.duelRecord);
        this.render();
      } else {
        say(`${title} ${reason}。`, true, '观战');
      }
    },

    async pilotLoop() {
      const token = this.token;
      const preset = E.PRESETS[this.pilot];
      while (!this.over && token === this.token) {
        const m = E.bestMove(this.me.rows, preset);
        if (m.dir < 0) break;
        this.move(m.dir, m);
        await pace(views.me, state.speed.wait);
      }
    },

    stop() {
      this.token++;
      clearTimeout(this.replyTimer);
      this.replyTimer = 0;
    },

    get nameAi() { return 'AI'; },

    render() {
      const me = this.me, ai = this.ai;
      const meScore = $('d-me'), aiScore = $('d-ai');
      if (meScore.textContent !== fmt(me.score)) pulse(meScore);
      if (aiScore.textContent !== fmt(ai.score)) pulse(aiScore);
      meScore.textContent = fmt(me.score);
      aiScore.textContent = fmt(ai.score);
      $('d-target').textContent = fmt(this.target);
      $('box-me').classList.toggle('lead', me.score > ai.score);
      $('box-ai').classList.toggle('lead', ai.score > me.score);
      // 顶栏和"对决态势"里左边的名字跟着"我方是谁"变：自己下是"你"，让 AI 代打就是那一档的名字
      $('label-me').textContent = this.nameMe;
      $('dd-who').textContent = `${this.nameMe} / ${this.nameAi}`;
      $('name-me').textContent = this.nameMe;
      $('cap-me').textContent = `${fmt(me.score)} 分 · 最大 ${fmt(me.maxTile())}`;
      $('name-ai').textContent = this.nameAi;
      $('cap-ai').textContent = `${fmt(ai.score)} 分 · 最大 ${fmt(ai.maxTile())}`;
      $('dd-moves').textContent = `${fmt(me.moves)} / ${fmt(ai.moves)}`;
      const lead = me.score - ai.score;
      $('dd-lead').textContent = lead === 0 ? '平' : `${lead > 0 ? this.nameMe : this.nameAi} +${fmt(Math.abs(lead))}`;
      $('dd-target').textContent = fmt(this.target);
      const arena = $('duel-arena');
      Object.assign(arena.dataset, {
        result: this.result, meMoves: me.moves, aiMoves: ai.moves, meOver: me.over ? 1 : 0, aiOver: ai.over ? 1 : 0,
      });
      views.me.board.dataset.cells = me.cells().join(',');
      views.ai.board.dataset.cells = ai.cells().join(',');
      renderDuelRecord();
    },
  };

  function renderDuelRecord() {
    const el = $('duel-record');
    const rows = LEVELS.filter((l) => state.duelRecord[l.id]).map((l) => {
      const r = state.duelRecord[l.id];
      return `<div class="bar"><span>对${l.label}</span><div class="track"><i style="width:${(r.w / Math.max(1, r.w + r.l + r.d) * 100).toFixed(1)}%"></i></div><b>${r.w}胜${r.l}负</b></div>`;
    });
    el.innerHTML = rows.length ? rows.join('') : '<p class="empty">还没有和人交过手。切到「对决 AI」赢它一局吧。</p>';
    $('btn-reset-duel').hidden = !rows.length;
  }

  /* ==========================================================
   * 模式切换、设置、事件
   * ========================================================== */
  const TEXT = {
    tagline: {
      solo: '每一步都把所有走法、所有可能的新数字算一遍，选期望最高的。',
      duel: '两边用同一串随机数，谁也占不到运气上的便宜；谁先合成目标数，只看谁走得好。',
    },
    hint: {
      solo: '<span class="pc">方向键 / WASD 移动</span><span class="touch">手机上滑动</span> · AI 运行时<span class="pc">按方向键</span><span class="touch">滑动一下</span>即可接管 · 开「教练」听它点评',
      duelHuman: '<span class="pc">方向键 / WASD</span><span class="touch">滑动</span>走一步，AI 跟着走一步 · 两边用的是同一串随机数',
      duelPilot: '两个 AI，同一串随机数，先到目标的赢',
    },
  };

  function renderChrome() {
    const duelMode = state.mode === 'duel';
    const pilot = duelMode && state.pilot.id !== 'human';
    $('tagline').textContent = TEXT.tagline[state.mode];
    $('hint').innerHTML = TEXT.hint[duelMode ? (pilot ? 'duelPilot' : 'duelHuman') : 'solo'];
    $('duel-speed').hidden = !pilot;
    $('level-note').textContent = state.level.note;
    $('duel-note').textContent = state.target.note;
  }

  function renderToggles() {
    $('tg-coach').classList.toggle('on', state.coach);
    $('tg-coach').textContent = state.coach ? '教练：开' : '教练：关';
    for (const id of ['tg-sound', 'tg-sound-duel']) {
      $(id).classList.toggle('on', state.sound);
      $(id).textContent = state.sound ? '音效：开' : '音效：关';
    }
  }

  // 切模式不重开：经典那局和对决那局各管各的，切回来还是原样。对决第一次进入时才开一局。
  function setMode(mode) {
    if (mode === state.mode) return;
    solo.stop(); // 经典模式里 AI 要是在跑，切走时停下，回来由人决定要不要接着让它下
    duel.stop();
    state.mode = mode;
    for (const el of document.querySelectorAll('[data-only]')) el.hidden = el.dataset.only !== mode;
    for (const b of $('seg-mode').children) b.classList.toggle('on', b.textContent === (mode === 'duel' ? '对决 AI' : '经典'));
    renderChrome();
    if (mode === 'solo') {
      if (solo.game) solo.render(); else solo.newGame(); // 页面是直接用 ?mode=duel 打开的话，还没有经典对局
    } else if (!duel.me) {
      duel.start();
    } else if (!duel.over) { // 刚才停下的那一局接着来：AI 把欠着的步数补上，代打的继续跑
      if (duel.pilot === 'human') { if (duel.owed) duel.replySoon(); } else duel.pilotLoop();
    }
  }

  function input(dir) {
    if (state.mode === 'duel') {
      if (duel.pilot === 'human') duel.move(dir);
    } else {
      if (solo.ai) solo.setAi(false); // 按方向键 = 从 AI 手里接管
      solo.tryMove(dir);
    }
  }

  /* ---------- 启动 ---------- */
  views.solo = createBoard($('board'), [
    { label: '继续冲更高', onclick: () => { views.solo.close(); solo.overlay = ''; } },
    { label: '再来一局', primary: true, onclick: () => solo.newGame() },
  ]);
  views.me = createBoard($('board-me'), [
    { label: '回到经典', always: true, onclick: () => setMode('solo') },
    { label: '再来一局', primary: true, onclick: () => duel.start() },
  ]);
  views.ai = createBoard($('board-ai'), []);
  minds.solo = new Mind($('mind-solo'));
  minds.me = new Mind($('mind-me'));
  minds.ai = new Mind($('mind-ai'));

  const seg = (el, items, current, onPick) => {
    el.replaceChildren(...items.map((it) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = it.label;
      b.classList.toggle('on', it.id === current);
      b.onclick = () => {
        onPick(it);
        for (const c of el.children) c.classList.toggle('on', c.textContent === it.label);
      };
      return b;
    }));
  };

  seg($('seg-mode'), [{ id: 'solo', label: '经典' }, { id: 'duel', label: '对决 AI' }], state.mode, (m) => setMode(m.id));
  seg($('seg-speed'), SPEEDS, state.speed.id, (s) => { state.speed = s; });
  seg($('seg-duel-speed'), SPEEDS, state.speed.id, (s) => { state.speed = s; });
  seg($('seg-level'), LEVELS, state.level.id, (l) => {
    state.level = l;
    $('level-note').textContent = l.note;
  });
  // 对决的设置改了之后：上一局已经结束就直接开新的，否则等下一局。
  // 提示在气泡里停两秒：点评一条接一条的时候才看得清
  const duelSetting = (apply, text) => {
    apply();
    if (duel.over) duel.start();
    else if (duel.me) say(text, true, undefined, 2000);
  };
  seg($('seg-foe'), LEVELS, state.foe.id, (l) => duelSetting(() => { state.foe = l; }, `下一局换${l.label}当对手。`));
  seg($('seg-pilot'), PILOTS, state.pilot.id, (p) => duelSetting(() => { state.pilot = p; renderChrome(); }, p.id === 'human' ? '下一局你来下。' : `下一局让${p.label}替你下。`));
  seg($('seg-target'), TARGETS, state.target.id, (t) => duelSetting(() => { state.target = t; renderChrome(); }, `下一局目标改成 ${t.label}。`));

  $('btn-ai').onclick = () => solo.setAi(!solo.ai);
  $('btn-new').onclick = () => solo.newGame();
  $('btn-undo').onclick = () => solo.undo();
  $('btn-duel-new').onclick = () => duel.start();
  $('btn-reset-record').onclick = () => {
    if (!confirm('清空 AI 战绩？')) return;
    state.record = null;
    store.set('record', null);
    renderRecord();
  };
  $('btn-reset-duel').onclick = () => {
    if (!confirm('清空对决战绩？')) return;
    state.duelRecord = {};
    store.set('duelRecord', {});
    renderDuelRecord();
  };
  const toggleSound = () => {
    state.sound = !state.sound;
    sfx.on = state.sound;
    store.set('sound', state.sound);
    renderToggles();
    sfx.unlock();
    if (state.sound) sfx.merge(6);
  };
  $('tg-sound').onclick = toggleSound;
  $('tg-sound-duel').onclick = toggleSound;
  $('tg-coach').onclick = () => {
    state.coach = !state.coach;
    store.set('coach', state.coach);
    renderToggles();
    minds.solo.clear();
    say(state.coach ? SOLO_SAY_ON : SOLO_SAY_OFF, true);
  };

  const KEYS = { ArrowLeft: E.LEFT, ArrowRight: E.RIGHT, ArrowUp: E.UP, ArrowDown: E.DOWN, a: E.LEFT, d: E.RIGHT, w: E.UP, s: E.DOWN };
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const dir = KEYS[e.key] ?? KEYS[e.key.toLowerCase()];
    if (dir === undefined) return;
    e.preventDefault();
    sfx.unlock();
    input(dir);
  });
  // 鼠标点按钮也算"操作过页面"：只点「AI 接管」然后看它打的人，合出 2048 和死局的时候也该有声音
  document.addEventListener('pointerdown', () => sfx.unlock(), true);

  // 三个棋盘上都能滑动；在哪一边滑都算我方走
  for (const v of [views.solo, views.me, views.ai]) {
    let start = null;
    v.board.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    }, { passive: true });
    v.board.addEventListener('touchend', (e) => {
      const from = start;
      start = null;
      if (!from) return;
      const dx = e.changedTouches[0].clientX - from.x, dy = e.changedTouches[0].clientY - from.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 24) return; // 手指抖了一下，不算滑动
      sfx.unlock();
      input(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? E.RIGHT : E.LEFT) : (dy > 0 ? E.DOWN : E.UP));
    }, { passive: true });
  }

  renderToggles();
  renderRecord();
  renderDuelRecord();
  for (const el of document.querySelectorAll('[data-only]')) el.hidden = el.dataset.only !== state.mode;
  renderChrome();

  // ?notimelimit：去掉搜索时限，结果完全可复现（测试对决是否公平时用）
  if (params.has('notimelimit')) for (const p of Object.values(E.PRESETS)) p.timeMs = 0;

  const seedParam = params.get('seed');
  const seed = seedParam === null ? undefined : Number(seedParam);
  if (state.mode === 'duel') duel.start(seed); else solo.newGame(seed);
  // ?auto：一打开就让 AI 开打（截图、演示用）
  if (params.has('auto') && state.mode === 'solo') solo.setAi(true);
})();
