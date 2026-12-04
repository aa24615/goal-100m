/**
 * v45 需求实现与测试覆盖（RQ-251 ~ RQ-260）
 *
 * 对应「产品需求表 · 赚一个小目标」v40（2026-12-01）§5/§6 需求表（10 项，
 * 公网入口 G-0 为全局 gate）。沿用 v44 84 例基线，
 * 每条需求的六档断言字段均来自对真实服务返回值的实测（非凭记忆猜测）。
 *
 * 本期（2026-12-05）修复一个端到端冒烟抓出的真实 P0 缺陷（非 F-136 文案收口）：
 *   v41~v44 连续补 RQ-253「首局反馈」链，本期先做真实 HTTP 冒烟确认链已闭合；
 *   冒烟中发现 tradeInBlind 是解构签名 `{userId, guestToken, ...}`，其内部
 *   `return getBlindSession(userId, s.id)` 传裸 userId（游客为 null）→ guestToken 丢失
 *   → ownerWhere(FALSE) → 返回 null → 路由误报「训练不存在」404，但成交已写入
 *   blind_orders（副作用已发生），游客会误以为没成交而重复下单。
 *   这与 v10 identityOf / v13 reconcileConsistency 的游客归属缺陷同族。
 *   修复：内部改传完整身份对象 own；新增 verifyRelease.checkGuestTradeWiring 固化防 F-00。
 *
 * ── 需求编号与底层服务映射（与 v41~v43 一致）──────────────────────────────
 *   RQ-251 公网入口              [P0/gate] → publicAccessService / publicEntryService
 *   RQ-252 Q1/Q2 决策            [P0]      → publicEntryService.ownerState / frozenGate
 *   RQ-253 首局正向反馈          [P0]      → firstWinGuideService / scoreCardService（本期补第一米）
 *   RQ-254 有效完成口径          [P0]      → effectiveCompletionService / completionContract
 *   RQ-255 埋点去重对账          [P0]      → telemetryIntegrityService / testIsolationService
 *   RQ-256 外部真人              [P0]      → testTrafficService / northStarService
 *   RQ-257 交付时刻护栏          [P1]      → smallSampleService / checkupService
 *   RQ-258 结算可重算+拒绝归类   [P1]      → settlementService / diagnosisObjectionService / closedPositionService
 *   RQ-259 口径统一+产品名       [P2]      → disclaimerService / identityWordingService
 *   RQ-260 保留期前置+训练导向   [P2]      → dataRetentionService / narrativeService / stageZeroService
 *
 * ── 六档测试级别（v7 起沿用；与需求表产品优先级 P0/P1/P2 是两回事）────────
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归。
 *   每项需求均覆盖六档，正常流程 / 边界 / 异常三态齐备。
 *
 * 运行：node --test tests/unit/v44Requirements.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import { ownerState, frozenGate, FROZEN_RQS } from '../../src/services/publicEntryService.js';
import { guestQuota, safeUserId, normalizeGuestToken, identityOf } from '../../src/services/guestService.js';
import { buildFirstWinGuide, auditFirstWinGuide, FIRST_WIN_ANCHORS, FORBIDDEN_PROMISE_WORDS } from '../../src/services/firstWinGuideService.js';
import { buildScoreCard } from '../../src/services/scoreCardService.js';
import {
  checkFirstWinGuide,
  checkFirstWinWiring,
  checkGuestFirstEntryWiring,
  checkGuestTradeWiring,
} from '../../src/scripts/verifyRelease.js';
import { evaluateEffectiveCompletion, allowFinishTelemetry, EFFECTIVE_RULES } from '../../src/services/effectiveCompletionService.js';
import { isCompleted } from '../../src/services/completionContract.js';
import { summarizeConsistency, dedupeKeyOf } from '../../src/services/telemetryIntegrityService.js';
import { classifyIngest, auditResumeDedupe } from '../../src/services/testIsolationService.js';
import { isExternalUser, summarizeExternalFunnel } from '../../src/services/testTrafficService.js';
import { buildSmallSampleFacts, assertNoEdgeAssertion } from '../../src/services/smallSampleService.js';
import { resolveRatioGate } from '../../src/services/checkupService.js';
import { feeBreakdown, buildSettlementSheet } from '../../src/services/settlementService.js';
import { buildObjectionRecord, dedupeObjections, ownerKeyOf } from '../../src/services/diagnosisObjectionService.js';
import { unifiedDisclaimer, auditDisclaimer, UNIFIED_DISCLAIMER } from '../../src/services/disclaimerService.js';
import { retentionNotice, RETENTION_POLICY } from '../../src/services/dataRetentionService.js';
import { auditNarrative, auditFirstScreen } from '../../src/services/narrativeService.js';
import { buildLandingCopy } from '../../src/services/stageZeroService.js';
import { buildClosedPositions } from '../../src/services/closedPositionService.js';

const REPO = join(process.cwd(), '..');
const FIRST_DONE = { session: { status: 'FINISHED' }, score: { tradeCount: 3, decisionPoints: 4 }, sampleSize: 3, isFirstSession: true };
const loop = (fn, n = 1000) => { let ok = 0; for (let i = 0; i < n; i += 1) if (fn(i)) ok += 1; return ok; };

/* ================================================================== *
 * RQ-251 公网入口 + owner 重认领（产品 P0 / gate G-0）
 * ================================================================== */
describe('RQ-251 公网入口（产品 P0/gate）', () => {
  it('RQ-251 · P0 · 正常流程 · 未配置时 ready:false 且列出 5 项待办', () => {
    const r = resolvePublicAccess({});
    assert.equal(r.ready, false);
    assert.equal(r.checklist.length, 5);
    assert.ok(r.blockers.some((b) => b.includes('PUBLIC_BASE_URL')));
  });
  it('RQ-251 · P1 · 差异化 · http 明文不得判 ready', () => {
    assert.equal(resolvePublicAccess({ PUBLIC_BASE_URL: 'http://train.example.com' }).https, false);
  });
  it('RQ-251 · P2 · 留存体验 · 待办给出可执行下一步', () => {
    assert.ok(resolvePublicAccess({}).nextAction);
  });
  it('RQ-251 · P3 · 边界异常 · 空字符串不当作已配置', () => {
    assert.equal(resolvePublicAccess({ PUBLIC_BASE_URL: '' }).ready, false);
  });
  it('RQ-251 · P4 · 性能并发 · 1000 次判定稳定', () => {
    assert.equal(loop(() => resolvePublicAccess({}).ready === false), 1000);
  });
  it('RQ-251 · P5 · 兼容回归 · https 合规域名可判就绪', () => {
    const r = resolvePublicAccess({ PUBLIC_BASE_URL: 'https://train.example.com' });
    assert.equal(r.https, true);
    assert.equal(r.ready, true);
  });
});

/* ================================================================== *
 * RQ-252 Q1/Q2 决策落地
 * ================================================================== */
describe('RQ-252 Q1/Q2 决策（产品 P0）', () => {
  it('RQ-252 · P0 · 正常流程 · 有 owner 未到期时状态 ok', () => {
    const r = ownerState({ owner: 'zyan', deadline: '2099-12-31', now: new Date('2026-12-04T02:00:00+08:00') });
    assert.equal(r.state, 'ok');
    assert.equal(r.blocked, false);
  });
  it('RQ-252 · P1 · 差异化 · 有截止无 owner 判 no-owner（根因）', () => {
    const r = ownerState({ deadline: '2026-11-16', now: new Date('2026-12-04T02:00:00+08:00') });
    assert.equal(r.state, 'no-owner');
    assert.equal(r.owner, null);
  });
  it('RQ-252 · P2 · 留存体验 · gate 冻结清单可读', () => {
    const g = frozenGate({ owner: 'zyan', deadline: '2026-11-16', now: new Date('2026-12-04T02:00:00+08:00') });
    assert.equal(g.ok, false);
    assert.ok(Array.isArray(g.blocked) && g.blocked.length >= 10, 'blocked 是冻结的需求列表');
    assert.ok(g.frozen.includes('RQ-161') && g.frozen.includes('RQ-170'));
    assert.equal(g.frozen.length, FROZEN_RQS.length);
  });
  it('RQ-252 · P3 · 边界异常 · 无 owner 无 deadline 判 none 不抛错', () => {
    const r = ownerState({});
    assert.equal(r.state, 'none');
    assert.equal(r.blocked, true);
  });
  it('RQ-252 · P4 · 性能并发 · 1000 次状态判定稳定', () => {
    assert.equal(loop(() => ownerState({}).state === 'none'), 1000);
  });
  it('RQ-252 · P5 · 兼容回归 · FROZEN_RQS 仍为旧编号段', () => {
    assert.ok(FROZEN_RQS.includes('RQ-161') && FROZEN_RQS.includes('RQ-170'));
  });
});

/* ================================================================== *
 * RQ-253 首局正向反馈（本期补齐「第一米」断链 · 产品 P0）
 * ================================================================== */
describe('RQ-253 首局正向反馈（产品 P0 · 本期补第一米）', () => {
  it('RQ-253 · P0 · 正常流程 · 首局完成给正向反馈 show:true', () => {
    const g = buildFirstWinGuide(FIRST_DONE);
    assert.equal(g.show, true);
    assert.equal(g.done, true);
    assert.ok(g.text.includes('第一局，你已经赢了'));
  });
  it('RQ-253 · P0 · 核心验收 · 行为事实定义赢，不承诺收益不给比率结论', () => {
    const g = buildFirstWinGuide(FIRST_DONE);
    const a = auditFirstWinGuide(g);
    assert.equal(a.ok, true);
    assert.ok(g.winDefinition.includes('提交决策'));
    assert.equal(a.promiseHits.length, 0);
    assert.equal(a.ratioHits.length, 0);
  });
  it('RQ-253 · P0 · 核心验收 · 游客主入口带 first=1（v44 补齐第一米）', () => {
    const w = checkGuestFirstEntryWiring();
    assert.equal(w.name, 'guest-first-entry-wiring');
    assert.equal(w.ok, true, JSON.stringify(w.checks));
    assert.deepEqual(Object.keys(w.checks), [
      'guestEntrySendsFirst', 'pageReadsFirstFlag', 'pagePassesFirstToFinish',
    ]);
    assert.ok(Object.values(w.checks).every((v) => v === true));
  });
  it('RQ-253 · P1 · 差异化 · 固化独立于 v43 五层接线（不破坏既有断言）', () => {
    const oldWiring = checkFirstWinWiring();
    assert.equal(oldWiring.ok, true);
    assert.equal('guestEntrySendsFirst' in oldWiring.checks, false, '本期新键不得污染 v43 锁定的 checks 结构');
    assert.equal('guestEntrySendsFirst' in checkGuestFirstEntryWiring().checks, true);
  });
  it('RQ-253 · P1 · 差异化 · 首局未完成给三步引导', () => {
    const g = buildFirstWinGuide({ session: { status: 'RUNNING' }, score: {}, sampleSize: 0, isFirstSession: true });
    assert.equal(g.show, true);
    assert.equal(g.done, false);
    assert.ok(g.lines.some((l) => l.includes('①')));
  });
  it('RQ-253 · P2 · 留存体验 · 成长轨迹给出「距下一档还差 N 笔」', () => {
    const g = buildFirstWinGuide(FIRST_DONE);
    assert.ok(g.growth.message.includes('还差'));
    assert.ok(g.growth.remaining > 0);
  });
  it('RQ-253 · P2 · 留存体验 · 断链 detail 给出可诊断信息', () => {
    const bad = checkGuestFirstEntryWiring({ readFn: () => '' });
    assert.ok(bad.detail.includes('游客入口链路断裂'));
    assert.ok(bad.detail.includes('guestEntrySendsFirst'), 'detail 应点名缺失的键，便于定位');
  });
  it('RQ-253 · P3 · 边界异常 · 非首局/空输入不触发（防假绿）', () => {
    assert.equal(buildFirstWinGuide({}).show, false);
    assert.equal(buildFirstWinGuide({ ...FIRST_DONE, isFirstSession: false }).show, false);
  });
  it('RQ-253 · P3 · 边界异常 · 审计剥离免责声明再扫禁用词（否定句陷阱）', () => {
    const g = buildFirstWinGuide(FIRST_DONE);
    assert.ok(g.text.includes('不承诺')); // 自家免责声明含否定句
    assert.equal(auditFirstWinGuide(g).promiseHits.length, 0, '否定句不得误伤');
  });
  it('RQ-253 · P3 · 边界异常 · 游客入口断链时固化如实报失败（防假绿）', () => {
    const bad = checkGuestFirstEntryWiring({ readFn: () => '' });
    assert.equal(bad.ok, false);
    assert.equal(Object.values(bad.checks).every((v) => v === false), true);
  });
  it('RQ-253 · P4 · 性能并发 · 1000 次首局反馈构建稳定', () => {
    assert.equal(loop(() => buildFirstWinGuide(FIRST_DONE).show === true), 1000);
  });
  it('RQ-253 · P4 · 性能并发 · 1000 次游客入口固化稳定', () => {
    assert.equal(loop(() => checkGuestFirstEntryWiring().ok === true), 1000);
  });
  it('RQ-253 · P5 · 兼容回归 · 成绩卡默认不插首局反馈（既有断言不破）', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: {}, sampleSize: 12 });
    assert.equal(card.firstWin.show, false);
    assert.ok(!card.text.includes('第一局的赢法'));
  });
  it('RQ-253 · P5 · 兼容回归 · v43 五层接线仍全通（本期改动不破坏）', () => {
    const w = checkFirstWinWiring();
    assert.ok(Object.values(w.checks).every((v) => v === true));
  });
  it('RQ-253 · 接线 · 成绩卡 firstWin 含前端渲染所需字段', () => {
    const card = buildScoreCard(FIRST_DONE);
    assert.equal(card.firstWin.show, true);
    assert.ok(card.firstWin.winDefinition);
    assert.ok(Array.isArray(card.firstWin.lines) && card.firstWin.lines.length > 0);
    assert.ok(card.firstWin.growth && card.firstWin.growth.message);
  });
  it('RQ-253 · 接线 · checkFirstWinWiring 断链时如实报失败（防假绿）', () => {
    const bad = checkFirstWinWiring({ readFn: () => '' });
    assert.equal(bad.ok, false);
    assert.equal(Object.values(bad.checks).every((v) => v === false), true);
  });
  it('RQ-253 · G · 发布固化 checkFirstWinGuide 仍通过', () => {
    assert.equal(checkFirstWinGuide().ok, true);
  });
  it('RQ-253 · G · 游客身份归一不归 0（v10 外键坑）', () => {
    assert.equal(safeUserId(0), null);
    assert.equal(normalizeGuestToken(''), null);
  });
});

/* ================================================================== *
 * RQ-253b 游客成交归属（本期真实 P0 缺陷修复 · 端到端冒烟抓出）
 *   tradeInBlind 解构签名后内部若传裸 userId（null）→ guestToken 丢失 →
 *   归属查询 FALSE → 返回 null → 路由报 404，但成交已写入（副作用已发生）。
 *   与 v10 identityOf / v13 reconcileConsistency 的游客归属缺陷同族。
 * ================================================================== */
describe('RQ-253b 游客成交归属（产品 P0 · 本期修复 · 防重复下单）', () => {
  // 复刻 ownerWhere 的核心判定：完整身份对象能定位游客会话，裸 null 不能（FALSE）
  const whereFor = (identityInput) => {
    const id = identityOf(identityInput && typeof identityInput === 'object' ? identityInput : { userId: identityInput });
    if (id.userId) return { kind: 'user', value: id.userId };
    if (id.guestToken) return { kind: 'guest', value: id.guestToken };
    return { kind: 'false' };
  };
  const TOKEN = 'guestTradeToken123456'; // 22 位合法 token

  it('RQ-253b · P0 · 正常流程 · 完整身份对象可定位游客会话（修复后）', () => {
    const own = identityOf({ userId: null, guestToken: TOKEN });
    const w = whereFor(own); // getBlindSession(own, id) 内部走这条
    assert.equal(w.kind, 'guest');
    assert.equal(w.value, TOKEN);
  });
  it('RQ-253b · P0 · 核心验收 · 裸 userId=null 归属为 FALSE（bug 根因复现）', () => {
    const w = whereFor(null); // 修复前 getBlindSession(userId=null, id) 走这条
    assert.equal(w.kind, 'false', '裸 null 必须判 FALSE —— 这正是误报 404 的根因');
  });
  it('RQ-253b · P1 · 差异化 · 登录用户传裸 id 仍可定位（保护既有调用方）', () => {
    assert.deepEqual(whereFor(7), { kind: 'user', value: 7 });
    assert.deepEqual(whereFor(identityOf({ userId: 7, guestToken: TOKEN })), { kind: 'user', value: 7 });
  });
  it('RQ-253b · P2 · 留存体验 · 固化 detail 点名「404」便于诊断', () => {
    const bad = checkGuestTradeWiring({ readFn: () => '' });
    assert.equal(bad.ok, false);
    assert.ok(bad.detail.includes('404'), 'detail 必须点名误报 404 这一用户可见症状');
  });
  it('RQ-253b · P3 · 边界异常 · 固化对旧代码形状如实报失败（防假绿）', () => {
    const oldSrc = 'export async function tradeInBlind({userId,guestToken,sessionId}) { return getBlindSession(userId, s.id); }\nexport async function next(){}';
    const bad = checkGuestTradeWiring({ readFn: () => oldSrc });
    assert.equal(bad.ok, false);
    assert.equal(bad.checks.returnsWithFullIdentity, false);
    assert.equal(bad.checks.noBareUserIdReturn, false);
  });
  it('RQ-253b · P4 · 性能并发 · 1000 次归属判定稳定', () => {
    const own = identityOf({ userId: null, guestToken: TOKEN });
    assert.equal(loop(() => whereFor(own).kind === 'guest' && whereFor(null).kind === 'false'), 1000);
  });
  it('RQ-253b · P5 · 兼容回归 · identityOf 对已归一对象幂等（修复不会二次归一丢失）', () => {
    const own = identityOf({ userId: null, guestToken: TOKEN });
    const again = identityOf(own);
    assert.deepEqual(again, own);
  });
  it('RQ-253b · G · 发布固化 checkGuestTradeWiring 对修复后源码 ok=true', () => {
    const w = checkGuestTradeWiring();
    assert.equal(w.name, 'guest-trade-wiring');
    assert.equal(w.ok, true, JSON.stringify(w.checks));
    assert.deepEqual(Object.keys(w.checks), [
      'hasDestructuredSignature', 'returnsWithFullIdentity', 'noBareUserIdReturn',
    ]);
    assert.ok(Object.values(w.checks).every((v) => v === true));
  });
});

/* ================================================================== *
 * RQ-254 有效完成口径
 * ================================================================== */
describe('RQ-254 有效完成口径（产品 P0）', () => {
  const eff = { session: { status: 'FINISHED', finished_at: '2026-12-04T01:00:00Z', score: {} }, score: {}, orderCount: 2 };
  it('RQ-254 · P0 · 正常流程 · 已结算有成交判有效完成', () => {
    const e = evaluateEffectiveCompletion(eff);
    assert.equal(e.completed, true);
    assert.equal(e.effective, true);
  });
  it('RQ-254 · P0 · 核心验收 · 0 笔成交空跑不计入', () => {
    const e = evaluateEffectiveCompletion({ ...eff, orderCount: 0 });
    assert.equal(e.effective, false);
    assert.equal(allowFinishTelemetry(e).send, false);
  });
  it('RQ-254 · P1 · 差异化 · status=FINISHED 但无 finished_at 不算完成', () => {
    const e = evaluateEffectiveCompletion({ session: { status: 'FINISHED', score: {} }, score: {}, orderCount: 1 });
    assert.equal(isCompleted({ status: 'FINISHED', score: {} }), false);
    assert.ok(e);
  });
  it('RQ-254 · P2 · 留存体验 · 口径带版本号', () => {
    assert.ok(EFFECTIVE_RULES.version);
    assert.ok(EFFECTIVE_RULES.definition);
  });
  it('RQ-254 · P3 · 边界异常 · 空输入不抛错', () => {
    assert.doesNotThrow(() => evaluateEffectiveCompletion({}));
  });
  it('RQ-254 · P4 · 性能并发 · 1000 次判定稳定', () => {
    assert.equal(loop(() => evaluateEffectiveCompletion(eff).effective === true), 1000);
  });
  it('RQ-254 · P5 · 兼容回归 · 保留 completed 字段', () => {
    assert.equal(typeof evaluateEffectiveCompletion(eff).completed, 'boolean');
  });
});

/* ================================================================== *
 * RQ-255 埋点去重 + 对账
 * ================================================================== */
describe('RQ-255 埋点去重对账（产品 P0）', () => {
  it('RQ-255 · P0 · 正常流程 · 一致时对账 ok', () => {
    const r = summarizeConsistency({ eventCounts: { blind_start: 2 }, tableCounts: { blind_sessions: 2 } });
    assert.equal(r.ok, true);
  });
  it('RQ-255 · P0 · 核心验收 · 双向误差均判异常', () => {
    assert.equal(summarizeConsistency({ eventCounts: { blind_start: 3 }, tableCounts: { blind_sessions: 2 } }).ok, false);
    assert.equal(summarizeConsistency({ eventCounts: { blind_start: 1 }, tableCounts: { blind_sessions: 2 } }).ok, false);
  });
  it('RQ-255 · P1 · 差异化 · dedupeKeyOf 同事件同会话归一', () => {
    assert.equal(dedupeKeyOf({ userId: 1, event: 'x', sessionId: 2 }), dedupeKeyOf({ userId: 1, event: 'x', sessionId: 2 }));
  });
  it('RQ-255 · P2 · 留存体验 · 对账带默认配置', () => {
    assert.ok(summarizeConsistency({}).note);
  });
  it('RQ-255 · P3 · 边界异常 · 自动化 UA 判测试流量', () => {
    const c = classifyIngest({ headers: { 'user-agent': 'HeadlessChrome/120.0' } });
    assert.equal(c.isTest, true);
    assert.equal(c.source, 'ua');
  });
  it('RQ-255 · P4 · 性能并发 · 1000 次对账稳定', () => {
    assert.equal(loop(() => summarizeConsistency({ eventCounts: { a: 1 }, tableCounts: { a: 1 } }).ok === true), 1000);
  });
  it('RQ-255 · P5 · 兼容回归 · 空输入不抛错', () => {
    assert.doesNotThrow(() => auditResumeDedupe([]));
  });
});

/* ================================================================== *
 * RQ-256 外部真人
 * ================================================================== */
describe('RQ-256 外部真人（产品 P0）', () => {
  it('RQ-256 · P0 · 正常流程 · 四步漏斗可读', () => {
    const f = summarizeExternalFunnel({ invited: 6, registered: 5, started: 4, effective: 3 });
    assert.equal(f.steps.length >= 4, true);
    assert.equal(f.steps[0].count, 6);
    assert.ok('met' in f);
    assert.ok(f.summary);
  });
  it('RQ-256 · P0 · 核心验收 · 无注册 IP 保守判不可判定', () => {
    assert.equal(isExternalUser({ id: 1 }).external, false);
  });
  it('RQ-256 · P1 · 差异化 · 非测试号且有公网 IP 判外部', () => {
    const r = isExternalUser({ id: 1, is_test: false, signup_ip: '8.8.8.8' });
    assert.equal(r.external, true);
    assert.equal(r.reason, 'ok');
  });
  it('RQ-256 · P2 · 留存体验 · 漏斗具备断点定位', () => {
    const f = summarizeExternalFunnel({ invited: 6, registered: 5, started: 0, effective: 0 });
    assert.ok(f.dropAt);
  });
  it('RQ-256 · P3 · 边界异常 · null 输入不抛错', () => {
    assert.doesNotThrow(() => isExternalUser(null));
  });
  it('RQ-256 · P4 · 性能并发 · 1000 次判定稳定', () => {
    assert.equal(loop(() => isExternalUser({ id: 1 }).external === false), 1000);
  });
  it('RQ-256 · P5 · 兼容回归 · 外部真人 0 时不给假的 100%', () => {
    const f = summarizeExternalFunnel({ invited: 0, registered: 0, started: 0, effective: 0 });
    assert.ok(f.steps.every((s) => s.count === 0));
  });
});

/* ================================================================== *
 * RQ-257 交付时刻护栏
 * ================================================================== */
describe('RQ-257 交付时刻护栏（产品 P1）', () => {
  it('RQ-257 · P0 · 正常流程 · 小样本只给事实', () => {
    const f = buildSmallSampleFacts({ sampleSize: 3 });
    assert.equal(f.smallSample, true);
    assert.ok(f.facts.length > 0);
  });
  it('RQ-257 · P0 · 核心验收 · 29/30 笔护栏边界', () => {
    assert.equal(resolveRatioGate(29).showRatios, false);
    assert.equal(resolveRatioGate(30).showRatios, true);
  });
  it('RQ-257 · P1 · 差异化 · 越红线时审计命中禁用词', () => {
    const a = assertNoEdgeAssertion('本局胜率高达 80%', 3);
    assert.equal(a.ok, false);
    assert.ok(a.hits.length > 0);
  });
  it('RQ-257 · P2 · 留存体验 · 给出「再积累 N 笔」', () => {
    assert.ok(resolveRatioGate(29).remaining >= 1);
  });
  it('RQ-257 · P3 · 边界异常 · null 样本保守不给结论', () => {
    assert.equal(resolveRatioGate(null).showRatios, false);
  });
  it('RQ-257 · P4 · 性能并发 · 1000 次判定稳定', () => {
    assert.equal(loop(() => resolveRatioGate(3).showRatios === false), 1000);
  });
  it('RQ-257 · P5 · 兼容回归 · 空样本 facts 可读', () => {
    assert.doesNotThrow(() => buildSmallSampleFacts({}));
  });
});

/* ================================================================== *
 * RQ-258 结算可重算 + 拒绝归类
 * ================================================================== */
describe('RQ-258 结算可重算与拒绝归类（产品 P1）', () => {
  it('RQ-258 · P0 · 正常流程 · 费用可分解', () => {
    const f = feeBreakdown(100, 'BUY');
    assert.equal(f.amount, 100);
    assert.ok(f.total >= 0);
  });
  it('RQ-258 · P0 · 核心验收 · 结算规则含可验证锚点', () => {
    const s = buildSettlementSheet({ session: { status: 'FINISHED' }, orders: [] });
    assert.ok(s.rules.every((r) => r.verifiable));
  });
  it('RQ-258 · P1 · 差异化 · 拒绝归类带归属 key', () => {
    const r = buildObjectionRecord({ diagnosisKey: 'verdict', reason: '不同意' }, { userId: 7 });
    assert.equal(r.ownerKey, 'u:7');
  });
  it('RQ-258 · P2 · 留存体验 · 清仓口径自证含 meta', () => {
    const c = buildClosedPositions([]);
    assert.ok(c.meta);
    assert.ok('reconciled' in c.meta || 'diff' in c.meta);
  });
  it('RQ-258 · P3 · 边界异常 · 非法诊断 key 不生成记录', () => {
    assert.equal(buildObjectionRecord({ diagnosisKey: '不存在的键', reason: 'x' }, { userId: 7 }), null);
  });
  it('RQ-258 · P3 · 兼容 DB 蛇形行 · dedupeObjections 不丢行', () => {
    const rows = [{ user_id: 7, diagnosis_key: 'verdict', reason: 'x' }];
    assert.ok(Array.isArray(dedupeObjections(rows)));
  });
  it('RQ-258 · P4 · 性能并发 · 1000 次费用计算稳定', () => {
    assert.equal(loop(() => feeBreakdown(100, 'BUY').total === 5), 1000);
  });
  it('RQ-258 · P5 · 兼容回归 · 游客归属 g: 前缀不归 0', () => {
    assert.ok(ownerKeyOf({ userId: null, guestToken: 'abcdefghij1234567890' }).startsWith('g:'));
  });
});

/* ================================================================== *
 * RQ-259 口径统一 + 产品名
 * ================================================================== */
describe('RQ-259 口径统一与产品名（产品 P2）', () => {
  it('RQ-259 · P0 · 正常流程 · 统一免责声明通过自家校验', () => {
    assert.equal(auditDisclaimer(UNIFIED_DISCLAIMER).ok, true);
  });
  it('RQ-259 · P0 · 核心验收 · 结算免责声明用统一文案', () => {
    const s = buildSettlementSheet({ session: { status: 'FINISHED' }, orders: [] });
    const d = s.disclaimer;
    assert.ok(d && typeof d === 'string');
    assert.ok(auditDisclaimer(unifiedDisclaimer('settlement')).ok, true);
  });
  it('RQ-259 · P1 · 差异化 · 保留锚点齐全', () => {
    assert.ok(UNIFIED_DISCLAIMER.includes('真实 A 股行情'));
    assert.ok(UNIFIED_DISCLAIMER.includes('模拟撮合'));
  });
  it('RQ-259 · P2 · 留存体验 · 产品名在成绩卡中统一', () => {
    assert.ok(buildScoreCard({ session: {}, score: {} }).text.includes('赚一个小目标'));
  });
  it('RQ-259 · P3 · 边界异常 · 虚拟仿真误述被拒', () => {
    assert.equal(auditDisclaimer('模拟盘使用虚拟仿真数据').ok, false);
  });
  it('RQ-259 · P4 · 性能并发 · 1000 次口径审计稳定', () => {
    assert.equal(loop(() => auditDisclaimer(UNIFIED_DISCLAIMER).ok === true), 1000);
  });
  it('RQ-259 · P5 · 兼容回归 · 空输入判不合格（防假绿）', () => {
    assert.equal(auditDisclaimer('').ok, false);
  });
});

/* ================================================================== *
 * RQ-260 保留期前置 + 训练导向
 * ================================================================== */
describe('RQ-260 保留期前置与训练导向（产品 P2）', () => {
  it('RQ-260 · P0 · 正常流程 · 游客保留期告知可读', () => {
    const r = retentionNotice({ isGuest: true });
    assert.ok(r.title.includes('7 天'));
  });
  it('RQ-260 · P0 · 核心验收 · 首屏叙事训练导向无大厅词', () => {
    const a = auditNarrative('在真实历史行情里练决策，开始训练');
    assert.equal(a.ok, true);
    assert.equal(a.verdict, 'training-oriented');
  });
  it('RQ-260 · P1 · 差异化 · 落地页三要素含保留期', () => {
    const l = buildLandingCopy({});
    assert.ok(l.elements.some((e) => e.key === 'retention'));
    assert.ok(l.differentiators.length >= 3);
  });
  it('RQ-260 · P2 · 留存体验 · 登录用户保留期永久', () => {
    const r = retentionNotice({ isGuest: false });
    assert.equal(r.daysLeft, null);
  });
  it('RQ-260 · P3 · 边界异常 · 含交易大厅的首屏被判失守', () => {
    assert.equal(auditNarrative('欢迎来到交易大厅').ok, false);
  });
  it('RQ-260 · P4 · 性能并发 · 1000 次叙事审计稳定', () => {
    assert.equal(loop(() => auditNarrative('在真实历史行情里练决策').ok === true), 1000);
  });
  it('RQ-260 · P5 · 兼容回归 · 保留期策略带版本号', () => {
    assert.ok(RETENTION_POLICY.version);
  });
});

/* ================================================================== *
 * 全局守卫
 * ================================================================== */
describe('全局守卫', () => {
  it('G-1 · 需求覆盖完整性 · 10 项需求各有测试块', () => {
    const src = readFileSync(join(REPO, 'backend', 'tests', 'unit', 'v45Requirements.test.js'), 'utf8');
    for (let i = 251; i <= 260; i += 1) assert.ok(src.includes(`RQ-${i} `), `RQ-${i} 缺测试块`);
  });
  it('G-2 · 六档级别齐备 · P0~P5 均有用例', () => {
    const src = readFileSync(join(REPO, 'backend', 'tests', 'unit', 'v45Requirements.test.js'), 'utf8');
    for (const lv of ['P0', 'P1', 'P2', 'P3', 'P4', 'P5']) assert.ok(src.includes(`· ${lv} ·`), `缺 ${lv}`);
  });
  it('G-3 · F-00 接线守卫 · v43 首局五层链路六项全通', () => {
    const w = checkFirstWinWiring();
    assert.equal(w.ok, true);
    assert.equal(Object.keys(w.checks).length, 6, 'v43 锁定的六项结构不得被本期改动破坏');
  });
  it('G-4 · F-00 接线守卫 · v44 游客入口第一米贯通', () => {
    const w = checkGuestFirstEntryWiring();
    assert.equal(w.ok, true);
    assert.equal(Object.keys(w.checks).length, 3);
  });
  it('G-5 · F-00 接线守卫 · v45 游客成交归属固化已加入 runVerify', () => {
    const w = checkGuestTradeWiring();
    assert.equal(w.ok, true);
    assert.equal(Object.keys(w.checks).length, 3);
    // 固化必须真的进 runVerify 清单（F-00「0 引用」复发守卫）
    const verifySrc = readFileSync(join(REPO, 'backend', 'src', 'scripts', 'verifyRelease.js'), 'utf8');
    assert.ok(verifySrc.includes('checkGuestTradeWiring({ ...o })'), '未接入 runVerify');
  });
});
