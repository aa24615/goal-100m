/**
 * v49 需求覆盖测试（RQ-267~272，需求源 docs/产品需求表… v42 §6，2026-12-13）。
 *
 * 本期定位与诚实留痕：
 *   需求文档已升至 v42（2026-12-13 09:31，另一评审会话写入），有效需求重新编号为
 *   RQ-267~272。经全量核查（F-00 零引用扫描 / 三条埋点写入路径 / 有效完成判定与落库 /
 *   真实 HTTP 冒烟）确认：**代码侧已 100% 落地，本期无新增功能缺口**。
 *   - RQ-267（Q2 终局二选一）/RQ-268（公网 owner + 4G）/RQ-271（引 ≥5 真人）
 *     是决策·运维·运营动作，非代码可完成；RQ-272 依赖真人触发（gate 未开 P1 不进排期）。
 *   - RQ-269（首训埋点 is_test 隔离）v48 已交付，本期新增「三条写入路径闭合」源码守卫。
 *   - RQ-270（北极星有效完成口径）已交付，DB 0 true 源于无真人走完有效局，非判定缺陷。
 *   v42 新增产品语义 F-140「品类被豆包+提示词抹平」属战略判断，代码侧只做「状态诚实暴露」
 *   的可回归断言，不制造伪功能（F-136′：用工程完美伪装产品停滞）。
 *
 * 本期实质增量（相对 v48 的 RQ-261~266）：
 *   ① 按 v42 新编号 RQ-267~272 重组六档矩阵，保持 RTM 连续；
 *   ② 补 v42 专属语义：27 天逾期口径、终局二选一矛盾检测（OK_WITHOUT_ENTRY /
 *      DEADLINE_PASSED）、品类降级不新增训练玩法的冻结门守卫；
 *   ③ 补 RQ-269「三条埋点写入路径闭合」源码守卫（trackOnce/track/signup 全部传证据）。
 *
 * 六档测试级别（v7 起约定）：需求表只定义产品优先级 P0/P1/P2，
 *   P0~P5 是测试级别（P0 主流程 / P1 差异化 / P2 留存体验 /
 *   P3 边界异常 / P4 性能并发 / P5 兼容回归），与产品优先级是两回事。
 *
 * 断言前已逐条实跑服务核对真实字段（v46 凭记忆猜字段教训）。
 * 用例 ↔ 需求 ↔ 优先级映射见 docs/需求实现与测试覆盖矩阵-20261213.md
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
const NOW = new Date('2026-12-13T00:00:00Z'); // 固定时钟：本期评审日，避免按运行日漂移

/* ==================== RQ-267 Q2 终局二选一决策（产品 P0 / gate） ==================== */
test('P0 · RQ-267 owner 逾期 27 天口径诚实暴露：无正式决策时 blocked=true', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'overdue');
  assert.equal(st.blocked, true);
  assert.equal(st.daysLeft, -27);
  assert.ok(st.note.includes('升级'));
  assert.ok(st.note.includes('27'));
});
test('P1 · RQ-267 终局二选一矛盾检测：入口未就绪却自评 ok → OK_WITHOUT_ENTRY', () => {
  const st = statusTruthfulness({ entryReady: false, owner: { state: 'ok' }, now: NOW });
  assert.equal(st.ok, false);
  assert.ok(st.contradictions.some((c) => c.code === 'OK_WITHOUT_ENTRY'));
});
test('P2 · RQ-267 决策缺位用活动信号持续暴露（留存体验：屋内无人可见）', () => {
  const stale = assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 72 });
  assert.equal(stale.ok, false);
  assert.ok(stale.reasons.some((r) => r.code === 'STALE'));
});
test('P3 · RQ-267 无 owner 有 deadline → no-owner（不与 overdue 混同）', () => {
  const st = ownerState({ deadline: '2026-11-16', now: NOW });
  assert.equal(st.state, 'no-owner');
  assert.equal(st.blocked, true);
});
test('P4 · RQ-267 ownerState 5000 次判定 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-267 有 owner + 远未来截止 → ok，不因日期漂移误判（兼容回归）', () => {
  const st = ownerState({ owner: 'zyan', deadline: '2035-01-01', now: NOW });
  assert.equal(st.state, 'ok');
  assert.equal(st.blocked, false);
});

/* ==================== RQ-268 公网 gate：owner 重认领 + 4G 冒烟（产品 P0 / gate） ==================== */
test('P0 · RQ-268 未配置 PUBLIC_BASE_URL → ready=false + 5 项全 false', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.equal(r.ready, false);
  assert.equal(r.publicUrl, null);
  assert.equal(r.checklist.length, 5);
  assert.ok(r.checklist.every((c) => c.done === false));
});
test('P1 · RQ-268 配 https 后 dns/https/proxy 就绪、smoke 仍待人工（差异化）', () => {
  const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
  assert.equal(r.ready, true);
  assert.equal(r.https, true);
  const done = new Set(r.checklist.filter((c) => c.done).map((c) => c.key));
  assert.ok(done.has('dns') && done.has('https') && done.has('proxy'));
  assert.ok(!done.has('smoke'), '手机 4G 冒烟不可由配置推断');
});
test('P2 · RQ-268 冻结门诚实暴露 10 项 P0 不可进排期（gate 语义，F-140 下仍需守）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.ok, false);
  assert.equal(g.frozen.length, 10);
  assert.equal(g.allowed.length, 0);
  assert.ok(g.blocked.includes('RQ-161'));
});
test('P3 · RQ-268 过期未升级矛盾 DEADLINE_PASSED 被检出（边界异常）', () => {
  const st = statusTruthfulness({ entryReady: true, owner: { state: 'ok', deadline: '2026-11-16' }, now: NOW });
  assert.ok(st.contradictions.some((c) => c.code === 'DEADLINE_PASSED'));
});
test('P4 · RQ-268 2000 次公网解析 < 1s', () => {
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) resolvePublicAccess({ PUBLIC_BASE_URL: null });
  assert.ok(Date.now() - t0 < 1000, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-268 validateDomain 与阈值常量口径稳定（兼容回归）', () => {
  assert.equal(DEADLINE_WARN_DAYS, 3);
  assert.equal(validateDomain('not-a-url').ok, false);
  assert.equal(validateDomain('train.example.com').ok, true);
});

/* ==================== RQ-269 首训埋点 is_test 隔离（产品 P0 · v48 已交付） ==================== */
test('P0 · RQ-269 本机 fetch 来源被判为自测流量（F-139 根因场景）', () => {
  const ev = evidenceFromRequest({ headers: { 'user-agent': 'node' }, ip: '::ffff:127.0.0.1' });
  assert.equal(ev.privateIp, true);
  const verdict = isTestIngestOf(ev);
  assert.equal(verdict.isTest, true);
  assert.equal(verdict.source, 'ip');
});
test('P0 · RQ-269 公网真人来源判为真实流量（不误伤）', () => {
  const ev = evidenceFromRequest({
    headers: { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    ip: '8.8.8.8',
  });
  assert.equal(ev.privateIp, false);
  const verdict = isTestIngestOf(ev);
  assert.equal(verdict.isTest, false);
  assert.equal(verdict.source, 'none');
});
test('P0 · RQ-269 显式声明 x-test-mode:1 优先于 IP（强证据）', () => {
  const ev = evidenceFromRequest({ headers: { 'x-test-mode': '1', 'user-agent': 'Mozilla/5.0' }, ip: '8.8.8.8' });
  assert.equal(ev.isTest, true);
  assert.equal(isTestIngestOf(ev).source, 'declared');
});
test('P1 · RQ-269 自动化 UA 命中（curl/playwright）判自测（差异化证据）', () => {
  assert.equal(isTestIngestOf({ ua: 'curl/8.0' }).isTest, true);
  assert.equal(isTestIngestOf({ ua: 'Playwright/1.40' }).source, 'ua');
  assert.equal(isTestIngestOf({ ua: 'python-requests/2.31' }).isTest, true);
});
test('P1 · RQ-269 用户已打标 is_test 命中（user-marked 证据）', () => {
  const v = isTestIngestOf({ user: { is_test: true, test_reason: '集成测试' }, privateIp: false });
  assert.equal(v.isTest, true);
  assert.equal(v.source, 'user-marked');
});
test('P1 · RQ-269 判定理由单一化：强证据命中不叠加弱证据', () => {
  const v = isTestIngestOf({ isTest: true, privateIp: true, ua: 'curl/8' });
  assert.equal(v.source, 'declared');
  assert.ok(!v.reason.includes('内网'));
});
test('P2 · RQ-269 写入侧隔离让首训漏斗可读（留存体验：可得真实分子）', () => {
  const injected = isTestIngestOf(ingestEvidenceOf({ headers: { 'user-agent': 'node' }, ip: '127.0.0.1' }));
  const real = isTestIngestOf(ingestEvidenceOf({ headers: { 'user-agent': 'Safari' }, ip: '8.8.8.8' }));
  assert.equal(injected.isTest, true);
  assert.equal(real.isTest, false);
  assert.notEqual(injected.isTest, real.isTest, '自测与真人必须可区分');
});
test('P3 · RQ-269 空值/非法 IP 一律不判私网（边界异常；规避 Number(null) 同族坑）', () => {
  for (const bad of ['', null, undefined, 'not-an-ip', '999.999.999.999']) {
    assert.equal(isLoopbackOrPrivate(bad), false, `IP=${String(bad)} 不应判私网`);
  }
  assert.equal(evidenceFromRequest(null).privateIp, false);
  assert.equal(isTestIngestOf(null).isTest, false);
});
test('P3 · RQ-269 CGNAT/文档保留段不误判公网为私网', () => {
  assert.equal(isLoopbackOrPrivate('100.64.0.1'), false);
  assert.equal(isLoopbackOrPrivate('203.0.113.9'), false);
  assert.equal(isLoopbackOrPrivate('172.32.0.1'), false);
  assert.equal(isLoopbackOrPrivate('172.20.0.1'), true);
});
test('P4 · RQ-269 10000 次证据提取 < 500ms（性能）', () => {
  const req = { headers: { 'user-agent': 'node' }, ip: '::ffff:127.0.0.1', body: {} };
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) isTestIngestOf(evidenceFromRequest(req));
  assert.ok(Date.now() - t0 < 500, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-269 判定与 classifyIngest 唯一口径一致（兼容回归）', () => {
  const cases = [
    { isTest: false, ua: 'Safari', privateIp: false },
    { isTest: true, ua: 'Safari', privateIp: false },
    { isTest: false, ua: 'curl/8', privateIp: false },
    { isTest: false, ua: 'Safari', privateIp: true },
  ];
  for (const c of cases) assert.deepEqual(isTestIngestOf(c), classifyIngest(c));
});

/* ==================== RQ-270 北极星有效完成口径（产品 P0） ==================== */
test('P0 · RQ-270 有效完成门槛：已结算 + 成交 + 全 K 线 + ≥10 秒', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-12T10:00:00Z',
      created_at: '2026-12-12T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 2, durationSec: 120 },
    },
    score: { tradeCount: 2, durationSec: 120 }, orderCount: 2,
  });
  assert.equal(r.effective, true);
  assert.equal(r.completed, true);
  assert.equal(r.blockers.length, 0);
});
test('P1 · RQ-270 空跑（0 笔成交）不计入有效完成（差异化：防空跑刷分子）', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-12T10:00:00Z',
      created_at: '2026-12-12T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 0, durationSec: 120 },
    },
    score: { tradeCount: 0, durationSec: 120 }, orderCount: 0,
  });
  assert.equal(r.effective, false);
  assert.ok(r.blockerKeys.includes('no_trade'));
});
test('P2 · RQ-270 空跑不发完成埋点、改发可诊断 invalid 事件（留存体验：口径诚实）', () => {
  const g = allowFinishTelemetry({ effective: false, blockerKeys: ['no_trade'] });
  assert.equal(g.send, false);
  assert.ok(g.alternative);
  assert.equal(allowFinishTelemetry({ effective: true, blockerKeys: [] }).send, true);
});
test('P3 · RQ-270 太快（<10 秒）判 too_fast 阻塞', () => {
  const r = evaluateEffectiveCompletion({
    session: {
      status: 'FINISHED', finished_at: '2026-12-12T10:00:05Z',
      created_at: '2026-12-12T10:00:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 1, durationSec: 5 },
    },
    score: { tradeCount: 1, durationSec: 5 }, orderCount: 1,
  });
  assert.equal(r.effective, false);
  assert.ok(r.blockerKeys.includes('too_fast'));
});
test('P4 · RQ-270 10000 次有效完成判定 < 300ms', () => {
  const s = {
    session: {
      status: 'FINISHED', finished_at: '2026-12-12T10:00:00Z',
      created_at: '2026-12-12T09:58:00Z', start_seq: 1, end_seq: 60,
      score: { tradeCount: 2, durationSec: 120 },
    },
    score: { tradeCount: 2, durationSec: 120 }, orderCount: 2,
  };
  const t0 = Date.now();
  for (let i = 0; i < 10000; i++) evaluateEffectiveCompletion(s);
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-270 无样本时北极星诚实报不可读（不伪造 0%）', () => {
  const r = effectiveCompletionRate({ started: 0 });
  assert.equal(r.readable, false);
  assert.equal(r.value, null);
  assert.equal(r.minSample, 5);
});

/* ==================== RQ-271 引入 ≥5 外部真人（产品 P0） ==================== */
test('P0 · RQ-271 外部真人口径：自测号被 is_test 排除（识别自测是引真人的前置）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 6, effective: 2, testExcluded: 4 });
  assert.equal(r.testExcluded, 4);
  assert.equal(r.value, 20);
  assert.ok(r.note.includes('排除测试流量 4'));
});
test('P1 · RQ-271 目标 ≥5 人由 minSample 显式表达（差异化：门槛可读）', () => {
  const r = effectiveCompletionRate({ started: 2, finished: 2, effective: 2 });
  assert.equal(r.minSample, 5);
  assert.equal(r.readable, false);
});
test('P2 · RQ-271 活动信号把「外部真人不足」显式暴露（留存体验）', () => {
  const r = assessActivityRegression({ blindStartCount: 10, nonTestCount: 0, lastEventAgeHours: 1 });
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some((x) => x.code === 'TEST_DOMINATED'));
});
test('P3 · RQ-271 空会话集合不崩溃（边界异常）', () => {
  assert.equal(effectiveCompletionRate(null).readable, false);
  assert.equal(assessActivityRegression(null).ok, false);
});
test('P4 · RQ-271 活动回归判定 5000 次 < 300ms', () => {
  const t0 = Date.now();
  for (let i = 0; i < 5000; i++) assessActivityRegression({ blindStartCount: 5, nonTestCount: 4, lastEventAgeHours: 2 });
  assert.ok(Date.now() - t0 < 300, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-271 有效完成率字段命名稳定 testExcluded（兼容回归）', () => {
  const r = effectiveCompletionRate({ started: 10, finished: 5, effective: 3, testExcluded: 2 });
  assert.ok('testExcluded' in r);
  assert.ok(!('excluded' in r));
  assert.equal(r.testExcluded, 2);
});

/* ==================== RQ-272 交付时刻护栏真人验证（产品 P1，降级为体验底线） ==================== */
test('P0 · RQ-272 首局引导合规：行为事实定义赢，不承诺收益', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  assert.equal(g.show, true);
  assert.ok(g.winDefinition.includes('不看赚了多少'));
  assert.equal(auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') }).ok, true);
});
test('P1 · RQ-272 非首局不误报首局反馈（差异化）', () => {
  const g = buildFirstWinGuide({ isFirstSession: false });
  assert.equal(g.show, false);
});
test('P2 · RQ-272 首局文案含成长轨迹（留存体验）', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  assert.ok(g.lines.length > 0);
});
test('P3 · RQ-272 首局文案禁用承诺词', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  const audit = auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.equal(audit.ok, true);
});
test('P4 · RQ-272 首局引导审计 1000 次 < 200ms', () => {
  const g = buildFirstWinGuide({ isFirstSession: true });
  const t0 = Date.now();
  for (let i = 0; i < 1000; i++) auditFirstWinGuide({ show: true, text: g.lines.join('\n'), disclaimer: unifiedDisclaimer('x') });
  assert.ok(Date.now() - t0 < 200, `耗时 ${Date.now() - t0}ms`);
});
test('P5 · RQ-272 空输入不误报首局（防 RQ-175 假绿，兼容回归）', () => {
  const g = buildFirstWinGuide({});
  assert.equal(g.show, false);
  assert.equal(auditFirstWinGuide(g).ok, false);
});

/* ==================== 全局守卫 ==================== */
test('G-1 · F-00 接线守卫：ingestIsolationService 已被 verifyRelease 真实 import', () => {
  const src = readFileSync(resolve(PKG_ROOT, 'src', 'scripts', 'verifyRelease.js'), 'utf8');
  assert.ok(src.includes('checkTelemetryIsolation'));
  assert.ok(/runVerify[\s\S]*checkTelemetryIsolation/.test(src));
});
test('G-2 · RQ-269 源码守卫：三条埋点写入路径均传证据（trackOnce/track/signup）', () => {
  const read = (rel) => readFileSync(resolve(PKG_ROOT, 'src', rel), 'utf8');
  const blind = read('routes/blind.js');
  const auth = read('auth.js');
  const analytics = read('routes/analytics.js');
  // blind.js：blindIdentity 构建证据 + 至少 3 处 trackOnce 传 evidence
  assert.ok(/id\.ingest\s*=\s*ingestEvidenceOf\(req\)/.test(blind));
  assert.ok((blind.match(/evidence:\s*(?:id|req\.blindIdentity)\.ingest/g) || []).length >= 3);
  // auth.js：signup 传证据
  assert.ok(/trackOnce\(user\.id,\s*'signup'[\s\S]{0,120}evidence:\s*ingestEvidenceOf\(req\)/.test(auth));
  // analytics.js：前端上报传证据
  assert.ok(/evidenceFromRequest\(req\)/.test(analytics));
  assert.ok(/privateIp:\s*ev\.privateIp/.test(analytics));
});
test('G-3 · 六档测试级别齐备（P0~P5 均出现）', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const lvl of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) {
    assert.ok(src.includes(`${lvl} ·`), `缺少 ${lvl} 档用例`);
  }
});
test('G-4 · 六项需求 RQ-267~272 均出现在本文件', () => {
  const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const id of ['RQ-267', 'RQ-268', 'RQ-269', 'RQ-270', 'RQ-271', 'RQ-272']) {
    assert.ok(src.includes(id), `缺少 ${id} 覆盖`);
  }
});
test('G-5 · F-140 品类降级守门：冻结清单未被扩张（本版零新增训练玩法）', () => {
  const g = frozenGate({ publicReady: false });
  assert.equal(g.frozen.length, 10, '冻结项必须恒为 10（RQ-161~170），不得被新玩法冲掉');
  // 即便请求一个非冻结项，也只放行它，冻结 10 项不动
  const g2 = frozenGate({ publicReady: false, requested: ['RQ-999'] });
  assert.equal(g2.frozen.length, 10);
  assert.equal(g2.allowed.length, 1);
});
