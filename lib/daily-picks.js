// 每日精选「稳健新高」：收盘后选股、按计划结算、汇总成绩单。
// 回测（scripts/backtest/daily-picks.js）和线上服务用的是这同一份代码，线上的规则就是回测过的规则。
//
// 规则来源：docs/daily-picks.md。2022–2024 年挑规则和交易计划，2025–2026 年检验。

export const DAILY_PICK_RULE = Object.freeze({
  name: '稳健新高',
  highLookback: 60, // 收盘创近60个交易日收盘新高
  minGain: 0, // 当天涨幅 > 0%
  maxGain: 5, // 当天涨幅 ≤ 5%（不追大涨）
  volumeMultiple: 1.5, // 成交量 ≥ 前20日均量的1.5倍
  maxVolatility: 2.5, // 前20日每日涨跌幅的标准差 ≤ 2.5%
  minPrice: 0.2,
  maxPrice: 3, // 不含 RM3
  minAverageValue: 200000, // 前20日平均成交额（RM）
  holdDays: 20, // 次日开盘买，持有20个交易日收盘卖
  stopPct: 12, // 跌到信号日收盘价的88%就卖
  maxPicks: 3,
  costPct: 0.4, // 来回成本（佣金、印花税、清算费的粗略合计）
});

const round = (v, dp = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);

// rows：按日期升序的完成日线 [{date, open, high, low, close, volume}]，只看 rows[0..i]。
export function dailyPickMetrics(rows, i = rows.length - 1) {
  if (i < 61 || i >= rows.length) return null;
  const today = rows[i];
  let high60 = -Infinity;
  for (let k = i - 60; k < i; k++) high60 = Math.max(high60, rows[k].close);
  let volumeSum = 0,
    valueSum = 0;
  const returns = [];
  for (let k = i - 20; k < i; k++) {
    volumeSum += rows[k].volume;
    valueSum += rows[k].close * rows[k].volume;
    returns.push(rows[k].close / rows[k - 1].close - 1);
  }
  const mean = returns.reduce((s, x) => s + x, 0) / returns.length;
  const volatility =
    Math.sqrt(returns.reduce((s, x) => s + (x - mean) ** 2, 0) / returns.length) * 100;
  let largestMove = 0;
  for (let k = i - 59; k <= i; k++)
    largestMove = Math.max(largestMove, Math.abs(rows[k].close / rows[k - 1].close - 1) * 100);
  const average = (n) => rows.slice(i - n + 1, i + 1).reduce((s, r) => s + r.close, 0) / n;
  const averageVolume20 = volumeSum / 20;
  return {
    date: today.date,
    close: today.close,
    gain: (today.close / rows[i - 1].close - 1) * 100,
    high60,
    volume: today.volume,
    average_volume20: averageVolume20,
    volume_multiple: averageVolume20 > 0 ? today.volume / averageVolume20 : null,
    ma20: average(20),
    ma60: average(60),
    volatility20: volatility,
    average_value20: valueSum / 20,
    largest_move60: largestMove,
  };
}

export function evaluateDailyPick(rows, i = rows.length - 1, rule = DAILY_PICK_RULE) {
  const m = dailyPickMetrics(rows, i);
  if (!m) return { pass: false, metrics: null, failed: ['历史不足62个交易日'] };
  const checks = [
    [
      m.close >= rule.minPrice && m.close < rule.maxPrice,
      `价格不在 RM${rule.minPrice}–${rule.maxPrice}`,
    ],
    [m.average_value20 >= rule.minAverageValue, '成交额不足'],
    [m.close > m.high60, `没有创${rule.highLookback}日收盘新高`],
    [m.gain > rule.minGain && m.gain <= rule.maxGain, `当天涨幅不在 0–${rule.maxGain}%`],
    [m.volume_multiple >= rule.volumeMultiple, `成交量不到20日均量${rule.volumeMultiple}倍`],
    [m.ma20 > m.ma60, '20日线不在60日线之上'],
    [m.volatility20 <= rule.maxVolatility, '近20日波动太大'],
    // 单日涨跌超过50%多半是除权没调整或数据错误，均线和新高都会算错，这类股票先不选。
    [m.largest_move60 <= 50, '近60日有单日涨跌超过50%（疑似除权或数据错误）'],
  ];
  const failed = checks.filter(([ok]) => !ok).map(([, why]) => why);
  return { pass: failed.length === 0, metrics: m, failed };
}

// 同一天超过上限时，按前20日平均成交额从大到小取（越容易买卖越好）。
export function rankDailyPicks(candidates, limit = DAILY_PICK_RULE.maxPicks) {
  return [...candidates]
    .sort(
      (a, b) =>
        b.metrics.average_value20 - a.metrics.average_value20 || a.stock.localeCompare(b.stock),
    )
    .slice(0, limit);
}

export function pickPlan(metrics, rule = DAILY_PICK_RULE) {
  return {
    signal_close: metrics.close,
    stop: round(metrics.close * (1 - rule.stopPct / 100)),
    hold_days: rule.holdDays,
  };
}

// 按计划结算一条推荐。bars：信号日之后的完成日线（升序，只含有成交的交易日）。
// 返回 status：pending 待买入 / cancelled 开盘已破止损不买 / open 持有中 / closed 已结束。
export function settleDailyPick(pick, bars, rule = DAILY_PICK_RULE) {
  if (!bars.length) return { status: 'pending' };
  const entry = bars[0];
  const base = { entry_date: entry.date, entry_price: entry.open };
  if (entry.open <= pick.stop)
    return { ...base, status: 'cancelled', exit_reason: '开盘已低于止损价，按计划不买' };
  const net = (price) => round((price / entry.open - 1) * 100 - rule.costPct, 2);
  const hold = pick.hold_days || rule.holdDays;
  for (let k = 0; k < Math.min(hold, bars.length); k++) {
    const bar = bars[k];
    // 一开盘就跳空超过30%，几乎都是除权或资本分配（日线没有按它调整），不是真的涨跌：
    // 按前一交易日收盘结算，并标出来供人工核对。
    if (k > 0 && Math.abs(bar.open / bars[k - 1].close - 1) > 0.3)
      return {
        ...base,
        status: 'closed',
        exit_date: bars[k - 1].date,
        exit_price: bars[k - 1].close,
        exit_reason: '疑似除权或资本分配（单日跳空超过30%），按前一交易日收盘结算',
        days_held: k,
        return_pct: net(bars[k - 1].close),
        needs_review: true,
      };
    if (k > 0 && bar.open <= pick.stop)
      return {
        ...base,
        status: 'closed',
        exit_date: bar.date,
        exit_price: bar.open,
        exit_reason: '止损（开盘跌破）',
        days_held: k + 1,
        return_pct: net(bar.open),
      };
    if (bar.low <= pick.stop)
      return {
        ...base,
        status: 'closed',
        exit_date: bar.date,
        exit_price: pick.stop,
        exit_reason: '止损',
        days_held: k + 1,
        return_pct: net(pick.stop),
      };
    if (k === hold - 1)
      return {
        ...base,
        status: 'closed',
        exit_date: bar.date,
        exit_price: bar.close,
        exit_reason: `持有满${hold}个交易日卖出`,
        days_held: hold,
        return_pct: net(bar.close),
      };
  }
  const last = bars.at(-1);
  return {
    ...base,
    status: 'open',
    last_date: last.date,
    last_price: last.close,
    days_held: bars.length,
    return_pct: net(last.close),
  };
}

const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);

// 成绩单：只统计已结束的；持有中的另列，不混进胜率。
export function scorecard(picks) {
  const closed = picks.filter((p) => p.status === 'closed' && Number.isFinite(p.return_pct));
  const wins = closed.filter((p) => p.return_pct > 0);
  const losses = closed.filter((p) => p.return_pct <= 0);
  const compared = closed.filter((p) => Number.isFinite(p.market_return_pct));
  return {
    total: picks.length,
    closed: closed.length,
    open: picks.filter((p) => p.status === 'open').length,
    pending: picks.filter((p) => p.status === 'pending').length,
    cancelled: picks.filter((p) => p.status === 'cancelled').length,
    wins: wins.length,
    win_rate: closed.length ? round((wins.length / closed.length) * 100, 1) : null,
    average_return: round(avg(closed.map((p) => p.return_pct)), 2),
    average_win: round(avg(wins.map((p) => p.return_pct)), 2),
    average_loss: round(avg(losses.map((p) => p.return_pct)), 2),
    best: closed.length ? round(Math.max(...closed.map((p) => p.return_pct)), 2) : null,
    worst: closed.length ? round(Math.min(...closed.map((p) => p.return_pct)), 2) : null,
    market_average_return: round(avg(compared.map((p) => p.market_return_pct)), 2),
    beat_market: compared.filter((p) => p.return_pct > p.market_return_pct).length,
    compared: compared.length,
  };
}
