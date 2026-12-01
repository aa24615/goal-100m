import express from 'express';
import pool from '../db.js';
import { getSnapshot, getDetail, getSummary, getMarketStatus, forceNextSession } from '../market.js';
import { authMiddleware } from '../auth.js';
import { asyncHandler } from '../middleware.js';
import { isDbInt } from '../utils/num.js';

const router = express.Router();

router.get('/stocks', (req, res) => {
  res.json(getSnapshot());
});

router.get('/market/summary', (req, res) => {
  res.json(getSummary());
});

// 交易日历 / 行情引擎状态
router.get('/market/status', (req, res) => {
  res.json(getMarketStatus());
});

// 演示用：强制收盘结算并进入下一交易日
router.post(
  '/market/next-day',
  authMiddleware,
  asyncHandler(async (req, res) => {
    res.json(await forceNextSession());
  })
);

// 日 K 线：来自 stock_daily（一个 seq = 一个虚拟交易日）
// 同一 trade_date 可能存在多个 seq（压缩模式下会轮转多次），这里按 seq 序列返回，
// 保证回放（RQ-01）与 K 线展示用的是同一份数据。
// period=week|month（2026-12-01）：周 K / 月 K 由真实日线聚合——
//   open = 组内首个交易日开盘、close = 组内末个交易日收盘、high/low = 组内极值、
//   volume/amount = 组内求和、prevClose = 上一根聚合 K 的收盘；
//   周按 date_trunc('week')（周一为 A 股周起始）、月按自然月。
//   序列口径：周/月 bar 的 date = 该周期第一天，seq = 组内最后一根日线的 seq。
async function queryAggBars(code, truncUnit, limit) {
  const { rows } = await pool.query(
    `WITH agg AS (
       SELECT date_trunc($2, trade_date)               AS period_start,
              (array_agg(open  ORDER BY seq))[1]         AS open,
              max(high)                                   AS high,
              min(low)                                    AS low,
              (array_agg(close ORDER BY seq DESC))[1]    AS close,
              (array_agg(seq   ORDER BY seq DESC))[1]    AS seq,
              (array_agg(trade_date ORDER BY seq DESC))[1] AS last_date,
              sum(volume)                                 AS volume,
              sum(amount)                                  AS amount
         FROM stock_daily
        WHERE code = $1
        GROUP BY 1
     )
     SELECT to_char(period_start, 'YYYY-MM-DD')          AS period_start,
            open, high, low, close, seq, last_date, volume, amount,
            LAG(close) OVER (ORDER BY period_start)      AS prev_close
       FROM agg
      ORDER BY period_start DESC
      LIMIT $3`,
    [code, truncUnit, limit]
  );
  // LAG 窗口先于 LIMIT 计算（SQL 逻辑顺序），最老一根的 prev_close 仍取自更早数据；
  // 这里与日 K 相同口径返回：旧 → 新。
  return rows.slice().reverse();
}

router.get('/stocks/:code/daily', async (req, res, next) => {
  try {
    const code = req.params.code.toUpperCase();
    const period = String(req.query.period || 'day').toLowerCase();

    if (period === 'week' || period === 'month') {
      const rawBars = Number(req.query.bars);
      const limit = Number.isFinite(rawBars) && rawBars > 0 ? Math.min(400, Math.floor(rawBars)) : 120;
      const rows = await queryAggBars(code, period, limit);
      if (rows.length === 0) return res.status(404).json({ error: '该标的暂无历史行情' });
      return res.json({
        code,
        period,
        count: rows.length,
        bars: rows.map((r) => ({
          seq: Number(r.seq),
          // period_start 已是 to_char 输出的 YYYY-MM-DD 文本，无 Date/时区转换
          date: String(r.period_start),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: Number(r.volume),
          amount: Number(r.amount),
          prevClose: r.prev_close == null ? null : Number(r.prev_close),
        })),
      });
    }

    const raw = Number(req.query.days);
    const days = Number.isFinite(raw) && raw > 0 ? Math.min(400, Math.floor(raw)) : 120;
    // 回放场景需要「按 seq 区间」取数（历史区间可能远早于最近 120 根）
    const s = Number(req.query.startSeq);
    const e = Number(req.query.endSeq);
    // isDbInt 而非 Number.isInteger：后者只判断「数学上是整数」而不做范围约束，
    // `?endSeq=1e20` 能顺利通过判定并原样下发 SQL，PostgreSQL 抛
    // 22003（out of range for type integer）被兜成 500。见 utils/num.js 的注释。
    // 判定为非法时走「不启用区间」分支（取最近 N 根）—— 这与 abc/NaN 等
    // 非区间取值既有的降级口径一致，不改变任何合法请求的结果。
    const useRange = isDbInt(s) && isDbInt(e) && e >= s;
    const { rows } = useRange
      ? await pool.query(
          `SELECT seq, to_char(trade_date, 'YYYY-MM-DD') AS trade_date, open, high, low, close, volume, amount, prev_close
             FROM stock_daily
            WHERE code = $1 AND seq BETWEEN $2 AND $3
            ORDER BY seq ASC
            LIMIT 400`,
          [code, s, e]
        )
      : await pool.query(
          `SELECT seq, to_char(trade_date, 'YYYY-MM-DD') AS trade_date, open, high, low, close, volume, amount, prev_close
             FROM stock_daily
            WHERE code = $1
            ORDER BY seq DESC
            LIMIT $2`,
          [code, days]
        );
    if (rows.length === 0) return res.status(404).json({ error: '该标的暂无历史行情' });
    // 两个分支统一按时间升序（旧 → 新）返回：前端按数组顺序推进回放游标与绘制 K 线。
    // 默认分支 SQL 是 ORDER BY seq DESC + LIMIT（取最近 N 根），需要反转；
    // 区间分支 SQL 已是 ASC，此前共用同一个 reverse() 反而被转成降序（新 → 旧），
    // 与默认分支口径相反 —— 按区间请求时 K 线左右镜像、均线/涨跌幅方向全反。
    const ordered = useRange ? rows : rows.slice().reverse();
    res.json({
      code,
      period: 'day',
      count: rows.length,
      bars: ordered.map((r) => ({
        seq: r.seq,
        // trade_date 用 to_char 直接输出 YYYY-MM-DD 文本：
        // pg 会把 DATE 解析成本地时区午夜的 Date，toISOString() 在 UTC+8 退一天
        //（本机跑集成测试时周一变周日）；文本输出在任何时区都稳定。
        date: String(r.trade_date),
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        volume: Number(r.volume),
        amount: Number(r.amount),
        prevClose: Number(r.prev_close),
      })),
    });
  } catch (e) {
    next(e);
  }
});

// 全部标的的历史交易日序号区间（回放选择区间时用）
router.get('/market/history', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT MIN(seq)::int AS "minSeq", MAX(seq)::int AS "maxSeq", COUNT(DISTINCT seq)::int AS bars FROM stock_daily'
    );
    res.json(rows[0] || { minSeq: null, maxSeq: null, bars: 0 });
  } catch (e) {
    next(e);
  }
});

router.get('/stocks/:code', (req, res) => {
  const d = getDetail(req.params.code.toUpperCase());
  if (!d) return res.status(404).json({ error: '股票不存在' });
  res.json(d);
});

export default router;
