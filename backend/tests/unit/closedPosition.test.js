// 清仓分析纯函数单测（RQ-清仓分析）
// 关键不变量：一轮完整清仓的现金流法盈亏 == executeTrade 逐笔 realized_pnl 求和。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildClosedPositions } from '../../src/services/closedPositionService.js';

const T = (o) => ({
  id: o.id,
  stockCode: o.code ?? '600001',
  stockName: o.name ?? '启明智能',
  type: o.type,
  quantity: o.quantity,
  price: o.price,
  amount: o.quantity * o.price,
  fee: o.fee ?? 5,
  realizedPnl: o.realizedPnl === undefined ? null : o.realizedPnl,
  createdAt: o.at,
});

const at = (d) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;

test('P0 一笔完整买卖 = 一轮清仓，盈亏含双边费用且持有天数正确', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1989, at: at(5) }),
  ]);
  assert.equal(r.rounds.length, 1);
  const x = r.rounds[0];
  assert.equal(x.code, '600001');
  assert.equal(x.buyAmount, 10005); // 成交额 + 买入费
  assert.equal(x.sellAmount, 11994); // 成交额 - 卖出费
  assert.equal(x.realizedPnl, 1989);
  assert.equal(x.fees, 11);
  assert.equal(x.holdDays, 4);
  assert.equal(x.openDate, '2026-10-01');
  assert.equal(x.closeDate, '2026-10-05');
  assert.equal(x.tradeCount, 2);
  assert.equal(x.avgBuyPrice, 10.005);
  assert.equal(x.returnPct, 19.88); // 1989/10005
  // 台账口径与现金流法严格一致
  assert.equal(r.meta.ledgerComplete, true);
  assert.equal(r.meta.ledgerPnl, 1989);
  assert.equal(r.meta.diff, 0);
});

test('P0 分批买入 + 分批卖出，只在归零时产出 1 轮，且合并多笔费用', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'BUY', quantity: 1000, price: 12, fee: 5.6, at: at(2) }),
    T({ id: 3, type: 'SELL', quantity: 1000, price: 13, fee: 6, realizedPnl: 1988.7, at: at(3) }),
    T({ id: 4, type: 'SELL', quantity: 1000, price: 11, fee: 5.5, realizedPnl: -10.8, at: at(6) }),
  ]);
  assert.equal(r.rounds.length, 1, '未归零前不得产出额外轮次');
  const x = r.rounds[0];
  assert.equal(x.buyQty, 2000);
  assert.equal(x.sellQty, 2000);
  assert.equal(x.buyCount, 2);
  assert.equal(x.sellCount, 2);
  assert.equal(x.tradeCount, 4);
  assert.equal(x.buyAmount, 22010.6);
  assert.equal(x.sellAmount, 23988.5);
  assert.equal(x.realizedPnl, 1977.9);
  assert.equal(x.fees, 22.1);
  assert.equal(r.meta.diff, 0, '现金流法与台账逐笔求和一致');
});

test('P1 同一股票多轮清仓：轮次独立，按股票汇总合并', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 100, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 100, price: 12, fee: 6, realizedPnl: 189, at: at(2) }),
    T({ id: 3, type: 'BUY', quantity: 100, price: 20, fee: 5, at: at(3) }),
    T({ id: 4, type: 'SELL', quantity: 100, price: 18, fee: 6, realizedPnl: -211, at: at(8) }),
  ]);
  assert.equal(r.rounds.length, 2);
  assert.equal(r.summary.closedRounds, 2);
  assert.equal(r.summary.closedStocks, 1);
  assert.equal(r.summary.totalRealizedPnl, -22);
  assert.equal(r.summary.winRounds, 1);
  assert.equal(r.summary.lossRounds, 1);
  assert.equal(r.summary.winRate, 50);
  assert.equal(r.summary.grossProfit, 189);
  assert.equal(r.summary.grossLoss, 211);
  assert.equal(r.summary.profitFactor, 0.9);
  assert.equal(r.summary.best.realizedPnl, 189);
  assert.equal(r.summary.worst.realizedPnl, -211);

  assert.equal(r.byStock.length, 1);
  assert.equal(r.byStock[0].roundCount, 2);
  assert.equal(r.byStock[0].totalPnl, -22);
  assert.equal(r.byStock[0].winRounds, 1);
  assert.equal(r.byStock[0].lossRounds, 1);
  assert.equal(r.byStock[0].lastCloseDate, '2026-10-08');
});

test('P1 未清仓的剩余持仓不计入清仓分析', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 400, price: 12, fee: 6, realizedPnl: 792, at: at(3) }),
  ]);
  assert.equal(r.rounds.length, 0);
  assert.equal(r.summary.closedRounds, 0);
  assert.equal(r.summary.totalRealizedPnl, 0);
  assert.deepEqual(r.byStock, []);
  assert.equal(r.summary.best, null);
  assert.equal(r.summary.worst, null);
});

test('P1 历史交易缺 realized_pnl 时仍能算盈亏，并标记台账不可对账', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, at: at(5) }),
  ]);
  assert.equal(r.rounds.length, 1);
  assert.equal(r.rounds[0].realizedPnl, 1989);
  assert.equal(r.rounds[0].ledgerRealizedPnl, null);
  assert.equal(r.rounds[0].cashFlowPnl, 1989);
  assert.equal(r.meta.method, 'cashflow');
  assert.equal(r.meta.ledgerComplete, false);
  assert.equal(r.meta.ledgerPnl, null);
  assert.equal(r.meta.diff, null);
  assert.equal(r.meta.reconciled, null);
});

test('P1 台账与现金流差 0.01 时以台账为主口径，并标记对账通过', () => {
  // 真实链路会这样：holdings.avg_cost 只有 2 位小数，逐笔 realized_pnl 比
  // 精确现金流少 1 分钱。展示口径必须与交易记录一致，不能自作主张改成现金流值。
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1988.99, at: at(5) }),
  ]);
  assert.equal(r.rounds[0].cashFlowPnl, 1989);
  assert.equal(r.rounds[0].ledgerRealizedPnl, 1988.99);
  assert.equal(r.rounds[0].realizedPnl, 1988.99, '主口径取台账');
  assert.equal(r.summary.totalRealizedPnl, 1988.99);
  assert.equal(r.meta.method, 'ledger');
  assert.equal(r.meta.diff, 0.01);
  assert.equal(r.meta.reconciled, true);
  assert.equal(r.meta.tolerance, 0.01);
});

test('P2 台账与现金流差异超过容差时 reconciled=false，不静默掩盖', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1900, at: at(5) }),
  ]);
  assert.equal(r.meta.diff, 89);
  assert.equal(r.meta.reconciled, false);
  assert.equal(r.rounds[0].realizedPnl, 1900);
});

test('P1 多股票：按累计盈亏降序，轮次按清仓时间倒序', () => {
  const r = buildClosedPositions([
    T({ id: 1, code: '000001', name: '平安银行', type: 'BUY', quantity: 100, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, code: '000001', name: '平安银行', type: 'SELL', quantity: 100, price: 8, fee: 5, realizedPnl: -210, at: at(2) }),
    T({ id: 3, code: '600519', name: '贵州茅台', type: 'BUY', quantity: 100, price: 100, fee: 5, at: at(3) }),
    T({ id: 4, code: '600519', name: '贵州茅台', type: 'SELL', quantity: 100, price: 130, fee: 5, realizedPnl: 2990, at: at(9) }),
  ]);
  assert.equal(r.byStock[0].code, '600519', '盈利多的排前面');
  assert.equal(r.byStock[0].totalPnl, 2990);
  assert.equal(r.byStock[1].totalPnl, -210);
  assert.equal(r.rounds[0].code, '600519', '最近清仓的轮次排前面');
  assert.equal(r.summary.closedStocks, 2);
  assert.equal(r.summary.totalRealizedPnl, 2780);
  assert.equal(r.summary.pnlClass, 'up');
  assert.equal(r.byStock[1].pnlClass, 'down');
});

test('P2 乱序输入按时间与 id 稳定排序，无建仓的孤儿卖单被忽略', () => {
  const r = buildClosedPositions([
    T({ id: 9, code: '999999', name: '异常', type: 'SELL', quantity: 100, price: 12, fee: 5, realizedPnl: 100, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1989, at: at(5) }),
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
  ]);
  assert.equal(r.rounds.length, 1);
  assert.equal(r.rounds[0].code, '600001');
  assert.equal(r.rounds[0].realizedPnl, 1989);
  assert.equal(r.summary.totalRealizedPnl, 1989);
});

test('P2 空数据与全平轮次不产生 NaN / 除零', () => {
  const empty = buildClosedPositions([]);
  assert.equal(empty.summary.closedRounds, 0);
  assert.equal(empty.summary.totalRealizedPnl, 0);
  assert.equal(empty.summary.winRate, 0);
  assert.equal(empty.summary.profitFactor, 0);
  assert.equal(empty.summary.avgReturnPct, 0);
  assert.deepEqual(empty.rounds, []);
  assert.deepEqual(empty.byStock, []);

  const flat = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 0, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 10, fee: 0, realizedPnl: 0, at: at(2) }),
  ]);
  assert.equal(flat.summary.closedRounds, 1);
  assert.equal(flat.summary.totalRealizedPnl, 0);
  assert.equal(flat.summary.flatRounds, 1);
  assert.equal(flat.summary.profitFactor, 0);
  assert.equal(flat.summary.pnlClass, 'flat');
  assert.ok(Number.isFinite(flat.rounds[0].returnPct));

  const noLoss = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1989, at: at(2) }),
  ]);
  assert.equal(noLoss.summary.profitFactor, null, '无亏损轮次时为 null 而非 Infinity');
});

test('P2 汇总口径自洽：合计=各轮之和，加权收益率以总建仓成本为分母', () => {
  const r = buildClosedPositions([
    T({ id: 1, type: 'BUY', quantity: 1000, price: 10, fee: 5, at: at(1) }),
    T({ id: 2, type: 'SELL', quantity: 1000, price: 12, fee: 6, realizedPnl: 1989, at: at(2) }),
    T({ id: 3, code: '000002', name: '万科A', type: 'BUY', quantity: 500, price: 20, fee: 5, at: at(3) }),
    T({ id: 4, code: '000002', name: '万科A', type: 'SELL', quantity: 500, price: 16, fee: 5, realizedPnl: -2010, at: at(6) }),
  ]);
  const sum = r.rounds.reduce((s, x) => s + x.realizedPnl, 0);
  assert.equal(r.summary.totalRealizedPnl, Math.round(sum * 100) / 100);
  assert.equal(r.summary.totalBuyAmount, r.rounds.reduce((s, x) => s + x.buyAmount, 0));
  assert.equal(r.summary.totalSellAmount, r.rounds.reduce((s, x) => s + x.sellAmount, 0));
  assert.equal(r.summary.totalFees, r.rounds.reduce((s, x) => s + x.fees, 0));
  assert.equal(r.summary.weightedReturnPct, Math.round((r.summary.totalRealizedPnl / r.summary.totalBuyAmount) * 10000) / 100);
});
