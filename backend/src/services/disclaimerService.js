/**
 * RQ-249 行情口径统一 + 免责声明纠偏（P2 · F-125 / F-114 伴生问题）
 *
 * 问题背景（v38 留痕、v39 列为 RQ-249）：
 *   identityWordingService 要求对外口径含「真实 A 股行情」+「模拟撮合」两个事实锚点，
 *   但 settlementAudit / scoreCard / blindScore 三处生成的免责声明长期写
 *   「模拟训练成绩基于真实历史行情」「基于真实历史日线行情」，缺「真实 A 股行情」
 *   这一必需短语——自家合规校验器 checkIdentityWording 会把自家免责声明判为不合格。
 *
 * 本服务提供**唯一事实来源**的统一免责声明文案：
 *   - 同时含「真实 A 股行情」与「模拟撮合」→ 通过 checkIdentityWording；
 *   - 保留「真实历史 / 不构成投资建议 / 不承诺任何收益」→ 不破历史 P5 回归
 *     （v38 RQ-229 P5、v39 RQ-239 P5 断言 settlement 声明含「真实历史」「模拟撮合」）；
 *   - 不含任何 FORBIDDEN_WORDINGS（虚拟仿真 / 交易大厅…）。
 *
 * 纯函数 + 常量，无 DB、无 fs，便于无环境单测（沿用 v8 起的分层约定）。
 */

import { checkIdentityWording } from './identityWordingService.js';

/**
 * 统一口径 disclaimer：真实 A 股行情（含历史日线数据）+ 模拟撮合 + 合规三件套。
 *  Settlement / ScoreCard / BlindScore 三处必须共用这一份，避免再次漂移。
 */
export const UNIFIED_DISCLAIMER =
  '以上为模拟撮合，基于真实 A 股行情（真实历史日线数据）；不涉及任何真实证券业务，不构成投资建议，不承诺任何收益或奖励。';

/** 历史文案中必须保留的锚点：口径纠偏不能把过去承诺的「不承诺收益」等一起抹掉 */
export const PRESERVED_ANCHORS = ['真实历史', '模拟撮合', '不构成投资建议', '不承诺任何收益'];

/**
 * 取统一免责声明（保留 scene 参数以便调用方标注出处，文案本身全局唯一）。
 * @param {string} [_scene='generic'] 出处标识（settlement / scoreCard / blindScore …）
 * @returns {string}
 */
export function unifiedDisclaimer(_scene = 'generic') {
  return UNIFIED_DISCLAIMER;
}

/**
 * 审计一段免责声明：既过身份口径校验（真实 A 股行情 + 模拟撮合），
 * 又保留历史承诺锚点，且不含禁用词。
 *
 * @param {string} text
 * @returns {{ok:boolean, identity:object, missingAnchors:string[], forbiddenHits:string[], missingRequired:string[], text:string}}
 */
export function auditDisclaimer(text) {
  const t = String(text ?? '');
  const identity = checkIdentityWording(t);
  const missingAnchors = PRESERVED_ANCHORS.filter((a) => !t.includes(a));
  return {
    ok: identity.ok && missingAnchors.length === 0,
    identity,
    missingAnchors,
    forbiddenHits: identity.forbiddenHits,
    missingRequired: identity.missingRequired,
    text: t,
  };
}

/**
 * 批量审计多个出处的免责声明（防 F-00 零引用 / 口径漂移）。
 *
 * @param {Record<string,string>} surfaces 形如 { settlement: '...', scoreCard: '...' }
 * @returns {{ok:boolean, total:number, passed:number, failed:string[], results:object}}
 */
export function auditDisclaimers(surfaces = {}) {
  const src = surfaces && typeof surfaces === 'object' ? surfaces : {};
  const names = Object.keys(src);
  const results = {};
  const failed = [];
  for (const name of names) {
    const r = auditDisclaimer(src[name]);
    results[name] = r;
    if (!r.ok) failed.push(name);
  }
  return {
    ok: names.length > 0 && failed.length === 0,
    total: names.length,
    passed: names.length - failed.length,
    failed,
    results,
  };
}
