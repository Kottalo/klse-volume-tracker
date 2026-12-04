// 下载回测用的日线：Yahoo Finance 5年日K（开高低收量），每只股票缓存成一个JSON。
// 用法：node scripts/backtest/fetch-history.js [universe.json] [输出目录]
// universe.json 是 [{code, name, numeric}]，输出默认在 artifacts/backtest/history/（已被 .gitignore 排除）。
import fs from 'node:fs';
import path from 'node:path';

const universePath = process.argv[2] || 'artifacts/backtest/universe.json';
const outDir = process.argv[3] || 'artifacts/backtest/history';
const RANGE = process.env.BACKTEST_RANGE || '5y';
const CONCURRENCY = 4;
const MAX_AGE_HOURS = 20;

fs.mkdirSync(outDir, { recursive: true });
const universe = JSON.parse(fs.readFileSync(universePath, 'utf8'));

function mytDate(tsSec) {
  return new Date((tsSec + 8 * 3600) * 1000).toISOString().slice(0, 10);
}

async function getJson(url) {
  let error;
  for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url.replace('query1.finance.yahoo.com', host), {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(20000),
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (e) {
        error = e;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  throw error;
}

export function parseDailyChart(json) {
  const r = json?.chart?.result?.[0];
  if (!r) return [];
  const ts = r.timestamp || [];
  const q = r.indicators?.quote?.[0] || {};
  const rows = [];
  for (let i = 0; i < ts.length; i++) {
    const row = {
      date: mytDate(ts[i]),
      open: q.open?.[i],
      high: q.high?.[i],
      low: q.low?.[i],
      close: q.close?.[i],
      volume: q.volume?.[i],
    };
    // 只留有真实成交、开高低收齐全的完成交易日；停牌/占位行不算交易日。
    if (
      [row.open, row.high, row.low, row.close].every((v) => Number.isFinite(v) && v > 0) &&
      Number.isFinite(row.volume) &&
      row.volume > 0
    ) {
      for (const k of ['open', 'high', 'low', 'close']) row[k] = Math.round(row[k] * 1e4) / 1e4;
      rows.push(row);
    }
  }
  // 同一天重复的行（Yahoo 偶尔给出盘中行）只留最后一条。
  const byDate = new Map(rows.map((row) => [row.date, row]));
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

let done = 0;
let failed = 0;
let skipped = 0;
const queue = [...universe];

async function worker() {
  while (queue.length) {
    const stock = queue.shift();
    const file = path.join(outDir, `${stock.code}.json`);
    if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < MAX_AGE_HOURS * 3600e3) {
      skipped++;
      continue;
    }
    try {
      const json = await getJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(stock.numeric)}.KL?interval=1d&range=${RANGE}`,
      );
      const rows = json ? parseDailyChart(json) : [];
      fs.writeFileSync(file, JSON.stringify({ ...stock, rows }));
      done++;
    } catch (e) {
      failed++;
      console.error(`${stock.code} (${stock.numeric}): ${e.message}`);
    }
    if ((done + failed) % 100 === 0)
      console.log(`进度 ${done + failed + skipped}/${universe.length}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
console.log(`完成：下载 ${done}，沿用缓存 ${skipped}，失败 ${failed}`);
