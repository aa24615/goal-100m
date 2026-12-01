import React, { useMemo } from 'react';
import ReactECharts from 'echarts-for-react';
import type { ClosedStock } from '../types';
import { formatMoney, formatPct } from '../utils';

// 与 index.css 的 .up / .down 保持一致：A 股习惯，盈利红、亏损绿
const C_UP = '#e0584f';
const C_DOWN = '#2fa06a';
const C_FLAT = '#8c8c8c';
const MAX_BARS = 12;

export default function ClosedPositionBar({ stocks, showRatios = true }: { stocks: ClosedStock[]; showRatios?: boolean }) {
  const { option, height } = useMemo(() => {
    const sorted = [...stocks].sort((a, b) => b.totalPnl - a.totalPnl || a.code.localeCompare(b.code));
    // 标的过多时保留「最赚的 6 只 + 最亏的 6 只」，避免把差异压成一条线
    const shown =
      sorted.length > MAX_BARS
        ? [...sorted.slice(0, MAX_BARS / 2), ...sorted.slice(-MAX_BARS / 2)]
        : sorted;
    // yAxis category 自下而上，故按盈亏升序摆放：最亏在最下、最赚在最上
    const asc = [...shown].sort((a, b) => a.totalPnl - b.totalPnl);
    const rows = asc.map((s) => ({ ...s, label: `${s.name} ${s.code}` }));
    const maxAbs = Math.max(1, ...rows.map((s) => Math.abs(s.totalPnl)));

    return {
      height: Math.max(200, rows.length * 32 + 46),
      option: {
        animationDuration: 400,
        grid: { left: 132, right: 96, top: 10, bottom: 28 },
        tooltip: {
          trigger: 'item',
          formatter: (p: any) => {
            const s = rows[p.dataIndex];
            return [
              `<b>${s.name} ${s.code}</b>`,
              `累计已实现盈亏：<b style="color:${s.totalPnl > 0 ? C_UP : C_DOWN}">${formatMoney(s.totalPnl)}</b>`,
              `累计费用：${formatMoney(s.totalFees)}`,
              `清仓 ${s.roundCount} 轮`,
              ...(showRatios
                ? [`收益率：${formatPct(s.returnPct)}`, `胜率：${s.winRate}%`]
                : ['样本不足，比率类指标暂不展示']),
              `最近清仓：${s.lastCloseDate}`,
            ].join('<br/>');
          },
        },
        xAxis: {
          type: 'value',
          min: -maxAbs * 1.15,
          max: maxAbs * 1.15,
          splitLine: { lineStyle: { color: '#f0f0f0' } },
          axisLabel: {
            color: '#8c8c8c',
            fontSize: 11,
            formatter: (v: number) => (Math.abs(v) >= 10000 ? `${(v / 10000).toFixed(1)}万` : String(Math.round(v))),
          },
        },
        yAxis: {
          type: 'category',
          data: rows.map((s) => s.label),
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: '#595959', fontSize: 12 },
        },
        series: [
          {
            type: 'bar',
            barMaxWidth: 18,
            data: rows.map((s) => ({
              value: s.totalPnl,
              itemStyle: {
                color: s.totalPnl > 0 ? C_UP : s.totalPnl < 0 ? C_DOWN : C_FLAT,
                borderRadius: s.totalPnl >= 0 ? [0, 3, 3, 0] : [3, 0, 0, 3],
              },
            })),
            label: {
              show: true,
              position: 'right',
              fontSize: 11,
              color: '#595959',
              formatter: (p: any) => formatMoney(p.value),
            },
          },
        ],
      },
    };
  }, [stocks, showRatios]);

  if (!stocks.length) return null;
  return <ReactECharts option={option} style={{ height }} notMerge lazyUpdate />;
}
