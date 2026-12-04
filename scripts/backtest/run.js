// 回测：涨停确认期4个信号 vs 现有通知 vs 随便哪天买。
// 用法：node scripts/backtest/run.js [历史目录]   （先跑 fetch-history.js）
// 输出：控制台的 Markdown 表格 + artifacts/backtest/report.json
//
// 口径（所有策略相同）：
// - 可交易：信号日收盘 < RM3、此前20个交易日平均成交额 ≥ RM200,000（与现有通知/精选的门槛一致）。
// - 买入：“次日开盘”= 信号日下一交易日开盘价；“当天收盘”= 信号日收盘价（盘中收到通知马上买的近似）。
// - 卖出：持有 N 个交易日后按收盘价卖；收益已扣来回成本 0.4%（佣金、印花税、清算费的粗略合计）。
// - 止损计划：跌破“强势日最低价”就走（开盘已低于止损按开盘价，盘中触及按止损价），最多拿10天。
// - 数据检查：信号前后有单日涨跌超过50%（多为除权或数据错误）的样本剔除。
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_CONFIRMATION_RULES,
  SIGNAL_KINDS,
  findConfirmationSignals,
  isTrigger,
} from '../../lib/confirmation-signals.js';

const dir = process.argv[2] || 'artifacts/backtest/history';
const COST = 0.4;
const PRICE_CAP = 3;
const MIN_AVG_VALUE = 200000;
const HOLDS = [5, 10, 20];
const STOP_DAYS = 10;

const stocks = fs
  .readdirSync(dir)
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  .filter((s) => s.rows.length > 60);

function prepare(rows) {
  const avgValue = new Array(rows.length).fill(null);
  const ma5 = new Array(rows.length).fill(null);
  let valueSum = 0;
  for (let i = 0; i < rows.length; i++) {
    if (i >= 20) avgValue[i] = valueSum / 20;
    valueSum += rows[i].close * rows[i].volume;
    if (i >= 20) valueSum -= rows[i - 20].close * rows[i - 20].volume;
    if (i >= 4) ma5[i] = rows.slice(i - 4, i + 1).reduce((s, r) => s + r.close, 0) / 5;
  }
  const jump = rows.map((r, i) => i > 0 && Math.abs(r.close / rows[i - 1].close - 1) > 0.5);
  return { avgValue, ma5, jump };
}

// 一笔交易的结果；数据不够看完20天或有可疑跳空则返回 null。
function outcome(rows, prep, s, entry, stop) {
  const last = s + Math.max(...HOLDS);
  if (last >= rows.length) return null;
  for (let i = Math.max(1, s - 5); i <= last; i++) if (prep.jump[i]) return null;
  const buyAt = entry === 'open' ? rows[s + 1].open : rows[s].close;
  const firstDay = entry === 'open' ? s + 1 : s + 1;
  const ret = {};
  for (const h of HOLDS) ret[h] = (rows[s + h].close / buyAt - 1) * 100 - COST;
  let stopRet = null;
  let stopped = false;
  for (let i = firstDay; i <= s + STOP_DAYS; i++) {
    const bar = rows[i];
    if (bar.open <= stop) {
      stopRet = (bar.open / buyAt - 1) * 100 - COST;
      stopped = true;
      break;
    }
    if (bar.low <= stop) {
      stopRet = (stop / buyAt - 1) * 100 - COST;
      stopped = true;
      break;
    }
  }
  if (!stopped) stopRet = ret[STOP_DAYS];
  if (stop >= buyAt) return null; // 买入价已在止损线下，这笔不成立
  return { ret, stopRet, stopped, buyAt };
}

const strategies = new Map();
function add(name, event) {
  if (!strategies.has(name)) strategies.set(name, []);
  strategies.get(name).push(event);
}
const tradingDays = new Set();
const signalCounts = new Map(); // 不要求有后续数据，只数每天出现多少条

function count(name, date, code) {
  if (!signalCounts.has(name)) signalCounts.set(name, new Map());
  const byDay = signalCounts.get(name);
  if (!byDay.has(date)) byDay.set(date, new Set());
  byDay.get(date).add(code);
}

const TRIGGER_VARIANTS = [7, 10, 15];
let skipped = 0; // 后面不足20个交易日、前后有可疑跳空、或买入价已在止损线下

for (const stock of stocks) {
  const rows = stock.rows;
  const prep = prepare(rows);
  const tradable = (i) => i >= 20 && rows[i].close < PRICE_CAP && prep.avgValue[i] >= MIN_AVG_VALUE;
  const record = (name, s, stop, extra = {}) => {
    count(name, rows[s].date, stock.code);
    for (const entry of ['open', 'close']) {
      const o = outcome(rows, prep, s, entry, stop);
      if (!o) {
        if (entry === 'open') skipped++;
        continue;
      }
      add(`${name}|${entry}`, {
        code: stock.code,
        date: rows[s].date,
        price: rows[s].close,
        ...o,
        ...extra,
      });
    }
  };

  for (let i = 20; i < rows.length; i++) {
    tradingDays.add(rows[i].date);
    if (!tradable(i)) continue;
    const r = rows[i];
    const prev = rows[i - 1];
    const gain = (r.close / prev.close - 1) * 100;
    // 随便哪天买（基准）：只记次日开盘，样本太大就每只股票隔5天取一次
    if (i % 5 === 0) record('基准：随便哪天买', i, r.low * 0.0001);
    if (isTrigger(rows, i, { ...DEFAULT_CONFIRMATION_RULES, triggerMinGain: 10 }))
      record('强势日次日直接追（涨≥10%）', i, r.low);
    // 现有通知（用日线近似盘中条件）
    const aboveMa5 = r.close > prep.ma5[i];
    const inRange = (g) => g >= 7 && g <= 15;
    if (inRange(gain) && aboveMa5 && r.close > prev.close) {
      record('现有·当日涨7–15%', i, r.low);
      if (r.volume >= 1000000 && r.volume >= 3 * prev.volume) record('现有·三倍量', i, r.low);
    }
    if (i >= 5) {
      const g5 = (r.close / rows[i - 5].close - 1) * 100;
      if (inRange(g5) && r.volume > 3000000 && aboveMa5 && r.close > prev.close)
        record('现有·5日涨7–15%', i, r.low);
    }
    if (i >= 20) {
      const g20 = (r.close / rows[i - 20].close - 1) * 100;
      if (inRange(g20) && r.volume > 8000000 && aboveMa5 && r.close > prev.close)
        record('现有·20日涨7–15%', i, r.low);
    }
  }

  for (const minGain of TRIGGER_VARIANTS) {
    const rules = { ...DEFAULT_CONFIRMATION_RULES, triggerMinGain: minGain };
    const seen = new Set();
    for (const sig of findConfirmationSignals(rows, rules)) {
      if (!tradable(sig.index)) continue;
      const label = minGain === 10 ? '' : `（强势日≥${minGain}%）`;
      const extra = { kind: sig.kind, price_band: band(rows[sig.index].close) };
      record(`视频·${sig.name}${label}`, sig.index, sig.stop, extra);
      const key = `${sig.index}`;
      if (!seen.has(key)) {
        seen.add(key);
        record(`视频·4个信号任一${label}`, sig.index, sig.stop, extra);
        if (sig.checks.held_half_body && sig.checks.next_day_volume_shrank)
          record(`视频·任一＋两个维度都过${label}`, sig.index, sig.stop, extra);
      }
    }
  }
}

function band(price) {
  return price < 0.2 ? '< RM0.20' : price < 0.5 ? 'RM0.20–0.50' : price < 1 ? 'RM0.50–1' : 'RM1–3';
}

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const median = (a) => {
  if (!a.length) return NaN;
  const b = [...a].sort((x, y) => x - y);
  return b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2;
};
const sd = (a) => {
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, a.length - 1));
};

function summarize(events) {
  const r10 = events.map((e) => e.ret[10]);
  const byDay = new Map();
  for (const e of events) {
    if (!byDay.has(e.date)) byDay.set(e.date, []);
    byDay.get(e.date).push(e.ret[10]);
  }
  const dayMeans = [...byDay.values()].map(mean);
  const stop = events.map((e) => e.stopRet);
  const wins = stop.filter((x) => x > 0);
  const losses = stop.filter((x) => x <= 0);
  return {
    n: events.length,
    mean5: mean(events.map((e) => e.ret[5])),
    mean10: mean(r10),
    mean20: mean(events.map((e) => e.ret[20])),
    median10: median(r10),
    win10: (r10.filter((x) => x > 0).length / r10.length) * 100,
    t10: mean(r10) / (sd(r10) / Math.sqrt(r10.length)),
    dayMean10: mean(dayMeans),
    dayT10: mean(dayMeans) / (sd(dayMeans) / Math.sqrt(dayMeans.length)),
    days: dayMeans.length,
    stopWin: (wins.length / stop.length) * 100,
    stopAvgWin: mean(wins),
    stopAvgLoss: mean(losses),
    stopMean: mean(stop),
    stopHit: (events.filter((e) => e.stopped).length / events.length) * 100,
  };
}

const totalDays = [...tradingDays].filter((d) => d >= '2022-01-01').length;
function perDay(name) {
  const byDay = signalCounts.get(name);
  if (!byDay) return { avg: 0, p90: 0 };
  const counts = [...tradingDays]
    .filter((d) => d >= '2022-01-01')
    .map((d) => byDay.get(d)?.size || 0)
    .sort((a, b) => a - b);
  return {
    avg: counts.reduce((s, x) => s + x, 0) / counts.length,
    p90: counts[Math.floor(counts.length * 0.9)],
    zeroShare: (counts.filter((x) => x === 0).length / counts.length) * 100,
  };
}

const f = (x, dp = 2) => (Number.isFinite(x) ? x.toFixed(dp) : '—');
const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}%` : '—');

const names = [...new Set([...strategies.keys()].map((k) => k.split('|')[0]))];
const order = (n) =>
  n.startsWith('基准')
    ? 0
    : n.startsWith('强势日')
      ? 1
      : n.startsWith('现有')
        ? 2
        : n.includes('（')
          ? 4
          : 3;
names.sort((a, b) => order(a) - order(b) || a.localeCompare(b, 'zh'));

const report = { generated_at: new Date().toISOString(), trading_days: totalDays, skipped };
console.log(
  `股票 ${stocks.length} 只，2022-01 起交易日 ${totalDays} 天；没算进收益的样本 ${skipped}（后面不足20天、可疑跳空或买价已破止损）\n`,
);

for (const entry of ['open', 'close']) {
  console.log(
    `\n### 买入：${entry === 'open' ? '信号次日开盘' : '信号当天收盘'}（已扣成本0.4%）\n`,
  );
  console.log(
    '| 策略 | 每天几只（平均/忙的日子） | 样本 | 5天 | 10天 | 20天 | 10天中位数 | 10天赚钱比例 | 按日平均10天 (t) | 止损计划：赚钱比例 / 平均赚 / 平均亏 / 每笔期望 / 止损率 |',
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const name of names) {
    const events = strategies.get(`${name}|${entry}`);
    if (!events?.length) continue;
    const s = summarize(events);
    const d = perDay(name);
    report[`${name}|${entry}`] = { ...s, per_day: d };
    const freq = name.startsWith('基准') ? '—' : `${f(d.avg, 1)} / ${d.p90}`;
    console.log(
      `| ${name} | ${freq} | ${s.n} | ${pct(s.mean5)} | ${pct(s.mean10)} | ${pct(s.mean20)} | ${pct(s.median10)} | ${f(s.win10, 1)}% | ${pct(s.dayMean10)} (${f(s.dayT10, 1)}) | ${f(s.stopWin, 1)}% / ${pct(s.stopAvgWin)} / ${pct(s.stopAvgLoss)} / ${pct(s.stopMean)} / ${f(s.stopHit, 0)}% |`,
    );
  }
}

// 分年份：看结果稳不稳
const years = ['2022', '2023', '2024', '2025', '2026'];
console.log('\n### 分年份：10天平均收益 / 赚钱比例（次日开盘买）\n');
console.log(`| 策略 | ${years.join(' | ')} |`);
console.log(`|---|${years.map(() => '---').join('|')}|`);
for (const name of names.filter((n) => !n.includes('（'))) {
  const events = strategies.get(`${name}|open`) || [];
  const cells = years.map((y) => {
    const sub = events.filter((e) => e.date.startsWith(y));
    if (sub.length < 10) return `（${sub.length}笔）`;
    const s = summarize(sub);
    return `${pct(s.mean10)} / ${f(s.win10, 0)}% (${sub.length})`;
  });
  report[`years|${name}`] = cells;
  console.log(`| ${name} | ${cells.join(' | ')} |`);
}

// 分价位：看是不是只有仙股撑着
const bands = ['< RM0.20', 'RM0.20–0.50', 'RM0.50–1', 'RM1–3'];
console.log('\n### 分价位：10天平均收益 / 赚钱比例（次日开盘买）\n');
console.log(`| 策略 | ${bands.join(' | ')} |`);
console.log(`|---|${bands.map(() => '---').join('|')}|`);
for (const name of names.filter((n) => !n.includes('（'))) {
  const events = strategies.get(`${name}|open`) || [];
  const cells = bands.map((b) => {
    const sub = events.filter((e) => band(e.price) === b);
    if (sub.length < 10) return `（${sub.length}笔）`;
    const s = summarize(sub);
    return `${pct(s.mean10)} / ${f(s.win10, 0)}% (${sub.length})`;
  });
  console.log(`| ${name} | ${cells.join(' | ')} |`);
}

fs.writeFileSync('artifacts/backtest/report.json', JSON.stringify(report, null, 2));
