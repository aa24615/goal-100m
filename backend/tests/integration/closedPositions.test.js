// 清仓分析接口集成测试：走真实 executeTrade 链路产生清仓，验证路由挂载、
// 鉴权、DB 字段映射与「现金流法 vs 台账 SUM(realized_pnl)」对账。

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../../src/index.js';
import pool from '../../src/db.js';
import { runMigrations } from '../../src/migrate.js';
import { seedStocks } from '../../src/seed.js';
import { loadMarket } from '../../src/market.js';
import { resetDb } from './resetDb.js';

let server;
let base;

before(async () => {
  await resetDb(pool);
  await runMigrations(pool);
  await seedStocks();
  await loadMarket();
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end().catch(() => {});
});

const j = async (r) => {
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
};

async function registerUser() {
  const username = `closed_${randomUUID().slice(0, 8)}`;
  const res = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, email: `${username}@example.com`, password: 'abc12345' }),
  });
  const d = await j(res);
  assert.equal(res.status, 200, `注册失败: ${JSON.stringify(d)}`);
  return d;
}

async function firstStock() {
  const arr = await j(await fetch(`${base}/stocks`));
  return arr[0];
}

async function trade(token, code, type, quantity, price) {
  const r = await fetch(`${base}/trade`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ code, type, quantity, clientPrice: price }),
  });
  return { status: r.status, data: await j(r) };
}

test('P0 清仓分析接口：未登录 401，空账户返回全零结构', async () => {
  const anon = await fetch(`${base}/portfolio/closed-positions`);
  assert.equal(anon.status, 401);

  const reg = await registerUser();
  const r = await fetch(`${base}/portfolio/closed-positions`, {
    headers: { Authorization: `Bearer ${reg.token}` },
  });
  assert.equal(r.status, 200);
  const d = await j(r);
  assert.equal(d.summary.closedRounds, 0);
  assert.equal(d.summary.totalRealizedPnl, 0);
  assert.deepEqual(d.rounds, []);
  assert.deepEqual(d.byStock, []);
  assert.equal(d.meta.ledgerComplete, true);
  assert.equal(d.meta.diff, 0);
  // RQ-257 / RQ-95：真链路返回的护栏字段必须可读（0 轮当然不展示比率）
  assert.equal(d.ratioGate.sampleSize, 0);
  assert.equal(d.ratioGate.showRatios, false);
  assert.equal(d.ratioGate.threshold, 30);
});

test('P0 真实买卖清仓后产出 1 轮，且与台账 realized_pnl 对账一致', async () => {
  const reg = await registerUser();
  const token = reg.token;
  const uid = reg.user.id;
  const stock = await firstStock();

  const buy = await trade(token, stock.code, 'BUY', 100, stock.price);
  assert.equal(buy.status, 200, JSON.stringify(buy.data));

  // executeTrade 默认 T+1：把建仓日改成昨天并清空冻结量，才能当日卖出清仓
  await pool.query(
    "UPDATE holdings SET last_buy_date = CURRENT_DATE - 1, t1_qty = 0 WHERE user_id = $1 AND stock_code = $2",
    [uid, stock.code]
  );

  const latest = await j(await fetch(`${base}/stocks`));
  const priceNow = latest.find((s) => s.code === stock.code)?.price ?? stock.price;
  const sell = await trade(token, stock.code, 'SELL', 100, priceNow);
  assert.equal(sell.status, 200, JSON.stringify(sell.data));

  const d = await j(
    await fetch(`${base}/portfolio/closed-positions`, { headers: { Authorization: `Bearer ${token}` } })
  );
  assert.equal(d.summary.closedRounds, 1);
  assert.equal(d.ratioGate.sampleSize, 1);
  assert.equal(d.ratioGate.showRatios, false, '1 轮清仓的胜率不得展示');
  assert.equal(d.summary.closedStocks, 1);
  assert.equal(d.rounds.length, 1);
  assert.equal(d.rounds[0].code, stock.code);
  assert.equal(d.rounds[0].buyQty, 100);
  assert.equal(d.rounds[0].sellQty, 100);
  assert.equal(d.rounds[0].tradeCount, 2);
  assert.equal(typeof d.rounds[0].realizedPnl, 'number');
  assert.equal(typeof d.rounds[0].returnPct, 'number');
  assert.equal(d.rounds[0].openDate.length, 10);
  assert.equal(d.rounds[0].closeDate.length, 10);
  assert.equal(d.byStock[0].code, stock.code);
  assert.equal(d.byStock[0].roundCount, 1);
  // 与交易记录同源：展示口径取逐笔 realized_pnl 之和，现金流法作为对账基准，
  // 两者因 avg_cost 两位小数的分级舍入可能差 0.01（项目验收容差内）。
  assert.equal(d.meta.ledgerComplete, true);
  assert.equal(d.meta.method, 'ledger');
  assert.equal(d.meta.reconciled, true);
  assert.ok(Math.abs(d.meta.diff) <= d.meta.tolerance, `口径差异超容差: ${d.meta.diff}`);
  assert.equal(d.summary.totalRealizedPnl, d.meta.ledgerPnl);
  assert.equal(d.rounds[0].realizedPnl, d.rounds[0].ledgerRealizedPnl);
  assert.ok(Math.abs(d.rounds[0].cashFlowPnl - d.rounds[0].realizedPnl) <= 0.01);
  assert.equal(d.summary.totalBuyAmount, d.rounds[0].buyAmount);
  assert.equal(d.rounds[0].cashFlowPnl, Math.round((d.rounds[0].sellAmount - d.rounds[0].buyAmount) * 100) / 100);
});

test('P1 未清仓的持仓不计入清仓分析（再次买入后轮次数不变）', async () => {
  const reg = await registerUser();
  const token = reg.token;
  const uid = reg.user.id;
  const stock = await firstStock();

  assert.equal((await trade(token, stock.code, 'BUY', 100, stock.price)).status, 200);
  await pool.query(
    "UPDATE holdings SET last_buy_date = CURRENT_DATE - 1, t1_qty = 0 WHERE user_id = $1 AND stock_code = $2",
    [uid, stock.code]
  );
  const latest = await j(await fetch(`${base}/stocks`));
  const p = latest.find((s) => s.code === stock.code)?.price ?? stock.price;
  assert.equal((await trade(token, stock.code, 'SELL', 100, p)).status, 200);

  // 第二轮只买不卖 → 仍持有，不应新增清仓轮次
  assert.equal((await trade(token, stock.code, 'BUY', 100, p)).status, 200);
  const d = await j(
    await fetch(`${base}/portfolio/closed-positions`, { headers: { Authorization: `Bearer ${token}` } })
  );
  assert.equal(d.summary.closedRounds, 1);
  assert.equal(d.rounds.length, 1);
  assert.equal(d.byStock[0].roundCount, 1);
  assert.equal(d.meta.reconciled, true);
});
