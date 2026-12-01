// 清仓分析服务层：以「一轮建仓 → 全部卖出归零」为单位，对已清仓的股票做归因。
//
// 口径说明（与 executeTrade / reviewService.pairTrades 严格一致）：
//   · 建仓成本 = Σ(买入成交额 + 买入费用)，费用摊入成本；
//   · 清仓收入 = Σ(卖出成交额 - 卖出费用)；
//   · 一轮完整清仓后，已实现盈亏 = 清仓收入 - 建仓成本（现金流法）。
//   这与 executeTrade 逐笔按摊薄成本算出的 realized_pnl 求和在数学上严格相等：
//   摊薄成本已把买入费用摊入，全部卖出时成本恰好被完全结转。
//   差异只可能来自逐笔 round2 的分级舍入，故同时输出台账口径供对账。
//
// 主口径选择：优先 SUM(realized_pnl)（台账），与交易记录 / 复盘中心 / 交易体检单
//   用的是同一套数字，用户横向核对不会看到两个结果；历史交易缺该字段（0002 迁移前
//   为 NULL）时自动回退到现金流法，只依赖 0001 就有的 amount / fee / type。
//   两者会差 0.01 量级：holdings.avg_cost 是 NUMERIC(12,2)，executeTrade 按 4 位小数
//   算出的摊薄成本入库被截成 2 位，逐笔 realized_pnl 因此带分级舍入。项目验收口径
//   本来就是「配对盈亏与账户已实现盈亏误差 ≤ 0.01 元」，故 meta 保留两种口径并给出
//   reconciled 标记，不掩盖差异。
//
// 与 pairTrades 的区别：后者按「每一笔 SELL」产出一条记录（含部分平仓），
//   本服务把同一只股票从 0 持仓到再次归零之间的多笔买卖合并成**一轮**，
//   这才是用户语义里的「清仓的那只股票」。纯计算部分无 DB 依赖，便于单测。

import pool from '../db.js';
import { round2, pct2 } from '../utils/time.js';
import { resolveRatioGate } from './checkupService.js';

const SH_OFFSET = 8 * 3600 * 1000;

/** 上海时区自然日 YYYY-MM-DD（pg 的 TIMESTAMPTZ 在 Node 里是本地 Date，直接 toISOString 会退一天） */
function shDate(v) {
  if (!v) return '';
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return String(v).slice(0, 10);
  return new Date(d.getTime() + SH_OFFSET).toISOString().slice(0, 10);
}

function ms(v) {
  if (!v) return 0;
  const d = v instanceof Date ? v : new Date(v);
  const n = d.getTime();
  return Number.isNaN(n) ? 0 : n;
}

function pnlClass(n) {
  return n > 0 ? 'up' : n < 0 ? 'down' : 'flat';
}

/**
 * 纯函数：把交易流水聚合成清仓轮次、按股票汇总与整体概览。
 * @param {Array} txs 交易流水（camelCase 或 snake_case 均可）
 * @returns {{summary: object, rounds: object[], byStock: object[], meta: object}}
 */
export function buildClosedPositions(txs = []) {
  const list = txs
    .map((t) => {
      const code = String(t.stockCode ?? t.stock_code ?? '').trim();
      const rp = t.realizedPnl ?? t.realized_pnl;
      return {
        id: t.id ?? 0,
        code,
        name: String(t.stockName ?? t.stock_name ?? '').trim() || code,
        type: String(t.type ?? '').toUpperCase(),
        quantity: Number(t.quantity) || 0,
        amount: Number(t.amount) || 0,
        price: Number(t.price) || 0,
        fee: Number(t.fee) || 0,
        // 只有 SELL 的 realized_pnl 有意义；BUY 恒为 0
        realizedPnl: rp === null || rp === undefined || rp === '' ? null : Number(rp),
        ts: t.createdAt ?? t.created_at ?? null,
      };
    })
    .filter((t) => t.code && (t.type === 'BUY' || t.type === 'SELL') && t.quantity > 0)
    .sort((a, b) => ms(a.ts) - ms(b.ts) || a.id - b.id);

  // 按股票分桶；桶内已按时间有序
  const buckets = new Map();
  for (const t of list) {
    if (!buckets.has(t.code)) buckets.set(t.code, []);
    buckets.get(t.code).push(t);
  }

  const rounds = [];
  for (const [code, trades] of buckets) {
    let cur = null;
    for (const t of trades) {
      if (t.type === 'BUY') {
        if (!cur) {
          cur = {
            code,
            name: t.name,
            openedAt: t.ts,
            closedAt: null,
            buyQty: 0,
            buyAmount: 0,
            sellQty: 0,
            sellAmount: 0,
            fees: 0,
            ledgerPnl: 0,
            ledgerComplete: true,
            buyCount: 0,
            sellCount: 0,
            firstBuyPrice: t.price,
            lastSellPrice: 0,
          };
        }
        cur.buyQty += t.quantity;
        cur.buyAmount += t.amount + t.fee;
        cur.fees += t.fee;
        cur.buyCount += 1;
        continue;
      }

      // SELL：没有在途建仓的卖单属于异常数据，跳过以免污染统计
      if (!cur) continue;
      cur.sellQty += t.quantity;
      cur.sellAmount += t.amount - t.fee;
      cur.fees += t.fee;
      cur.sellCount += 1;
      cur.lastSellPrice = t.price;
      cur.closedAt = t.ts;
      if (t.realizedPnl === null) cur.ledgerComplete = false;
      else cur.ledgerPnl += t.realizedPnl;

      // 卖出的股数追上买入股数即视为清仓（用 >= 兼容历史脏数据）
      if (cur.sellQty >= cur.buyQty) {
        const cost = round2(cur.buyAmount);
        const proceeds = round2(cur.sellAmount);
        const cashFlowPnl = round2(proceeds - cost);
        const ledgerPnl = cur.ledgerComplete ? round2(cur.ledgerPnl) : null;
        // 台账优先（与全局分析口径一致），缺字段时回退现金流法
        const realizedPnl = ledgerPnl === null ? cashFlowPnl : ledgerPnl;
        const openedMs = ms(cur.openedAt);
        const closedMs = ms(cur.closedAt);
        rounds.push({
          closeId: t.id,
          code,
          name: cur.name,
          openedAt: cur.openedAt,
          closedAt: cur.closedAt,
          openDate: shDate(cur.openedAt),
          closeDate: shDate(cur.closedAt),
          holdDays: openedMs && closedMs ? Math.max(0, Math.round((closedMs - openedMs) / 86400000)) : 0,
          buyQty: cur.buyQty,
          sellQty: cur.sellQty,
          buyAmount: cost,
          sellAmount: proceeds,
          avgBuyPrice: cur.buyQty ? Math.round((cost / cur.buyQty) * 10000) / 10000 : 0,
          avgSellPrice: cur.sellQty ? Math.round((proceeds / cur.sellQty) * 10000) / 10000 : 0,
          fees: round2(cur.fees),
          realizedPnl,
          cashFlowPnl,
          ledgerRealizedPnl: ledgerPnl,
          returnPct: cost > 0 ? pct2((realizedPnl / cost) * 100) : 0,
          tradeCount: cur.buyCount + cur.sellCount,
          buyCount: cur.buyCount,
          sellCount: cur.sellCount,
          pnlClass: pnlClass(realizedPnl),
        });
        cur = null; // 下一笔 BUY 会开启新一轮
      }
    }
    // cur 非空 = 当前仍持有，不属于「清仓」，不计入
  }

  rounds.sort(
    (a, b) => ms(b.closedAt) - ms(a.closedAt) || b.closeId - a.closeId || b.code.localeCompare(a.code)
  );

  /* ---------------- 按股票合并多轮 ---------------- */
  const stockMap = new Map();
  for (const r of rounds) {
    let s = stockMap.get(r.code);
    if (!s) {
      s = {
        code: r.code,
        name: r.name,
        roundCount: 0,
        totalPnl: 0,
        totalFees: 0,
        buyAmount: 0,
        sellAmount: 0,
        buyQty: 0,
        winRounds: 0,
        lossRounds: 0,
        holdDaysSum: 0,
        tradeCount: 0,
        firstClosedAt: r.closedAt,
        lastClosedAt: r.closedAt,
      };
      stockMap.set(r.code, s);
    }
    // 名称以最近一轮为准（发生过更名时取新名）
    if (ms(r.closedAt) >= ms(s.lastClosedAt)) s.name = r.name;
    s.roundCount += 1;
    s.totalPnl += r.realizedPnl;
    s.totalFees += r.fees;
    s.buyAmount += r.buyAmount;
    s.sellAmount += r.sellAmount;
    s.buyQty += r.buyQty;
    s.tradeCount += r.tradeCount;
    s.holdDaysSum += r.holdDays;
    if (r.realizedPnl > 0) s.winRounds += 1;
    else if (r.realizedPnl < 0) s.lossRounds += 1;
    if (ms(r.closedAt) < ms(s.firstClosedAt)) s.firstClosedAt = r.closedAt;
    if (ms(r.closedAt) > ms(s.lastClosedAt)) s.lastClosedAt = r.closedAt;
  }
  const byStock = [...stockMap.values()]
    .map((s) => {
      const totalPnl = round2(s.totalPnl);
      return {
        code: s.code,
        name: s.name,
        roundCount: s.roundCount,
        totalPnl,
        totalFees: round2(s.totalFees),
        buyAmount: round2(s.buyAmount),
        sellAmount: round2(s.sellAmount),
        buyQty: s.buyQty,
        tradeCount: s.tradeCount,
        winRounds: s.winRounds,
        lossRounds: s.lossRounds,
        winRate: s.roundCount ? pct2((s.winRounds / s.roundCount) * 100) : 0,
        returnPct: s.buyAmount > 0 ? pct2((totalPnl / s.buyAmount) * 100) : 0,
        avgHoldDays: s.roundCount ? Math.round(s.holdDaysSum / s.roundCount) : 0,
        firstCloseDate: shDate(s.firstClosedAt),
        lastCloseDate: shDate(s.lastClosedAt),
        pnlClass: pnlClass(totalPnl),
      };
    })
    .sort((a, b) => b.totalPnl - a.totalPnl || a.code.localeCompare(b.code));

  /* ---------------- 整体概览 ---------------- */
  const closedRounds = rounds.length;
  let totalRealizedPnl = 0;
  let cashFlowPnlSum = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let totalFees = 0;
  let totalBuyAmount = 0;
  let totalSellAmount = 0;
  let totalTradeCount = 0;
  let holdDaysSum = 0;
  let returnPctSum = 0;
  let winRounds = 0;
  let lossRounds = 0;
  let flatRounds = 0;
  let ledgerPnl = 0;
  let ledgerComplete = true;

  for (const r of rounds) {
    totalRealizedPnl += r.realizedPnl;
    cashFlowPnlSum += r.cashFlowPnl;
    grossProfit += Math.max(0, r.realizedPnl);
    grossLoss += Math.max(0, -r.realizedPnl);
    totalFees += r.fees;
    totalBuyAmount += r.buyAmount;
    totalSellAmount += r.sellAmount;
    totalTradeCount += r.tradeCount;
    holdDaysSum += r.holdDays;
    returnPctSum += r.returnPct;
    if (r.realizedPnl > 0) winRounds += 1;
    else if (r.realizedPnl < 0) lossRounds += 1;
    else flatRounds += 1;
    if (r.ledgerRealizedPnl === null) ledgerComplete = false;
    else ledgerPnl += r.ledgerRealizedPnl;
  }

  totalRealizedPnl = round2(totalRealizedPnl);
  const cashFlowPnl = round2(cashFlowPnlSum);
  ledgerPnl = round2(ledgerPnl);
  const best = closedRounds ? rounds.reduce((a, b) => (b.realizedPnl > a.realizedPnl ? b : a)) : null;
  const worst = closedRounds ? rounds.reduce((a, b) => (b.realizedPnl < a.realizedPnl ? b : a)) : null;
  const brief = (r) =>
    r
      ? {
          code: r.code,
          name: r.name,
          realizedPnl: r.realizedPnl,
          returnPct: r.returnPct,
          closeDate: r.closeDate,
        }
      : null;

  const summary = {
    closedRounds,
    closedStocks: byStock.length,
    totalRealizedPnl,
    pnlClass: pnlClass(totalRealizedPnl),
    totalFees: round2(totalFees),
    totalBuyAmount: round2(totalBuyAmount),
    totalSellAmount: round2(totalSellAmount),
    totalTradeCount,
    grossProfit: round2(grossProfit),
    grossLoss: round2(grossLoss),
    // 无亏损轮次时返回 null 表示「无亏损可除」，前端显示「—」而不是伪造一个无穷大
    profitFactor: grossLoss > 0 ? pct2(grossProfit / grossLoss) : grossProfit > 0 ? null : 0,
    winRounds,
    lossRounds,
    flatRounds,
    winRate: closedRounds ? pct2((winRounds / closedRounds) * 100) : 0,
    avgReturnPct: closedRounds ? pct2(returnPctSum / closedRounds) : 0,
    weightedReturnPct: totalBuyAmount > 0 ? pct2((totalRealizedPnl / totalBuyAmount) * 100) : 0,
    avgHoldDays: closedRounds ? Math.round(holdDaysSum / closedRounds) : 0,
    best: brief(best),
    worst: brief(worst),
  };

  // RQ-257 / RQ-95：胜率、盈亏因子属于绩效比率，与交易体检单同源护栏。
  // 样本按「完整清仓轮次」计数（一轮才是用户语义里的一次完整交易），
  // 不满 30 轮时前端必须只给成本/行为事实，不得拿 1~2 轮的胜率当结论。
  const ratioGate = resolveRatioGate(closedRounds);

  return {
    summary,
    rounds,
    byStock,
    ratioGate,
    meta: {
      computedAt: new Date().toISOString(),
      // 口径自证：现金流法（实际收支）vs 台账 SUM(realized_pnl)（全局展示口径）。
      // holdings.avg_cost 只有 2 位小数，逐笔 realized 会带分级舍入，两者常差 0.01；
      // 项目验收容差 ≤0.01，故用 reconciled 标记而非强行抹平。
      method: ledgerComplete ? 'ledger' : 'cashflow',
      cashFlowPnl,
      ledgerPnl: ledgerComplete ? ledgerPnl : null,
      ledgerComplete,
      diff: ledgerComplete ? round2(cashFlowPnl - ledgerPnl) : null,
      reconciled: ledgerComplete ? Math.abs(round2(cashFlowPnl - ledgerPnl)) <= 0.01 : null,
      tolerance: 0.01,
      definition:
        '一轮清仓 = 同一标的从 0 持仓建仓到再次全部卖出归零；已实现盈亏取逐笔 realized_pnl 之和（含双边费用），与交易记录一致',
    },
  };
}

/** 从数据库加载当前用户的全部交易流水并生成清仓分析 */
export async function getClosedPositions(uid) {
  const { rows } = await pool.query(
    `SELECT id, stock_code, stock_name, type, quantity, price, amount, fee, realized_pnl, created_at
       FROM transactions
      WHERE user_id = $1
      ORDER BY created_at ASC, id ASC`,
    [uid]
  );
  return buildClosedPositions(
    rows.map((r) => ({
      id: r.id,
      stockCode: r.stock_code,
      stockName: r.stock_name,
      type: r.type,
      quantity: Number(r.quantity),
      price: Number(r.price),
      amount: Number(r.amount),
      fee: Number(r.fee),
      realizedPnl: r.realized_pnl === null ? null : Number(r.realized_pnl),
      createdAt: r.created_at,
    }))
  );
}
