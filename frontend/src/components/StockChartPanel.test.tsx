import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StockChartPanel from './StockChartPanel';
import { getStockBars } from '../api';
import type { DailyBar, StockDetail as Detail } from '../types';

// jsdom 没有 canvas：把 echarts-for-react 整体替换成带 series 类型印记的桩，
// 既能断言「K 线模式画的是 candlestick」，又不依赖真实渲染。
vi.mock('echarts-for-react', () => ({
  default: ({ option }: { option?: { series?: { type: string; name?: string }[] } }) => (
    <div
      data-testid="echarts-stub"
      data-series={JSON.stringify((option?.series || []).map((s) => s.type))}
    />
  ),
}));

vi.mock('../api', () => ({
  getStockBars: vi.fn(),
}));

const mockedGet = vi.mocked(getStockBars);

const detail: Detail = {
  code: '600519',
  name: '贵州茅台',
  sector: '白酒',
  prevClose: 1695,
  open: 1690,
  price: 1700,
  high: 1710,
  low: 1688,
  volume: 12345,
  change: 5,
  changePct: 0.29,
  history: [
    { t: 1700000000000, p: 1698 },
    { t: 1700000060000, p: 1700 },
  ],
};

const dayBars: DailyBar[] = [
  { seq: 1, date: '2026-11-25', open: 10, high: 11, low: 9.5, close: 10.5, volume: 100, amount: 1000, prevClose: 10 },
  { seq: 2, date: '2026-11-26', open: 10.5, high: 11.2, low: 10.2, close: 11, volume: 120, amount: 1200, prevClose: 10.5 },
];

beforeEach(() => {
  mockedGet.mockReset();
});

describe('StockChartPanel 分时 / 日K / 周K / 月K', () => {
  it('默认分时模式：不请求 K 线接口，图表为时间序列 line', async () => {
    render(<StockChartPanel code="600519" detail={detail} />);
    expect(mockedGet).not.toHaveBeenCalled();
    expect(screen.getByTestId('echarts-stub').dataset.series).toContain('line');
  });

  it('切到日K：以 (code, day, 120) 请求并渲染蜡烛图 + 均线 + 成交量', async () => {
    mockedGet.mockResolvedValueOnce({
      data: { code: '600519', period: 'day' as const, count: 2, bars: dayBars },
    } as never);
    render(<StockChartPanel code="600519" detail={detail} />);

    await userEvent.click(screen.getByText('日K'));
    await waitFor(() => {
      expect(mockedGet).toHaveBeenCalledWith('600519', 'day', 120);
    });
    await waitFor(() => {
      const series = screen.getByTestId('echarts-stub').dataset.series || '';
      expect(series).toContain('candlestick');
      expect(series).toContain('bar'); // 成交量副图
    });
  });

  it('周K / 月K 使用对应 period 参数；已加载的周期缓存不重复请求', async () => {
    mockedGet.mockImplementation(async (_c, period) => ({
      data: { code: '600519', period, count: 2, bars: dayBars },
    }) as never);
    render(<StockChartPanel code="600519" detail={detail} />);

    await userEvent.click(screen.getByText('周K'));
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('600519', 'week', 120));

    await userEvent.click(screen.getByText('月K'));
    await waitFor(() => expect(mockedGet).toHaveBeenCalledWith('600519', 'month', 120));

    // 切回周K：命中缓存，调用次数不再增长
    await userEvent.click(screen.getByText('周K'));
    await waitFor(() => expect(screen.getByTestId('echarts-stub')).toBeTruthy());
    expect(mockedGet).toHaveBeenCalledTimes(2);
  });

  it('接口失败时给出错误提示，不白屏', async () => {
    mockedGet.mockRejectedValueOnce({ response: { data: { error: '该标的暂无历史行情' } } } as never);
    render(<StockChartPanel code="600519" detail={detail} />);

    await userEvent.click(screen.getByText('日K'));
    await waitFor(() => {
      expect(screen.getByTestId('kline-error').textContent).toContain('该标的暂无历史行情');
    });
  });
});
