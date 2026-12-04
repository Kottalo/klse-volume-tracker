// 涨停确认期的4个信号（来源：抖音视频「涨停板这样用」）。
//
// Bursa 没有 A 股那样的 10% 涨停板，这里把“涨停”换成“强势日”：收盘较昨收涨 ≥ triggerMinGain%，
// 实体为阳线（收≥开），成交量 ≥ triggerMinVolume。之后只在 windowDays 个交易日内找信号（视频的铁律：
// 只做5个交易日内有过涨停的票）。
//
// rows：按日期升序的完成日线 [{date, open, high, low, close, volume}]；只读 rows[0..signal]，不看未来。
// 每个识别函数返回该强势日之后第一次出现的信号，没有则返回 null。

export const DEFAULT_CONFIRMATION_RULES = Object.freeze({
  triggerMinGain: 10,
  triggerMinVolume: 1000000,
  windowDays: 5,
  // 半量锁仓：阴线成交量 ≤ 前一天的这个比例
  halfVolumeRatio: 0.5,
  // 高位横盘：小阳/十字星的实体上限（占昨收%）、横盘最少天数、可低于强势日收盘的容差（%）、变盘日放量倍数
  smallBodyPct: 2,
  platformMinDays: 3,
  platformTolerancePct: 2,
  surgeMultiple: 2,
  // 双针探底：影线 ≥ 实体的倍数，且 ≥ 昨收的百分比
  shadowBodyMultiple: 2,
  shadowMinPct: 3,
});

export const SIGNAL_KINDS = Object.freeze({
  three_yin: '三阴见底',
  half_volume_lock: '半量锁仓',
  high_platform: '高位横盘',
  double_needle: '双针探底',
});

const isYin = (row) => row.close < row.open;
const isYang = (row) => row.close > row.open;
const body = (row) => Math.abs(row.close - row.open);

export function dailyGain(rows, i) {
  if (i < 1) return null;
  const prev = rows[i - 1].close;
  return prev > 0 ? (rows[i].close / prev - 1) * 100 : null;
}

export function isTrigger(rows, t, rules = DEFAULT_CONFIRMATION_RULES) {
  const row = rows[t];
  const gain = dailyGain(rows, t);
  return (
    gain !== null &&
    gain >= rules.triggerMinGain - 1e-9 &&
    row.close >= row.open &&
    row.volume >= rules.triggerMinVolume
  );
}

// 信号1 三阴见底：强势日后连续3根阴线，3根的最低点都没跌破强势日最低价（主力成本线），
// 第4天收出放量阳线（阳线、量大于前一天、收盘高于前一天）= 洗盘结束。
export function threeYin(rows, t) {
  const s = t + 4;
  if (s >= rows.length) return null;
  const yin = rows.slice(t + 1, t + 4);
  if (!yin.every(isYin)) return null;
  if (Math.min(...yin.map((r) => r.low)) < rows[t].low) return null;
  const day = rows[s];
  if (!(isYang(day) && day.volume > rows[s - 1].volume && day.close > rows[s - 1].close))
    return null;
  return { kind: 'three_yin', index: s, levels: { cost_line: rows[t].low } };
}

// 信号2 半量锁仓：窗口内找一根阴线，量比前一天缩小一半以上；以它的开盘价画基准线，
// 之后（仍在窗口内）收盘站上基准线 = 锁仓解除。
export function halfVolumeLock(rows, t, rules = DEFAULT_CONFIRMATION_RULES) {
  const last = Math.min(t + rules.windowDays, rows.length - 1);
  let best = null;
  for (let b = t + 1; b < last; b++) {
    const bar = rows[b];
    if (!isYin(bar) || bar.volume > rules.halfVolumeRatio * rows[b - 1].volume) continue;
    for (let s = b + 1; s <= last; s++) {
      if (rows[s].close > bar.open) {
        if (!best || s < best.index)
          best = { kind: 'half_volume_lock', index: s, levels: { baseline: bar.open } };
        break;
      }
    }
  }
  return best;
}

// 信号3 高位横盘：强势日后至少3根小阳或十字星，收盘都在强势日收盘价附近或上方，量一天比一天小；
// 某一天突然放量（≥前一天的 surgeMultiple 倍）、收阳并高过横盘区收盘 = 变盘向上。
export function highPlatform(rows, t, rules = DEFAULT_CONFIRMATION_RULES) {
  const last = Math.min(t + rules.windowDays, rows.length - 1);
  const floor = rows[t].close * (1 - rules.platformTolerancePct / 100);
  for (let s = t + 1 + rules.platformMinDays; s <= last; s++) {
    const platform = rows.slice(t + 1, s);
    let ok = true;
    for (let k = 0; k < platform.length && ok; k++) {
      const i = t + 1 + k;
      const row = rows[i];
      const small = body(row) <= (rules.smallBodyPct / 100) * rows[i - 1].close + 1e-9;
      const shrinking = row.volume < rows[i - 1].volume;
      ok = small && row.close >= floor && shrinking;
    }
    if (!ok) continue;
    const day = rows[s];
    const top = Math.max(...platform.map((r) => r.close));
    if (isYang(day) && day.volume >= rules.surgeMultiple * rows[s - 1].volume && day.close > top)
      return {
        kind: 'high_platform',
        index: s,
        levels: { platform_low: Math.min(...platform.map((r) => r.low)), platform_top: top },
      };
    // 横盘期一旦出现不合格的一天，后面的日子不再算“同一段横盘”。
    if (!(body(day) <= (rules.smallBodyPct / 100) * rows[s - 1].close && day.close >= floor))
      return null;
  }
  return null;
}

// 信号4 双针探底：先一根长上影（试探上方抛压），紧接一根长下影（清掉最后一批筹码），
// 下影的最低点没跌破强势日最低价。长影线 = 影线 ≥ 实体的 shadowBodyMultiple 倍，且 ≥ 昨收的 shadowMinPct%。
export function doubleNeedle(rows, t, rules = DEFAULT_CONFIRMATION_RULES) {
  const last = Math.min(t + rules.windowDays, rows.length - 1);
  const longShadow = (shadow, row, prevClose) =>
    shadow >= rules.shadowBodyMultiple * body(row) &&
    shadow >= (rules.shadowMinPct / 100) * prevClose;
  for (let u = t + 1; u < last; u++) {
    const up = rows[u];
    const down = rows[u + 1];
    const upper = up.high - Math.max(up.open, up.close);
    const lower = Math.min(down.open, down.close) - down.low;
    if (
      longShadow(upper, up, rows[u - 1].close) &&
      longShadow(lower, down, up.close) &&
      down.low >= rows[t].low
    )
      return {
        kind: 'double_needle',
        index: u + 1,
        levels: { needle_high: up.high, needle_low: down.low },
      };
  }
  return null;
}

const DETECTORS = [threeYin, halfVolumeLock, highPlatform, doubleNeedle];

// 视频的“两个维度”：量（强势日次日缩量）和价（回踩不破强势日实体一半、不破开盘价）。
// 作为附加说明返回，不参与上面4个信号本身的判定。
export function twoDimensionCheck(rows, t, s) {
  const trigger = rows[t];
  const mid = (trigger.open + trigger.close) / 2;
  const after = rows.slice(t + 1, s + 1);
  return {
    next_day_volume_shrank: rows[t + 1] ? rows[t + 1].volume < trigger.volume : null,
    held_half_body: after.every((r) => r.close >= mid),
    held_trigger_open: after.every((r) => r.close >= trigger.open),
  };
}

// 找出整段日线里所有强势日及其确认信号；同一强势日每种信号最多一次。
export function findConfirmationSignals(rows, rules = DEFAULT_CONFIRMATION_RULES) {
  const out = [];
  for (let t = 1; t < rows.length - 1; t++) {
    if (!isTrigger(rows, t, rules)) continue;
    for (const detect of DETECTORS) {
      const hit = detect(rows, t, rules);
      if (!hit || hit.index - t > rules.windowDays) continue;
      out.push({
        ...hit,
        name: SIGNAL_KINDS[hit.kind],
        trigger_index: t,
        trigger_date: rows[t].date,
        trigger_gain: dailyGain(rows, t),
        date: rows[hit.index].date,
        stop: rows[t].low,
        checks: twoDimensionCheck(rows, t, hit.index),
      });
    }
  }
  return out;
}
