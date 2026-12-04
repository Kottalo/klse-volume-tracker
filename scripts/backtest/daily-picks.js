// 用线上同一份代码（lib/daily-picks.js）把「每日精选」从 2022 年起按天重放一遍：
// 每天收盘后选最多3只，已推荐且还没结束的股票不重复推荐，按计划结算，并和同期可比股票比较。
// 用法：node scripts/backtest/daily-picks.js [历史目录]
// 输出：控制台表格 + lib/daily-picks-record.json（网页和 Telegram 显示的“历史回测”就读这份）
import fs from 'node:fs';
import path from 'node:path';
import {
  DAILY_PICK_RULE as RULE,
  evaluateDailyPick,
  rankDailyPicks,
  pickPlan,
  scorecard,
  settleDailyPick,
} from '../../lib/daily-picks.js';

const dir = process.argv[2] || 'artifacts/backtest/history';
const SPLIT = '2025-01-01';
const START = '2022-01-01';

const stocks = fs
  .readdirSync(dir)
  .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  .filter((s) => s.rows.length > 80);

// 候选只用信号日为止的数据判断（和线上一样），不按信号日之后的数据剔除样本。
const byDate = new Map();
const index = new Map();
for (const s of stocks) {
  const rows = s.rows;
  index.set(s.code, new Map(rows.map((r, i) => [r.date, i])));
  for (let i = 61; i < rows.length; i++) {
    if (rows[i].date < START) continue;
    const result = evaluateDailyPick(rows, i);
    if (!result.pass) continue;
    if (!byDate.has(rows[i].date)) byDate.set(rows[i].date, []);
    byDate.get(rows[i].date).push({ stock: s.code, i, metrics: result.metrics });
  }
}

// 同期可比股票：信号日收盘 RM0.20–3、买入日和卖出日都有成交的股票，买入日开盘买、卖出日收盘卖的平均。
const rowsOf = new Map(stocks.map((s) => [s.code, s.rows]));
function marketReturn(signalDate, entryDate, exitDate) {
  const rets = [];
  for (const [code, rows] of rowsOf) {
    const map = index.get(code);
    const s = map.get(signalDate),
      e = map.get(entryDate),
      x = map.get(exitDate);
    if (s == null || e == null || x == null) continue;
    if (rows[s].close < RULE.minPrice || rows[s].close >= RULE.maxPrice) continue;
    const r = (rows[x].close / rows[e].open - 1) * 100 - RULE.costPct;
    if (Math.abs(r) < 200) rets.push(r);
  }
  return rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : null;
}

const busyUntil = new Map();
const picks = [];
const dates = [...byDate.keys()].sort();
for (const date of dates) {
  const free = byDate.get(date).filter((c) => !(busyUntil.get(c.stock) >= date));
  for (const c of rankDailyPicks(free)) {
    const rows = rowsOf.get(c.stock);
    const plan = pickPlan(c.metrics);
    const result = settleDailyPick(plan, rows.slice(c.i + 1));
    const pick = { stock: c.stock, signal_date: date, ...plan, ...result };
    if (pick.status === 'closed')
      pick.market_return_pct = marketReturn(date, pick.entry_date, pick.exit_date);
    busyUntil.set(c.stock, pick.exit_date || pick.last_date || pick.entry_date || '9999-12-31');
    picks.push(pick);
  }
}

const pct = (x) => (Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(2)}%` : '—');
function line(label, list) {
  const s = scorecard(list);
  console.log(
    `| ${label} | ${s.total} | ${s.closed} | ${s.win_rate}% | ${pct(s.average_return)} | ${pct(s.average_win)} / ${pct(s.average_loss)} | ${pct(s.market_average_return)} | ${s.compared ? ((s.beat_market / s.compared) * 100).toFixed(0) : '—'}% | ${pct(s.worst)} |`,
  );
  return s;
}
console.log(
  '| 时段 | 推荐 | 已结束 | 赚钱比例 | 每笔平均 | 平均赚 / 平均亏 | 同期可比股票平均 | 跑赢同期 | 最差一笔 |\n|---|---|---|---|---|---|---|---|---|',
);
const all = line('全部 2022–2026', picks);
const train = line(
  '训练段 2022–2024',
  picks.filter((p) => p.signal_date < SPLIT),
);
const test = line(
  '检验段 2025–2026',
  picks.filter((p) => p.signal_date >= SPLIT),
);
const byYear = {};
for (const y of ['2022', '2023', '2024', '2025', '2026'])
  byYear[y] = line(
    y,
    picks.filter((p) => p.signal_date.startsWith(y)),
  );

const signalDays = new Set(picks.map((p) => p.signal_date)).size;
const tradingDays = new Set(
  stocks.flatMap((s) => s.rows.map((r) => r.date)).filter((d) => d >= START),
).size;
// 全部照做的话，同时会拿着几只
let maxOpen = 0,
  sumOpen = 0,
  counted = 0;
const allDates = [...new Set(stocks.flatMap((s) => s.rows.map((r) => r.date)))]
  .filter((d) => d >= START)
  .sort();
for (const d of allDates) {
  const holding = picks.filter(
    (p) => p.entry_date && p.entry_date <= d && (p.exit_date || p.last_date) >= d,
  ).length;
  maxOpen = Math.max(maxOpen, holding);
  sumOpen += holding;
  counted++;
}
const concurrent = { average: Math.round((sumOpen / counted) * 10) / 10, max: maxOpen };
console.log(`全部照做时同时持有：平均 ${concurrent.average} 只，最多 ${concurrent.max} 只`);
// 照推荐日期顺序连续跟 N 只（都已结束），平均是亏的窗口占多少。
// 用来说明为什么看几天、几周的成绩说明不了规则好坏。
const closedReturns = picks.filter((p) => p.status === 'closed').map((p) => p.return_pct);
const losingWindows = {};
for (const n of [20, 50, 100]) {
  let losing = 0,
    windows = 0;
  for (let s = 0; s + n <= closedReturns.length; s++) {
    windows++;
    if (closedReturns.slice(s, s + n).reduce((a, b) => a + b, 0) <= 0) losing++;
  }
  losingWindows[n] = Math.round((losing / windows) * 100);
}
console.log(`连续跟 N 只、平均是亏的比例：${JSON.stringify(losingWindows)}`);
const reasons = {};
for (const p of picks.filter((p) => p.status === 'closed'))
  reasons[p.exit_reason] = (reasons[p.exit_reason] || 0) + 1;
console.log(
  `\n交易日 ${tradingDays} 天，有推荐的 ${signalDays} 天（${((signalDays / tradingDays) * 100).toFixed(0)}%），每天平均 ${(picks.length / tradingDays).toFixed(2)} 只；出场原因 ${JSON.stringify(reasons)}`,
);

const record = {
  generated_at: new Date().toISOString().slice(0, 10),
  data: 'Yahoo Finance 日线，1,106 只当前上市股票（不含已退市），2022-01 起',
  from: dates[0],
  to: dates.at(-1),
  trading_days: tradingDays,
  signal_days: signalDays,
  all,
  train,
  test,
  by_year: byYear,
  exit_reasons: reasons,
  concurrent,
  losing_windows: losingWindows,
};
fs.writeFileSync('lib/daily-picks-record.json', JSON.stringify(record, null, 2) + '\n');
fs.writeFileSync('artifacts/backtest/daily-picks.json', JSON.stringify(picks));
