// 找有历史证据的选股规则：先在 2022–2024 年（训练段）比较候选规则，再拿 2025–2026 年（检验段）
// 看同样的规则还灵不灵。候选规则事先定好，检验段的结果只看、不拿来改规则。
// 用法：node scripts/backtest/research.js [历史目录]
//
// 口径：信号日收盘后出信号，次日开盘买，持有 H 个交易日按收盘卖，扣来回成本0.4%。
// 同一只股票在持有期内不重复出信号（像真的拿着一样）。
// 可交易：收盘 RM0.20–3，此前20日平均成交额 ≥ RM200,000。
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] || 'artifacts/backtest/history';
const COST = 0.4;
const SPLIT = '2025-01-01';
const HOLDS = [10, 20];

export function features(rows) {
  const n = rows.length;
  const close = rows.map((r) => r.close);
  const f = {
    ma: {},
    avgVol20: new Array(n).fill(null),
    avgValue20: new Array(n).fill(null),
    hh60: new Array(n).fill(null),
    hi20: new Array(n).fill(null),
    lo20: new Array(n).fill(null),
    vola20: new Array(n).fill(null),
  };
  for (const p of [5, 10, 20, 60]) {
    const out = new Array(n).fill(null);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += close[i];
      if (i >= p) sum -= close[i - p];
      if (i >= p - 1) out[i] = sum / p;
    }
    f.ma[p] = out;
  }
  for (let i = 20; i < n; i++) {
    let v = 0,
      val = 0,
      hi = -Infinity,
      lo = Infinity;
    const rets = [];
    for (let k = i - 20; k < i; k++) {
      v += rows[k].volume;
      val += rows[k].close * rows[k].volume;
      hi = Math.max(hi, rows[k].high);
      lo = Math.min(lo, rows[k].low);
      if (k > 0) rets.push(close[k] / close[k - 1] - 1);
    }
    f.avgVol20[i] = v / 20;
    f.avgValue20[i] = val / 20;
    f.hi20[i] = hi;
    f.lo20[i] = lo;
    const m = rets.reduce((s, x) => s + x, 0) / rets.length;
    f.vola20[i] = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / rets.length) * 100;
  }
  for (let i = 60; i < n; i++) {
    let hh = -Infinity;
    for (let k = i - 60; k < i; k++) hh = Math.max(hh, close[k]);
    f.hh60[i] = hh;
  }
  const gain = (i, d) => (i >= d ? (close[i] / close[i - d] - 1) * 100 : null);
  f.gain = (i, d) => gain(i, d);
  return f;
}

// 候选规则：都只用到第 i 天收盘为止的数据。
export const CANDIDATES = {
  '趋势新高·温和放量': (r, i, f) =>
    r[i].close > f.hh60[i] &&
    f.gain(i, 1) > 0 &&
    f.gain(i, 1) <= 5 &&
    r[i].volume >= 1.5 * f.avgVol20[i] &&
    f.ma[20][i] > f.ma[60][i],
  '上升趋势·缩量回踩20日线': (r, i, f) =>
    f.ma[20][i] > f.ma[60][i] &&
    f.ma[60][i] > f.ma[60][i - 20] &&
    r[i].close >= f.ma[20][i] * 0.98 &&
    r[i].close <= f.ma[20][i] * 1.03 &&
    r[i].volume < f.avgVol20[i] &&
    r[i].close > r[i].open,
  '单日大跌≥10%': (r, i, f) => f.gain(i, 1) <= -10,
  '5日跌≥15%后收阳': (r, i, f) => f.gain(i, 5) <= -15 && r[i].close > r[i].open,
  低波动上升趋势: (r, i, f) =>
    r[i].close > f.ma[60][i] &&
    f.ma[20][i] > f.ma[60][i] &&
    f.vola20[i] <= 2 &&
    f.gain(i, 60) >= 10 &&
    f.gain(i, 60) <= 40,
  窄幅整理后放量突破: (r, i, f) =>
    f.hi20[i] / f.lo20[i] <= 1.15 &&
    r[i].close > f.hi20[i] &&
    r[i].volume >= 2 * f.avgVol20[i] &&
    f.gain(i, 1) <= 8,
  '均线多头·缩量横盘': (r, i, f) =>
    f.ma[5][i] > f.ma[10][i] &&
    f.ma[10][i] > f.ma[20][i] &&
    f.ma[20][i] > f.ma[60][i] &&
    r[i].volume <= 0.7 * f.avgVol20[i] &&
    Math.abs(f.gain(i, 1)) <= 2,
  '现有·20日涨7–15%': (r, i, f) => {
    const g = f.gain(i, 20);
    return (
      g >= 7 &&
      g <= 15 &&
      r[i].volume > 8000000 &&
      r[i].close > f.ma[5][i] &&
      r[i].close > r[i - 1].close
    );
  },
};

export function tradable(r, i, f) {
  return i >= 61 && r[i].close >= 0.2 && r[i].close < 3 && f.avgValue20[i] >= 200000;
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const sd = (a) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1));
};

function stats(events, hold) {
  const rets = events.map((e) => e.ret[hold]);
  const byDay = new Map();
  for (const e of events) {
    if (!byDay.has(e.date)) byDay.set(e.date, []);
    byDay.get(e.date).push(e.ret[hold]);
  }
  const dayMeans = [...byDay.values()].map(mean);
  return {
    n: rets.length,
    days: dayMeans.length,
    mean: mean(rets),
    win: (rets.filter((x) => x > 0).length / rets.length) * 100,
    dayMean: mean(dayMeans),
    t: mean(dayMeans) / (sd(dayMeans) / Math.sqrt(dayMeans.length)),
  };
}

if (import.meta.url === `file:///${path.resolve(process.argv[1]).replaceAll('\\', '/')}`) {
  const events = new Map(Object.keys(CANDIDATES).map((k) => [k, []]));
  events.set('基准：随便哪天买', []);
  for (const file of fs.readdirSync(dir)) {
    const { code, rows } = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (rows.length < 100) continue;
    const f = features(rows);
    const jump = rows.map((r, i) => i > 0 && Math.abs(r.close / rows[i - 1].close - 1) > 0.5);
    const busyUntil = new Map();
    const last = Math.max(...HOLDS);
    for (let i = 61; i + last < rows.length; i++) {
      if (!tradable(rows, i, f)) continue;
      let bad = false;
      for (let k = i - 5; k <= i + last; k++) bad ||= jump[k];
      if (bad) continue;
      const buy = rows[i + 1].open;
      const ret = {};
      for (const h of HOLDS) ret[h] = (rows[i + h].close / buy - 1) * 100 - COST;
      const ev = { code, date: rows[i].date, ret };
      if (i % 5 === 0) events.get('基准：随便哪天买').push(ev);
      for (const [name, rule] of Object.entries(CANDIDATES)) {
        if ((busyUntil.get(name) ?? -1) >= i) continue;
        if (!rule(rows, i, f)) continue;
        events.get(name).push(ev);
        busyUntil.set(name, i + 10);
      }
    }
  }
  const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}%` : '—');
  for (const hold of HOLDS) {
    console.log(`\n### 持有${hold}天（次日开盘买，扣成本0.4%）\n`);
    console.log(
      '| 规则 | 训练段 样本 | 训练段 平均 / 赚钱比例 / 按日t | 检验段 样本 | 检验段 平均 / 赚钱比例 / 按日t |',
    );
    console.log('|---|---|---|---|---|');
    for (const [name, list] of events) {
      const train = stats(
        list.filter((e) => e.date < SPLIT),
        hold,
      );
      const test = stats(
        list.filter((e) => e.date >= SPLIT),
        hold,
      );
      console.log(
        `| ${name} | ${train.n} | ${pct(train.mean)} / ${train.win.toFixed(1)}% / ${train.t.toFixed(1)} | ${test.n} | ${pct(test.mean)} / ${test.win.toFixed(1)}% / ${test.t.toFixed(1)} |`,
      );
    }
  }
}
