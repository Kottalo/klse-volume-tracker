import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nextTradingDate } from '../lib/daily-pick-service.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'klse-daily-picks-'));
process.env.DATA_DIR = root;
for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'LLM_API_KEY', 'PUBLIC_URL'])
  delete process.env[key];
const server = await import('../server.js');
const { app, db, DEFAULTS, deliverOutbox, maybeRunDailyPicks, handleTelegramMessage } = server;
const realNow = Date.now,
  realFetch = globalThis.fetch;
const cfg = {
  ...DEFAULTS,
  telegram_bot_token: 'FAKE',
  telegram_chat_id: '123',
  market_holidays: [],
};

// 70根稳步小涨的日K，最后一根创60日收盘新高、涨2%、放量2倍：满足「稳健新高」。
function passingRows({ volume = 600000 } = {}) {
  const rows = [];
  let date = '2026-08-03';
  for (let k = 0; k < 69; k++) {
    const close = 1 + 0.001 * k + (k % 2 ? 0.004 : -0.004);
    rows.push({ date, open: close, high: close * 1.005, low: close * 0.995, close, volume });
    date = nextTradingDate(date);
  }
  const prev = rows.at(-1).close;
  const close = Math.max(...rows.slice(-60).map((r) => r.close)) * 1.02;
  rows.push({ date, open: prev, high: close, low: prev, close, volume: volume * 2 });
  return rows;
}
function seed(stock, rows) {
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

test('收盘后自动发一条每日精选到 Telegram；/picks、/record 和网页接口都能查到同一份', async () => {
  const date = passingRows().at(-1).date;
  const at = (hhmm) => Date.parse(`${date}T${hhmm}:00+08:00`);
  seed('AAA', passingRows());
  seed('BBB', passingRows({ volume: 900000 }));
  db.prepare('UPDATE universe SET history_success=?').run(at('17:30') / 1000);
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push({ url: String(url), body: JSON.parse(options.body) });
    return Response.json({ ok: true, result: {} });
  };
  const http = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => http.once('listening', resolve));
  try {
    Date.now = () => at('17:30');
    assert.equal(maybeRunDailyPicks(cfg), null, '17:45 之前不发');
    Date.now = () => at('18:00');
    const result = maybeRunDailyPicks(cfg);
    assert.deepEqual(result.picks, ['BBB', 'AAA']);
    await deliverOutbox(cfg);
    assert.equal(sent.length, 1, '一天只发一条');
    assert.match(sent[0].url, /\/sendMessage$/);
    assert.match(sent[0].body.text, /^📋 每日精选/);
    assert.match(sent[0].body.text, /1\. BBB[\s\S]*2\. AAA/);
    assert.match(sent[0].body.text, /止损：/);
    assert.match(sent[0].body.text, /这不是投资建议/);

    assert.equal(maybeRunDailyPicks(cfg), null, '同一天不重发');
    await deliverOutbox(cfg);
    assert.equal(sent.length, 1);

    const chat = { chat: { id: 123, type: 'group' } };
    assert.equal(await handleTelegramMessage({ ...chat, text: '/picks' }, cfg), sent[0].body.text);
    assert.match(
      await handleTelegramMessage({ ...chat, text: '/record' }, cfg),
      /成绩单[\s\S]*回测/,
    );
    assert.equal(
      await handleTelegramMessage({ chat: { id: 999, type: 'group' }, text: '/picks' }, cfg),
      null,
    );

    const { port } = http.address();
    const state = await (await realFetch(`http://127.0.0.1:${port}/api/picks`)).json();
    assert.deepEqual(
      state.picks.map((p) => [p.stock, p.status]),
      [
        ['BBB', 'pending'],
        ['AAA', 'pending'],
      ],
    );
    assert.equal(state.scorecard.total, 2);
    assert.ok(state.backtest.test.closed > 0);
    assert.equal(state.latest_run.text, undefined, '网页状态不重复带整条消息');
  } finally {
    http.close();
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});

test('每日精选推送关掉时只留网页；拖到下一交易日开盘之后的旧推荐不再发', async () => {
  const now = Date.parse('2026-11-20T18:00:00+08:00');
  Date.now = () => now;
  const sent = [];
  globalThis.fetch = async (url, options) => {
    sent.push(JSON.parse(options.body).text);
    return Response.json({ ok: true, result: {} });
  };
  const insert = db.prepare(
    "INSERT INTO notification_outbox(ts,text,kind) VALUES(?,?,'daily_picks') RETURNING id",
  );
  const row = (id) => db.prepare('SELECT * FROM notification_outbox WHERE id=?').get(id);
  try {
    const off = insert.get(now / 1000, 'off').id;
    await deliverOutbox({ ...cfg, daily_picks_telegram: false });
    assert.equal(row(off).last_error, '仅网页');
    assert.ok(row(off).cancelled_at);

    const stale = insert.get(now / 1000 - 17 * 3600, 'stale').id;
    const fresh = insert.get(now / 1000 - 60, 'fresh').id;
    await deliverOutbox(cfg);
    assert.match(row(stale).last_error, /已过下一交易日开盘/);
    assert.ok(row(fresh).sent_at);
    assert.deepEqual(sent, ['fresh']);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});
