/**
 * RQ-253 首局正向反馈「第一米」—— 游客入口必须带 first=1（v44 · 2026-12-04）
 *
 * 缺陷背景：v43 补齐了服务→路由→成绩卡→类型→组件→请求的五层链路，但首局反馈
 * 只认 Blind.tsx 的 params.get('first')==='1'。游客主入口 Login.tsx 的 onGuestTrain
 * 跳 /blind 时不带该参数——而游客正是 RQ-253「免登录练一次 + 第一局正向反馈」的
 * 主要受众。结果：登录用户从训练中心进去能看到「第一局怎么赢」，游客永远看不到。
 *
 * 本测试直接渲染真实 Login 组件，点击「先练一局」按钮，断言 navigate 收到 /blind?first=1，
 * 与后端 verifyRelease.checkGuestFirstEntryWiring 的静态固化形成「行为 + 源码」双保险。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ConfigProvider, App as AntApp } from 'antd';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createGuestSession: vi.fn(),
  getRetentionNotice: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
}));

// react-router-dom：只替换 useNavigate，其余原样透出（Login 内部只用 useNavigate）
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mocks.navigate };
});
// api：游客建会话 + 保留期提示（partial mock：LandingHero 还要用 getLandingCopy 等）
vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createGuestSession: (...args: unknown[]) => mocks.createGuestSession(...args),
    getRetentionNotice: (...args: unknown[]) => mocks.getRetentionNotice(...args),
    getLandingCopy: vi.fn(() => Promise.resolve({ data: null })),
    default: { get: vi.fn(() => Promise.resolve({ data: {} })) },
  };
});
// useAuth：登录/注册桩
vi.mock('../auth', () => ({
  useAuth: () => ({ login: mocks.login, register: mocks.register }),
}));

import Login from './Login';

function renderLogin() {
  return render(
    <ConfigProvider>
      <AntApp>
        <Login />
      </AntApp>
    </ConfigProvider>
  );
}

describe('RQ-253 游客入口首局标记（产品 P0 · v44 补齐第一米）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createGuestSession.mockResolvedValue({ data: { guestToken: 'abcdefghij1234567890' } });
    mocks.getRetentionNotice.mockResolvedValue({ data: null });
  });

  it('RQ-253 · P0 · 正常流程 · 游客点击「先练一局」跳转带 first=1', async () => {
    renderLogin();
    fireEvent.click(screen.getByTestId('landing-guest-train'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/blind?first=1'));
  });

  it('RQ-253 · P3 · 边界异常 · 游客令牌写入失败仍跳转带 first=1（隐私模式）', async () => {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('private mode');
    });
    try {
      renderLogin();
      fireEvent.click(screen.getByTestId('landing-guest-train'));
      await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/blind?first=1'));
    } finally {
      Storage.prototype.setItem = original;
    }
  });

  it('RQ-253 · P3 · 边界异常 · 建会话失败不跳转、不误报首局', async () => {
    mocks.createGuestSession.mockRejectedValueOnce(new Error('network'));
    renderLogin();
    fireEvent.click(screen.getByTestId('landing-guest-train'));
    await waitFor(() => expect(mocks.createGuestSession).toHaveBeenCalled());
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('RQ-253 · P5 · 兼容回归 · 跳转路径不含额外参数（既有路由形状不变）', async () => {
    renderLogin();
    fireEvent.click(screen.getByTestId('landing-guest-train'));
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
    const path = mocks.navigate.mock.calls[0][0] as string;
    expect(path.startsWith('/blind?')).toBe(true);
    expect(path.split('?')[1].split('&').length).toBe(1); // 只有 first=1 一个参数
  });
});
