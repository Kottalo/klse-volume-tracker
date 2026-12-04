import test from 'node:test';
import assert from 'node:assert/strict';
import {
  doubleNeedle,
  findConfirmationSignals,
  halfVolumeLock,
  highPlatform,
  isTrigger,
  threeYin,
  twoDimensionCheck,
} from '../lib/confirmation-signals.js';

// 每根K线写成 [开, 高, 低, 收, 量]；第0根是基准，第1根是强势日（+10%）。
function bars(list) {
  return list.map(([open, high, low, close, volume], i) => ({
    date: `2026-11-${String(i + 1).padStart(2, '0')}`,
    open,
    high,
    low,
    close,
    volume,
  }));
}
const BASE = [1.0, 1.01, 0.99, 1.0, 800000];
const TRIGGER = [1.0, 1.1, 0.99, 1.1, 5000000];

test('强势日：涨幅、阳线实体和成交量三项都要达标', () => {
  assert.equal(isTrigger(bars([BASE, TRIGGER]), 1), true);
  assert.equal(isTrigger(bars([BASE, [1.0, 1.1, 0.99, 1.09, 5000000]]), 1), false);
  assert.equal(isTrigger(bars([BASE, [1.12, 1.12, 1.09, 1.1, 5000000]]), 1), false);
  assert.equal(isTrigger(bars([BASE, [1.0, 1.1, 0.99, 1.1, 999999]]), 1), false);
});

const threeYinRows = [
  BASE,
  TRIGGER,
  [1.12, 1.13, 1.06, 1.07, 3000000],
  [1.07, 1.08, 1.03, 1.04, 2000000],
  [1.04, 1.05, 1.0, 1.01, 1500000],
  [1.01, 1.1, 1.0, 1.09, 2500000],
];

test('三阴见底：三根阴线不破强势日最低价，第四天放量阳线', () => {
  const hit = threeYin(bars(threeYinRows), 1);
  assert.equal(hit.index, 5);
  assert.equal(hit.levels.cost_line, 0.99);
  const broken = structuredClone(threeYinRows);
  broken[4][2] = 0.98; // 第三根阴线跌破强势日最低价 0.99
  assert.equal(threeYin(bars(broken), 1), null);
  const noVolume = structuredClone(threeYinRows);
  noVolume[5][4] = 1400000; // 第四天没有放量
  assert.equal(threeYin(bars(noVolume), 1), null);
  const notYin = structuredClone(threeYinRows);
  notYin[3] = [1.03, 1.08, 1.03, 1.05, 2000000];
  assert.equal(threeYin(bars(notYin), 1), null);
});

const halfLockRows = [
  BASE,
  TRIGGER,
  [1.1, 1.14, 1.08, 1.12, 4000000],
  [1.12, 1.12, 1.07, 1.08, 1800000], // 阴线，量不到前一天一半，基准线 = 1.12
  [1.08, 1.1, 1.07, 1.09, 1000000],
  [1.09, 1.16, 1.09, 1.15, 2000000], // 收盘站上 1.12
];

test('半量锁仓：缩量一半的阴线开盘价为基准线，收盘站上才算', () => {
  const hit = halfVolumeLock(bars(halfLockRows), 1);
  assert.equal(hit.index, 5);
  assert.equal(hit.levels.baseline, 1.12);
  const notHalf = structuredClone(halfLockRows);
  notHalf[3][4] = 2000001;
  assert.equal(halfVolumeLock(bars(notHalf), 1), null);
  const touchOnly = structuredClone(halfLockRows);
  touchOnly[5][3] = 1.12; // 只碰到基准线，没有站上
  assert.equal(halfVolumeLock(bars(touchOnly), 1), null);
});

const platformRows = [
  BASE,
  TRIGGER,
  [1.1, 1.12, 1.09, 1.11, 3000000],
  [1.11, 1.12, 1.1, 1.11, 2000000],
  [1.11, 1.13, 1.1, 1.12, 1500000],
  [1.12, 1.2, 1.12, 1.19, 3500000], // 放量 ≥2倍、收阳、高过横盘区
];

test('高位横盘：小阳或十字星缩量横着走，突然放量向上', () => {
  const hit = highPlatform(bars(platformRows), 1);
  assert.equal(hit.index, 5);
  assert.equal(hit.levels.platform_top, 1.12);
  const growing = structuredClone(platformRows);
  growing[3][4] = 3100000; // 横盘期量没有一天比一天小
  assert.equal(highPlatform(bars(growing), 1), null);
  const weakSurge = structuredClone(platformRows);
  weakSurge[5][4] = 2999999; // 不到前一天2倍
  assert.equal(highPlatform(bars(weakSurge), 1), null);
  const sagging = structuredClone(platformRows);
  sagging[3] = [1.08, 1.09, 1.06, 1.07, 2000000]; // 收盘掉到强势日收盘价2%以下
  assert.equal(highPlatform(bars(sagging), 1), null);
});

const needleRows = [
  BASE,
  TRIGGER,
  [1.1, 1.2, 1.09, 1.11, 3000000], // 长上影
  [1.11, 1.12, 1.02, 1.11, 2500000], // 长下影，最低 1.02 没破 0.99
  [1.11, 1.18, 1.1, 1.17, 2600000],
];

test('双针探底：先长上影再长下影，下影不破强势日最低价', () => {
  const hit = doubleNeedle(bars(needleRows), 1);
  assert.equal(hit.index, 3);
  const deep = structuredClone(needleRows);
  deep[3][2] = 0.98;
  assert.equal(doubleNeedle(bars(deep), 1), null);
  const shortUpper = structuredClone(needleRows);
  shortUpper[2][1] = 1.12;
  assert.equal(doubleNeedle(bars(shortUpper), 1), null);
});

test('信号只用到信号日为止的K线：改掉信号日之后的数据，结果不变', () => {
  for (const rows of [threeYinRows, halfLockRows, platformRows, needleRows]) {
    const before = findConfirmationSignals(bars(rows));
    const future = bars([...rows, [9, 9, 0.01, 0.01, 1], [0.01, 50, 0.01, 50, 99999999]]);
    const after = findConfirmationSignals(future).filter((s) => s.index < rows.length);
    assert.deepEqual(after, before);
  }
});

test('超过5个交易日的形态不算（铁律）', () => {
  const late = [
    BASE,
    TRIGGER,
    [1.1, 1.12, 1.09, 1.11, 3000000],
    [1.11, 1.12, 1.1, 1.11, 2000000],
    [1.11, 1.13, 1.1, 1.12, 1500000],
    [1.12, 1.13, 1.11, 1.12, 1200000],
    [1.12, 1.13, 1.11, 1.12, 1000000],
    [1.12, 1.2, 1.12, 1.19, 3500000], // 第6天才放量
  ];
  assert.equal(highPlatform(bars(late), 1), null);
  assert.deepEqual(
    findConfirmationSignals(bars(late)).map((s) => s.kind),
    [],
  );
});

test('两个维度的附加说明：次日缩量、守住实体一半和开盘价', () => {
  const rows = bars(threeYinRows);
  // 强势日实体 1.00–1.10，一半是 1.05；第二根阴线收 1.04 跌破一半，但没跌破开盘价 1.00。
  assert.deepEqual(twoDimensionCheck(rows, 1, 5), {
    next_day_volume_shrank: true,
    held_half_body: false,
    held_trigger_open: true,
  });
  assert.equal(twoDimensionCheck(bars(platformRows), 1, 5).held_half_body, true);
  const found = findConfirmationSignals(rows);
  assert.equal(found.length, 1);
  assert.equal(found[0].name, '三阴见底');
  assert.equal(found[0].stop, 0.99);
});
