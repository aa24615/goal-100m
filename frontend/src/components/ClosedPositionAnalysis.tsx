import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Alert, App, Card, Col, Progress, Row, Segmented, Spin, Statistic, Table, Tag } from 'antd';
import type { TableColumnsType } from 'antd';
import { getClosedPositions } from '../api';
import type { ClosedPositionsPayload, ClosedRound, ClosedStock } from '../types';
import { formatMoney, formatNum, formatPct, changeClass } from '../utils';
import { RATIO_GUARD_THRESHOLD } from '../constants';
import ClosedPositionBar from './ClosedPositionBar';

type View = 'stock' | 'round';

/** 交易后由父组件递增 refreshSignal 即可重新拉取（卖出清仓会立刻出现在这里） */
export default function ClosedPositionAnalysis({ refreshSignal = 0 }: { refreshSignal?: number }) {
  const navigate = useNavigate();
  const { message } = App.useApp();
  const [data, setData] = useState<ClosedPositionsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<View>('stock');

  const load = useCallback(async () => {
    try {
      const r = await getClosedPositions();
      setData(r.data);
    } catch (e: any) {
      message.error(e?.response?.data?.error || '清仓分析加载失败');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load, refreshSignal]);

  if (loading && !data) {
    return (
      <div style={{ textAlign: 'center', padding: '48px 0' }} data-testid="closed-loading">
        <Spin />
        <div style={{ color: '#8c8c8c', fontSize: 12, marginTop: 8 }}>正在汇总已清仓标的…</div>
      </div>
    );
  }
  if (!data) {
    return <Alert type="error" showIcon message="清仓分析加载失败" description="请稍后刷新重试" />;
  }

  const s = data.summary;
  // RQ-257 / RQ-95：以后端 ratioGate 为准；老响应缺字段时按同源阈值兜底。
  // 样本不足时胜率/盈亏因子是噪声，只给成本与行为事实。
  const showRatios = data.ratioGate ? data.ratioGate.showRatios : s.closedRounds >= RATIO_GUARD_THRESHOLD;
  if (s.closedRounds === 0) {
    return (
      <Alert
        type="info"
        showIcon
        data-testid="closed-empty"
        message="还没有清仓记录"
        description="当一只股票从建仓到全部卖出、持仓归零后，这里会自动汇总它的已实现盈亏、收益率、持有天数与胜率。仅部分卖出的持仓仍算「持仓中」，不计入清仓分析。"
      />
    );
  }

  const stockColumns: TableColumnsType<ClosedStock> = [
    {
      title: '代码',
      dataIndex: 'code',
      width: 100,
      render: (v: string) => <span className="money">{v}</span>,
    },
    {
      title: '名称',
      dataIndex: 'name',
      render: (v: string, r: ClosedStock) => <a onClick={() => navigate(`/stock/${r.code}`)}>{v}</a>,
    },
    { title: '清仓轮次', dataIndex: 'roundCount', align: 'right' as const, width: 90 },
    {
      title: '累计已实现盈亏',
      dataIndex: 'totalPnl',
      align: 'right' as const,
      render: (v: number, r: ClosedStock) => (
        <span className={`money ${changeClass(v)}`}>
          {formatMoney(v)} ({formatPct(r.returnPct)})
        </span>
      ),
    },
    {
      title: '胜率',
      dataIndex: 'winRate',
      align: 'right' as const,
      width: 90,
      render: (v: number, r: ClosedStock) => `${v}%（${r.winRounds}/${r.roundCount}）`,
    },
    {
      title: '累计费用',
      dataIndex: 'totalFees',
      align: 'right' as const,
      render: (v: number) => <span className="money">{formatMoney(v)}</span>,
    },
    {
      title: '平均持有',
      dataIndex: 'avgHoldDays',
      align: 'right' as const,
      width: 100,
      render: (v: number) => `${v} 天`,
    },
    { title: '最近清仓', dataIndex: 'lastCloseDate', align: 'right' as const, width: 115 },
  ];

  const roundColumns: TableColumnsType<ClosedRound> = [
    {
      title: '标的',
      render: (_: any, r: ClosedRound) => (
        <a onClick={() => navigate(`/stock/${r.code}`)}>
          {r.name} <span className="money" style={{ color: '#8c8c8c' }}>{r.code}</span>
        </a>
      ),
    },
    {
      title: '持有区间',
      align: 'right' as const,
      width: 200,
      render: (_: any, r: ClosedRound) => `${r.openDate} → ${r.closeDate}`,
    },
    { title: '持有', dataIndex: 'holdDays', align: 'right' as const, width: 80, render: (v: number) => `${v} 天` },
    {
      title: '买入均价',
      dataIndex: 'avgBuyPrice',
      align: 'right' as const,
      render: (v: number) => <span className="money">{formatNum(v, 3)}</span>,
    },
    {
      title: '卖出均价',
      dataIndex: 'avgSellPrice',
      align: 'right' as const,
      render: (v: number) => <span className="money">{formatNum(v, 3)}</span>,
    },
    { title: '数量', dataIndex: 'sellQty', align: 'right' as const, width: 90 },
    {
      title: '费用',
      dataIndex: 'fees',
      align: 'right' as const,
      render: (v: number) => <span className="money">{formatMoney(v)}</span>,
    },
    {
      title: '已实现盈亏',
      dataIndex: 'realizedPnl',
      align: 'right' as const,
      render: (v: number, r: ClosedRound) => (
        <span className={`money ${changeClass(v)}`}>
          {formatMoney(v)} ({formatPct(r.returnPct)})
        </span>
      ),
    },
    { title: '笔数', dataIndex: 'tradeCount', align: 'right' as const, width: 70 },
  ];

  const visibleStockColumns = showRatios
    ? stockColumns
    : stockColumns.filter((c) => (c as { dataIndex?: string }).dataIndex !== 'winRate');

  const brief = (label: string, b: ClosedPositionsPayload['summary']['best']) => (
    <div>
      <div style={{ color: '#8c8c8c', fontSize: 12, marginBottom: 4 }}>{label}</div>
      {b ? (
        <div>
          <a onClick={() => navigate(`/stock/${b.code}`)} style={{ fontWeight: 600 }}>
            {b.name}
          </a>
          <span className={`money ${changeClass(b.realizedPnl)}`} style={{ marginLeft: 8 }}>
            {formatMoney(b.realizedPnl)} ({formatPct(b.returnPct)})
          </span>
          <div style={{ color: '#8c8c8c', fontSize: 12, marginTop: 2 }}>{b.closeDate} 清仓</div>
        </div>
      ) : (
        <span style={{ color: '#bfbfbf' }}>—</span>
      )}
    </div>
  );

  const meta = data.meta;
  const reconcile =
    meta.reconciled === null
      ? { type: 'info' as const, text: '历史交易缺少逐笔盈亏字段，已按现金流法（卖出净收入 − 买入总成本）计算。' }
      : meta.reconciled
        ? {
            type: 'success' as const,
            text: `口径已核对：与交易记录的已实现盈亏一致（差异 ${formatMoney(meta.diff ?? 0)}，来自成本价两位小数的分级舍入，容差 ${formatMoney(meta.tolerance)} 内）。`,
          }
        : {
            type: 'warning' as const,
            text: `口径差异 ${formatMoney(meta.diff ?? 0)} 超过容差 ${formatMoney(meta.tolerance)}，建议核对交易记录。`,
          };

  return (
    <div data-testid="closed-analysis">
      {!showRatios && (
        <Alert
          type="info"
          showIcon
          data-testid="closed-ratio-guard"
          style={{ marginBottom: 16 }}
          message="样本不足，暂不给结论"
          description={
            data.ratioGate?.reason ||
            `样本仅 ${s.closedRounds} 轮，未达 ${RATIO_GUARD_THRESHOLD} 轮护栏：胜率与盈亏因子在统计上是噪声，暂不展示。`
          }
        />
      )}
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic
              title="累计已实现盈亏"
              value={s.totalRealizedPnl}
              precision={2}
              prefix="¥"
              valueStyle={{ color: s.pnlClass === 'up' ? '#e0584f' : s.pnlClass === 'down' ? '#2fa06a' : '#8c8c8c', fontWeight: 700 }}
            />
            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
              建仓总额 {formatMoney(s.totalBuyAmount)}
              {showRatios && ` · 加权收益率 ${formatPct(s.weightedReturnPct)}`}
            </div>
          </Card>
        </Col>
        {showRatios && (
          <Col xs={24} sm={12} lg={6}>
            <Card size="small">
              <Statistic title="清仓胜率" value={s.winRate} precision={2} suffix="%" valueStyle={{ fontWeight: 700 }} />
              <Progress
                percent={s.winRate}
                showInfo={false}
                size="small"
                strokeColor="#0d9488"
                trailColor="#f0f0f0"
              />
              <div style={{ fontSize: 12, color: '#8c8c8c' }}>
                盈 {s.winRounds} / 亏 {s.lossRounds} / 平 {s.flatRounds}
              </div>
            </Card>
          </Col>
        )}
        {showRatios && (
          <Col xs={24} sm={12} lg={6}>
            <Card size="small">
              <Statistic
                title="盈亏比（总盈利 ÷ 总亏损）"
                value={s.profitFactor === null ? '—' : s.profitFactor}
                precision={s.profitFactor === null ? undefined : 2}
                valueStyle={{ fontWeight: 700 }}
              />
              <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
                总盈利 <span className="up">{formatMoney(s.grossProfit)}</span> · 总亏损{' '}
                <span className="down">{formatMoney(s.grossLoss)}</span>
              </div>
            </Card>
          </Col>
        )}
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic title="平均持有天数" value={s.avgHoldDays} suffix="天" valueStyle={{ fontWeight: 700 }} />
            <div style={{ marginTop: 4, fontSize: 12, color: '#8c8c8c' }}>
              共 {s.closedRounds} 轮 · 累计费用 {formatMoney(s.totalFees)}
              {showRatios && ` · 平均单轮收益率 ${formatPct(s.avgReturnPct)}`}
            </div>
          </Card>
        </Col>
      </Row>

      <Card size="small" style={{ marginTop: 16, background: '#fafafa' }}>
        <Row gutter={16}>
          <Col xs={24} sm={8}>
            <div style={{ color: '#8c8c8c', fontSize: 12, marginBottom: 4 }}>清仓规模</div>
            <div>
              <span style={{ fontSize: 18, fontWeight: 700 }}>{s.closedRounds}</span> 轮 ·{' '}
              <span style={{ fontSize: 18, fontWeight: 700 }}>{s.closedStocks}</span> 只标的 ·{' '}
              {s.totalTradeCount} 笔成交
            </div>
          </Col>
          <Col xs={24} sm={8}>
            {brief('最赚的一次清仓', s.best)}
          </Col>
          <Col xs={24} sm={8}>
            {brief('最亏的一次清仓', s.worst)}
          </Col>
        </Row>
      </Card>

      <Card
        size="small"
        title="各标的已实现盈亏"
        style={{ marginTop: 16 }}
        extra={
          <Tag color={s.pnlClass === 'up' ? 'red' : s.pnlClass === 'down' ? 'green' : 'default'}>
            盈红亏绿
          </Tag>
        }
      >
        <ClosedPositionBar stocks={data.byStock} showRatios={showRatios} />
        <div style={{ fontSize: 12, color: '#8c8c8c' }}>
          仅展示已清仓标的；标的超过 12 只时显示最赚的 6 只与最亏的 6 只。
        </div>
      </Card>

      <Card
        size="small"
        title="清仓明细"
        style={{ marginTop: 16 }}
        extra={
          <Segmented
            value={view}
            onChange={(v) => setView(v as View)}
            options={[
              { label: '按股票', value: 'stock' },
              { label: '按轮次', value: 'round' },
            ]}
          />
        }
      >
        {view === 'stock' ? (
          <Table
            rowKey="code"
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
            columns={visibleStockColumns}
            dataSource={data.byStock}
            locale={{ emptyText: '暂无清仓记录' }}
          />
        ) : (
          <Table
            rowKey="closeId"
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (t) => `共 ${t} 条` }}
            columns={roundColumns}
            dataSource={data.rounds}
            locale={{ emptyText: '暂无清仓记录' }}
          />
        )}
      </Card>

      <Alert
        style={{ marginTop: 16 }}
        type={reconcile.type}
        showIcon
        message="结算口径说明"
        description={
          <div style={{ fontSize: 12 }}>
            <div>{meta.definition}</div>
            <div style={{ marginTop: 4 }}>
              费用含买入与卖出双边；已实现盈亏取逐笔 <code>realized_pnl</code> 之和，与「交易记录」页一致。
            </div>
            <div style={{ marginTop: 4 }}>{reconcile.text}</div>
          </div>
        }
      />
    </div>
  );
}
