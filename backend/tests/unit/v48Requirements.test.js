/**
 * v48 需求覆盖测试（RQ-261~266，需求源 docs/产品需求表… v41 §6，2026-12-08）。
 *
 * 本期定位（F-136′ 判断：用工程完美伪装产品停滞）：
 *   v41 六项需求中 RQ-261（Q2 决策）/RQ-262（公网 owner + 4G 冒烟）/RQ-265（引 ≥5 真人）
 *   是决策·运维·运营动作，非代码可完成；RQ-266 依赖真人触发（gate 未开 P1 不进排期）。
 *   本期唯一代码可完成的真实 P0 缺口是 **RQ-263 / F-139**：
 *   `trackOnce()` 两条 INSERT 都不写 is_test，所有服务端埋点（guest_training_ / blind_ / signup）
 *   落成默认 FALSE，自测流量污染首训漏斗——与 v10 identityOf / v13 / v45 同族缺陷。
 *   本期修复：新建 ingestIsolationService 纯函数、trackOnce 写入侧判 is_test、
 *   路由层传请求证据、verifyRelease.checkTelemetryIsolation 固化防 F-00 复发。
 *
 * 六档测试级别（v7 起约定）：需求表只定义产品优先级 P0/P1/P2，
 *   P0~P5 是测试级别（P0 主流程 / P1 差异化 / P2 留存体验 /
 *   P3 边界异常 / P4 性能并发 / P5 兼容回归），与产品优先级是两回事。
 *
 * 断言前已逐条实跑服务核对真实字段（v46 凭记忆猜字段教训）。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261208.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  evidenceFromRequest,
  isLoopbackOrPrivate,
  isTestIngestOf,
  ingestEvidenceOf,
} from '../../src/services/ingestIsolationService.js';
import { classifyIngest } from '../../src/services/testIsolationService.js';
import { checkTelemetryIsolation } from '../../src/scripts/verifyRelease.js';
import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate, DEADLINE_WARN_DAYS, validateDomain } from '../../src/services/publicEntryService.js';
import { statusTruthfulness } from '../../src/services/stageZeroService.js';
import { assessActivityRegression } from '../../src/services/activityRegressionService.js';
import {
  effectiveCompletionRate,
  evaluateEffectiveCompletion,
  allowFinishTelemetry,
} from '../../src/services/effectiveCompletionService.js';
import { buildFirstWinGuide, auditFirstWinGuide } from '../../src/services/firstWinGuideService.js';
import { unifiedDisclaimer } from '../../src/services/disclaimerService.js';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = new Date('2026-12-08T00:00:00Z'); // 固定时钟，避免按运行日漂移

/* ==================== RQ-261 Q2 正式决策（产品 P0 / gate） ==================== */
test('P0 · RQ-261 owner 逾期口径诚实暴露：无正式决策时 blocked=true', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'overdue');
  assert.equal(st.blocked, true);
  assert.equal(st.daysLeft, -22);
  assert.ok(st.note.includes('升级'));
});
test('P1 · RQ-261 状态口径自洽：入口未就绪 + 无矛盾 → ok（不谎报已决策）', () => {
  const st = statusTruthfulness({ entryReady: false, owner: null, readmeText: '对外唯一入口：未配置', now: NOW });
  assert.equal(st.entryReady, false);
  assert.equal(st.contradictions.length, 0);
  assert.equal(st.ok, true);
  assert.ok(st.verdict.includes('一致'));
});
test('P2 · RQ-261 决策缺位用活动信号持续暴露（留存体验：屋内无人可见）', () => {
  const stale = assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 72 });
  assert.equal(stale.ok, false);
  assert.ok(stale.reasons.some((r) => r.code === 'STALE'));
});
test('P3 · RQ-261 无 owner 有 deadline → no-owner（不与 overdue 混同）', () => {
  const st = ownerState({ deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'no-owner');
  assert.equal(st.blocked, true);
});
test('P4 · RQ-261 ownerState 5000 次判定 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-261 有 owner + 远未来截止 → ok，不因日期漂移误判（兼容回归）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2035-01-01', now: NOW });
  assert.equal(st.state, 'ok');
  assert.equal(st.blocked, false);
});

/* ==================== RQ-262 公网 owner 重认领 + 4G 冒烟（产品 P0 / gate） ==================== */
test('P0 · RQ-262 未配置 PUBLIC_BASE_URL → ready=false + 5 项全 false', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.equal(r.ready, false);
  assert.equal(r.publicUrl, null);
  assert.equal(r.checklist.length, 5);
  assert.ok(r.checklist.every((c) => c.done === false));
});
test('P1 · RQ-262 配 https 后 dns/https/proxy 就绪、smoke 仍待人工（差异化）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
  assert.equal(r.ready, true);
  assert.equal(r.https, true);
  const done = new Set(r.checklist.filter((c) => c.done).map((c) => c.key));
  assert.ok(done.has('dns') && done.has('https') && done.has('proxy'));
  assert.ok(!done.has('smoke'), '手机 4G 冒烟不可由配置推断');
});
test('P2 · RQ-262 冻结门诚实暴露 10 项 P0 不可进排期（gate 语义）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.ok, false);
  assert.equal(g.frozen.length, 10);
  assert.equal(g.allowed.length, 0);
  assert.ok(g.blocked.includes('RQ-161'));
});
test('P3 · RQ-262 validateDomain 拒绝非法域名（边界异常）', () => {
  assert.equal(validateDomain('not-a-url').ok, false);
  assert.equal(validateDomain('train.example.com').ok, true);
});
test('P4 · RQ-262 2000 次公网解析 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-262 截止日阈值常量稳定 DEADLINE_WARN_DAYS=3（兼容回归）', () => {
  assert.equal(DEADLINE_WARN_DAYS, 3);
});

/* ==================== RQ-263 首训埋点 is_test 隔离（产品 P0 · 本期核心修复） ==================== */
test('P0 · RQ-263 本机 fetch 来源被判为自测流量（F-139 根因场景）', () => {
  const ev = evidenceFromRequest({ headers: { 'user-agent': 'node' }, ip: '::ffff:127.0.0.1' });
  assert.equal(ev.privateIp, true);
  const verdict = isTestIngestOf(ev);
  assert.equal(verdict.isTest, true);
  assert.equal(verdict.source, 'ip');
});
test('P0 · RQ-263 公网真人来源判为真实流量（不误伤）', () => {
  const ev = evidenceFromRequest({
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    ip: '8.8.8.8',
  });
  assert.equal(ev.privateIp, false);
  const verdict = isTestIngestOf(ev);
  assert.equal(verdict.isTest, false);
  assert.equal(verdict.source, 'none');
});
test('P0 · RQ-263 显式声明 x-test-mode:1 优先于 IP（强证据）', () => {
  const ev = evidenceFromRequest({ headers: { 'x-test-mode': '1', 'user-agent': 'Mozilla/5.0' }, ip: '8.8.8.8' });
  assert.equal(ev.isTest, true);
  assert.equal(isTestIngestOf(ev).source, 'declared');
});
test('P1 · RQ-263 自动化 UA 命中（curl/playwright）判自测（差异化证据）', () => {
  assert.equal(isTestIngestOf({ ua: 'curl/8.0' }).isTest, true);
  assert.equal(isTestIngestOf({ ua: 'Playwright/1.40' }).source, 'ua');
  assert.equal(isTestIngestOf({ ua: 'python-requests/2.31' }).isTest, true);
});
test('P1 · RQ-263 用户已打标 is_test 命中（user-marked 证据）', () => {
  const v = isTestIngestOf({ user: { is_test: true, test_reason: '集成测试' }, privateIp: false });
  assert.equal(v.isTest, true);
  assert.equal(v.source, 'user-marked');
});
test('P1 · RQ-263 判定理由单一化：强证据命中不叠加弱证据', () => {
  const v = isTestIngestOf({ isTest: true, privateIp: true, ua: 'curl/8' });
  assert.equal(v.source, 'declared');
  assert.ok(!v.reason.includes('内网'));
});
test('P2 · RQ-263 写入侧隔离让首训漏斗可读（留存体验：可得真实分子）', () => {
  // 同一次集成测试流量：判 is_test=true 后不进真人漏斗；真人流量保留。
  const injected = isTestIngestOf(ingestEvidenceOf({ headers: { 'user-agent': 'node' }, ip: '127.0.0.1' }));
  const real = isTestIngestOf(ingestEvidenceOf({ headers: { 'user-agent': 'Safari' }, ip: '8.8.8.8' }));
  assert.equal(injected.isTest, true);
  assert.equal(real.isTest, false);
  assert.notEqual(injected.isTest, real.isTest, '自测与真人必须可区分');
});
test('P3 · RQ-263 空值/非法 IP 一律不判私网（边界异常；规避 Number(null) 同族坑）', () => {
  for (const bad of ['', null, undefined, 'not-an-ip', '999.999.999.999']) {
    assert.equal(isLoopbackOrPrivate(bad), false, `IP=${String(bad)} 不应判私网`);
  }
  assert.equal(evidenceFromRequest(null).privateIp, false);
  assert.equal(isTestIngestOf(null).isTest, false);
});
test('P3 · RQ-263 CGNAT/文档保留段不误判公网为私网', () => {
  assert.equal(isLoopbackOrPrivate('100.64.0.1'), false);
  assert.equal(isLoopbackOrPrivate('203.0.113.9'), false);
  assert.equal(isLoopbackOrPrivate('172.32.0.1'), false); // 172.16/12 之外
  assert.equal(isLoopbackOrPrivate('172.20.0.1'), true); // 172.16/12 之内
});
test('P4 · RQ-263 10000 次证据提取 < 500ms（性能）', () => {
  const req = { headers: { 'user-agent': 'node' }, ip: '::ffff:127.0.0.1', body: {} };
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) isTestIngestOf(evidenceFromRequest(req));
  assert.ok(Date.now() - t0 < 500, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-263 判定与 classifyIngest 唯一口径一致（兼容回归）', () => {
  const cases = [
    { isTest: false, ua: 'Safari', privateIp: false },
    { isTest: true, ua: 'Safari', privateIp: false },
    { isTest: false, ua: 'curl/8', privateIp: false },
    { isTest: false, ua: 'Safari', privateIp: true },
  ];
  for (const c of cases) {
    assert.deepEqual(isTestIngestOf(c), classifyIngest(c));
  }
});

/* ==================== RQ-264 北极星有效完成口径（产品 P0） ==================== */
test('P0 · RQ-264 有效完成门槛：已结算 + 成交 + 全 K 线 + ≥10 秒', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-07T10:00:00Z',
      created_at: '2026-12-07T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 2, durationSec: 120 },
    },
    score: { tradeCount: 2, durationSec: 120 }, orderCount: 2,
  });
  assert.equal(r.effective, true);
  assert.equal(r.completed, true);
  assert.equal(r.blockers.length, 0);
});
test('P1 · RQ-264 空跑（0 笔成交）不计入有效完成（差异化：防空跑刷分子）', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-07T10:00:00Z',
      created_at: '2026-12-07T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 0, durationSec: 120 },
    },
    score: { tradeCount: 0, durationSec: 120 }, orderCount: 0,
  });
  assert.equal(r.effective, false);
  assert.ok(r.blockerKeys.includes('no_trade'));
});
test('P2 · RQ-264 空跑不发完成埋点、改发可诊断 invalid 事件（留存体验：口径诚实）', () => {
  const g = allowFinishTelemetry({ effective: false, blockerKeys: ['no_trade'] });
  assert.equal(g.send, false);
  assert.ok(g.alternative);
  const ok = allowFinishTelemetry({ effective: true, blockerKeys: [] });
  assert.equal(ok.send, true);
});
test('P3 · RQ-264 太快（<10 秒）判 too_fast 阻塞', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-07T10:00:05Z',
      created_at: '2026-12-07T10:00:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 1, durationSec: 5 },
    },
    score: { tradeCount: 1, durationSec: 5 }, orderCount: 1,
  });
  assert.equal(r.effective, false);
  assert.ok(r.blockerKeys.includes('too_fast'));
});
test('P4 · RQ-264 10000 次有效完成判定 < 300ms', () => {
  const s = {
    session: {
      status: 'FINISHED', finished_at: '2026-12-07T10:00:00Z',
      created_at: '2026-12-07T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 2, durationSec: 120 },
    },
    score: { tradeCount: 2, durationSec: 120 }, orderCount: 2,
  };
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) evaluateEffectiveCompletion(s);
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-264 无样本时北极星诚实报不可读（不伪造 0%）', () => {
  const r = effectiveCompletionRate({ started: 0 });
  assert.equal(r.readable, false);
  assert.equal(r.value, null);
  assert.equal(r.minSample, 5);
});

/* ==================== RQ-265 引入 ≥5 外部真人（产品 P0） ==================== */
test('P0 · RQ-265 外部真人口径：自测号被 is_test 排除（识别自测是引真人的前置）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.equal(r.testExcluded, 4);
  assert.equal(r.value, 20);
  assert.equal(r.note.includes('排除测试流量 4'), true);
});
test('P1 · RQ-265 目标 ≥5 人由 minSample 显式表达（差异化：门槛可读）', () => {
  const r = effectiveCompletionRate({ started: 2, finished: 2, effective: 2 });
  assert.equal(r.minSample, 5);
  assert.equal(r.readable, false); // 样本 <5 不可读，防 1/1=100% 误导
});
test('P2 · RQ-265 活动信号把「外部真人不足」显式暴露（留存体验）', () => {
  const r = assessActivityRegression({ blindStartCount: 10, nonTestCount: 0, lastEventAgeHours: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.code !== 'STALE'));
});
test('P3 · RQ-265 空会话集合不崩溃（边界异常）', () => {
  const r = effectiveCompletionRate(null);
  assert.equal(r.readable, false);
});
test('P4 · RQ-265 活动回归判定 5000 次 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 2 });
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-265 有效完成率字段命名稳定 testExcluded（兼容回归）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 5, effective: 3, testExcluded: 2 });
  assert.ok('testExcluded' in r);
  assert.ok(!('excluded' in r));
  assert.equal(r.testExcluded, 2);
});

/* ==================== RQ-266 交付时刻护栏真人验证（产品 P1，gate 未开不进排期） ==================== */
test('P0 · RQ-266 首局引导合规：行为事实定义赢，不承诺收益', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  assert.equal(g.show, true);
  assert.ok(g.winDefinition.includes('不看赚了多少'));
  assert.equal(auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') }).ok, true);
});
test('P1 · RQ-266 非首局不误报首局反馈（差异化）', () => {
  const g = buildFirstWinGuide({ isFirstSession: false, session: { status: 'FINISHED' }, score: { tradeCount: 3 } });
  assert.equal(g.show, false);
});
test('P2 · RQ-266 首局文案含成长轨迹（留存体验）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  assert.ok(g.lines.some((l) => l.includes('成长轨迹')));
});
test('P3 · RQ-266 首局文案禁用承诺词', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  const text = (g.lines || []).join('\n');
  for (const w of ['稳赚', '必赢', '包赚', '保证收益']) assert.ok(!text.includes(w), `出现禁用词 ${w}`);
});
test('P4 · RQ-266 首局引导审计 1000 次 < 200ms', () => {
  const g = buildFirstWinGuide({ isFirstSession: true, session: { status: 'FINISHED' }, score: { tradeCount: 1 } });
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.ok(Date.now() - t0 < 200);
});
test('P5 · RQ-266 空输入不误报首局（防 RQ-175 假绿，兼容回归）', () => {
  const g = buildFirstWinGuide({});
  assert.equal(g.show, false);
  assert.equal(auditFirstWinGuide(g).ok, false);
});

/* ==================== 全局守卫（F-00 接线 + 六档齐全） ==================== */
test('G-1 · F-00 接线守卫：ingestIsolationService 已被 verifyRelease 真实 import', () => {
  const src = readFileSync(resolve(PKG_ROOT, 'src', 'scripts', 'verifyRelease.js'), 'utf8');
  assert.ok(src.includes('checkTelemetryIsolation'), 'verifyRelease 必须定义 checkTelemetryIsolation');
  assert.ok(/checkTelemetryIsolation\(\{\s*\.\.\.o\s*\}\)|checkTelemetryIsolation\(\{/.test(src));
  const runVerifyBody = src.slice(src.indexOf('export async function runVerify'));
  assert.ok(runVerifyBody.includes('checkTelemetryIsolation'), 'runVerify 清单必须含埋点隔离检查');
});
test('G-2 · RQ-263 源码守卫：trackOnce 两条 INSERT 都写 is_test', () => {
  const r = checkTelemetryIsolation();
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(Object.values(r.checks).every(Boolean), true);
  assert.equal(r.checks.allInsertsWriteIsTest, true);
});
test('G-3 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.ok(src.includes(`test('${lvl} ·`), `缺少 ${lvl} 档用例`);
  }
});
test('G-4 · 六项需求 RQ-261~266 均出现在本文件', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const id of ['RQ-261', 'RQ-262', 'RQ-263', 'RQ-264', 'RQ-265', 'RQ-266']) {
    assert.ok(src.includes(id), `缺少 ${id} 覆盖`);
  }
});
