// 每日精选的线上部分：建表、收盘后选股、按日结算、成绩单和 Telegram 每日一条。
// 规则与结算逻辑在 lib/daily-picks.js（回测用的同一份）。
import fs from 'node:fs';
import {
  DAILY_PICK_RULE,
  evaluateDailyPick,
  pickPlan,
  rankDailyPicks,
  scorecard,
  settleDailyPick,
} from './daily-picks.js';

export const DAILY_PICK_BACKTEST = JSON.parse(
  fs.readFileSync(new URL('./daily-picks-record.json', import.meta.url), 'utf8'),
);

// 收盘后多久开始选：17:00收市，17:00起回填日线，留出时间。
export const PUBLISH_AFTER = '17:45';
// 回填没跑完也最晚这个时间发，资料覆盖率写进记录。
export const PUBLISH_LATEST_WAIT = '19:00';
// 下一交易日这个时间之后再发就晚了（“次日开盘买”已经过去），改为记一笔“错过”。
export const PUBLISH_DEADLINE = '08:55';

const COMPLETE = 'open>0 AND high>0 AND low>0 AND close>0 AND volume>0';
const round = (v, dp = 4) => (Number.isFinite(v) ? Math.round(v * 10 ** dp) / 10 ** dp : null);
const epoch = (date, hm) => Date.parse(`${date}T${hm}:00+08:00`) / 1000;

export function ensureDailyPickTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS daily_picks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_date TEXT NOT NULL, stock TEXT NOT NULL, name TEXT, numeric_code TEXT, rank INTEGER,
    signal_close REAL, stop REAL, hold_days INTEGER, metrics TEXT, published_at REAL,
    status TEXT DEFAULT 'pending', entry_date TEXT, entry_price REAL,
    exit_date TEXT, exit_price REAL, exit_reason TEXT, days_held INTEGER,
    last_date TEXT, last_price REAL, return_pct REAL, market_return_pct REAL,
    needs_review INTEGER DEFAULT 0, updated_at REAL,
    UNIQUE(signal_date, stock));`);
  db.exec(`CREATE TABLE IF NOT EXISTS daily_pick_runs (
    date TEXT PRIMARY KEY, created_at REAL, candidates INTEGER, picked INTEGER,
    data_share REAL, outbox_id INTEGER, text TEXT, note TEXT);`);
}

export function nextTradingDate(date, holidays = []) {
  const day = new Date(date + 'T00:00:00Z');
  do day.setUTCDate(day.getUTCDate() + 1);
  while ([0, 6].includes(day.getUTCDay()) || holidays.includes(day.toISOString().slice(0, 10)));
  return day.toISOString().slice(0, 10);
}

export function addTradingDays(date, n, holidays = []) {
  let day = date;
  for (let k = 0; k < n; k++) day = nextTradingDate(day, holidays);
  return day;
}

// 同期可比股票：信号日收盘 RM0.20–3、买入日和卖出日都有成交，买入日开盘买、卖出日收盘卖的平均（扣成本）。
export function marketReturn(db, signalDate, entryDate, exitDate, rule = DAILY_PICK_RULE) {
  const row = db
    .prepare(
      `SELECT AVG(r) r, COUNT(*) n FROM (
        SELECT (x.close / e.open - 1) * 100 - ? r FROM daily_vol s
        JOIN daily_vol e ON e.stock=s.stock AND e.date=? AND e.open>0
        JOIN daily_vol x ON x.stock=s.stock AND x.date=? AND x.close>0
        WHERE s.date=? AND s.close>=? AND s.close<?) WHERE ABS(r) < 200`,
    )
    .get(rule.costPct, entryDate, exitDate, signalDate, rule.minPrice, rule.maxPrice);
  return row?.n ? round(row.r, 2) : null;
}

// 把还没结束的推荐按最新日线结算一遍。
// Yahoo 在除权、拆股后会把整段历史价格一起调整；用信号日“现在的收盘价 / 当时冻结的收盘价”
// 得出调整系数，止损按同一比例换算，价格换回推荐当时的口径显示，收益率不受影响。
export function settleDailyPicks(db, rule = DAILY_PICK_RULE, now = Date.now() / 1000) {
  const active = db.prepare("SELECT * FROM daily_picks WHERE status IN ('pending','open')").all();
  const signalClose = db.prepare(
    'SELECT close FROM daily_vol WHERE stock=? AND date=? AND close>0',
  );
  const bars = db.prepare(
    `SELECT date,open,high,low,close,volume FROM daily_vol WHERE stock=? AND date>? AND ${COMPLETE} ORDER BY date LIMIT ?`,
  );
  const update = db.prepare(`UPDATE daily_picks SET status=?, entry_date=?, entry_price=?,
    exit_date=?, exit_price=?, exit_reason=?, days_held=?, last_date=?, last_price=?, return_pct=?,
    market_return_pct=?, needs_review=?, updated_at=? WHERE id=?`);
  let changed = 0;
  for (const pick of active) {
    const current = signalClose.get(pick.stock, pick.signal_date)?.close;
    const factor =
      current && Math.abs(current / pick.signal_close - 1) > 0.005
        ? current / pick.signal_close
        : 1;
    const back = (v) => (Number.isFinite(v) ? round(v / factor) : null);
    const result = settleDailyPick(
      { ...pick, stop: pick.stop * factor },
      bars.all(pick.stock, pick.signal_date, pick.hold_days),
      rule,
    );
    if (result.status === 'pending' && pick.status === 'pending') continue;
    const market =
      result.status === 'closed'
        ? marketReturn(db, pick.signal_date, result.entry_date, result.exit_date, rule)
        : null;
    update.run(
      result.status,
      result.entry_date ?? null,
      pick.entry_price ?? back(result.entry_price),
      result.exit_date ?? null,
      back(result.exit_price),
      result.exit_reason ?? null,
      result.days_held ?? null,
      result.last_date ?? null,
      back(result.last_price),
      result.return_pct ?? null,
      market,
      result.needs_review || factor !== 1 ? 1 : 0,
      now,
      pick.id,
    );
    changed++;
  }
  return changed;
}

// 收盘后选股：只用完成日线，最后一根必须就是今天；已推荐且还没结束的股票不重复推荐。
export function generateDailyPicks(db, date, { rule = DAILY_PICK_RULE, limit, now } = {}) {
  const since = new Date(Date.parse(date + 'T00:00:00Z') - 200 * 86400e3)
    .toISOString()
    .slice(0, 10);
  const universe = new Map(
    db
      .prepare('SELECT stock,name,code FROM universe WHERE active=1')
      .all()
      .map((u) => [u.stock, u]),
  );
  const rowsByStock = new Map();
  for (const row of db
    .prepare(
      `SELECT stock,date,open,high,low,close,volume FROM daily_vol WHERE date<=? AND date>=? AND ${COMPLETE} ORDER BY stock,date`,
    )
    .all(date, since)) {
    if (!universe.has(row.stock)) continue;
    if (!rowsByStock.has(row.stock)) rowsByStock.set(row.stock, []);
    rowsByStock.get(row.stock).push(row);
  }
  const busy = new Set(
    db
      .prepare("SELECT stock FROM daily_picks WHERE status IN ('pending','open')")
      .all()
      .map((r) => r.stock),
  );
  const candidates = [];
  for (const [stock, rows] of rowsByStock) {
    if (rows.at(-1).date !== date || busy.has(stock)) continue;
    const result = evaluateDailyPick(rows, rows.length - 1, rule);
    if (result.pass) candidates.push({ stock, metrics: result.metrics });
  }
  const picked = rankDailyPicks(candidates, limit ?? rule.maxPicks);
  const insert =
    db.prepare(`INSERT OR IGNORE INTO daily_picks(signal_date,stock,name,numeric_code,rank,
    signal_close,stop,hold_days,metrics,published_at,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?)`);
  picked.forEach((c, k) => {
    const plan = pickPlan(c.metrics, rule);
    const u = universe.get(c.stock);
    insert.run(
      date,
      c.stock,
      u?.name ?? null,
      u?.code ?? null,
      k + 1,
      plan.signal_close,
      plan.stop,
      plan.hold_days,
      JSON.stringify(c.metrics),
      now ?? Date.now() / 1000,
      now ?? Date.now() / 1000,
    );
  });
  return { candidates: candidates.length, picks: picked.map((c) => c.stock) };
}

const money = (v) => (Number.isFinite(v) ? `RM ${+v.toFixed(3)}` : '—');
const signed = (v) => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}%` : '—');
const shortDate = (d) => `${+d.slice(5, 7)}月${+d.slice(8, 10)}日`;

export function backtestLine(record = DAILY_PICK_BACKTEST) {
  const a = record.all;
  return `历史回测（${record.from.slice(0, 4)}–${record.to.slice(0, 4)}，${a.closed.toLocaleString('en-MY')} 笔）：赚钱 ${a.win_rate}%，每笔平均 ${signed(a.average_return)}（赚 ${signed(a.average_win)} / 亏 ${signed(a.average_loss)}），同期可比股票 ${signed(a.market_average_return)}`;
}

export function scorecardLines(card, started) {
  if (!card.total) return ['实盘记录：今天开始记录，每一只都会公开结算。'];
  const lines = [`实盘记录（${shortDate(started)}起，共推荐 ${card.total} 只）`];
  if (card.closed)
    lines.push(
      `已结束 ${card.closed} 只：赚钱 ${card.wins} 只（${card.win_rate}%），每笔平均 ${signed(card.average_return)}，同期可比股票 ${signed(card.market_average_return)}`,
    );
  else lines.push('还没有已结束的推荐（每只最多拿20个交易日）');
  lines.push(`持有中 ${card.open} 只 · 待买入 ${card.pending} 只`);
  return lines;
}

export function dailyDigestText({ date, picks, settled, card, started, url, holidays = [] }) {
  const lines = [`📋 每日精选 · ${shortDate(date)}收盘 · ${DAILY_PICK_RULE.name}`, ''];
  if (!picks.length) lines.push('今天没有符合条件的股票，宁缺毋滥。', '');
  const exitDay = shortDate(addTradingDays(date, DAILY_PICK_RULE.holdDays, holidays));
  picks.forEach((p, k) => {
    const m = typeof p.metrics === 'string' ? JSON.parse(p.metrics) : p.metrics;
    lines.push(
      `${k + 1}. ${p.stock}${p.numeric_code ? `（${p.numeric_code}）` : ''} 收盘 ${money(p.signal_close)}`,
      `   买：下一交易日开盘价；开盘已低于止损价就不买`,
      `   止损：${money(p.stop)}（跌到就卖）`,
      `   卖：持有20个交易日，约${exitDay}收盘卖`,
      `   依据：创60日收盘新高，今天 ${signed(m.gain)}，量为20日均量 ${m.volume_multiple.toFixed(1)} 倍，近20日波动 ${m.volatility20.toFixed(1)}%`,
      '',
    );
  });
  if (settled.length) {
    lines.push('今天结束的推荐：');
    for (const p of settled)
      lines.push(
        p.status === 'cancelled'
          ? `· ${p.stock}：${p.exit_reason}`
          : `· ${p.stock} ${signed(p.return_pct)}（${p.exit_reason}）`,
      );
    lines.push('');
  }
  lines.push(...scorecardLines(card, started), '', backtestLine());
  lines.push(
    '',
    '⚠️ 单只结果接近抛硬币，约一半会亏；整体靠赚的时候赚得多、亏的时候有止损。几天、几周的成绩说明不了好坏，只挑其中几只跟，结果也可能和统计差很远。这不是投资建议。',
  );
  if (url) lines.push('', `完整记录：${url}`);
  return lines.join('\n');
}

// 是否该发今天的精选。返回 {action:'wait'|'run'|'missed', date, share}
export function dailyPickTiming(db, date, nowSec, holidays = []) {
  if (db.prepare('SELECT 1 FROM daily_pick_runs WHERE date=?').get(date))
    return { action: 'done', date };
  if (nowSec < epoch(date, PUBLISH_AFTER)) return { action: 'wait', date };
  if (nowSec >= epoch(nextTradingDate(date, holidays), PUBLISH_DEADLINE))
    return { action: 'missed', date };
  const { total, fresh } = db
    .prepare(
      'SELECT COUNT(*) total, SUM(CASE WHEN history_success>=? THEN 1 ELSE 0 END) fresh FROM universe WHERE active=1',
    )
    .get(epoch(date, '17:00'));
  const share = total ? (fresh || 0) / total : 0;
  if (share >= 0.9 || nowSec >= epoch(date, PUBLISH_LATEST_WAIT))
    return { action: 'run', date, share };
  return { action: 'wait', date, share };
}

export function runDailyPicks(db, cfg, { date, now = Date.now() / 1000, url = '', share = null }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare('SELECT 1 FROM daily_pick_runs WHERE date=?').get(date)) {
      db.exec('ROLLBACK');
      return null;
    }
    settleDailyPicks(db, DAILY_PICK_RULE, now);
    const result = generateDailyPicks(db, date, { now });
    const all = db.prepare('SELECT * FROM daily_picks ORDER BY signal_date, rank').all();
    const picks = all.filter((p) => p.signal_date === date);
    const settled = all.filter(
      (p) =>
        (p.status === 'closed' && p.exit_date === date) ||
        (p.status === 'cancelled' && p.entry_date === date),
    );
    const text = dailyDigestText({
      date,
      picks,
      settled,
      card: scorecard(all),
      started: all[0]?.signal_date || date,
      url,
      holidays: cfg.market_holidays || [],
    });
    let outboxId = null;
    if (cfg.daily_picks_telegram !== false)
      outboxId = db
        .prepare("INSERT INTO notification_outbox(ts,text,kind) VALUES(?,?,'daily_picks')")
        .run(Math.floor(now), text).lastInsertRowid;
    db.prepare(
      'INSERT INTO daily_pick_runs(date,created_at,candidates,picked,data_share,outbox_id,text,note) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      date,
      now,
      result.candidates,
      result.picks.length,
      share,
      outboxId,
      text,
      cfg.daily_picks_telegram === false ? '仅网页' : null,
    );
    db.exec('COMMIT');
    return { ...result, text, outboxId };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// 错过发布时间（服务器停机等）：照实记一笔，不补发过期的推荐。
export function recordMissedRun(db, date, now = Date.now() / 1000) {
  settleDailyPicks(db, DAILY_PICK_RULE, now);
  db.prepare(
    "INSERT OR IGNORE INTO daily_pick_runs(date,created_at,candidates,picked,note) VALUES(?,?,0,0,'错过发布时间，未发推荐')",
  ).run(date, now);
}

// 网页用。实时推送的状态只带最近 limit 条，完整记录走 /api/picks。
export function dailyPickState(db, { limit = 2000, holidays = [] } = {}) {
  const picks = db
    .prepare('SELECT * FROM daily_picks ORDER BY signal_date DESC, rank LIMIT ?')
    .all(limit)
    .map((p) => ({
      ...p,
      metrics: p.metrics ? JSON.parse(p.metrics) : null,
      // 还没结束的：按计划约哪天收盘卖（信号日后第 hold_days 个交易日）
      planned_exit:
        p.status === 'pending' || p.status === 'open'
          ? addTradingDays(p.signal_date, p.hold_days, holidays)
          : null,
    }));
  const all = db.prepare('SELECT status,return_pct,market_return_pct FROM daily_picks').all();
  const latest =
    db.prepare('SELECT * FROM daily_pick_runs ORDER BY date DESC LIMIT 1').get() || null;
  const started = db.prepare('SELECT MIN(signal_date) d FROM daily_picks').get()?.d || null;
  return {
    rule: DAILY_PICK_RULE,
    backtest: DAILY_PICK_BACKTEST,
    latest_run: latest && { ...latest, text: undefined },
    today: latest ? picks.filter((p) => p.signal_date === latest.date) : [],
    picks,
    total: all.length,
    scorecard: scorecard(all),
    started,
  };
}
