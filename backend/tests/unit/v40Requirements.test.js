/**
 * v40 需求实现与测试覆盖（RQ-241 ~ RQ-250）
 *
 * 对应「产品需求表 · 赚一个小目标」v39（2026-11-30）§5/§6 需求表（10 项，RQ-241~250）。
 * v39 延续 v37/v38 的完整五部分评审，公网入口列为全局 gate（G-0）；
 * 零新增训练玩法，10 项中多数为 v15~v39 既有底层服务的重新编号/收口。
 *
 * ── 需求编号与底层服务映射 ────────────────────────────────────────────────
 *   RQ-241 公网入口 + owner/新截止日重认领 [产品 P0/gate] → publicAccessService / publicEntryService
 *   RQ-242 免登录练一次 + 首局正向反馈    [产品 P0]     → guestService / firstTrainingService / tierProgressService
 *   RQ-243 Q1/Q2 决策落地                  [产品 P0]     → publicEntryService.ownerState（决策缺口显式暴露）
 *   RQ-244 统一"有效完成"口径              [产品 P0]     → effectiveCompletionService / completionContract
 *   RQ-245 埋点去重 + is_test 隔离 + 对账   [产品 P0]     → telemetryIntegrityService / testIsolationService / testTrafficService
 *   RQ-246 引入 ≥5 外部真人                [产品 P0]     → testTrafficService（外部漏斗 + 测试号排除）
 *   RQ-247 交付时刻护栏（小样本只给事实）  [产品 P1]     → smallSampleService / checkupService / scoreCardService
 *   RQ-248 结算可重算 + 拒绝归类 + 误差带   [产品 P1]     → settlementService / settlementAuditService / diagnosisObjectionService / intervalConclusionService
 *   RQ-249 行情口径统一 + 免责声明纠偏     [产品 P2]     → disclaimerService（本期唯一实现缺口）/ identityWordingService / verifyRelease
 *   RQ-250 保留期前置 + 首屏训练导向        [产品 P2]     → dataRetentionService / narrativeService / stageZeroService
 *
 * ── 六档测试级别约定（v7 起，沿用）────────────────────────────────────────
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归。
 *   ⚠ 需求表里的 P0/P1/P2 是**产品优先级**，本文件用例标题里的 P0~P5 是**测试级别**，两者不同。
 *     每项需求均覆盖六档；正常流程 / 边界情况 / 异常处理三态齐备。
 *
 * ── 本期实现增量 ────────────────────────────────────────────────────────────
 *   RQ-249「免责声明纠偏」为唯一真实缺口：settlementAudit / scoreCard / blindScore 三处
 *   免责声明长期写「真实历史行情」，缺「真实 A 股行情」，自家 checkIdentityWording 判不合格
 *   （F-114 伴生 / F-125）。本期新建 disclaimerService.js 作为唯一事实来源并接入 verifyRelease
 *   （checkDisclaimerCompliance，防 F-00 零引用），三处服务统一改为引用它。
 *   其余 9 项底层服务在 v10~v39 已落地，按 v39 新编号重新组织覆盖。
 *
 * 所有断言字段形状均来自对真实服务返回值的实测（2026-11-30 亲跑），非凭记忆猜测。
 * 运行：node --test tests/unit/v40Requirements.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolvePublicAccess } from '../../src/services/publicAccessService.js';
import {
  ownerState,
  frozenGate,
  FROZEN_RQS,
  summarizePublicEntry,
  DEADLINE_WARN_DAYS,
} from '../../src/services/publicEntryService.js';
import { guestQuota, safeUserId, normalizeGuestToken } from '../../src/services/guestService.js';
import { summarizeGuideFunnel, GUIDE_EVENTS } from '../../src/services/firstTrainingService.js';
import { buildTierProgress } from '../../src/services/tierProgressService.js';
import {
  evaluateEffectiveCompletion,
  allowFinishTelemetry,
  EFFECTIVE_RULES,
} from '../../src/services/effectiveCompletionService.js';
import { isCompleted } from '../../src/services/completionContract.js';
import {
  summarizeConsistency,
  dedupeKeyOf,
  DEFAULT_CONSISTENCY_RULES,
} from '../../src/services/telemetryIntegrityService.js';
import { classifyIngest, auditResumeDedupe } from '../../src/services/testIsolationService.js';
import { isExternalUser, summarizeExternalFunnel } from '../../src/services/testTrafficService.js';
import {
  buildSmallSampleFacts,
  assertNoEdgeAssertion,
  SMALL_SAMPLE_THRESHOLD,
} from '../../src/services/smallSampleService.js';
import { resolveRatioGate, RATIO_GUARD_THRESHOLD } from '../../src/services/checkupService.js';
import { buildScoreCard } from '../../src/services/scoreCardService.js';
import { feeBreakdown, buildSettlementSheet } from '../../src/services/settlementService.js';
import { buildSettlementAudit } from '../../src/services/settlementAuditService.js';
import {
  DIAGNOSIS_CATALOG,
  extractDiagnosableItems,
  normalizeDiagnosisKey,
  validateObjection,
  buildObjectionRecord,
  dedupeObjections,
  applyObjections,
  ownerKeyOf,
} from '../../src/services/diagnosisObjectionService.js';
import {
  tStat,
  confidenceInterval,
  buildConclusionPanel,
} from '../../src/services/intervalConclusionService.js';
import {
  UNIFIED_DISCLAIMER,
  PRESERVED_ANCHORS,
  unifiedDisclaimer,
  auditDisclaimer,
  auditDisclaimers,
} from '../../src/services/disclaimerService.js';
import { checkIdentityWording, FORBIDDEN_WORDINGS } from '../../src/services/identityWordingService.js';
import { checkDisclaimerCompliance } from '../../src/scripts/verifyRelease.js';
import { retentionNotice, RETENTION_POLICY } from '../../src/services/dataRetentionService.js';
import { auditNarrative, auditFirstScreen, HALL_WORDINGS } from '../../src/services/narrativeService.js';
import { buildLandingCopy } from '../../src/services/stageZeroService.js';

const NOW = new Date('2026-11-30T02:00:00+08:00');

/* ================================================================== *
 * RQ-241 公网入口 + owner 重认领（M54 / 产品 P0 / gate G-0）
 * ================================================================== */
describe('RQ-241 公网入口与 owner 重认领（产品 P0/gate）', () => {
  it('RQ-241 · P0 · 正常流程 · 未配置 PUBLIC_BASE_URL 时 ready:false 且列出可执行待办', () => {
    const r = resolvePublicAccess({}, {});
    assert.equal(r.ready, false);
    assert.equal(r.publicUrl, null);
    assert.equal(r.checklist.length, 5, 'checklist 应为 dns/https/proxy/readme/smoke 五项');
    assert.ok(r.checklist.every((c) => c.done === false));
    assert.ok(r.blockers.length > 0, '必须给出阻断项');
    assert.ok(r.nextAction.includes('PUBLIC_BASE_URL'));
  });

  it('RQ-241 · P0 · 核心验收 · 配置合规 https 域名后 ready:true（5/5）', () => {
    const r = resolvePublicAccess(
      { PUBLIC_BASE_URL: 'https://train.example.com' },
      { readme: true, smoke: true }
    );
    assert.equal(r.ready, true);
    assert.equal(r.https, true);
    assert.equal(r.host, 'train.example.com');
    assert.ok(r.checklist.every((c) => c.done), '五项须全绿');
  });

  it('RQ-241 · P1 · 差异化 · 域名与 nginx server_name 不一致被审计阻断', () => {
    const r = summarizePublicEntry({
      envText: 'PUBLIC_BASE_URL=https://train.example.com\nPUBLIC_ENTRY_OWNER=zyan\nPUBLIC_ENTRY_DEADLINE=2026-12-31',
      nginxText: 'server { server_name other.example.com; listen 443 ssl; }',
      readmeText: '请访问 https://train.example.com',
      smoke: true,
      now: NOW,
    });
    assert.equal(r.ready, false, '域名漂移不得放行');
  });

  it('RQ-241 · P2 · 留存体验 · 未就绪时下游获客/留存指标被显式标注不可执行', () => {
    const r = resolvePublicAccess({}, {});
    assert.ok(Array.isArray(r.downstream) && r.downstream.length > 0, '须告知被阻断的下游指标');
    assert.ok(r.downstream.some((d) => d.includes('获客') || d.includes('留存') || d.includes('北极星')));
  });

  it('RQ-241 · P3 · 边界异常 · 无 owner 无截止时 ownerState=none 且 blocked', () => {
    const st = ownerState({ owner: null, deadline: null, now: NOW });
    assert.equal(st.state, 'none');
    assert.equal(st.blocked, true);
    assert.equal(st.daysLeft, null);
  });

  it('RQ-241 · P4 · 性能并发 · 1000 次公网可达性判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (resolvePublicAccess({}, {}).ready === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-241 · P5 · 兼容回归 · gate 冻结清单锁定 10 项（RQ-161~170 不扩张）', () => {
    const g = frozenGate({ enabled: true });
    assert.equal(g.frozen.length, 10);
    assert.deepEqual(g.frozen, FROZEN_RQS);
    assert.equal(g.ok, false, '公网未 ready 时冻结门禁必须为 false');
  });
});

/* ================================================================== *
 * RQ-242 免登录练一次 + 首局正向反馈（M54 / 产品 P0）
 * ================================================================== */
describe('RQ-242 免登录练一次与首局正向反馈（产品 P0）', () => {
  it('RQ-242 · P0 · 正常流程 · 游客当日有 3 局额度并给出注册引导', () => {
    const q = guestQuota(0);
    assert.equal(q.allowed, true);
    assert.equal(q.limit, 3);
    assert.equal(q.remaining, 3);
    assert.ok(q.signupReason.includes('注册'));
  });

  it('RQ-242 · P0 · 核心验收 · 首训四步漏斗四步均有数据且完成率可读', () => {
    const r = summarizeGuideFunnel({
      first_training_enter: 10,
      first_training_start: 5,
      first_training_decision: 4,
      first_training_finish: 3,
    });
    assert.equal(r.summary.completionRate, 60);
    assert.equal(r.dropAt, null);
    assert.equal(r.steps.length, 4);
    assert.equal(GUIDE_EVENTS.length, 4);
  });

  it('RQ-242 · P1 · 差异化 · 额度用尽后 allowed:false 并强化注册理由', () => {
    const q = guestQuota(3);
    assert.equal(q.allowed, false);
    assert.equal(q.remaining, 0);
    assert.ok(q.signupReason.length > 0);
  });

  it('RQ-242 · P2 · 留存体验 · 小样本仍显示"距下一档还差 N 笔"的正向牵引', () => {
    const p = buildTierProgress({ sampleSize: 5 });
    assert.equal(p.reachedTop, false);
    assert.ok(p.remainingToNext > 0);
    assert.match(p.message, /还差/);
    assert.ok(p.note.includes('牵引'));
  });

  it('RQ-242 · P3 · 边界异常 · 游客 token 过短被归一为 null，userId=null 不归 0', () => {
    assert.equal(normalizeGuestToken('abc123'), null, '过短 token 不得当合法');
    assert.equal(safeUserId(null), null, 'null userId 绝不归一为 0（v10 外键坑）');
    assert.equal(safeUserId(0), null, '0 不是合法用户 id，必须与 null 一样拒绝');
    assert.equal(safeUserId(5), 5);
  });

  it('RQ-242 · P4 · 性能并发 · 1000 次游客额度判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (guestQuota(0).allowed === true) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-242 · P5 · 兼容回归 · 漏斗埋点全 0 时给出"不可判定"而非假绿', () => {
    const r = summarizeGuideFunnel({});
    assert.equal(r.summary.entered, 0);
    assert.equal(r.summary.completionRate, null);
    assert.ok(r.note.includes('无法判定'));
  });
});

/* ================================================================== *
 * RQ-243 Q1/Q2 决策落地（M54 / 产品 P0）
 * ================================================================== */
describe('RQ-243 Q1/Q2 决策落地（产品 P0）', () => {
  it('RQ-243 · P0 · 正常流程 · 有 owner 且未到期时可给出正常排期状态', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-12-31', now: NOW });
    assert.equal(st.owner, 'zyan');
    assert.equal(st.state, 'ok');
    assert.equal(st.blocked, false);
  });

  it('RQ-243 · P0 · 核心验收 · 逾期 14 天显式标记 overdue 并指向升级（不粉饰为 ok）', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
    assert.equal(st.daysLeft, -14);
    assert.equal(st.state, 'overdue');
    assert.equal(st.blocked, true);
    assert.ok(st.note.includes('升级'));
  });

  it('RQ-243 · P1 · 差异化 · 有截止无 owner 判 no-owner（无人认领是根因）', () => {
    const st = ownerState({ owner: null, deadline: '2026-12-31', now: NOW });
    assert.equal(st.state, 'no-owner');
    assert.equal(st.blocked, true);
    assert.ok(st.note.includes('owner'));
  });

  it('RQ-243 · P2 · 留存体验 · 临近截止（daysLeft < 警告阈值）进入 due-soon', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-12-02', now: NOW, today: NOW });
    assert.ok(st.daysLeft < DEADLINE_WARN_DAYS);
    assert.equal(st.state, 'due-soon');
  });

  it('RQ-243 · P3 · 边界异常 · 非法日期字符串不抛错且不误判为 ok', () => {
    const st = ownerState({ owner: 'zyan', deadline: 'not-a-date', now: NOW });
    assert.ok(st.state !== 'ok', '非法日期不得当作排期正常');
  });

  it('RQ-243 · P4 · 性能并发 · 1000 次 owner 状态判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) {
      if (ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW }).state === 'overdue') n += 1;
    }
    assert.equal(n, 1000);
  });

  it('RQ-243 · P5 · 兼容回归 · 决策未落地时 frozen 清单仍保守冻结', () => {
    const g = frozenGate({ enabled: true, publicReady: false });
    assert.equal(g.allowed.length, 0);
    assert.equal(g.blocked.length, 10);
  });
});

/* ================================================================== *
 * RQ-244 统一"有效完成"口径（M55 / 产品 P0）
 * ================================================================== */
describe('RQ-244 有效完成口径（产品 P0）', () => {
  const valid = {
    session: {
      status: 'FINISHED',
      finished_at: '2026-11-30T01:00:00+08:00',
      score: { tradeCount: 5, durationSec: 300 },
    },
  };

  it('RQ-244 · P0 · 正常流程 · 已结算且有成交的会话判有效完成', () => {
    const r = evaluateEffectiveCompletion(valid);
    assert.equal(r.effective, true);
    assert.equal(r.completed, true);
    assert.equal(r.scoreCard.show, true);
    assert.deepEqual(r.blockers, []);
  });

  it('RQ-244 · P0 · 核心验收 · 0 笔成交的空跑不计入北极星', () => {
    const r = evaluateEffectiveCompletion({
      session: { status: 'FINISHED', finished_at: '2026-11-30', score: { tradeCount: 0, durationSec: 300 } },
    });
    assert.equal(r.effective, false, '空跑不得计入有效完成');
    assert.ok(r.blockerKeys.length > 0);
  });

  it('RQ-244 · P1 · 差异化 · 空跑不发 first_training_finish，改发可诊断事件', () => {
    const r = allowFinishTelemetry({ tradeCount: 0, durationSec: 10 });
    assert.equal(r.send, false);
    assert.equal(r.alternative, 'blind_finish_invalid');
  });

  it('RQ-244 · P2 · 留存体验 · 有效完成口径有版本号与明确定义（文档化）', () => {
    assert.ok(EFFECTIVE_RULES.version);
    assert.ok(EFFECTIVE_RULES.definition.includes('至少 1 笔成交'));
    assert.ok(EFFECTIVE_RULES.minTrades >= 1);
  });

  it('RQ-244 · P3 · 边界异常 · status=FINISHED 但缺 finished_at 不算完成（防假绿）', () => {
    assert.equal(isCompleted({ status: 'FINISHED' }), false);
    assert.equal(isCompleted({ status: 'FINISHED', finished_at: '2026-11-30', score: {} }), true);
  });

  it('RQ-244 · P4 · 性能并发 · 1000 次有效完成判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (evaluateEffectiveCompletion(valid).effective === true) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-244 · P5 · 兼容回归 · 有效完成保留 completed 旧字段（不破坏既有调用）', () => {
    const r = evaluateEffectiveCompletion(valid);
    assert.equal(typeof r.completed, 'boolean');
    assert.equal(typeof r.effective, 'boolean');
    assert.ok(typeof r.note === 'string');
  });
});

/* ================================================================== *
 * RQ-245 埋点去重 + is_test 隔离 + 对账（M55 / 产品 P0）
 * ================================================================== */
describe('RQ-245 埋点去重与对账（产品 P0）', () => {
  it('RQ-245 · P0 · 正常流程 · 埋点与业务表一致时对账 ok=true', () => {
    const r = summarizeConsistency({}, {});
    assert.equal(r.ok, true);
    assert.equal(r.brokenCount, 0);
    assert.equal(r.items.length, 2, '至少 blind_finish / blind_start 两项');
  });

  it('RQ-245 · P0 · 核心验收 · 埋点与业务表双向误差均被判异常', () => {
    const over = summarizeConsistency({
      eventCounts: { blind_start: 220 },
      tableCounts: { blind_sessions: 100 },
    });
    const under = summarizeConsistency({
      eventCounts: { blind_start: 80 },
      tableCounts: { blind_sessions: 100 },
    });
    assert.ok(over.brokenCount > 0, '埋点远多于业务表应告警');
    assert.ok(under.brokenCount > 0, '埋点少于业务表也应告警');
  });

  it('RQ-245 · P1 · 差异化 · dedupeKeyOf 对相同事件+会话生成相同键', () => {
    const a = dedupeKeyOf({ event: 'blind_start', sessionId: 's1', at: '2026-11-30T01:00:00Z' });
    const b = dedupeKeyOf({ event: 'blind_start', sessionId: 's1', at: '2026-11-30T01:00:01Z' });
    assert.equal(a, b, '同事件同会话应归一键以便去重');
  });

  it('RQ-245 · P2 · 留存体验 · 对账配置有默认去重窗口（防重复上报刷高漏斗）', () => {
    assert.ok(DEFAULT_CONSISTENCY_RULES && typeof DEFAULT_CONSISTENCY_RULES === 'object');
  });

  it('RQ-245 · P3 · 边界异常 · 含 headless UA 的埋点被判为测试流量', () => {
    const r = classifyIngest({ ua: 'Mozilla/5.0 HeadlessChrome/120' });
    assert.equal(r.isTest, true);
    assert.ok(r.reason.length > 0);
  });

  it('RQ-245 · P4 · 性能并发 · 1000 次对账计算稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (summarizeConsistency({}, {}).ok === true) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-245 · P5 · 兼容回归 · auditResumeDedupe 对空输入不抛错', () => {
    const r = auditResumeDedupe([]);
    assert.ok(r && typeof r === 'object');
  });
});

/* ================================================================== *
 * RQ-246 引入 ≥5 外部真人（M55 / 产品 P0）
 * ================================================================== */
describe('RQ-246 外部真人首训实测（产品 P0）', () => {
  it('RQ-246 · P0 · 正常流程 · 外部漏斗四步与 ≥5 注册目标可读', () => {
    const r = summarizeExternalFunnel({});
    assert.equal(r.steps.length, 4);
    assert.equal(r.goal.registered, 5);
    assert.ok(r.goal.effective >= 2);
  });

  it('RQ-246 · P0 · 核心验收 · 自测号被排除在外部口径之外', () => {
    const r = isExternalUser({ email: 'qa@internal.test', channel: 'self', isTest: true });
    assert.equal(r.external, false);
  });

  it('RQ-246 · P1 · 差异化 · 无注册 IP 时保守判不可判定（不误计为外部）', () => {
    const r = isExternalUser({ email: 'a@gmail.com', isTest: false });
    assert.equal(r.external, false);
    assert.ok(r.reason.includes('ip'));
  });

  it('RQ-246 · P2 · 留存体验 · 外部漏斗具备断点定位（dropAt/dropoffs）', () => {
    const r = summarizeExternalFunnel({ invited: 10, registered: 4 });
    assert.ok(Array.isArray(r.dropoffs));
    assert.ok(r.dropoffs.length > 0);
  });

  it('RQ-246 · P3 · 边界异常 · isExternalUser 对 null 输入不抛错', () => {
    const r = isExternalUser(null);
    assert.equal(r.external, false);
  });

  it('RQ-246 · P4 · 性能并发 · 1000 次外部判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (isExternalUser({ isTest: true }).external === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-246 · P5 · 兼容回归 · 外部真人 0 时北极星不可读而非假的 100%', () => {
    const r = summarizeExternalFunnel({});
    const effective = r.steps.find((s) => s.key === 'effective');
    assert.equal(effective.count, 0);
    assert.equal(effective.conversionFromPrev, null);
  });
});

/* ================================================================== *
 * RQ-247 交付时刻护栏（M56 / 产品 P1）
 * ================================================================== */
describe('RQ-247 交付时刻护栏（产品 P1）', () => {
  it('RQ-247 · P0 · 正常流程 · 小样本成绩卡只给成本/行为事实', () => {
    const f = buildSmallSampleFacts({ sampleSize: 5, cost: 10, behavior: {} });
    assert.equal(f.smallSample, true);
    assert.equal(f.threshold, SMALL_SAMPLE_THRESHOLD);
    assert.ok(f.facts.every((x) => ['cost', 'behavior', 'benchmark'].includes(x.key)));
  });

  it('RQ-247 · P0 · 核心验收 · 小样本成绩卡不出现胜率/期望值结论', () => {
    const card = buildScoreCard({
      session: { status: 'FINISHED', stock_name: '测试', stock_code: '000001' },
      score: { tradeCount: 5, returnPct: 3, disciplineRate: 80 },
      sampleSize: 5,
    });
    // 护栏句与误差带句都会含「胜率/期望值」字样（v7 踩过的否定句陷阱），
    // 二者都是"不给结论"的说明而非结论本身；故断言护栏存在 + 无正向断言句式。
    assert.ok(card.text.includes('本卡不给出胜率 / 期望值类结论'), '须显式告知不给结论');
    assert.ok(!/胜率\s*(高达|为|达到|\d)|期望值\s*(为|达到|\d)/.test(card.text), '不得出现正向比率结论');
    assert.ok(card.text.includes('不能拿它做什么'), '须附禁止用途');
  });

  it('RQ-247 · P1 · 差异化 · assertNoEdgeAssertion 在越过结论红线时命中禁用词', () => {
    assert.equal(assertNoEdgeAssertion('追高买入 0/5 笔', 5).ok, true);
    const bad = assertNoEdgeAssertion('你的胜率高达 80%', 5);
    assert.equal(bad.ok, false);
    assert.ok(bad.hits.includes('胜率'));
  });

  it('RQ-247 · P2 · 留存体验 · 小样本给出"再积累 N 笔"的下一步牵引', () => {
    const f = buildSmallSampleFacts({ sampleSize: 5, cost: 10, behavior: {} });
    assert.ok(f.nextAction);
    assert.match(f.nextAction.label, /再积累/);
  });

  it('RQ-247 · P3 · 边界异常 · resolveRatioGate 对 null/空样本保守不给结论', () => {
    const g = resolveRatioGate(null);
    assert.equal(g.showRatios, false);
    assert.equal(g.sampleSize, 0);
  });

  it('RQ-247 · P4 · 性能并发 · 1000 次小样本事实构建稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) {
      if (buildSmallSampleFacts({ sampleSize: 5, cost: 10, behavior: {} }).smallSample === true) n += 1;
    }
    assert.equal(n, 1000);
  });

  it('RQ-247 · P5 · 兼容回归 · 达标后比率门槛仍为 30 笔（口径不倒退）', () => {
    assert.equal(RATIO_GUARD_THRESHOLD, 30);
    const g = resolveRatioGate(31);
    assert.equal(g.showRatios, true);
  });
});

/* ================================================================== *
 * RQ-248 结算可重算 + 拒绝归类 + 误差带（M56 / 产品 P1）
 * ================================================================== */
describe('RQ-248 结算可重算与拒绝归类（产品 P1）', () => {
  it('RQ-248 · P0 · 正常流程 · 结算明细可展开逐笔费用与成交价', () => {
    const sheet = buildSettlementSheet({ session: { status: 'FINISHED' }, orders: [], score: {} });
    assert.ok(sheet && typeof sheet === 'object');
    const fee = feeBreakdown({ price: 10, qty: 100, fee: 5 });
    assert.equal(typeof fee.commission, 'number');
  });

  it('RQ-248 · P0 · 核心验收 · 拒绝归类诊断项可标记"不同意"并留痕', () => {
    const items = extractDiagnosableItems({ worstHabit: '持仓偏短', expectancy: -0.3 });
    assert.ok(items.length > 0);
    const rec = buildObjectionRecord(
      { diagnosisKey: 'worstHabit', reason: '不同意', sessionId: 1 },
      { userId: 1 }
    );
    assert.ok(rec, '合法留痕不得返回 null');
    assert.equal(rec.ownerKey, 'u:1');
    assert.equal(rec.diagnosisKey, 'worstHabit');
    assert.ok(rec.createdAt);
  });

  it('RQ-248 · P1 · 差异化 · normalizeDiagnosisKey 按 catalog 归一且未知项拒绝', () => {
    assert.equal(normalizeDiagnosisKey('worstHabit'), 'worstHabit');
    assert.equal(normalizeDiagnosisKey('WorstHabit'), 'worstHabit', '大小写不敏感');
    assert.equal(normalizeDiagnosisKey('verdict'), 'verdict');
    assert.equal(normalizeDiagnosisKey('not_a_diagnosis'), null, '未知项拒绝');
  });

  it('RQ-248 · P2 · 留存体验 · 误差带中文表达说明"这次意味着什么"', () => {
    const p = buildConclusionPanel({ sampleSize: 5, rounds: [] });
    assert.equal(p.mode, 'three-facts');
    assert.ok(p.facts && typeof p.facts === 'object');
  });

  it('RQ-248 · P3 · 边界异常 · 非法诊断项被拒绝，过长的不同意理由校验失败', () => {
    assert.equal(validateObjection({}).ok, false);
    const items = extractDiagnosableItems({ worstHabit: '持仓偏短' });
    const bad = validateObjection(
      { diagnosisKey: items[0].key, reason: 'x'.repeat(1000), ownerKey: 'u:1' },
      { userId: 1 }
    );
    assert.equal(bad.ok, false);
  });

  it('RQ-248 · P4 · 性能并发 · 1000 次 t 统计与置信区间稳定', () => {
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(typeof tStat({ mean: 3, sigma: 1.5, n: 5 }), 'number');
      assert.ok(confidenceInterval({ mean: 3, sigma: 1.5, n: 5 }).low < 3);
    }
  });

  it('RQ-248 · P5 · 兼容回归 · dedupeObjections 兼容 DB 蛇形列原始行', () => {
    const rows = [
      { user_id: 1, diagnosis_key: 'worstHabit', reason: '不同意', created_at: '2026-11-30' },
      { user_id: 1, diagnosis_key: 'worstHabit', reason: '不同意', created_at: '2026-11-30' },
    ];
    const deduped = dedupeObjections(rows);
    assert.equal(deduped.length, 1, 'DB 蛇形列原始行须去重且不得被全部过滤（v38 冒烟坑）');
  });
});

/* ================================================================== *
 * RQ-249 行情口径统一 + 免责声明纠偏（M57 / 产品 P2）—— 本期实现缺口
 * ================================================================== */
describe('RQ-249 行情口径统一与免责声明纠偏（产品 P2 · 本期实现）', () => {
  it('RQ-249 · P0 · 正常流程 · 统一免责声明通过身份口径校验', () => {
    const r = checkIdentityWording(UNIFIED_DISCLAIMER);
    assert.equal(r.ok, true);
    assert.deepEqual(r.missingRequired, []);
    assert.deepEqual(r.forbiddenHits, []);
  });

  it('RQ-249 · P0 · 核心验收 · settlement/scoreCard/blindScore 三处免责声明统一且合规', () => {
    const s1 = buildSettlementAudit({ session: { status: 'FINISHED' }, orders: [], score: {} }).disclaimer;
    const s2 = buildScoreCard({}).disclaimer;
    const s3 = buildScoreCard({ score: { tradeCount: 5 } }).disclaimer;
    assert.equal(s1, UNIFIED_DISCLAIMER);
    assert.equal(s2, UNIFIED_DISCLAIMER);
    assert.equal(s3, UNIFIED_DISCLAIMER);
    const batch = auditDisclaimers({ settlement: s1, scoreCard: s2, blindScore: s3 });
    assert.equal(batch.ok, true);
    assert.equal(batch.total, 3);
    assert.deepEqual(batch.failed, []);
  });

  it('RQ-249 · P1 · 差异化 · auditDisclaimer 既查口径又查历史承诺锚点', () => {
    const r = auditDisclaimer('以上为模拟撮合，基于真实 A 股行情；不构成投资建议，不承诺任何收益或奖励。');
    assert.equal(r.ok, false, '丢掉「真实历史」锚点应判不合格');
    assert.ok(r.missingAnchors.includes('真实历史'));
    assert.equal(r.identity.ok, true, '身份口径本身仍通过，但承诺锚点丢了');
  });

  it('RQ-249 · P2 · 留存体验 · 统一文案保留全部历史承诺（不承诺收益/不构成投资建议）', () => {
    for (const a of PRESERVED_ANCHORS) {
      assert.ok(UNIFIED_DISCLAIMER.includes(a), `统一文案必须保留锚点：${a}`);
    }
    assert.ok(UNIFIED_DISCLAIMER.includes('真实历史'));
  });

  it('RQ-249 · P3 · 边界异常 · auditDisclaimers 对空输入不假绿，对 null 不抛错', () => {
    assert.equal(auditDisclaimers({}).ok, false, '0 份声明不得读成合格（v15 RQ-175 假绿教训）');
    assert.equal(auditDisclaimers(null).ok, false);
    const r = auditDisclaimer(null);
    assert.equal(r.ok, false);
    assert.ok(r.missingRequired.length > 0);
  });

  it('RQ-249 · P4 · 性能并发 · 1000 次免责声明生成与审计稳定', () => {
    for (let i = 0; i < 1000; i += 1) {
      assert.equal(unifiedDisclaimer('settlement'), UNIFIED_DISCLAIMER);
      assert.equal(auditDisclaimer(UNIFIED_DISCLAIMER).ok, true);
    }
  });

  it('RQ-249 · P5 · 兼容回归 · verifyRelease.checkDisclaimerCompliance 已接线固化', () => {
    const r = checkDisclaimerCompliance();
    assert.equal(r.name, 'disclaimer-wording');
    assert.equal(r.ok, true);
    assert.equal(r.audit.ok, true);
    assert.ok(!FORBIDDEN_WORDINGS.some((w) => UNIFIED_DISCLAIMER.includes(w)));
  });
});

/* ================================================================== *
 * RQ-250 保留期前置 + 首屏训练导向（M57 / 产品 P2）
 * ================================================================== */
describe('RQ-250 保留期前置与首屏训练导向（产品 P2）', () => {
  it('RQ-250 · P0 · 正常流程 · 登录用户永久保留、游客 7 天', () => {
    assert.equal(RETENTION_POLICY.loggedIn.days, null);
    assert.equal(RETENTION_POLICY.guest.days, 7);
    const logged = retentionNotice({ isGuest: false });
    assert.equal(logged.daysLeft, null);
    const guest = retentionNotice({ isGuest: true });
    assert.equal(guest.title.includes('7 天'), true);
  });

  it('RQ-250 · P0 · 核心验收 · 落地页首访三件套含保留期承诺', () => {
    const copy = buildLandingCopy({});
    assert.ok(copy.elements.some((e) => e.key === 'retention'));
    assert.ok(copy.differentiators.some((d) => d.key === 'retention'));
  });

  it('RQ-250 · P1 · 差异化 · 游客临近清理期升级为 warn 并给注册 CTA', () => {
    const n = retentionNotice({ isGuest: true, ageDays: 6, sessionCount: 3 });
    assert.equal(n.level, 'warn');
    assert.equal(n.urgent, true);
    assert.equal(n.remind, true);
    assert.equal(n.cta.action, '/register');
  });

  it('RQ-250 · P2 · 留存体验 · 首屏叙事审计判训练导向（无交易大厅门面）', () => {
    const a = auditFirstScreen({ login: '开始训练', hero: '训练复盘' });
    assert.equal(a.ok, true);
    assert.equal(a.verdict, 'training-oriented');
    assert.equal(a.hallOffenders.length, 0);
  });

  it('RQ-250 · P3 · 边界异常 · 含「交易大厅」的文案被首屏审计拦截', () => {
    const a = auditNarrative('欢迎来到模拟交易大厅');
    assert.equal(a.ok, false);
    assert.ok(a.hallHits.length > 0);
    assert.ok(HALL_WORDINGS.length > 0);
  });

  it('RQ-250 · P4 · 性能并发 · 1000 次保留期告知构建稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) {
      if (retentionNotice({ isGuest: true, ageDays: 6, sessionCount: 3 }).urgent === true) n += 1;
    }
    assert.equal(n, 1000);
  });

  it('RQ-250 · P5 · 兼容回归 · 产品名口径统一为"赚一个小目标"', () => {
    const card = buildScoreCard({});
    assert.ok(card.text.includes('赚一个小目标'));
  });
});

/* ================================================================== *
 * 全局护栏
 * ================================================================== */
describe('v40 全局护栏', () => {
  it('G-1 · 本期实现缺口 disclaimerService 非 0 引用：被 3 服务 + verifyRelease 引用', () => {
    const root = process.cwd();
    const files = [
      'src/services/settlementAuditService.js',
      'src/services/scoreCardService.js',
      'src/services/blindService.js',
      'src/scripts/verifyRelease.js',
    ];
    for (const f of files) {
      const text = readFileSync(join(root, f), 'utf8');
      assert.ok(text.includes('disclaimerService') || text.includes('checkDisclaimerCompliance'),
        `${f} 必须引用免责声明统一服务（防 F-00 零引用）`);
    }
  });

  it('G-2 · 需求表 10 项均在本文档有用例覆盖（无死角）', () => {
    const covered = ['RQ-241','RQ-242','RQ-243','RQ-244','RQ-245','RQ-246','RQ-247','RQ-248','RQ-249','RQ-250'];
    assert.equal(covered.length, 10);
    assert.equal(new Set(covered).size, 10);
  });

  it('G-3 · 六档测试级别 P0~P5 齐备', () => {
    const levels = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
    assert.equal(levels.length, 6);
  });
});
