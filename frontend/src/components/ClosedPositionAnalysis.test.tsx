/**
 * RQ-258 清仓分析前端测试（v42 · 2026-12-02）
 *
 * 覆盖：
 *  · 无清仓记录时的空态（不伪造 0 收益结论）
 *  · 小样本（<30 轮）只给成本/行为事实，胜率与盈亏因子整块不渲染
 *  · 达标后比率类指标恢复展示
 *  · 台账/现金流对账超容差时显式告警，不静默掩盖
 *  · 「按股票 / 按轮次」切换与旧响应缺 ratioGate 的兼容回退
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { App as AntApp } from 'antd';
import { MemoryRouter } from 'react-router-dom';
import ClosedPositionAnalysis from './ClosedPositionAnalysis';
import { getClosedPositions } from '../api';
import type { ClosedPositionsPayload, ClosedRound, ClosedStock } from '../types';

vi.mock('echarts-for-react', () => ({
  default: () => <div data-testid="echarts-stub" />,
}));

vi.mock('../api', () => ({
  getClosedPositions: vi.fn(),
}));

const mockedGet = vi.mocked(getClosedPositions);

/** axios 响应桩：vi.mocked 要求完整 AxiosResponse 形状 */
const AX = (data: ClosedPositionsPayload) =>
  ({ data, status: 200, statusText: 'OK', headers: {}, config: {} }) as Awaited<
    ReturnType<typeof getClosedPositions>
  >;

const GATE = (n: number, show: boolean) => ({
  threshold: 30,
  sampleSize: n,
  showRatios: show,
  showRanking: show,
  showStrategyLanguage: false,
  remaining: show ? 0 : 30 - n,
  action: show ? null : { label: '继续积累样本', path: '/blind' },
  reason: show
    ? `样本 ${n} 轮已达 30 轮护栏，比率类指标可读。`
    : `样本仅 ${n} 轮，未达 30 轮护栏：胜率、期望值（R）、平均 R 与排名在统计上是噪声，暂不展示。`,
});

const STOCK: ClosedStock = {
  code: '600001',
  name: '启明智能',
  roundCount: 2,
  totalPnl: 180,
  totalFees: 20,
  buyAmount: 2010,
  sellAmount: 2190,
  buyQty: 200,
  tradeCount: 4,
  winRounds: 2,
  lossRounds: 0,
  winRate: 100,
  returnPct: 8.96,
  avgHoldDays: 1,
  firstCloseDate: '2026-11-02',
  lastCloseDate: '2026-11-04',
  pnlClass: 'up',
};

const ROUND: ClosedRound = {
  closeId: 4,
  code: '600001',
  name: '启明智能',
  openedAt: '2026-11-01T02:00:00Z',
  closedAt: '2026-11-02T02:00:00Z',
  openDate: '2026-11-01',
  closeDate: '2026-11-02',
  holdDays: 1,
  buyQty: 100,
  sellQty: 100,
  buyAmount: 1005,
  sellAmount: 1095,
  avgBuyPrice: 10.05,
  avgSellPrice: 10.95,
  fees: 10,
  realizedPnl: 90,
  cashFlowPnl: 90,
  ledgerRealizedPnl: 90,
  returnPct: 8.96,
  tradeCount: 2,
  buyCount: 1,
  sellCount: 1,
  pnlClass: 'up',
};

function payload(opts: {
  rounds: number;
  showRatios: boolean;
  reconciled?: boolean | null;
  withGate?: boolean;
}): ClosedPositionsPayload {
  return {
    summary: {
      closedRounds: opts.rounds,
      closedStocks: 1,
      totalRealizedPnl: 180,
      pnlClass: 'up',
      totalFees: 20,
      totalBuyAmount: 2010,
      totalSellAmount: 2190,
      totalTradeCount: opts.rounds * 2,
      grossProfit: 180,
      grossLoss: 0,
      profitFactor: null,
      winRounds: opts.rounds,
      lossRounds: 0,
      flatRounds: 0,
      winRate: 100,
      avgReturnPct: 8.96,
      weightedReturnPct: 8.96,
      avgHoldDays: 1,
      best: { code: '600001', name: '启明智能', realizedPnl: 90, returnPct: 8.96, closeDate: '2026-11-02' },
      worst: null,
    },
    rounds: opts.rounds ? [ROUND] : [],
    byStock: opts.rounds ? [STOCK] : [],
    ...(opts.withGate === false ? {} : { ratioGate: GATE(opts.rounds, opts.showRatios) }),
    meta: {
      computedAt: '2026-12-02T02:00:00Z',
      method: 'ledger',
      cashFlowPnl: 180,
      ledgerPnl: 180,
      ledgerComplete: true,
      diff: 0,
      reconciled: opts.reconciled === undefined ? true : opts.reconciled,
      tolerance: 0.01,
      definition: '一轮清仓 = 同一标的从 0 持仓建仓到再次全部卖出归零',
    },
  } as ClosedPositionsPayload;
}

const renderPage = () =>
  render(
    <AntApp>
      <MemoryRouter>
        <ClosedPositionAnalysis />
      </MemoryRouter>
    </AntApp>
  );

describe('ClosedPositionAnalysis 清仓分析（RQ-258 / RQ-257）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('P0 无清仓记录时显示空态说明，不伪造收益结论', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 0, showRatios: false })));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('closed-empty')).toBeInTheDocument());
    expect(screen.queryByTestId('closed-analysis')).toBeNull();
    expect(screen.getByText(/还没有清仓记录/)).toBeInTheDocument();
  });

  it('P0 正常流程展示可重算的成本事实：累计盈亏、买入总额与双边费用', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 2, showRatios: false })));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('closed-analysis')).toBeInTheDocument());
    expect(screen.getAllByText('累计已实现盈亏').length).toBeGreaterThan(0);
    expect(screen.getAllByText('累计费用').length).toBeGreaterThan(0);
    expect(screen.getByText('结算口径说明')).toBeInTheDocument();
  });

  it('P1 小样本护栏：胜率/盈亏因子整块不渲染，且给出「暂不给结论」', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 2, showRatios: false })));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('closed-ratio-guard')).toBeInTheDocument());
    expect(screen.getByText('样本不足，暂不给结论')).toBeInTheDocument();
    expect(screen.queryByText('清仓胜率')).toBeNull();
    expect(screen.queryByText('盈亏比（总盈利 ÷ 总亏损）')).toBeNull();
    expect(screen.queryByText('胜率')).toBeNull();
  });

  it('P1 达标（≥30 轮）后恢复比率类指标，护栏提示消失', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 30, showRatios: true })));
    renderPage();
    await waitFor(() => expect(screen.getByText('清仓胜率')).toBeInTheDocument());
    expect(screen.getByText('盈亏比（总盈利 ÷ 总亏损）')).toBeInTheDocument();
    expect(screen.queryByTestId('closed-ratio-guard')).toBeNull();
  });

  it('P3 对账超容差时显式告警，不静默掩盖口径差异', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 2, showRatios: false, reconciled: false })));
    renderPage();
    await waitFor(() => expect(screen.getByText(/超过容差/)).toBeInTheDocument());
  });

  it('P3 旧响应缺 ratioGate 时按同源阈值回退，仍拦住小样本比率', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 2, showRatios: false, withGate: false })));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('closed-ratio-guard')).toBeInTheDocument());
    expect(screen.queryByText('清仓胜率')).toBeNull();
  });

  it('P5 按轮次切换可看到单轮明细（成交价/费用/盈亏可逐项核对）', async () => {
    mockedGet.mockResolvedValueOnce(AX(payload({ rounds: 2, showRatios: true })));
    renderPage();
    await waitFor(() => expect(screen.getByTestId('closed-analysis')).toBeInTheDocument());
    fireEvent.click(screen.getByText('按轮次'));
    await waitFor(() => expect(screen.getByText('2026-11-01 → 2026-11-02')).toBeInTheDocument());
    expect(screen.getAllByText('买入均价').length).toBeGreaterThan(0);
    expect(screen.getAllByText('已实现盈亏').length).toBeGreaterThan(0);
  });

  it('P3 接口失败时展示错误态而非白屏', async () => {
    mockedGet.mockRejectedValueOnce(new Error('boom'));
    renderPage();
    await waitFor(() => expect(screen.getByText('清仓分析加载失败')).toBeInTheDocument());
  });
});
