// Offline UI acceptance fixture. Never reads .env or production data, never sends notifications.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { marketDate } from '../lib/analysis.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'klse-preview-'));
process.env.DATA_DIR = root;
process.env.ADMIN_TOKEN = 'preview-only-token';
for (const key of [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'LLM_API_KEY',
  'TWILIO_SID',
  'TWILIO_AUTH_TOKEN',
])
  delete process.env[key];
globalThis.fetch = async () => {
  throw new Error('External network disabled in preview fixture');
};
const reviewDate = process.env.PREVIEW_DATE || marketDate();
const previewTime = process.env.PREVIEW_TIME || '10:30:00';
if (!/^\d{2}:\d{2}:\d{2}$/.test(previewTime)) throw new Error('PREVIEW_TIME must be HH:mm:ss');
const fixed = Date.parse(reviewDate + 'T' + previewTime + '+08:00');
if (!Number.isFinite(fixed)) throw new Error('Invalid PREVIEW_TIME');
let clock = fixed;
Date.now = () => clock;
const { app, db, DEFAULTS, saveConfig, recordPotentialAlerts, recordVolumeAlerts } =
  await import('../server.js');
const cfg = { ...DEFAULTS, watchlist: [], final_briefing_telegram: false };
saveConfig(cfg);
const dates = [],
  cursor = new Date(marketDate());
cursor.setUTCDate(cursor.getUTCDate() - 1);
while (dates.length < 64) {
  if (![0, 6].includes(cursor.getUTCDay())) dates.unshift(cursor.toISOString().slice(0, 10));
  cursor.setUTCDate(cursor.getUTCDate() - 1);
}
const samples = [
  ['EXAMPLE1', '示例 · Meridian 科技', 1, 11.8],
  ['EXAMPLE2', '示例 · Harbor 工业', 0.7, 8.25],
  ['EXAMPLE3', '示例 · Cedar 消费', 1.3, 15.4],
  ['EXAMPLE4', '示例 · Atlas 能源', 0.5, 5.6],
  ['EXAMPLE5', '示例 · River 物流', 0.9, 11.2],
  ['EXAMPLE6', '示例 · Grove 医疗', 1.1, 13.1],
];
const insert = db.prepare(
  'INSERT INTO daily_vol(stock,date,volume,open,high,low,close) VALUES(?,?,?,?,?,?,?)',
);
for (const [code, name, scale, current] of samples) {
  const previousPrice = current / (code === 'EXAMPLE3' ? 1.02 : code === 'EXAMPLE4' ? 1.2 : 1.006);
  db.prepare('INSERT INTO universe(stock,name,code) VALUES(?,?,?)').run(
    code,
    name,
    String(1000 + samples.findIndex((s) => s[0] === code)),
  );
  db.prepare(
    'INSERT INTO live(stock,name,price,prevClose,open,volume,mtime,session_date) VALUES(?,?,?,?,?,?,?,?)',
  ).run(
    code,
    name,
    current,
    previousPrice,
    current * 0.98,
    code === 'EXAMPLE5' ? 500000 : code === 'EXAMPLE6' ? 1500000 * scale : 6400000 * scale,
    Date.now() / 1000,
    marketDate(),
  );
  for (let i = 0; i < dates.length; i++) {
    const base =
      i <= 20
        ? 11.6 - i * 0.08
        : i <= 35
          ? 10 + (i - 20) * 0.1
          : i <= 55
            ? 11.5 - (i - 35) * 0.0725
            : i <= 60
              ? 10.05 + (i - 55) * 0.27
              : 11.9 + (i - 61) * 0.04;
    const close = i >= 50 ? previousPrice : base * scale;
    insert.run(
      code,
      dates[i],
      (i === 56 ? 2800000 : 1000000) * scale,
      close * 0.99,
      close * 1.015,
      close * 0.985,
      close,
    );
  }
}
db.prepare('INSERT INTO alerts(ts,stock,name,kind,message) VALUES(?,?,?,?,?)').run(
  Math.floor(Date.now() / 1000),
  'EXAMPLE1',
  '示例 · Meridian 科技',
  'pattern',
  '日线越过前期压力位，继续观察能否守住。此记录仅用于界面验收。',
);
db.prepare('UPDATE live SET high=price*1.02,low=price*0.98').run();
db.prepare("INSERT INTO kv(k,v) VALUES('last_successful_poll',?)").run(String(fixed / 1000));
const port = Number(process.env.PREVIEW_PORT || 8091);
// An explicitly labelled historical replay for the BUSCAP acceptance case.
const buscap = JSON.parse(
  fs.readFileSync(new URL('../tests/fixtures/buscap-2026.json', import.meta.url), 'utf8'),
);
if (reviewDate === buscap.snapshot.date) {
  db.prepare('INSERT INTO universe(stock,name,code) VALUES(?,?,?)').run(
    'BUSCAP',
    '示例 · BUSCAP 历史回放',
    '0455',
  );
  db.prepare(
    'INSERT INTO live(stock,name,price,prevClose,volume,mtime,session_date) VALUES(?,?,?,?,?,?,?)',
  ).run('BUSCAP', '示例 · BUSCAP 历史回放', 0.785, 0.66, 6855800, fixed / 1000, reviewDate);
  for (const b of buscap.bars)
    insert.run('BUSCAP', b.date, b.volume, b.open, b.high, b.low, b.close);
}
const count = db.prepare('SELECT COUNT(*) n FROM universe').get().n;
db.prepare('INSERT OR REPLACE INTO kv(k,v) VALUES(?,?)').run(
  'market_scan_coverage',
  JSON.stringify({ expected: count, received: count, valid: count, at: fixed / 1000 }),
);
// 每日精选：标明是示例的推荐和结算记录，各种状态都有一条，只用于界面验收。
const pickDate = dates.at(-1);
const insertPick = db.prepare(
  `INSERT INTO daily_picks(signal_date,stock,name,numeric_code,rank,signal_close,stop,hold_days,metrics,published_at,status,
    entry_date,entry_price,exit_date,exit_price,exit_reason,days_held,last_date,last_price,return_pct,market_return_pct,needs_review,updated_at)
   VALUES(?,?,?,?,?,?,?,20,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
);
function samplePick(day, code, rank, close, status, extra = {}) {
  const [, name] = samples.find((s) => s[0] === code);
  const entry = extra.entry ?? close * 1.004;
  const at = (i) => dates[Math.min(day + i, dates.length - 1)];
  const exitPrice = extra.ret == null ? null : entry * (1 + (extra.ret + 0.4) / 100);
  insertPick.run(
    dates[day],
    code,
    name,
    String(1000 + samples.findIndex((s) => s[0] === code)),
    rank,
    close,
    Math.round(close * 0.88 * 10000) / 10000,
    JSON.stringify({
      gain: extra.gain ?? 2.4,
      volume_multiple: extra.multiple ?? 2.1,
      volatility20: extra.volatility ?? 1.7,
      average_value20: extra.value ?? 1850000,
    }),
    fixed / 1000,
    status,
    status === 'pending' ? null : at(1),
    status === 'pending' ? null : entry,
    status === 'closed' || status === 'cancelled' ? at(extra.days ?? 1) : null,
    status === 'closed' ? exitPrice : null,
    extra.reason ?? null,
    status === 'pending' ? null : (extra.days ?? 0),
    status === 'open' ? pickDate : null,
    status === 'open' ? exitPrice : null,
    extra.ret ?? null,
    status === 'closed' ? (extra.market ?? -0.3) : null,
    extra.review ? 1 : 0,
    fixed / 1000,
  );
}
samplePick(18, 'EXAMPLE6', 1, 1.18, 'cancelled', {
  entry: 1.02,
  reason: '开盘已低于止损价，按计划不买',
});
samplePick(20, 'EXAMPLE3', 1, 0.62, 'closed', {
  ret: 14.62,
  days: 20,
  market: 0.8,
  reason: '持有满20个交易日卖出',
});
samplePick(24, 'EXAMPLE1', 1, 1.34, 'closed', {
  ret: -12.4,
  days: 6,
  market: -1.2,
  reason: '止损',
});
samplePick(24, 'EXAMPLE2', 2, 0.74, 'closed', {
  ret: -15.9,
  days: 3,
  market: -0.6,
  reason: '止损（开盘跌破）',
});
samplePick(30, 'EXAMPLE4', 1, 2.45, 'closed', {
  ret: 3.2,
  days: 9,
  market: 0.3,
  review: true,
  reason: '疑似除权或资本分配（单日跳空超过30%），按前一交易日收盘结算',
});
samplePick(36, 'EXAMPLE5', 1, 0.415, 'closed', {
  ret: 6.1,
  days: 20,
  market: -0.9,
  reason: '持有满20个交易日卖出',
});
samplePick(dates.length - 15, 'EXAMPLE4', 1, 2.61, 'open', { ret: -3.1, days: 14 });
samplePick(dates.length - 8, 'EXAMPLE2', 1, 0.835, 'open', { ret: 4.21, days: 7 });
samplePick(dates.length - 1, 'EXAMPLE1', 1, 1.42, 'pending', {
  gain: 2.9,
  multiple: 2.4,
  volatility: 1.6,
  value: 3200000,
});
samplePick(dates.length - 1, 'EXAMPLE5', 2, 0.865, 'pending', { gain: 1.2, value: 1400000 });
samplePick(dates.length - 1, 'EXAMPLE6', 3, 0.455, 'pending', {
  gain: 4.6,
  multiple: 3.3,
  volatility: 2.3,
  value: 610000,
});
db.prepare(
  'INSERT INTO daily_pick_runs(date,created_at,candidates,picked,data_share,text,note) VALUES(?,?,5,3,0.97,?,NULL)',
).run(pickDate, Date.parse(pickDate + 'T17:52:00+08:00') / 1000, '示例');
recordPotentialAlerts({ ...cfg, potential_alerts_telegram: false });
recordVolumeAlerts({ ...cfg, volume_alerts_telegram: false });
const httpServer = app.listen(port, '127.0.0.1', () =>
  console.log('Offline fixture: http://localhost:' + port + ' — labelled samples/replays only.'),
);
function cleanup() {
  httpServer.closeAllConnections();
  httpServer.close(() => {
    db.close();
    if (path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + 'klse-preview-'))
      fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
}
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
