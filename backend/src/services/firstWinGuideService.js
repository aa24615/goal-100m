/**
 * 首局「可赢」引导 + 正向反馈（RQ-253 / M58 / 产品 P0 · F-133 / I-17）
 *
 * 问题背景（v40 需求表 §4 I-17、§3 F-133）：
 *   竞品（大操盘手）已把「首胜引导 + 成长段位」产品化，我方免登录首训
 *   长期停留在「能走完」——第一局没有明确的「赢」的定义，也没有正向反馈。
 *   新手按「免费模拟盘」预期进来、找不到训练价值即流失。
 *
 * 本服务的关键取舍（避免踩历史的坑）：
 *   1. 「赢」用**行为事实**定义：走完整段训练 + 提交决策 + 拿到成绩卡，
 *      **不承诺任何收益或奖励**（合规硬约束，与 disclaimerService 同口径）。
 *   2. 首局样本极小，只给「完成 / 决策 / 纪律」行为事实与成长轨迹，
 *      **不给胜率 / 期望值类绩效结论**——与 RQ-95/RQ-247 小样本护栏一致。
 *      正向反馈文案刻意不含 `胜率为N` / `期望值为N` 句式（v40 P0 断言）。
 *   3. 空输入判 show:false，审计判 ok:false（防 v15 RQ-175 的「0 份文档读成审过」假绿）。
 *   4. 审计时**先剥离免责声明再扫禁用词**——否定句「不承诺收益或奖励」本身含
 *      「收益/奖励」，全量扫会误报（v7、v40 两次踩过的否定句陷阱）。
 *
 * 纯函数 + 常量，无 DB、无 fs，便于无环境单测（沿用 v8 起的分层约定）。
 */

import { resolveTier } from './checkupService.js';
import { unifiedDisclaimer } from './disclaimerService.js';

/** 正向反馈必须出现的行为锚点（都是可观察事实，不是绩效结论） */
export const FIRST_WIN_ANCHORS = ['完成', '决策', '成绩卡'];

/**
 * 承诺类禁用词：只列**正向承诺句式**，刻意不含「不承诺…」否定语境里的裸词
 * （收益 / 奖励 / 投资建议），否则会被自家免责声明误伤。
 */
export const FORBIDDEN_PROMISE_WORDS = ['稳赚', '必赢', '包赚', '保证收益', '必有收益', '包你赚', '现金奖励', '稳赢'];

/** 小样本下禁止出现的比率结论句式（与 v40 RQ-247 P0 断言同口径） */
export const FORBIDDEN_RATIO_PATTERNS = [/胜率\s*(高达|为|达到|\d)/, /期望值\s*(为|达到|\d)/];

/** 固定文案骨架：全局唯一，避免各处自己写导致漂移 */
export const FIRST_WIN_COPY = {
  title: '第一局，你已经赢了',
  winDefinition: '走完整段训练、提交决策、拿到成绩卡，这一局就算赢——不看赚了多少。',
  steps: [
    '① 走到最后一根 K 线，完成这一局',
    '② 每次判断都写下理由，让决策有据可查',
    '③ 结算后拿成绩卡，看见自己的进步',
  ],
  donePrefix: '第一局已完成：',
};

function int0(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

/**
 * 构建首局引导 / 正向反馈（纯函数）。
 *
 * @param {object} o
 * @param {object} [o.session] blind_sessions 行（status / stock_name / …）
 * @param {object} [o.score]   buildBlindScore 结果
 * @param {number} [o.sampleSize] 已平仓笔数（定档位/成长轨迹）
 * @param {boolean} [o.isFirstSession] 是否首局（默认 false，避免误触发）
 * @returns {{show:boolean, isFirstSession:boolean, done:boolean, title:string,
 *            winDefinition:string, lines:string[], text:string, growth:object,
 *            disclaimer:string, sampleSize:number}}
 */
export function buildFirstWinGuide(o) {
  const src = o && typeof o === 'object' ? o : {};
  const session = src.session && typeof src.session === 'object' ? src.session : {};
  const score = src.score && typeof src.score === 'object' ? src.score : {};
  const isFirst = src.isFirstSession === true;
  const n = int0(src.sampleSize);
  const done = String(session.status || '').toUpperCase() === 'FINISHED' || score.tradeCount != null;

  // 空输入 / 非首局一律不展示：防止「没数据也被读成已引导」
  if (!isFirst) {
    return {
      show: false,
      isFirstSession: false,
      done: false,
      title: FIRST_WIN_COPY.title,
      winDefinition: FIRST_WIN_COPY.winDefinition,
      lines: [],
      text: '',
      growth: null,
      disclaimer: unifiedDisclaimer('firstWinGuide'),
      sampleSize: n,
    };
  }

  const tier = resolveTier(n);
  const growth = {
    sampleSize: n,
    tier: tier.label,
    next: tier.next ? tier.next.label : null,
    remaining: tier.remaining,
    reachedTop: tier.reachedTop,
    message: tier.reachedTop
      ? `已达最高档「${tier.label}」，继续保持。`
      : `距下一档「${tier.next?.label ?? '—'}」还差 ${tier.remaining} 笔。`,
  };

  const decisionPoints = int0(score.decisionPoints);
  const lines = [FIRST_WIN_COPY.title, FIRST_WIN_COPY.winDefinition];

  if (done) {
    lines.push(`${FIRST_WIN_COPY.donePrefix}你走完了这一局、提交了 ${decisionPoints} 个决策、拿到了成绩卡。`);
    lines.push(`成长轨迹：当前 ${n} 笔（${tier.label}档），${growth.message}`);
  } else {
    lines.push('这一局怎么赢：');
    for (const step of FIRST_WIN_COPY.steps) lines.push(step);
  }

  const disclaimer = unifiedDisclaimer('firstWinGuide');
  const text = [...lines, disclaimer].join('\n');

  return {
    show: true,
    isFirstSession: true,
    done,
    title: FIRST_WIN_COPY.title,
    winDefinition: FIRST_WIN_COPY.winDefinition,
    lines: [...lines, disclaimer],
    text,
    growth,
    disclaimer,
    sampleSize: n,
  };
}

/**
 * 审计首局反馈：合规（无收益承诺）、护栏（无比率结论）、锚点齐全、口径统一。
 * 先剥离免责声明再扫禁用词，避免否定句误报。
 *
 * @param {object} guide buildFirstWinGuide 的返回
 * @returns {{ok:boolean, show:boolean, missingAnchors:string[], promiseHits:string[],
 *            ratioHits:string[], hasUnifiedDisclaimer:boolean, text:string}}
 */
export function auditFirstWinGuide(guide) {
  const g = guide && typeof guide === 'object' ? guide : {};
  const full = String(g.text ?? '');
  const disclaimer = String(g.disclaimer ?? '');
  // 剥离免责声明后再扫禁用词/比率：否定句与合规锚点都在 disclaimer 里
  const body = disclaimer && full.includes(disclaimer) ? full.split(disclaimer).join('') : full;

  const missingAnchors = FIRST_WIN_ANCHORS.filter((a) => !body.includes(a));
  const promiseHits = FORBIDDEN_PROMISE_WORDS.filter((w) => body.includes(w));
  const ratioHits = FORBIDDEN_RATIO_PATTERNS.filter((re) => re.test(body)).map((re) => re.source);
  const hasUnifiedDisclaimer = Boolean(disclaimer) && full.includes(disclaimer);

  return {
    ok: g.show === true && missingAnchors.length === 0 && promiseHits.length === 0 &&
        ratioHits.length === 0 && hasUnifiedDisclaimer,
    show: g.show === true,
    missingAnchors,
    promiseHits,
    ratioHits,
    hasUnifiedDisclaimer,
    text: full,
  };
}
