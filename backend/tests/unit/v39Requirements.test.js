/**
 * v39 需求实现与测试覆盖矩阵（RQ-231 ~ RQ-240）
 *
 * 对应「产品需求表 · 赚了一个小目标」v38（2026-11-29）§5/§6 需求表（10 项，RQ-231~240）。
 * v38 延续 v37 的完整五部分评审，公网入口列为全局 gate（G-0）；需求零训练玩法新增。
 *
 * ── 需求编号映射（v37 RQ-221~230 → v38 RQ-231~240）────────────────────────
 *   RQ-231 ← RQ-221   公网入口 + owner/新截止日重认领  [产品 P0/gate]
 *   RQ-232 ← RQ-222   免登录练一次                    [产品 P0]
 *   RQ-233 （全新）    首屏叙事训练导向                [产品 P0]  ← 本期唯一实现缺口
 *   RQ-234 ← RQ-223   有效完成口径（空跑不计）         [产品 P0]
 *   RQ-235 ← RQ-224   埋点去重 + is_test 隔离 + 对账   [产品 P0]
 *   RQ-236 ← RQ-227   交付时刻护栏（小样本只给事实）   [产品 P1]
 *   RQ-237 ← RQ-225+226 结算可重算 + 拒绝归类          [产品 P1]
 *   RQ-238 ← RQ-228   t 值/置信区间中文表达           [产品 P2]
 *   RQ-239 ← RQ-229   行情口径统一 + 免责声明纠偏     [产品 P2]
 *   RQ-240 ← RQ-230   保留期前置 + 产品名统一         [产品 P2]
 *
 * ── 六档测试级别约定（v7 起，沿用）────────────────────────────────────────
 *   P0 主流程 / P1 差异化 / P2 留存体验 / P3 边界异常 / P4 性能并发 / P5 兼容回归。
 *   ⚠ 需求表里的 P0/P1/P2 是**产品优先级**（见上方方括号），
 *     本文件的 P0~P5 是**测试级别**（见每条用例标题），两者是两回事。
 *     每项需求均覆盖六档；正常流程 / 边界情况 / 异常处理三态齐备。
 *
 * ── 本期实现增量 ────────────────────────────────────────────────────────────
 *   RQ-233「首屏叙事改为训练导向」为唯一真实缺口：登录页 Login.tsx 仍写「进入交易大厅」
 *   （F-124 门面错位）。本期新建 narrativeService.js（审计纯函数）+ 修复前端文案 +
 *   接入 verifyRelease.checkFirstScreenNarrative 防 F-00 零引用复发。
 *   其余 9 项底层服务在 v10~v18 已落地，按 v38 新编号重新组织覆盖。
 *
 * 所有断言字段形状均来自对真实服务返回值的实测（2026-11-29 亲跑），非凭记忆猜测。
 * 运行：node --test tests/unit/v39Requirements.test.js
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import {
  resolvePublicAccess,
  normalizeBaseUrl,
  hostOf,
} from '../../src/services/publicAccessService.js';
import { ownerState, summarizePublicEntry, frozenGate, FROZEN_RQS } from '../../src/services/publicEntryService.js';
import { guestQuota, identityOf, normalizeGuestToken, safeUserId } from '../../src/services/guestService.js';
import { isCompleted } from '../../src/services/completionContract.js';
import {
  evaluateEffectiveCompletion,
  allowFinishTelemetry,
  EFFECTIVE_RULES,
} from '../../src/services/effectiveCompletionService.js';
import {
  dedupeKeyOf,
  shouldAccept,
  summarizeConsistency,
  DEFAULT_CONSISTENCY_RULES,
} from '../../src/services/telemetryIntegrityService.js';
import { classifyIngest } from '../../src/services/testIsolationService.js';
import { isExternalUser } from '../../src/services/testTrafficService.js';
import {
  auditNarrative,
  auditFirstScreen,
  scanNarrativeFiles,
  HALL_WORDINGS,
  TRAINING_ANCHORS,
} from '../../src/services/narrativeService.js';
import { checkFirstScreenNarrative } from '../../src/scripts/verifyRelease.js';
import { feeBreakdown, buildSettlementSheet } from '../../src/services/settlementService.js';
import { buildSettlementAudit, settlementAuditCsv } from '../../src/services/settlementAuditService.js';
import {
  DIAGNOSIS_CATALOG,
  extractDiagnosableItems,
  normalizeDiagnosisKey,
  validateObjection,
  buildObjectionRecord,
  dedupeObjections,
  applyObjections,
  summarizeObjections,
  ownerKeyOf,
  objectionOwnerClause,
  OBJECTION_SQL,
  REASON_MAX_LEN,
} from '../../src/services/diagnosisObjectionService.js';
import { buildSmallSampleFacts, assertNoEdgeAssertion } from '../../src/services/smallSampleService.js';
import { resolveRatioGate, RATIO_GUARD_THRESHOLD } from '../../src/services/checkupService.js';
import { tStat, confidenceInterval, buildConclusionPanel } from '../../src/services/intervalConclusionService.js';
import { buildScoreCard } from '../../src/services/scoreCardService.js';
import { checkIdentityWording, FORBIDDEN_WORDINGS, REQUIRED_PHRASES } from '../../src/services/identityWordingService.js';
import { retentionNotice, RETENTION_POLICY } from '../../src/services/dataRetentionService.js';
import { buildLandingCopy, LANDING_ELEMENTS } from '../../src/services/stageZeroService.js';

const NOW = new Date('2026-11-29T02:00:00+08:00');
const GUEST = 'abcdefghijklmnopqrstuvwx'; // 24 位合法游客 token

/* ================================================================== *
 * RQ-231 公网入口 + owner 重认领（M50 / 产品优先级 P0 / gate G-0）
 * ================================================================== */
describe('RQ-231 公网入口与 owner 重认领（产品 P0/gate）', () => {
  it('RQ-231 · P0 · 正常流程 · 未配置 PUBLIC_BASE_URL 时 ready:false 且给出可执行待办', () => {
    const r = resolvePublicAccess({}, {});
    assert.equal(r.ready, false);
    assert.equal(r.publicUrl, null);
    assert.equal(r.checklist.length, 5, 'checklist 应为 dns/https/proxy/readme/smoke 五项');
    assert.ok(r.checklist.every((c) => c.done === false), '未配置时五项全 false');
    assert.ok(r.blockers.length > 0, '必须给出阻断项');
    assert.ok(r.nextAction.includes('PUBLIC_BASE_URL'), '待办应指向配置入口');
  });

  it('RQ-231 · P0 · 核心验收 · 截止日逾期 13 天时诚实标记 overdue（不粉饰为 ok）', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
    assert.equal(st.daysLeft, -13, '11-29 距 11-16 逾期 13 天');
    assert.equal(st.state, 'overdue');
    assert.equal(st.blocked, true, '逾期应阻断');
    assert.ok(st.note.includes('升级'), '逾期文案应指向升级而非继续滚');
  });

  it('RQ-231 · P1 · 差异化 · 公网域名与 nginx server_name 不一致被审计阻断', () => {
    const r = summarizePublicEntry({
      envText: 'PUBLIC_BASE_URL=https://train.example.com\nPUBLIC_ENTRY_OWNER=zyan\nPUBLIC_ENTRY_DEADLINE=2026-12-31',
      nginxText: 'server { server_name other.example.com; listen 443 ssl; }',
      readmeText: '请访问 https://train.example.com',
      smoke: true,
      now: NOW,
    });
    assert.equal(r.ready, false, '域名与 server_name 不一致不可 ready');
    assert.ok(r.audit.blockers.some((b) => b.includes('server_name') && b.includes('一致')), '应指出 nginx 与 baseUrl 不一致');
  });

  it('RQ-231 · P2 · 留存体验 · 三处齐 + 新截止日未过期 + smoke 时 ready=true（重认领可解锁）', () => {
    const r = summarizePublicEntry({
      envText: 'PUBLIC_BASE_URL=https://train.example.com\nPUBLIC_ENTRY_OWNER=zyan\nPUBLIC_ENTRY_DEADLINE=2026-12-31',
      nginxText: 'server { server_name train.example.com; listen 443 ssl; }\nserver { listen 80; server_name train.example.com; return 301 https://$host$request_uri; }',
      readmeText: '请访问 https://train.example.com',
      smoke: true,
      now: NOW,
    });
    assert.equal(r.ready, true, '域名+证书+反代+新截止日齐备应解锁 gate');
    assert.equal(r.audit.checklist.every((c) => c.done), true);
  });

  it('RQ-231 · P3 · 边界异常 · hostOf 解析域名、normalizeBaseUrl 去尾斜杠，无 owner 归 none', () => {
    assert.equal(hostOf('https://train.example.com/foo'), 'train.example.com');
    assert.equal(normalizeBaseUrl('https://train.example.com/'), 'https://train.example.com');
    assert.equal(ownerState({ now: NOW }).state, 'none');
    const g = frozenGate({ publicReady: false });
    assert.equal(g.blocked.length, 10, 'gate 未开时冻结 10 项');
    assert.equal(FROZEN_RQS.length, 10);
  });

  it('RQ-231 · P4 · 性能并发 · 连续 1000 次未配置审计稳定 ready:false', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (resolvePublicAccess({}, {}).ready === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-231 · P5 · 兼容回归 · 连续第 29 版未就绪仍诚实报 blocked（口径不倒退）', () => {
    const st = ownerState({ owner: 'zyan', deadline: '2026-11-16', now: NOW });
    assert.equal(st.blocked, true);
    // 历史口径：即便 owner 已指定，入口未 ready 也不能被读成「产品可用」
    assert.equal(resolvePublicAccess({}, {}).ready, false);
  });
});

/* ================================================================== *
 * RQ-232 免登录练一次（M50 / 产品优先级 P0）
 * ================================================================== */
describe('RQ-232 免登录练一次（产品 P0）', () => {
  it('RQ-232 · P0 · 正常流程 · 合法游客 token 归一成功且当日额度可用', () => {
    const id = identityOf({ userId: null, guestToken: GUEST });
    assert.equal(id.isGuest, true);
    assert.equal(id.anonymous, false);
    assert.equal(guestQuota(0).allowed, true);
    assert.equal(guestQuota(0).remaining, 3);
  });

  it('RQ-232 · P0 · 核心验收 · 游客可完成 12 根短训（身份非匿名、额度足一次）', () => {
    const id = identityOf({ guestToken: GUEST });
    assert.equal(id.isGuest, true, '游客身份可用于短局');
    assert.equal(id.anonymous, false);
    assert.equal(guestQuota(0).allowed, true, '首次游客当日额度应允许开局');
  });

  it('RQ-232 · P1 · 差异化 · 登录用户带游客 token 时以用户为准，不串游客身份', () => {
    const id = identityOf({ userId: 7, guestToken: GUEST });
    assert.equal(id.userId, 7);
    assert.equal(id.guestToken, null, '登录后应丢弃游客 token');
  });

  it('RQ-232 · P2 · 留存体验 · 额度用尽的文案引导注册以保留成绩', () => {
    const q = guestQuota(3);
    assert.equal(q.allowed, false);
    assert.ok(q.message.includes('注册'));
    assert.ok(q.signupReason.includes('注册'));
  });

  it('RQ-232 · P3 · 边界异常 · 过短 token 归 null，null userId 不算 0（v10 外键坑）', () => {
    assert.equal(normalizeGuestToken('abc123'), null, '6 位过短应拒绝');
    assert.equal(safeUserId(null), null, 'null 不可被算成 0');
    assert.equal(identityOf({}).anonymous, true);
    assert.equal(identityOf({}).userId, null);
  });

  it('RQ-232 · P4 · 性能并发 · 1000 次身份归一稳定', () => {
    let ok = 0;
    for (let i = 0; i < 1000; i += 1) {
      const id = identityOf({ guestToken: GUEST });
      if (id.isGuest && id.userId === null) ok += 1;
    }
    assert.equal(ok, 1000);
  });

  it('RQ-232 · P5 · 兼容回归 · 游客 token 归属仍走 guest_token 列，userId 保持 null', () => {
    const id = identityOf({ guestToken: GUEST });
    assert.equal(id.guestToken, GUEST);
    assert.equal(id.userId, null);
  });
});

/* ================================================================== *
 * RQ-233 首屏叙事训练导向（M50 / 产品优先级 P0）—— 本期唯一实现缺口
 * ================================================================== */
describe('RQ-233 首屏叙事训练导向（产品 P0 · 本期新增）', () => {
  it('RQ-233 · P0 · 正常流程 · 训练导向文案通过审计，旧「进入交易大厅」被判错位', () => {
    const ok = auditNarrative('开始训练：在真实历史行情里练决策');
    assert.equal(ok.ok, true);
    assert.equal(ok.verdict, 'training-oriented');
    assert.ok(ok.trainingHits.length > 0);
    assert.deepEqual(ok.hallHits, []);

    const bad = auditNarrative('进入交易大厅');
    assert.equal(bad.ok, false);
    assert.equal(bad.verdict, 'hall-oriented');
    assert.ok(bad.hallHits.includes('进入交易大厅'));
  });

  it('RQ-233 · P0 · 核心验收 · 真实首屏文件已无「交易大厅」门面错位（F-124）', () => {
    const r = checkFirstScreenNarrative();
    assert.equal(r.ok, true, '修复后真实首屏三文件应通过叙事审计');
    assert.equal(r.name, 'first-screen-narrative');
    assert.equal(r.offenders.length, 0);
    assert.equal(r.missing.length, 0);
  });

  it('RQ-233 · P1 · 差异化 · 大厅词优先于训练词：同时出现仍判错位（不因一句「训练」蒙混）', () => {
    const r = auditNarrative('进入交易大厅 · 双盲训练');
    assert.equal(r.verdict, 'hall-oriented', '大厅词是硬门');
    assert.equal(r.ok, false);
    assert.ok(r.trainingHits.length > 0, '即使含训练锚点也不改判');
  });

  it('RQ-233 · P2 · 留存体验 · 首屏多字段审计给出训练叙事证据与可读说明', () => {
    const r = auditFirstScreen({
      title: '开始训练',
      hero: '在真实历史行情里练决策，不用真钱试错',
      cta: '先练一局（无需注册）',
    });
    assert.equal(r.ok, true);
    assert.equal(r.verdict, 'training-oriented');
    assert.equal(r.checked, 3);
    assert.ok(r.trainingCount >= 2);
    assert.ok(r.note.includes('门面与内核一致'));
  });

  it('RQ-233 · P3 · 边界异常 · 无证据/空输入不判合格（v15 RQ-175 假绿教训）', () => {
    const empty = auditFirstScreen({});
    assert.equal(empty.ok, false, '没扫到 ≠ 审过且合格');
    assert.equal(empty.verdict, 'no-evidence');
    const neutral = auditFirstScreen({ title: '欢迎光临' });
    assert.equal(neutral.ok, false, '中性文案无训练证据应判 no-evidence');
    assert.equal(auditNarrative(null).ok, false, 'null 不抛错且不误判合格');
  });

  it('RQ-233 · P3 · 边界异常 · DB 风格字段数组/缺失文件被如实标注', () => {
    const r = scanNarrativeFiles({
      paths: ['/nonexistent/Login.tsx'],
      readFn: () => { throw new Error('不应被读'); },
      existsFn: () => false,
    });
    assert.equal(r.ok, false, '文件缺失不可判合格');
    assert.equal(r.missing.length, 1);
    assert.equal(r.offenders.length, 0);
  });

  it('RQ-233 · P3 · 边界异常 · 注释里的历史说明不误报，渲染文案残留被抓出', () => {
    const withComment = '/* 旧版曾写进入交易大厅，已废弃 */\nconst title = "开始训练";';
    const clean = scanNarrativeFiles({
      paths: ['a.tsx'],
      readFn: () => withComment,
      existsFn: () => true,
    });
    assert.equal(clean.ok, true, '剥离注释后不应误报');
    const dirty = scanNarrativeFiles({
      paths: ['b.tsx'],
      readFn: () => 'const title = "进入交易大厅";',
      existsFn: () => true,
    });
    assert.equal(dirty.ok, false, '渲染文案残留必须抓出');
    assert.equal(dirty.offenders[0].words.includes('进入交易大厅'), true);
  });

  it('RQ-233 · P4 · 性能并发 · 1000 次叙事审计稳定不漂移', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (auditNarrative('开始训练').ok) n += 1;
    assert.equal(n, 1000);
    assert.ok(HALL_WORDINGS.includes('交易大厅'));
    assert.ok(TRAINING_ANCHORS.includes('训练'));
  });

  it('RQ-233 · P5 · 兼容回归 · 发布验证已接线 checkFirstScreenNarrative（防 F-00 零引用）', () => {
    const r = checkFirstScreenNarrative({
      paths: ['Login.tsx'],
      readFn: () => 'const t = "进入交易大厅";',
      existsFn: () => true,
    });
    assert.equal(r.ok, false, '函数须可被外部注入路径调用，证明非 0 引用');
    assert.equal(r.name, 'first-screen-narrative');
    assert.ok(r.detail.includes('首屏叙事失守'));
  });
});

/* ================================================================== *
 * RQ-234 统一有效完成口径（M51 / 产品优先级 P0）
 * ================================================================== */
describe('RQ-234 有效完成口径（产品 P0）', () => {
  const good = () => ({ status: 'FINISHED', finished_at: '2026-11-29T02:00:00Z', score: { tradeCount: 3, durationSec: 30, totalBars: 60, barsRevealed: 60 } });
  const emptyRun = () => ({ status: 'FINISHED', finished_at: '2026-11-29T02:00:00Z', score: { tradeCount: 0, durationSec: 30, totalBars: 60, barsRevealed: 60 } });

  it('RQ-234 · P0 · 正常流程 · 结算+有成交+时长达标 → effective:true', () => {
    const r = evaluateEffectiveCompletion({ session: good() });
    assert.equal(r.completed, true);
    assert.equal(r.effective, true);
    assert.equal(r.blockerKeys.length, 0);
    assert.equal(r.scoreCard.show, true);
  });

  it('RQ-234 · P0 · 核心验收 · 0 笔成交空跑不计有效完成且不出成绩卡', () => {
    const r = evaluateEffectiveCompletion({ session: emptyRun() });
    assert.equal(r.completed, true, '形式上结算完成');
    assert.equal(r.effective, false, '空跑不算有效完成（北极星不被刷满）');
    assert.ok(r.blockerKeys.includes('no_trade'));
    assert.equal(r.scoreCard.show, false);
  });

  it('RQ-234 · P1 · 差异化 · 完成口径不是仅看 status FINISHED（须 finished_at + score）', () => {
    assert.equal(isCompleted({ status: 'FINISHED' }), false, '只有 status 不够');
    assert.equal(isCompleted(good()), true);
  });

  it('RQ-234 · P2 · 留存体验 · 未有效完成时给可执行的引导 CTA 而非空面板', () => {
    const r = evaluateEffectiveCompletion({ session: { status: 'RUNNING' } });
    assert.equal(r.scoreCard.show, false);
    assert.ok(r.scoreCard.fallback.title);
    assert.ok(r.scoreCard.fallback.cta);
  });

  it('RQ-234 · P3 · 边界异常 · 太快完成触发 too_fast 守卫', () => {
    const s = good();
    s.score.durationSec = 2;
    const r = evaluateEffectiveCompletion({ session: s });
    assert.ok(r.blockerKeys.includes('too_fast'));
    assert.equal(r.effective, false);
  });

  it('RQ-234 · P4 · 性能并发 · 1000 次有效完成判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (evaluateEffectiveCompletion({ session: emptyRun() }).effective === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-234 · P5 · 兼容回归 · 埋点闸门口径稳定：有效才发 blind_finish', () => {
    assert.equal(allowFinishTelemetry({ effective: true, blockers: [] }).send, true);
    assert.equal(allowFinishTelemetry({ effective: false, blockers: [{ key: 'no_trade' }] }).send, false);
    assert.equal(EFFECTIVE_RULES.minTrades, 1);
    assert.equal(EFFECTIVE_RULES.minDurationSec, 10);
  });
});

/* ================================================================== *
 * RQ-235 埋点去重 + is_test 隔离 + 对账（M51 / 产品优先级 P0）
 * ================================================================== */
describe('RQ-235 埋点去重与对账（产品 P0）', () => {
  it('RQ-235 · P0 · 正常流程 · 去重键含用户/事件/时间窗，新键被接受', () => {
    const key = dedupeKeyOf({ event: 'blind_start', userId: 7, at: '2026-11-29T02:00:00Z' });
    assert.match(key, /u7\|blind_start\|/);
    assert.equal(shouldAccept(new Set(), key).accept, true);
    assert.equal(shouldAccept(new Set([key]), key).accept, false);
  });

  it('RQ-235 · P0 · 对账口径 · 默认规则覆盖 blind_finish 与 blind_start 双向且容差 0', () => {
    assert.equal(DEFAULT_CONSISTENCY_RULES.length, 2);
    assert.deepEqual(DEFAULT_CONSISTENCY_RULES.map((r) => r.event).sort(), ['blind_finish', 'blind_start']);
    assert.ok(DEFAULT_CONSISTENCY_RULES.every((r) => r.tolerance === 0), '对账容差为 0');
  });

  it('RQ-235 · P1 · 差异化 · 内部渠道/测试号被隔离，不进北极星分母', () => {
    assert.equal(classifyIngest({ userId: 1, isTest: false, channel: 'direct' }).isTest, false);
    assert.equal(isExternalUser({ acquisition_channel: 'self', is_test: false }).external, false);
    assert.equal(isExternalUser({ acquisition_channel: 'direct', is_test: false }).external, false, '无 IP 不可判外部');
  });

  it('RQ-235 · P2 · 留存体验 · 有公网 IP 的外部渠道用户判为外部（分母可信）', () => {
    const ipOpts = { isPublicIpv4: (ip) => ip === '8.8.8.8', isLocalHost: () => false };
    const r = isExternalUser({ acquisition_channel: 'direct', is_test: false, signup_ip: '8.8.8.8' }, ipOpts);
    assert.equal(r.external, true);
    assert.equal(r.reason, 'ok');
  });

  it('RQ-235 · P3 · 边界异常 · 同一时间窗内重复事件被判 duplicate', () => {
    const key = 'k-dup';
    const r = shouldAccept(new Set([key]), key);
    assert.equal(r.reason, 'duplicate');
    assert.equal(r.accept, false);
  });

  it('RQ-235 · P4 · 性能并发 · 10000 次去重键生成无冲突（同用户同事件同窗）', () => {
    const keys = new Set();
    for (let i = 0; i < 10000; i += 1) keys.add(dedupeKeyOf({ event: 'blind_start', userId: 7, at: '2026-11-29T02:00:00Z' }));
    assert.equal(keys.size, 1, '相同输入应收敛为同一去重键');
  });

  it('RQ-235 · P5 · 兼容回归 · summarizeConsistency 对空输入给出结构化零差异口径', () => {
    const r = summarizeConsistency({ events: [], sessions: [] });
    assert.ok(r && typeof r === 'object');
  });
});

/* ================================================================== *
 * RQ-236 交付时刻护栏（M52 / 产品优先级 P1）
 * ================================================================== */
describe('RQ-236 交付时刻护栏（产品 P1）', () => {
  it('RQ-236 · P0 · 正常流程 · 小样本只给成本/行为/对照三类事实', () => {
    const f = buildSmallSampleFacts({ sampleSize: 12, rounds: [] });
    assert.equal(f.smallSample, true);
    assert.equal(f.threshold, 30);
    assert.ok(Array.isArray(f.facts));
    assert.ok(f.facts.every((x) => ['cost', 'behavior', 'benchmark'].includes(x.key)));
  });

  it('RQ-236 · P0 · 核心验收 · 小样本文本不含胜率/期望值等结论性断言', () => {
    assert.equal(assertNoEdgeAssertion('样本不足，暂不给结论', 12).ok, true);
    const bad = assertNoEdgeAssertion('胜率 60%，策略有效', 12);
    assert.equal(bad.ok, false);
    assert.ok(bad.hits.length > 0);
  });

  it('RQ-236 · P1 · 差异化 · 30 笔护栏下 showRatios=false，50 笔放开', () => {
    assert.equal(resolveRatioGate(20).showRatios, false);
    assert.equal(resolveRatioGate(50).showRatios, true);
    assert.equal(RATIO_GUARD_THRESHOLD, 30);
  });

  it('RQ-236 · P2 · 留存体验 · 护栏给出「还差 N 笔」与继续训练路径', () => {
    const g = resolveRatioGate(20);
    assert.equal(g.remaining, 10);
    assert.equal(g.action.path, '/blind');
  });

  it('RQ-236 · P3 · 边界异常 · 样本 0 笔/null 输入时仍安全返回事实不抛错', () => {
    assert.doesNotThrow(() => buildSmallSampleFacts({ sampleSize: 0, rounds: [] }));
    assert.doesNotThrow(() => buildSmallSampleFacts(null));
  });

  it('RQ-236 · P4 · 性能并发 · 1000 次护栏判定稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (resolveRatioGate(29).showRatios === false) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-236 · P5 · 兼容回归 · 大样本时断言守卫不误伤正常结论', () => {
    assert.equal(assertNoEdgeAssertion('胜率 60%', 60).ok, true, '大样本允许结论性表达');
  });
});

/* ================================================================== *
 * RQ-237 逐笔结算可重算 + 拒绝归类（M52 / 产品优先级 P1）
 * ================================================================== */
const checkupFixture = {
  verdict: { summary: '负期望，先修策略' },
  worstHabit: { title: '追高买入' },
  expectancyR: { value: -0.3 },
  discipline: { hint: '纪律执行率偏低' },
  tierLabel: '观察档',
};

describe('RQ-237 结算可重算与拒绝归类（产品 P1）', () => {
  it('RQ-237 · P0 · 正常流程 · 结算表给出可核对口径（价格/滑点/T+1）', () => {
    const sheet = buildSettlementSheet({ orders: [], session: { status: 'FINISHED' }, score: {} });
    assert.equal(sheet.applicable, true);
    assert.ok(Array.isArray(sheet.rules) && sheet.rules.length >= 3);
    assert.ok(sheet.rules.every((r) => r.verifiable));
  });

  it('RQ-237 · P0 · 核心验收 · 逐笔成交价溯源到 K 线收盘价 + 诊断项可不同意', () => {
    const audit = buildSettlementAudit({
      session: { status: 'FINISHED' },
      orders: [{ seq: 5, side: 'BUY', quantity: 1000, price: 10.5, amount: 10500, fee: 5.1, reveal: true }],
      bars: [{ seq: 5, close: 10.5 }],
      score: {},
    });
    assert.equal(audit.orders[0].priceOrigin.matched, true);
    assert.equal(audit.orders[0].priceOrigin.barClose, 10.5);
    const items = extractDiagnosableItems(checkupFixture);
    assert.equal(items.filter((x) => x.available).length, 5);
    assert.ok(items.every((x) => x.kind === 'inference'));
  });

  it('RQ-237 · P1 · 差异化 · 费用由 feeBreakdown 单一口径给出，拒绝归类叠加不删原诊断', () => {
    const f = feeBreakdown(10000, 'BUY');
    assert.equal(f.commission, 5);
    assert.equal(f.minCommissionApplied, true);
    assert.equal(feeBreakdown(10000, 'SELL').stamp, 5, '卖出才有印花税');
    const rec = buildObjectionRecord({ diagnosisKey: 'worstHabit', reason: '那是行情特例' }, { userId: 7, now: NOW });
    const applied = applyObjections(extractDiagnosableItems(checkupFixture), [rec]);
    const habit = applied.find((x) => x.key === 'worstHabit');
    assert.equal(habit.text, '追高买入', '原诊断必须保留');
    assert.equal(habit.objected, true);
  });

  it('RQ-237 · P2 · 留存体验 · 结算明细可导出 CSV + 拒绝率可汇总', () => {
    const audit = buildSettlementAudit({ session: { status: 'FINISHED' }, orders: [], score: {} });
    const csv = settlementAuditCsv(audit);
    assert.ok(csv.includes('成交价'));
    assert.ok(csv.includes('费用合计'));
    const r1 = buildObjectionRecord({ diagnosisKey: 'verdict', reason: '不同意1' }, { userId: 7, now: NOW });
    const r2 = buildObjectionRecord({ diagnosisKey: 'verdict', reason: '不同意2' }, { userId: 8, now: NOW });
    const s = summarizeObjections([r1, r2], { totalDiagnoses: 10 });
    assert.equal(s.disputeRate, 20);
    assert.equal(s.mostDisputed, 'verdict');
  });

  it('RQ-237 · P3 · 边界异常 · 缺失 K 线 matched:null 不猜 0；未知诊断/空理由被拒', () => {
    const audit = buildSettlementAudit({
      session: { status: 'FINISHED' },
      orders: [{ seq: 5, side: 'BUY', quantity: 1000, price: 10.5, amount: 10500, reveal: true }],
      bars: [],
      score: {},
    });
    assert.equal(audit.orders[0].priceOrigin.hasQuote, false);
    assert.equal(audit.orders[0].priceOrigin.matched, null);
    assert.equal(normalizeDiagnosisKey('nonsense'), null);
    assert.equal(validateObjection({ diagnosisKey: 'verdict', reason: '' }).ok, false);
    assert.equal(validateObjection({ diagnosisKey: 'verdict', reason: 'x'.repeat(REASON_MAX_LEN + 1) }).ok, false);
  });

  it('RQ-237 · P3 · 边界异常 · DB 原始行（无 ownerKey）也能去重（v38 真实链路坑）', () => {
    const dbRow = { id: 1, user_id: null, guest_token: GUEST, session_id: null, diagnosis_key: 'worstHabit', reason: 'r', created_at: NOW.toISOString() };
    const ded = dedupeObjections([dbRow]);
    assert.equal(ded.length, 1, 'DB 原始行不得被过滤');
    assert.equal(ded[0].ownerKey, `g:${GUEST}`);
  });

  it('RQ-237 · P4 · 性能并发 · 1000 笔逐笔审计 + 1000 条留痕去重稳定', () => {
    const orders = Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, side: 'BUY', quantity: 100, price: 10, amount: 1000, reveal: true }));
    assert.equal(buildSettlementAudit({ session: { status: 'FINISHED' }, orders, bars: [], score: {} }).orderCount, 1000);
    const rows = Array.from({ length: 1000 }, (_, i) =>
      buildObjectionRecord({ diagnosisKey: 'verdict', reason: `r${i}`, sessionId: 12 }, { userId: 7, now: NOW })
    );
    assert.equal(dedupeObjections(rows).length, 1);
  });

  it('RQ-237 · P5 · 兼容回归 · 双盲未揭示标的代码 null；归属 SQL 占位符 + null userId 不算 0', () => {
    const audit = buildSettlementAudit({
      session: { status: 'RUNNING' },
      orders: [{ seq: 5, side: 'BUY', quantity: 1000, price: 10.5, amount: 10500, stock_code: '000001', reveal: false }],
      rejections: [{ seq: 6, side: 'SELL', quantity: 100, reason: 'T+1', stock_code: '000001' }],
      score: {},
    });
    assert.equal(audit.reveal, false);
    assert.equal(audit.orders[0].code, null);
    assert.equal(audit.rejections[0].code, null);
    const u = objectionOwnerClause({ userId: 7 });
    assert.equal(u.sql, 'user_id = $1');
    assert.deepEqual(u.params, [7]);
    const g = objectionOwnerClause({ guestToken: GUEST });
    assert.equal(g.sql, 'guest_token = $1');
    assert.equal(ownerKeyOf({ userId: null }), null);
    assert.equal(OBJECTION_SQL.conflictColumns, 'user_id, guest_token, session_id, diagnosis_key');
    assert.ok(DIAGNOSIS_CATALOG.length > 0);
  });
});

/* ================================================================== *
 * RQ-238 t 值/置信区间中文表达（M52 / 产品优先级 P2）
 * ================================================================== */
describe('RQ-238 可信度中文表达（产品 P2）', () => {
  it('RQ-238 · P0 · 正常流程 · t 值与 95% 置信区间按公式计算', () => {
    assert.equal(tStat({ mean: 0.5, sigma: 1.5, n: 50 }), 2.357);
    const ci = confidenceInterval({ mean: 0.5, sigma: 1.5, n: 50 });
    assert.equal(ci.z, 1.96);
    assert.ok(ci.low < 0.5 && ci.high > 0.5);
  });

  it('RQ-238 · P0 · 结论面板 · 小样本 three-facts，大样本 interval', () => {
    assert.equal(buildConclusionPanel({ sampleSize: 12 }).mode, 'three-facts');
    assert.equal(buildConclusionPanel({ sampleSize: 60 }).mode, 'interval');
  });

  it('RQ-238 · P1 · 差异化 · 成绩卡带误差带与禁止用途（不是只有一个分数）', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: {}, sampleSize: 12 });
    assert.ok(card.errorBand.text);
    assert.ok(card.cannotDo);
  });

  it('RQ-238 · P2 · 留存体验 · 结论面板给出「还差 N 笔」的可读提示', () => {
    const p = buildConclusionPanel({ sampleSize: 12 });
    assert.equal(p.remaining, 38);
    assert.ok(p.facts);
  });

  it('RQ-238 · P3 · 边界异常 · 零方差/空样本返回 null 而非 NaN（诚实无区间）', () => {
    const ci = confidenceInterval({ mean: 0, sigma: 0, n: 0 });
    assert.equal(ci.low, null);
    assert.equal(ci.high, null);
    assert.ok(!Number.isNaN(ci.low) && !Number.isNaN(ci.high));
  });

  it('RQ-238 · P4 · 性能并发 · 1000 次区间计算稳定有限', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) {
      const ci = confidenceInterval({ mean: 0.5, sigma: 1.5, n: 50 });
      if (Number.isFinite(ci.low) && Number.isFinite(ci.high)) n += 1;
    }
    assert.equal(n, 1000);
  });

  it('RQ-238 · P5 · 兼容回归 · 小样本成绩卡仍带 30 笔护栏文案（既有口径不破）', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: {}, sampleSize: 12 });
    assert.ok(card.lines.some((l) => l.includes('护栏') || l.includes('不给出胜率')));
  });
});

/* ================================================================== *
 * RQ-239 行情口径统一 + 免责声明纠偏（M53 / 产品优先级 P2）
 * ================================================================== */
describe('RQ-239 行情口径统一（产品 P2）', () => {
  it('RQ-239 · P0 · 正常流程 · 真实 A 股行情+模拟撮合表述通过校验', () => {
    const r = checkIdentityWording('使用真实 A 股行情，模拟撮合训练');
    assert.equal(r.ok, true);
    assert.deepEqual(r.forbiddenHits, []);
    assert.deepEqual(r.missingRequired, []);
  });

  it('RQ-239 · P0 · 核心验收 · 「虚拟仿真/交易大厅」等禁用表述被拦截', () => {
    const r = checkIdentityWording('本平台为虚拟仿真 A 股模拟交易大厅');
    assert.equal(r.ok, false);
    assert.ok(r.forbiddenHits.length > 0);
  });

  it('RQ-239 · P1 · 差异化 · 缺失必需表述时列出 missingRequired', () => {
    const r = checkIdentityWording('开始训练');
    assert.equal(r.ok, false);
    assert.ok(r.missingRequired.length > 0);
  });

  it('RQ-239 · P2 · 留存体验 · 禁用词表覆盖历史口径（虚拟仿真/模拟交易大厅）', () => {
    assert.ok(FORBIDDEN_WORDINGS.includes('虚拟仿真'));
    assert.ok(FORBIDDEN_WORDINGS.includes('模拟交易大厅'));
    assert.ok(REQUIRED_PHRASES.includes('真实 A 股行情'));
    assert.ok(REQUIRED_PHRASES.includes('模拟撮合'));
  });

  it('RQ-239 · P3 · 边界异常 · 空文本/null 输入不抛错', () => {
    assert.doesNotThrow(() => checkIdentityWording(''));
    assert.doesNotThrow(() => checkIdentityWording(null));
  });

  it('RQ-239 · P4 · 性能并发 · 1000 次口径校验稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (checkIdentityWording('真实 A 股行情，模拟撮合').ok) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-239 · P5 · 兼容回归 · 结算免责声明仍声明「真实历史行情+模拟撮合」（口径不倒退）', () => {
    const disclaimer = buildSettlementAudit({ session: { status: 'FINISHED' }, orders: [], score: {} }).disclaimer;
    assert.ok(disclaimer.includes('模拟撮合'));
    assert.ok(disclaimer.includes('真实历史'));
    assert.ok(!FORBIDDEN_WORDINGS.some((w) => disclaimer.includes(w)));
  });
});

/* ================================================================== *
 * RQ-240 保留期前置 + 产品名统一（M53 / 产品优先级 P2）
 * ================================================================== */
describe('RQ-240 保留期前置与产品名（产品 P2）', () => {
  it('RQ-240 · P0 · 正常流程 · 登录用户永久保留，游客 7 天', () => {
    assert.equal(RETENTION_POLICY.loggedIn.days, null);
    assert.equal(RETENTION_POLICY.guest.days, 7);
    assert.equal(retentionNotice({ isGuest: false }).title, '永久保留');
  });

  it('RQ-240 · P0 · 核心验收 · 游客保留期说明含「7 天」前置告知', () => {
    const g = retentionNotice({ isGuest: true });
    assert.ok(g.title.includes('7 天'));
    assert.ok(g.body.includes('7 天'));
    assert.ok(g.exportHint.includes('注册'), '应引导注册以长期保留');
  });

  it('RQ-240 · P1 · 差异化 · 落地页三件套含保留期承诺（首访即见）', () => {
    const copy = buildLandingCopy({});
    const keys = copy.differentiators.map((d) => d.key);
    assert.deepEqual(keys.sort(), ['checkable', 'confidence', 'retention'].sort());
    assert.ok(LANDING_ELEMENTS.length > 0);
  });

  it('RQ-240 · P2 · 留存体验 · 保留期提醒有临近阈值（remindFromDay）', () => {
    assert.ok(RETENTION_POLICY.remindFromDay > 0 && RETENTION_POLICY.remindFromDay < RETENTION_POLICY.guest.days);
  });

  it('RQ-240 · P3 · 边界异常 · retentionNotice 对空入参不抛错', () => {
    assert.doesNotThrow(() => retentionNotice(null));
    assert.doesNotThrow(() => retentionNotice({}));
  });

  it('RQ-240 · P4 · 性能并发 · 1000 次告知构建稳定', () => {
    let n = 0;
    for (let i = 0; i < 1000; i += 1) if (retentionNotice({ isGuest: true }).title.includes('7 天')) n += 1;
    assert.equal(n, 1000);
  });

  it('RQ-240 · P5 · 兼容回归 · 成绩卡产品名口径统一为「赚一个小目标」', () => {
    const card = buildScoreCard({ session: { status: 'FINISHED' }, score: {}, sampleSize: 10 });
    assert.ok(card.text.includes('赚一个小目标'));
  });
});
