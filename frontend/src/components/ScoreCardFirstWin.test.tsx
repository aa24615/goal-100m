/**
 * RQ-253 首局正向反馈区块 —— 前端测试（v43 · 接线补齐）
 *
 * v41/v42 只交付了后端服务，前端 ScoreCardPayload 无 firstWin 字段、组件无引导区块，
 * 线上 firstWin.show 恒 false。本文件锁定「后端下发 firstWin 时前端首屏正确渲染」，
 * 并守住合规底线：前端只渲染后端已审计的文案，不自行生成收益承诺/比率结论。
 *
 * 测试级别沿用六档约定：P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 /
 * P4 性能并发 / P5 兼容回归。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConfigProvider, App as AntApp } from 'antd';
import ScoreCard from './ScoreCard';
import type { ScoreCardPayload, ScoreCardFirstWin } from '../types';

const BASE: ScoreCardPayload = {
  title: '训练成绩卡',
  subtitle: '已揭示标的身份',
  lines: ['标的：贵州茅台（600519）', '累计样本：3 笔'],
  text: '【训练成绩卡 · 赚一个小目标】',
  copyable: true,
  disclaimer: '模拟撮合，基于真实 A 股行情，不构成投资建议，不承诺任何收益或奖励。',
  tier: { key: 'initial', label: '入门级', remaining: 7, nextLabel: '行为级' },
};

const FIRST_WIN_DONE: ScoreCardFirstWin = {
  show: true,
  done: true,
  title: '第一局，你已经赢了',
  winDefinition: '走完整段训练、提交决策、拿到成绩卡，这一局就算赢——不看赚了多少。',
  lines: [
    '第一局，你已经赢了',
    '走完整段训练、提交决策、拿到成绩卡，这一局就算赢——不看赚了多少。',
    '第一局已完成：你走完了这一局、提交了 4 个决策、拿到了成绩卡。',
    '成长轨迹：当前 3 笔（入门级档），距下一档「行为级」还差 7 笔。',
  ],
  growth: {
    sampleSize: 3,
    tier: '入门级',
    next: '行为级',
    remaining: 7,
    reachedTop: false,
    message: '距下一档「行为级」还差 7 笔。',
  },
};

const renderCard = (data: ScoreCardPayload) =>
  render(
    <ConfigProvider>
      <AntApp>
        <ScoreCard data={data} />
      </AntApp>
    </ConfigProvider>
  );

describe('RQ-253 首局正向反馈区块（P0 主流程）', () => {
  it('P0 · 后端下发 firstWin.show=true 时首屏渲染引导区块', () => {
    renderCard({ ...BASE, firstWin: FIRST_WIN_DONE });
    const block = screen.getByTestId('score-card-first-win');
    expect(block).toBeInTheDocument();
    expect(block.textContent).toContain('第一局，你已经赢了');
    expect(block.textContent).toContain('提交了 4 个决策');
  });

  it('P0 · 「赢的定义」用行为事实表述，不含收益承诺或比率结论', () => {
    renderCard({ ...BASE, firstWin: FIRST_WIN_DONE });
    const text = screen.getByTestId('score-card-first-win').textContent || '';
    expect(text).toContain('走完整段训练、提交决策、拿到成绩卡');
    expect(text).not.toMatch(/胜率\s*(高达|为|达到|\d)/);
    expect(text).not.toMatch(/期望值\s*(为|达到|\d)/);
    expect(text).not.toContain('稳赚');
    expect(text).not.toContain('必赢');
  });
});

describe('RQ-253 差异化与留存（P1 / P2）', () => {
  it('P1 · 成长轨迹单独渲染为牵引文案', () => {
    renderCard({ ...BASE, firstWin: FIRST_WIN_DONE });
    expect(screen.getByTestId('score-card-first-win-growth').textContent).toContain('还差 7 笔');
  });

  it('P2 · 首局反馈与普通成绩行同时可见（不互相覆盖）', () => {
    renderCard({ ...BASE, firstWin: FIRST_WIN_DONE });
    const card = screen.getByTestId('score-card').textContent || '';
    expect(card).toContain('第一局，你已经赢了');
    expect(card).toContain('贵州茅台');
  });
});

describe('RQ-253 边界与异常（P3）', () => {
  it('P3 · 无 firstWin 字段时不渲染区块（兼容旧成绩卡）', () => {
    renderCard(BASE);
    expect(screen.queryByTestId('score-card-first-win')).not.toBeInTheDocument();
  });

  it('P3 · firstWin.show=false 时不渲染区块', () => {
    renderCard({ ...BASE, firstWin: { ...FIRST_WIN_DONE, show: false } });
    expect(screen.queryByTestId('score-card-first-win')).not.toBeInTheDocument();
  });

  it('P3 · growth 为 null 时不渲染成长牵引且不崩溃', () => {
    renderCard({ ...BASE, firstWin: { ...FIRST_WIN_DONE, growth: null } });
    const block = screen.getByTestId('score-card-first-win');
    expect(block).toBeInTheDocument();
    expect(screen.queryByTestId('score-card-first-win-growth')).not.toBeInTheDocument();
  });
});

describe('RQ-253 性能与兼容回归（P4 / P5）', () => {
  it('P4 · 连续渲染 50 张首局反馈卡均正确渲染', () => {
    for (let i = 0; i < 50; i += 1) {
      const { unmount } = renderCard({ ...BASE, firstWin: FIRST_WIN_DONE });
      expect(screen.getByTestId('score-card-first-win')).toBeInTheDocument();
      unmount();
    }
  });

  it('P5 · 旧版成绩卡（无 firstWin / 无 tier 变化）行为不变', () => {
    renderCard(BASE);
    expect(screen.getByTestId('score-card-tier').textContent).toContain('入门级');
    expect(screen.getByTestId('score-card')).toBeInTheDocument();
  });
});
