import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { chartPng } from '../lib/chart-image.js';
import { INTRADAY_TELEGRAM_ON } from './fixtures/intraday-telegram.js';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'klse-tests-'));
process.env.DATA_DIR = root;
process.env.ADMIN_TOKEN = 'test-admin';
for (const key of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'LLM_API_KEY'])
  delete process.env[key];
const server = await import('../server.js');
const { app, db, DEFAULTS, saveConfig, recordVolumeAlerts, getStocks, deliverOutbox } = server;
const realFetch = globalThis.fetch,
  realNow = Date.now;
const fixed = Date.parse('2026-10-05T10:30:00+08:00');
Date.now = () => fixed;
let http, base;
before(async () => {
  http = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => http.once('listening', resolve));
  base = 'http://127.0.0.1:' + http.address().port;
});
after(async () => {
  globalThis.fetch = realFetch;
  Date.now = realNow;
  http.closeAllConnections();
  await new Promise((resolve) => http.close(resolve));
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
function reset() {
  Date.now = () => fixed;
  globalThis.fetch = realFetch;
  for (const table of [
    'volume_alerts',
    'notification_outbox',
    'live',
    'universe',
    'daily_vol',
    'kv',
  ])
    db.prepare(`DELETE FROM ${table}`).run();
  saveConfig({ ...DEFAULTS, ...INTRADAY_TELEGRAM_ON });
}
function scan(at = Date.now() / 1000, expected = 1, received = expected) {
  db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(
    'market_scan_coverage',
    JSON.stringify({ at, expected, received }),
  );
}
function stock(code = 'TEST', volume = 1500000, previous = 500000, extra = {}) {
  db.prepare('INSERT INTO universe(stock,name,code,active) VALUES(?,?,?,1)').run(
    code,
    code + ' Company',
    extra.numeric_code || '0123',
  );
  db.prepare(
    'INSERT INTO live(stock,name,volume,mtime,session_date,price,prevClose) VALUES(?,?,?,?,?,?,?)',
  ).run(
    code,
    code,
    volume,
    Date.now() / 1000,
    '2026-10-05',
    Object.hasOwn(extra, 'price') ? extra.price : 1.1,
    Object.hasOwn(extra, 'previous_close') ? extra.previous_close : 1,
  );
  if (previous != null)
    db.prepare('INSERT INTO daily_vol(stock,date,volume,close) VALUES(?,?,?,?)').run(
      code,
      '2026-10-02',
      previous,
      1,
    );
  for (const date of ['2026-10-01', '2026-09-30', '2026-09-29'])
    db.prepare('INSERT INTO daily_vol(stock,date,volume,close) VALUES(?,?,0,1)').run(code, date);
}
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin' };
const post = (url, body, auth = headers) =>
  realFetch(base + url, { method: 'POST', headers: auth, body: JSON.stringify(body) });
const telegram = {
  ...DEFAULTS,
  ...INTRADAY_TELEGRAM_ON,
  telegram_bot_token: 'FAKE',
  telegram_chat_id: '123',
};

test('triple-volume notifications require a rise from previous close; flat, down and unknown prices do not consume daily dedup', async () => {
  reset();
  stock('UP', 1500000, 500000, { price: 1.07 });
  stock('DOWN', 1500000, 500000, { price: 0.99 });
  stock('FLAT', 1500000, 500000, { price: 1 });
  stock('NOPRICE', 1500000, 500000, { price: null });
  stock('NOREF', 1500000, 500000, { previous_close: null });
  stock('ZEROREF', 1500000, 500000, { previous_close: 0 });
  scan(fixed / 1000, 6);
  assert.deepEqual(
    recordVolumeAlerts(telegram).map((s) => s.code),
    ['UP'],
  );
  const state = await (await realFetch(base + '/api/volume')).json();
  assert.equal(state.rising_only, true);
  assert.deepEqual(
    state.stocks.filter((s) => s.qualified).map((s) => s.code),
    ['UP'],
  );
  const reply = await server.handleTelegramMessage(
    { chat: { id: 123 }, text: '/volume' },
    telegram,
  );
  assert.match(reply, /股票代号：UP/);
  assert.doesNotMatch(reply, /DOWN|FLAT|NOPRICE|NOREF|ZEROREF/);
  db.prepare("UPDATE live SET price=1.08 WHERE stock='DOWN'").run();
  assert.deepEqual(
    recordVolumeAlerts(telegram).map((s) => s.code),
    ['DOWN'],
  );
});

test('a failed rising-volume notice stops after turning down, then can notify once when it recovers', async () => {
  reset();
  stock();
  scan();
  recordVolumeAlerts(telegram);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ ok: false });
  };
  await deliverOutbox(telegram);
  assert.equal(calls, 1);
  const originalId = db.prepare('SELECT id FROM notification_outbox').get().id;
  db.prepare('UPDATE live SET price=0.99').run();
  await deliverOutbox(telegram);
  assert.equal(calls, 1);
  assert.match(
    db.prepare('SELECT last_error FROM notification_outbox WHERE id=?').get(originalId).last_error,
    /上涨条件/,
  );
  db.prepare('UPDATE live SET price=1.08').run();
  assert.equal(recordVolumeAlerts(telegram).length, 1);
  globalThis.fetch = async (_url, options) => {
    calls++;
    assert.match(options.body.get('caption'), /现价 RM 1.08.*昨收 RM 1.*上涨 \+8.00%/);
    return Response.json({ ok: true });
  };
  await deliverOutbox(telegram);
  assert.equal(calls, 2);
  db.prepare('UPDATE live SET price=0.99').run();
  assert.equal(recordVolumeAlerts(telegram).length, 0);
  db.prepare('UPDATE live SET price=1.09').run();
  assert.equal(recordVolumeAlerts(telegram).length, 0);
});

test('pending legacy volume records without a frozen rising-price proof are cancelled without a photo', async () => {
  reset();
  stock();
  scan();
  recordVolumeAlerts(telegram);
  db.prepare('UPDATE volume_alerts SET price=NULL,previous_close=NULL').run();
  globalThis.fetch = async () => {
    throw new Error('unproven legacy notice must not send');
  };
  await deliverOutbox(telegram);
  const row = db.prepare('SELECT * FROM notification_outbox').get();
  assert.ok(row.cancelled_at);
  assert.equal(row.attempts, 0);
  assert.match(row.last_error, /上涨条件/);
  assert.equal(recordVolumeAlerts(telegram).length, 1);
});

test('a stock excluded from a pending batch does not inherit another stock delivery or lose its later rising alert', async () => {
  reset();
  stock('UP');
  stock('RECOVER');
  scan(fixed / 1000, 2);
  recordVolumeAlerts(telegram);
  const rows = db.prepare('SELECT * FROM notification_outbox ORDER BY id').all(),
    id = rows[0].id;
  db.prepare('UPDATE notification_outbox SET charts=? WHERE id=?').run(
    JSON.stringify(rows.flatMap((r) => JSON.parse(r.charts))),
    id,
  );
  db.prepare('UPDATE volume_alerts SET outbox_id=?').run(id);
  db.prepare('DELETE FROM notification_outbox WHERE id<>?').run(id);
  db.prepare("UPDATE live SET price=.99 WHERE stock='RECOVER'").run();
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    sent.push(options.body.get('caption'));
    return Response.json({ ok: true });
  };
  await deliverOutbox(telegram);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /股票代号：UP/);
  assert.doesNotMatch(sent[0], /RECOVER/);
  db.prepare("UPDATE live SET price=1.08 WHERE stock='RECOVER'").run();
  assert.deepEqual(
    recordVolumeAlerts(telegram).map((s) => s.code),
    ['RECOVER'],
  );
  await deliverOutbox(telegram);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /RECOVER/);
});

test('public volume queries work; settings require admin and never expose credentials', async () => {
  reset();
  stock();
  scan();
  saveConfig({
    ...telegram,
    pick_count: 1,
    screen_on: false,
    screen_min_volume: 999999999,
    screen_vol_mult: 10,
  });
  const state = await (await realFetch(base + '/api/volume')).json();
  assert.equal(state.stocks[0].qualified, true);
  assert.equal(state.minimum_multiple, 3);
  assert.equal(state.minimum_volume, 1000000);
  assert.equal(state.telegram_enabled, true);
  assert.doesNotMatch(
    JSON.stringify(state),
    /FAKE|test-admin|pick_count|screen_min_volume|chart|entry_plan/,
  );
  assert.equal((await post('/api/settings', {}, {})).status, 401);
  assert.equal((await post('/api/settings', { pick_count: 0 })).status, 400);
  assert.equal((await post('/api/settings', { volume_alerts_telegram: false })).status, 200);
  assert.equal((await realFetch(base + '/api/volume/0123')).status, 200);
  const screen = await (await realFetch(base + '/api/volume?vol=1&min_volume=0')).json();
  assert.equal(screen.minimum_multiple, 3);
  assert.equal(screen.minimum_volume, 1000000);
  assert.equal(screen.stocks.filter((s) => s.qualified).length, 1);
});
test('both volume gates apply without OHLC, long history or old strategy restrictions', () => {
  reset();
  const config = {
    ...DEFAULTS,
    ...INTRADAY_TELEGRAM_ON,
    screen_on: false,
    screen_vol_mult: 99,
    screen_min_volume: 1e12,
    min_average_daily_value: 1e12,
    pick_count: 1,
  };
  stock('MINIMUM', 1000000, 300000);
  stock('TINY', 999999, 100000);
  stock('OTHER', 1500000, 500000);
  stock('THIRD', 2000000, 500000);
  stock('FOURTH', 2500000, 500000);
  stock('BELOW', 1499999, 500000);
  stock('ZERO', 1500000, 0);
  stock('MISSING', 1500000, null);
  scan(fixed / 1000, 8);
  const matches = recordVolumeAlerts(config);
  assert.deepEqual(matches.map((s) => s.code).sort(), ['FOURTH', 'MINIMUM', 'OTHER', 'THIRD']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 4);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n, 4);
  const text = db
    .prepare('SELECT text FROM notification_outbox')
    .all()
    .map((r) => r.text)
    .join('\n');
  assert.match(text, /MINIMUM/);
  assert.doesNotMatch(text, /TINY|BELOW|ZERO|MISSING/);
  assert.match(text, /FOURTH/);
  assert.doesNotMatch(text, /买点|支撑|PNG|精选|突破/);
});
test('ratio boundary is exact and threshold crossing alerts once per stock/date, including after restart', () => {
  reset();
  stock('TEST', 1499999);
  scan();
  assert.equal(recordVolumeAlerts().length, 0);
  db.prepare('UPDATE live SET volume=1500000').run();
  assert.equal(recordVolumeAlerts().length, 1);
  db.prepare('UPDATE live SET volume=2500000').run();
  assert.equal(recordVolumeAlerts().length, 0);
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `Date.now=()=>${fixed};const s=await import(${JSON.stringify(new URL('../server.js', import.meta.url).href)});console.log(s.recordVolumeAlerts().length);s.db.close();`,
    ],
    { env: { ...process.env, DATA_DIR: root }, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), '0');
  Date.now = () => fixed + 86400000;
  db.prepare("UPDATE live SET session_date='2026-10-06',mtime=?").run(Date.now() / 1000);
  db.prepare(
    "INSERT INTO daily_vol(stock,date,volume,close) VALUES('TEST','2026-10-05',500000,1.05)",
  ).run();
  scan();
  assert.equal(recordVolumeAlerts().length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 2);
});
test('legacy pending notices exclude sub-million stocks without blocking their later million-share alert', async () => {
  reset();
  stock('SMALL', 999999, 100000);
  stock('PASS', 1500000, 500000);
  stock('ALONE', 999999, 100000);
  scan(fixed / 1000, 3);
  const records = getStocks();
  const queue = (codes) => {
    const id = Number(
      db
        .prepare("INSERT INTO notification_outbox(ts,text,kind) VALUES(?,?,'volume')")
        .run(fixed / 1000, codes.join(' ')).lastInsertRowid,
    );
    for (const code of codes) {
      const record = records.find((s) => s.code === code);
      db.prepare(
        'INSERT INTO volume_alerts(stock,date,volume,previous_volume,multiple,ts,outbox_id,price,previous_close) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(
        code,
        record.date,
        record.volume,
        record.previous_volume,
        record.multiple,
        fixed / 1000,
        id,
        record.price,
        record.previous_close,
      );
    }
    return id;
  };
  queue(['SMALL', 'PASS']);
  const belowOnly = queue(['ALONE']);
  const sent = [];
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).endsWith('/sendPhoto'));
    sent.push(options.body.get('caption'));
    return Response.json({ ok: true });
  };
  await deliverOutbox(telegram);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /PASS/);
  assert.doesNotMatch(sent[0], /SMALL|ALONE/);
  assert.ok(
    db.prepare('SELECT cancelled_at FROM notification_outbox WHERE id=?').get(belowOnly)
      .cancelled_at,
  );
  assert.equal(recordVolumeAlerts(telegram).length, 0);
  db.prepare("UPDATE live SET volume=1000000 WHERE stock='SMALL'").run();
  assert.deepEqual(
    recordVolumeAlerts(telegram).map((s) => s.code),
    ['SMALL'],
  );
  await deliverOutbox(telegram);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /SMALL/);
  assert.match(sent[1], /1,000,000/);
  assert.equal(recordVolumeAlerts(telegram).length, 0);
});
test('absent, stale, future, incomplete, inactive and lunch snapshots cannot masquerade as current alerts', () => {
  reset();
  stock();
  assert.equal(recordVolumeAlerts().length, 0);
  for (const [at, expected, received] of [
    [fixed / 1000 - 181, 1, 1],
    [fixed / 1000 + 1, 1, 1],
    [fixed / 1000, 2, 1],
  ]) {
    scan(at, expected, received);
    assert.equal(recordVolumeAlerts().length, 0);
  }
  scan();
  for (const mtime of [fixed / 1000 - 181, fixed / 1000 + 1]) {
    db.prepare('UPDATE live SET mtime=?').run(mtime);
    assert.equal(recordVolumeAlerts().length, 0);
  }
  db.prepare('UPDATE live SET mtime=?').run(fixed / 1000);
  db.prepare('UPDATE universe SET active=0').run();
  assert.equal(recordVolumeAlerts().length, 0);
  db.prepare('UPDATE universe SET active=1').run();
  Date.now = () => Date.parse('2026-10-05T13:00:00+08:00');
  scan();
  assert.equal(recordVolumeAlerts().length, 0);
});
test('an older traded-day baseline needs a completed refresh to avoid treating missing yesterday data as zero', () => {
  reset();
  stock();
  db.prepare("UPDATE daily_vol SET volume=0 WHERE date='2026-10-02'").run();
  db.prepare("UPDATE daily_vol SET volume=500000 WHERE date='2026-10-01'").run();
  scan();
  assert.equal(getStocks()[0].multiple, null);
  assert.equal(recordVolumeAlerts().length, 0);
  db.prepare('UPDATE universe SET history_success=?').run(fixed / 1000);
  assert.equal(recordVolumeAlerts().length, 1);
});
test('all volume matches receive one matching caption and PNG per stock without a top-three limit', async () => {
  reset();
  for (let i = 0; i < 100; i++) stock('STOCK' + String(i).padStart(3, '0'));
  scan(fixed / 1000, 100);
  const calls = [];
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).endsWith('/sendPhoto'));
    const caption = options.body.get('caption');
    assert.ok(caption.length <= 1024);
    const bytes = Buffer.from(await options.body.get('photo').arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(20), 620);
    assert.equal((caption.match(/STOCK\d{3}/g) || []).length, 1);
    calls.push(caption);
    return Response.json({ ok: true });
  };
  assert.equal(recordVolumeAlerts(telegram).length, 100);
  const queued = db.prepare('SELECT * FROM notification_outbox').all();
  assert.equal(queued.length, 100);
  for (const row of queued) {
    const charts = JSON.parse(row.charts);
    assert.equal(charts.length, 1);
    assert.ok(row.text.includes(charts[0].code));
    assert.equal(
      db.prepare('SELECT stock FROM volume_alerts WHERE outbox_id=?').get(row.id).stock,
      charts[0].code,
    );
  }
  for (
    let round = 0;
    round < 20 &&
    db.prepare('SELECT COUNT(*) n FROM notification_outbox WHERE sent_at IS NULL').get().n;
    round++
  )
    await deliverOutbox(telegram);
  assert.equal(
    db.prepare('SELECT COUNT(*) n FROM notification_outbox WHERE sent_at IS NULL').get().n,
    0,
  );
  assert.equal(calls.length, 100);
  for (let i = 0; i < 100; i++)
    assert.equal(
      calls.filter((text) => text.includes('STOCK' + String(i).padStart(3, '0'))).length,
      1,
    );
  assert.equal(recordVolumeAlerts(telegram).length, 0);
});
test('image failures retry the frozen caption and PNG; expired notices stop and disabled notices stay on the web', async () => {
  reset();
  stock();
  scan();
  recordVolumeAlerts(telegram);
  const original = db.prepare('SELECT text FROM notification_outbox').get().text;
  let originalImage;
  globalThis.fetch = async (_url, options) => {
    originalImage = Buffer.from(await options.body.get('photo').arrayBuffer());
    return Response.json({ ok: false });
  };
  await deliverOutbox(telegram);
  assert.equal(db.prepare('SELECT attempts FROM notification_outbox').get().attempts, 1);
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.body.get('caption'), original);
    assert.deepEqual(Buffer.from(await options.body.get('photo').arrayBuffer()), originalImage);
    return Response.json({ ok: true });
  };
  db.prepare('UPDATE live SET volume=4500000').run();
  await deliverOutbox(telegram);
  assert.ok(db.prepare('SELECT sent_at FROM notification_outbox').get().sent_at);
  db.prepare('UPDATE notification_outbox SET sent_at=NULL').run();
  Date.now = () => fixed + 901000;
  globalThis.fetch = async () => {
    throw new Error('expired text must not send');
  };
  await deliverOutbox(telegram);
  assert.ok(db.prepare('SELECT cancelled_at FROM notification_outbox').get().cancelled_at);
  reset();
  stock();
  scan();
  recordVolumeAlerts({ ...telegram, volume_alerts_telegram: false });
  const row = db.prepare('SELECT * FROM notification_outbox').get();
  assert.equal(row.last_error, '仅网页');
  assert.ok(row.cancelled_at);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 1);
});
test('an interrupted transaction consumes neither daily deduplication nor outbox records', () => {
  reset();
  stock();
  scan();
  db.exec(
    "CREATE TRIGGER fail_volume BEFORE INSERT ON volume_alerts BEGIN SELECT RAISE(ABORT,'test rollback'); END",
  );
  try {
    assert.throws(() => recordVolumeAlerts(), /test rollback/);
  } finally {
    db.exec('DROP TRIGGER fail_volume');
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notification_outbox').get().n, 0);
  assert.equal(recordVolumeAlerts().length, 1);
});
function pageRows(start, count) {
  return Array.from({ length: count }, (_, i) => ({
    d: [
      'STOCK' + (start + i),
      'Company',
      null,
      null,
      300,
      null,
      null,
      null,
      null,
      null,
      null,
      'MYL1155OO000',
    ],
  }));
}
test('market scanning verifies every sorted page, maps four/five digit ISINs and does not require prices', async () => {
  reset();
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.sort.sortBy, 'name');
    assert.ok(body.columns.includes('volume'));
    assert.ok(body.columns.includes('isin'));
    const start = body.range[0];
    calls++;
    return Response.json({ totalCount: 501, data: pageRows(start, start === 0 ? 500 : 1) });
  };
  const quotes = await server.fetchMarket();
  assert.equal(calls, 2);
  assert.equal(quotes.length, 501);
  assert.equal(quotes[0].numericCode, '1155');
  server.storeUniverse(quotes);
  assert.equal(getStocks().length, 501);
  globalThis.fetch = async () =>
    Response.json({
      totalCount: 1,
      data: [
        {
          d: ['LEAP', 'Leap', null, null, 300, null, null, null, null, null, null, 'MYL03031O001'],
        },
      ],
    });
  const leap = await server.fetchMarket();
  assert.equal(leap[0].numericCode, '03031');
  server.storeUniverse(leap);
  assert.equal(getStocks().length, 1);
  assert.equal(db.prepare('SELECT active FROM universe WHERE stock=?').get('STOCK0').active, 0);
});
test('incomplete and duplicate market pages cannot replace the current universe', async () => {
  reset();
  stock();
  scan();
  for (const data of [
    { totalCount: 2, data: pageRows(0, 1) },
    { totalCount: 2, data: [...pageRows(0, 1), ...pageRows(0, 1)] },
  ]) {
    globalThis.fetch = async () => Response.json(data);
    await assert.rejects(server.fetchMarket());
    assert.equal(getStocks()[0].code, 'TEST');
  }
});
test('polling keeps a five-minute interval and preserves the last good snapshot on failure', async () => {
  reset();
  stock();
  let scans = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('tradingview.com')) {
      scans++;
      return Response.json({
        totalCount: 1,
        data: [
          {
            d: [
              'TEST',
              'Test',
              1.05,
              1.1,
              1500000,
              10,
              0.1,
              null,
              null,
              null,
              null,
              'MYL0123OO000',
            ],
          },
        ],
      });
    }
    return Response.json({
      chart: {
        result: [
          {
            meta: { symbol: '0123.KL' },
            timestamp: [Date.parse('2026-10-02T09:00:00+08:00') / 1000],
            indicators: { quote: [{ volume: [500000] }] },
          },
        ],
      },
    });
  };
  await server.poll();
  await server.backfillDailyVol();
  assert.equal(scans, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 1);
  Date.now = () => fixed + 299000;
  await server.maybePoll();
  assert.equal(scans, 1);
  Date.now = () => fixed + 300000;
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  await server.maybePoll();
  assert.equal(getStocks()[0].volume, 1500000);
  assert.match(server.buildState().status.error, /保留最近/);
});
test('backfill needs only volume, excludes unfinished/future days and recovers after upstream failure', async () => {
  reset();
  stock('TEST', 1500000, null);
  scan();
  let fail = true;
  globalThis.fetch = async () => {
    if (fail) return new Response('unavailable', { status: 503 });
    return Response.json({
      chart: {
        result: [
          {
            meta: { symbol: '0123.KL' },
            timestamp: ['2026-10-02', '2026-10-05', '2026-10-06'].map(
              (d) => Date.parse(d + 'T09:00:00+08:00') / 1000,
            ),
            indicators: {
              quote: [
                {
                  volume: [500000, 999999, 999999],
                  close: [1, 1.1, 1.1],
                  open: [1, 1.1, 1.1],
                  high: [1.01, 1.11, 1.11],
                  low: [0.99, 1.09, 1.09],
                },
              ],
            },
          },
        ],
      },
    });
  };
  assert.equal((await server.backfillDailyVol()).done, 0);
  assert.ok(db.prepare('SELECT history_error FROM universe').get().history_error);
  fail = false;
  assert.equal((await server.backfillDailyVol({ force: true })).done, 1);
  const bars = db.prepare('SELECT date,volume FROM daily_vol').all();
  assert.equal(bars.length, 4);
  assert.equal(bars.find((row) => row.date === '2026-10-02').volume, 500000);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM volume_alerts').get().n, 1);
});
test('SSE supplies state immediately and Telegram commands only return simple volume data in the configured chat', async () => {
  reset();
  stock();
  scan();
  const controller = new AbortController();
  const response = await realFetch(base + '/api/events', { signal: controller.signal });
  const { value } = await response.body.getReader().read();
  assert.match(new TextDecoder().decode(value), /"minimum_multiple":3/);
  controller.abort();
  assert.match(
    await server.handleTelegramMessage({ chat: { id: 123 }, text: '/volume' }, telegram),
    /TEST.*昨日 3.00 倍/,
  );
  assert.equal(
    await server.handleTelegramMessage({ chat: { id: 999 }, text: '/volume' }, telegram),
    null,
  );
  assert.equal(
    await server.handleTelegramMessage({ chat: { id: 999 }, text: '/volume' }, telegram),
    null,
  );
});
test('migration preserves old data and both pending notification types', () => {
  const migration = fs.mkdtempSync(path.join(os.tmpdir(), 'klse-migrate-'));
  const old = new DatabaseSync(path.join(migration, 'data.db'));
  old.exec(
    "CREATE TABLE notification_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER,text TEXT,attempts INTEGER DEFAULT 0,sent_at INTEGER,last_error TEXT,cancelled_at INTEGER,charts TEXT,kind TEXT); INSERT INTO notification_outbox(ts,text,charts) VALUES(1,'old photo','[]'); INSERT INTO notification_outbox(ts,text,kind) VALUES(1,'pending volume','volume'); CREATE TABLE daily_vol(stock TEXT,date TEXT,volume INTEGER,close REAL,PRIMARY KEY(stock,date)); INSERT INTO daily_vol VALUES('KEEP','2026-10-02',100,1.2);",
  );
  old.exec(`CREATE TABLE universe(stock TEXT PRIMARY KEY,name TEXT,code TEXT,active INTEGER DEFAULT 1,last_seen REAL,history_attempt REAL,history_success REAL,history_error TEXT);
    INSERT INTO universe(stock,name,code) VALUES('KEEP','Kept company','0123');
    CREATE TABLE live(stock TEXT PRIMARY KEY,name TEXT,volume INTEGER,mtime REAL,session_date TEXT);
    INSERT INTO live VALUES('KEEP','Kept company',300,${fixed / 1000},'2026-10-05');`);
  old.close();
  try {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `Date.now=()=>${fixed};const s=await import(${JSON.stringify(new URL('../server.js', import.meta.url).href)}); console.log(JSON.stringify({old:s.db.prepare('SELECT * FROM notification_outbox WHERE id=1').get(),pending:s.db.prepare('SELECT * FROM notification_outbox WHERE id=2').get(),bar:s.db.prepare('SELECT * FROM daily_vol').get(),stock:s.buildState().volume_notifications.stocks[0]}));s.db.close();`,
      ],
      { env: { ...process.env, DATA_DIR: migration }, encoding: 'utf8' },
    );
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout.trim());
    assert.equal(result.old.cancelled_at, null);
    assert.equal(result.pending.cancelled_at, null);
    assert.equal(result.bar.close, 1.2);
    assert.equal(result.bar.volume, 100);
    assert.equal(result.stock.qualified, false);
    assert.equal(result.stock.multiple, 3);
  } finally {
    fs.rmSync(migration, { recursive: true, force: true });
  }
});

test('volume image is publicly viewable, frozen after quotes change and separate from potential images', async () => {
  reset();
  stock();
  scan();
  recordVolumeAlerts();
  const state = server.buildState();
  assert.equal(state.potential_alert, null);
  const image = state.volume_notifications.alerts[0].image;
  assert.match(image, /^\/api\/volume-alerts\/\d+\/chart.png$/);
  const response = await realFetch(base + image);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\/png/);
  const original = Buffer.from(await response.arrayBuffer());
  const etag = response.headers.get('etag');
  db.prepare('UPDATE live SET volume=4500000').run();
  db.prepare('UPDATE daily_vol SET volume=100').run();
  const unchanged = await realFetch(base + image);
  assert.deepEqual(Buffer.from(await unchanged.arrayBuffer()), original);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal((await realFetch(base + image, { headers: { 'If-None-Match': etag } })).status, 304);
  assert.equal(
    (await realFetch(base + image.replace('/volume-alerts/', '/potential-alerts/'))).status,
    404,
  );
});

test('legacy text batches split into one image message per stock once, preserving every stock and its original time', async () => {
  reset();
  for (let i = 0; i < 7; i++) stock('LEGACY' + i);
  scan(fixed / 1000, 7);
  const id = Number(
    db
      .prepare("INSERT INTO notification_outbox(ts,text,kind) VALUES(?,'legacy text','volume')")
      .run(fixed / 1000).lastInsertRowid,
  );
  for (const row of getStocks())
    db.prepare(
      'INSERT INTO volume_alerts(stock,date,volume,previous_volume,previous_date,multiple,ts,outbox_id,price,previous_close) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      row.code,
      row.date,
      row.volume,
      row.previous_volume,
      row.previous_date,
      row.multiple,
      fixed / 1000,
      id,
      row.price,
      row.previous_close,
    );
  const sent = [];
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).endsWith('/sendPhoto'));
    assert.ok(options.body.get('caption').length <= 1024);
    sent.push(options.body.get('caption'));
    return Response.json({ ok: true });
  };
  await deliverOutbox(telegram);
  await deliverOutbox(telegram);
  await deliverOutbox(telegram);
  assert.equal(sent.length, 7);
  for (let i = 0; i < 7; i++)
    assert.equal(sent.filter((text) => text.includes('LEGACY' + i)).length, 1);
  const records = db.prepare('SELECT * FROM notification_outbox').all();
  assert.equal(records.length, 7);
  assert.ok(
    records.every(
      (row) => row.ts === fixed / 1000 && row.sent_at && JSON.parse(row.charts).length === 1,
    ),
  );
  assert.equal(recordVolumeAlerts(telegram).length, 0);
});

test('pending combined volume images split into frozen per-stock messages and retry only the failed stock', async () => {
  reset();
  for (let i = 0; i < 3; i++) stock('FROZEN' + i);
  scan(fixed / 1000, 3);
  recordVolumeAlerts(telegram);
  const rows = db.prepare('SELECT * FROM notification_outbox ORDER BY id').all();
  const charts = rows.flatMap((row) => JSON.parse(row.charts));
  const id = rows[0].id;
  const ts = fixed / 1000 - 60;
  db.prepare('UPDATE notification_outbox SET charts=?,ts=? WHERE id=?').run(
    JSON.stringify(charts),
    ts,
    id,
  );
  db.prepare('UPDATE volume_alerts SET outbox_id=?,ts=?').run(id, ts);
  db.prepare('DELETE FROM notification_outbox WHERE id!=?').run(id);
  db.prepare('UPDATE live SET volume=9000000').run();
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    const caption = options.body.get('caption');
    const code = caption.match(/FROZEN\d/)[0];
    assert.equal((caption.match(/FROZEN\d/g) || []).length, 1);
    assert.deepEqual(
      Buffer.from(await options.body.get('photo').arrayBuffer()),
      chartPng([charts.find((chart) => chart.code === code)]),
    );
    sent.push(code);
    return Response.json({ ok: sent.length !== 1 });
  };
  await deliverOutbox(telegram);
  await deliverOutbox(telegram);
  await deliverOutbox(telegram);
  assert.deepEqual(sent, ['FROZEN0', 'FROZEN0', 'FROZEN1', 'FROZEN2']);
  const split = db.prepare('SELECT * FROM notification_outbox').all();
  assert.equal(split.length, 3);
  assert.ok(
    split.every((row) => row.ts === ts && row.sent_at && JSON.parse(row.charts).length === 1),
  );
  assert.equal(
    new Set(
      db
        .prepare('SELECT outbox_id FROM volume_alerts')
        .all()
        .map((row) => row.outbox_id),
    ).size,
    3,
  );
  assert.equal(recordVolumeAlerts(telegram).length, 0);
});
