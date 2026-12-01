import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Segmented, Spin, Alert } from 'antd';
import ReactECharts from 'echarts-for-react';
import StockChart from './StockChart';
import { getStockBars } from '../api';
import type { KBarPeriod } from '../api';
import type { DailyBar, StockDetail as Detail } from '../types';

// 个股行情图表：分时 / 日 K / 周 K / 月 K 一体切换。
// 分时沿用既有 StockChart（实时推送）；K 线走 /stocks/:code/daily?period=，
// 周 K / 月 K 由后端从真实 A 股日线聚合（周=周一起始，月=自然月）。
// 涨跌色沿用 A 股「红涨绿跌」。
const UP = '#e0584f';
const DOWN = '#2fa06a';
const MA_COLORS = { ma5: '#e6a23c', ma10: '#722ed1', ma20: '#4096ff' } as const;

type Mode = 'min' | KBarPeriod;

const MODE_OPTIONS = [
  { label: '分时', value: 'min' },
  { label: '日K', value: 'day' },
  { label: '周K', value: 'week' },
  { label: '月K', value: 'month' },
] as const;

/** 收盘价 n 周期简单移动平均，不足 n 根为 null（echarts 自动断线） */
function maLine(closes: number[], n: number): (number | null)[] {
  return closes.map((_, i) => {
    if (i + 1 < n) return null;
    let sum = 0;
    for (let j = i + 1 - n; j <= i; j++) sum += closes[j];
    return Number((sum / n).toFixed(3));
  });
}

function formatVol(v: number) {
  if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
  if (v >= 1e4) return (v / 1e4).toFixed(2) + '万';
  return String(v);
}

export default function StockChartPanel({ code, detail }: { code: string; detail: Detail }) {
  const [mode, setMode] = useState<Mode>('min');
  /** 每个周期各缓存一份，切回不重复请求；code 变化时整体作废 */
  const [cache, setCache] = useState<Partial<Record<KBarPeriod, DailyBar[]>>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const reqSeq = useRef(0);

  useEffect(() => {
    setCache({});
    setError('');
    setMode('min');
  }, [code]);

  useEffect(() => {
    if (mode === 'min' || cache[mode]) return;
    const seq = ++reqSeq.current;
    setLoading(true);
    setError('');
    getStockBars(code, mode, 120)
      .then((r) => {
        if (seq !== reqSeq.current) return; // 期间已切换周期/标的，丢弃过期响应
        setCache((prev) => ({ ...prev, [mode]: r.data.bars }));
      })
      .catch((e) => {
        if (seq !== reqSeq.current) return;
        setError(e?.response?.data?.error || 'K 线数据加载失败');
      })
      .finally(() => {
        if (seq === reqSeq.current) setLoading(false);
      });
  }, [mode, code, cache]);

  const bars = mode === 'min' ? undefined : cache[mode];

  const option = useMemo(() => {
    if (!bars || bars.length === 0) return null;
    const labels = bars.map((b) => b.date);
    // ECharts candlestick 数据顺序：open, close, low, high
    const k = bars.map((b) => [b.open, b.close, b.low, b.high]);
    const closes = bars.map((b) => b.close);
    const volumes = bars.map((b) => ({
      value: b.volume,
      itemStyle: { color: b.close >= b.open ? UP : DOWN },
    }));
    const height = 360;
    return {
      animation: false,
      grid: [
        { left: 60, right: 24, top: 32, height: height * 0.56 },
        { left: 60, right: 24, top: height * 0.56 + 52, height: height * 0.22 },
      ],
      legend: {
        top: 2,
        data: ['MA5', 'MA10', 'MA20'],
        textStyle: { color: '#8c8c8c', fontSize: 11 },
        itemWidth: 14,
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'cross' },
        formatter: (params: any[]) => {
          const idx = params[0]?.dataIndex;
          if (idx == null || !bars[idx]) return '';
          const b = bars[idx];
          const chg = b.prevClose ? ((b.close - b.prevClose) / b.prevClose) * 100 : null;
          const color = b.close >= b.open ? UP : DOWN;
          return (
            `<b>${b.date}</b><br/>` +
            `开：${b.open.toFixed(2)}　高：${b.high.toFixed(2)}<br/>` +
            `低：${b.low.toFixed(2)}　<span style="color:${color}">收：${b.close.toFixed(2)}` +
            (chg != null ? `（${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%）</span>` : '</span>') +
            `<br/>量：${formatVol(b.volume)}　额：${formatVol(b.amount)}`
          );
        },
      },
      xAxis: [
        { type: 'category', data: labels, gridIndex: 0, boundaryGap: true, axisLabel: { color: '#8c8c8c' } },
        { type: 'category', data: labels, gridIndex: 1, axisLabel: { show: false } },
      ],
      yAxis: [
        { scale: true, gridIndex: 0, splitLine: { lineStyle: { color: '#f0f0f0' } }, axisLabel: { color: '#8c8c8c' } },
        { gridIndex: 1, splitLine: { show: false }, axisLabel: { show: false } },
      ],
      dataZoom: [
        { type: 'inside', xAxisIndex: [0, 1], start: bars.length > 60 ? 60 : 0, end: 100 },
        { type: 'slider', xAxisIndex: [0, 1], height: 16, bottom: 4 },
      ],
      series: [
        {
          name: 'K',
          type: 'candlestick',
          data: k,
          xAxisIndex: 0,
          yAxisIndex: 0,
          itemStyle: { color: UP, color0: DOWN, borderColor: UP, borderColor0: DOWN },
        },
        { name: 'MA5', type: 'line', data: maLine(closes, 5), showSymbol: false, lineStyle: { width: 1, color: MA_COLORS.ma5 }, itemStyle: { color: MA_COLORS.ma5 } },
        { name: 'MA10', type: 'line', data: maLine(closes, 10), showSymbol: false, lineStyle: { width: 1, color: MA_COLORS.ma10 }, itemStyle: { color: MA_COLORS.ma10 } },
        { name: 'MA20', type: 'line', data: maLine(closes, 20), showSymbol: false, lineStyle: { width: 1, color: MA_COLORS.ma20 }, itemStyle: { color: MA_COLORS.ma20 } },
        { type: 'bar', name: '成交量', data: volumes, xAxisIndex: 1, yAxisIndex: 1 },
      ],
    };
  }, [bars]);

  return (
    <div data-testid="stock-chart-panel">
      <Segmented
        value={mode}
        onChange={(v) => setMode(v as Mode)}
        options={MODE_OPTIONS as unknown as { label: string; value: string }[]}
        style={{ marginBottom: 12 }}
        data-testid="chart-mode-segmented"
      />
      {mode === 'min' ? (
        <StockChart detail={detail} />
      ) : loading ? (
        <div style={{ textAlign: 'center', padding: 120 }}>
          <Spin tip="加载 K 线中…" />
        </div>
      ) : error ? (
        <Alert type="warning" showIcon message={error} style={{ marginTop: 60 }} data-testid="kline-error" />
      ) : bars && bars.length > 0 ? (
        <ReactECharts option={option!} style={{ height: 360, width: '100%' }} notMerge />
      ) : (
        <Alert type="info" showIcon message="该周期暂无数据" style={{ marginTop: 60 }} />
      )}
    </div>
  );
}
