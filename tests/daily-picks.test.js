import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  DAILY_PICK_RULE,
  evaluateDailyPick,
  pickPlan,
  rankDailyPicks,
  scorecard,
  settleDailyPick,
} from '../lib/daily-picks.js';
import {
  addTradingDays,
  dailyPickTiming,
  ensureDailyPickTables,
  nextTradingDate,
  runDailyPicks,
  settleDailyPicks,
} from '../lib/daily-pick-service.js';

// 70根稳步小涨的日K，最后一根创60日收盘新高、涨2%、放量2倍：满足「稳健新高」。
function passingRows({ start = '2026-08-03', base = 1, volume = 600000, n = 70 } = {}) {
  const rows = [];
  let date = start;
  for (let k = 0; k < n - 1; k++) {
    const close = base * (1 + 0.001 * k + (k % 2 ? 0.004 : -0.004));
    rows.push({ date, open: close, high: close * 1.005, low: close * 0.995, close, volume });
    date = nextTradingDate(date);
  }
  const prev = rows.at(-1).close;
  const close = Math.max(...rows.slice(-60).map((r) => r.close)) * 1.02;
  rows.push({ date, open: prev, high: close, low: prev, close, volume: volume * 2 });
  assert.ok(close / prev - 1 < 0.05);
  return rows;
}

test('稳健新高：七个条件都满足才入选，每一条单独不满足都会被挡下', () => {
  const rows = passingRows();
  const ok = evaluateDailyPick(rows);
  assert.equal(ok.pass, true, ok.failed.join('、'));
  const last = rows.length - 1;
  const variants = {
    price: (r) =>
      r.map((x) => ({
        ...x,
        open: x.open * 3,
        high: x.high * 3,
        low: x.low * 3,
        close: x.close * 3,
      })),
    value: (r) => r.map((x, i) => (i < last ? { ...x, volume: 100000 } : x)),
    high: (r) =>
      r.map((x, i) => (i === last - 30 ? { ...x, close: x.close * 1.2, high: x.close * 1.2 } : x)),
    bigGain: (r) =>
      r.map((x, i) =>
        i === last ? { ...x, close: r[last - 1].close * 1.06, high: r[last - 1].close * 1.06 } : x,
      ),
    volume: (r) => r.map((x, i) => (i === last ? { ...x, volume: 600000 * 1.4 } : x)),
    trend: (r) =>
      r.map((x, i) => (i >= last - 25 && i < last ? { ...x, close: x.close * 0.9 } : x)),
  };
  for (const [name, change] of Object.entries(variants))
    assert.equal(evaluateDailyPick(change(rows)).pass, false, name);
  assert.equal(evaluateDailyPick(rows.slice(0, 61)).pass, false); // 历史不足
});

test('只用到当天为止的数据：后面加什么都不改变当天的判断', () => {
  const rows = passingRows();
  const last = rows.length - 1;
  const future = [
    ...rows,
    { ...rows[last], date: '2099-01-01', close: 0.01, low: 0.01, volume: 1 },
  ];
  assert.deepEqual(evaluateDailyPick(future, last), evaluateDailyPick(rows));
});

test('近60日有超过50%的单日涨跌（疑似除权）不选', () => {
  const rows = passingRows();
  rows[30] = { ...rows[30], close: rows[29].close * 1.6 };
  const result = evaluateDailyPick(rows);
  assert.equal(result.pass, false);
  assert.ok(result.failed.some((f) => f.includes('50%')));
});

test('同一天超过3只时按20日平均成交额取前3', () => {
  const c = (stock, value) => ({ stock, metrics: { average_value20: value } });
  assert.deepEqual(
    rankDailyPicks([c('A', 1), c('B', 5), c('C', 3), c('D', 4)]).map((x) => x.stock),
    ['B', 'D', 'C'],
  );
});

const bar = (date, open, high, low, close) => ({ date, open, high, low, close, volume: 1 });
const plan = { signal_close: 1, stop: 0.88, hold_days: 3 };

test('结算：待买入、开盘破止损不买、盘中止损、开盘跌破止损、持有到期、持有中', () => {
  assert.deepEqual(settleDailyPick(plan, []), { status: 'pending' });
  assert.equal(settleDailyPick(plan, [bar('d1', 0.87, 0.9, 0.86, 0.89)]).status, 'cancelled');
  const stop = settleDailyPick(plan, [
    bar('d1', 1, 1.02, 0.95, 1),
    bar('d2', 0.97, 0.98, 0.85, 0.9),
  ]);
  assert.equal(stop.exit_reason, '止损');
  assert.equal(stop.exit_price, 0.88);
  assert.equal(stop.return_pct, -12.4);
  const gap = settleDailyPick(plan, [bar('d1', 1, 1, 0.99, 1), bar('d2', 0.8, 0.82, 0.78, 0.8)]);
  assert.equal(gap.exit_reason, '止损（开盘跌破）');
  assert.equal(gap.exit_price, 0.8);
  const held = settleDailyPick(plan, [
    bar('d1', 1, 1.05, 0.99, 1.04),
    bar('d2', 1.04, 1.1, 1.03, 1.08),
    bar('d3', 1.08, 1.12, 1.07, 1.1),
    bar('d4', 2, 2, 2, 2),
  ]);
  assert.deepEqual(
    [held.status, held.exit_date, held.exit_price, held.days_held, held.return_pct],
    ['closed', 'd3', 1.1, 3, 9.6],
  );
  const open = settleDailyPick(plan, [bar('d1', 1, 1.05, 0.99, 1.04)]);
  assert.deepEqual([open.status, open.last_price, open.return_pct], ['open', 1.04, 3.6]);
});

test('结算：跳空超过30%当作除权或资本分配，按前一天收盘结算并标出', () => {
  const r = settleDailyPick(plan, [
    bar('d1', 1, 1.02, 0.99, 1.02),
    bar('d2', 0.3, 0.31, 0.29, 0.3),
  ]);
  assert.deepEqual(
    [r.status, r.exit_date, r.exit_price, r.needs_review, r.return_pct],
    ['closed', 'd1', 1.02, true, 1.6],
  );
});

test('成绩单只把已结束的算进胜率，并和同期可比股票比较', () => {
  const card = scorecard([
    { status: 'closed', return_pct: 10, market_return_pct: 1 },
    { status: 'closed', return_pct: -5, market_return_pct: -1 },
    { status: 'open', return_pct: 50 },
    { status: 'pending' },
  ]);
  assert.deepEqual(
    [
      card.closed,
      card.wins,
      card.win_rate,
      card.average_return,
      card.open,
      card.pending,
      card.beat_market,
    ],
    [2, 1, 50, 2.5, 1, 1, 1],
  );
});

// ---------- 数据库：收盘后发一次、按天结算 ----------
function memoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE universe(stock TEXT PRIMARY KEY, name TEXT, code TEXT, active INTEGER DEFAULT 1, history_success REAL);
    CREATE TABLE daily_vol(stock TEXT, date TEXT, volume INTEGER, open REAL, high REAL, low REAL, close REAL, PRIMARY KEY(stock,date));
    CREATE TABLE notification_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, text TEXT, attempts INTEGER DEFAULT 0, sent_at INTEGER, last_error TEXT, kind TEXT, charts TEXT, cancelled_at INTEGER);`);
  ensureDailyPickTables(db);
  return db;
}
function seed(db, stock, rows) {
  db.prepare('INSERT OR REPLACE INTO universe(stock,name,code,active) VALUES(?,?,?,1)').run(
    stock,
    stock + ' Bhd',
    '0' + stock.length,
  );
  const insert = db.prepare(
    'INSERT OR REPLACE INTO daily_vol(stock,date,volume,open,high,low,close) VALUES(?,?,?,?,?,?,?)',
  );
  for (const r of rows) insert.run(stock, r.date, r.volume, r.open, r.high, r.low, r.close);
}

test('收盘后：最多3只、按成交额排序、只发一次，已推荐未结束的不重复推荐', () => {
  const db = memoryDb();
  const rows = passingRows();
  const date = rows.at(-1).date;
  for (const [stock, volume] of [
    ['AAA', 600000],
    ['BBB', 900000],
    ['CCC', 700000],
    ['DDD', 800000],
  ])
    seed(db, stock, passingRows({ volume }));
  seed(
    db,
    'FLAT',
    passingRows().map((r) => ({ ...r, close: 1, open: 1, high: 1.01, low: 0.99 })),
  );
  const cfg = { market_holidays: [] };
  const first = runDailyPicks(db, cfg, { date, now: 1, url: 'https://example.test' });
  assert.equal(first.candidates, 4);
  assert.deepEqual(first.picks, ['BBB', 'DDD', 'CCC']);
  assert.match(first.text, /每日精选/);
  assert.match(first.text, /止损：RM/);
  assert.match(first.text, /这不是投资建议/);
  const outbox = db.prepare("SELECT * FROM notification_outbox WHERE kind='daily_picks'").all();
  assert.equal(outbox.length, 1);
  assert.equal(runDailyPicks(db, cfg, { date, now: 2 }), null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n, 1);

  // 关掉 Telegram 时只记网页，不进发送队列
  const db2 = memoryDb();
  seed(db2, 'AAA', passingRows());
  runDailyPicks(db2, { daily_picks_telegram: false }, { date, now: 1 });
  assert.equal(db2.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n, 0);
  assert.equal(db2.prepare('SELECT note FROM daily_pick_runs').get().note, '仅网页');
});

test('按天结算到期，并算出同期可比股票的平均；除权后价格整体调整不会误判止损', () => {
  const db = memoryDb();
  const rows = passingRows();
  const date = rows.at(-1).date;
  seed(db, 'AAA', rows);
  seed(
    db,
    'MKT',
    passingRows({ volume: 100 }).map((r) => ({ ...r, close: 1, open: 1, high: 1, low: 1 })),
  );
  runDailyPicks(db, {}, { date, now: 1 });
  const pick = db.prepare('SELECT * FROM daily_picks').get();
  assert.equal(pick.stop, +(pick.signal_close * 0.88).toFixed(4));
  // 之后20个交易日：每天涨一点
  let day = date;
  for (let k = 1; k <= 22; k++) {
    day = nextTradingDate(day);
    const px = pick.signal_close * (1 + 0.005 * k);
    seed(db, 'AAA', [
      { date: day, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 500000 },
    ]);
    seed(db, 'MKT', [{ date: day, open: 1, high: 1, low: 1, close: 1, volume: 100 }]);
  }
  // Yahoo 除权后整体调整：所有价格乘 0.8（含信号日），不能因此“跌破止损”
  db.prepare(
    'UPDATE daily_vol SET open=open*0.8, high=high*0.8, low=low*0.8, close=close*0.8 WHERE stock=?',
  ).run('AAA');
  settleDailyPicks(db);
  const done = db.prepare('SELECT * FROM daily_picks').get();
  assert.equal(done.status, 'closed');
  assert.equal(done.exit_date, addTradingDays(date, 20));
  assert.equal(done.exit_reason, '持有满20个交易日卖出');
  assert.ok(
    Math.abs(done.entry_price - pick.signal_close * 1.005) < 1e-3,
    '买入价按推荐当时的口径显示',
  );
  assert.ok(done.return_pct > 8 && done.return_pct < 10, String(done.return_pct));
  // 同期可比股票 = AAA 自己和 MKT（持平，扣成本 −0.4%）的平均，和回测口径相同
  assert.ok(Math.abs(done.market_return_pct - (done.return_pct - 0.4) / 2) < 0.01);
  assert.equal(done.needs_review, 1);
});

test('发布时间：17:45前等，回填够九成就发，19:00后不等，过了下一交易日开盘就记错过', () => {
  const db = memoryDb();
  const date = '2026-12-04'; // 星期五
  const at = (d, hm) => Date.parse(`${d}T${hm}:00+08:00`) / 1000;
  for (let k = 0; k < 10; k++)
    db.prepare('INSERT INTO universe(stock,active,history_success) VALUES(?,1,?)').run(
      'S' + k,
      k < 8 ? at(date, '17:20') : at(date, '10:00'),
    );
  assert.equal(dailyPickTiming(db, date, at(date, '17:30')).action, 'wait');
  assert.equal(dailyPickTiming(db, date, at(date, '17:50')).action, 'wait'); // 只有80%
  assert.equal(dailyPickTiming(db, date, at(date, '19:01')).action, 'run');
  db.prepare('UPDATE universe SET history_success=? WHERE stock=?').run(at(date, '17:30'), 'S8');
  assert.equal(dailyPickTiming(db, date, at(date, '17:50')).action, 'run');
  assert.equal(dailyPickTiming(db, date, at('2026-12-06', '20:00')).action, 'run'); // 周末还来得及
  assert.equal(dailyPickTiming(db, date, at('2026-12-07', '08:56')).action, 'missed');
  db.prepare('INSERT INTO daily_pick_runs(date) VALUES(?)').run(date);
  assert.equal(dailyPickTiming(db, date, at(date, '18:00')).action, 'done');
  assert.equal(DAILY_PICK_RULE.holdDays, 20);
  assert.deepEqual(pickPlan({ close: 2 }), { signal_close: 2, stop: 1.76, hold_days: 20 });
});
