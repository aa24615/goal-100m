/**
 * RQ-233 首屏叙事导向审计（P0 · M50）
 *
 * 需求表 v38（2026-11-29）RQ-233 原话：
 *   「首屏叙事从『模拟交易大厅』改为训练导向」，验收标准
 *   「首屏文案体现『训练/复盘』而非『大厅/行情』」。
 *
 * 对应缺陷 F-124：首屏门面「A 股模拟交易大厅」与训练内核不符，
 * 新手按免费模拟盘预期进入，找不到训练价值即流失。
 *
 * 设计要点（与 identityWordingService 的分工）：
 *   - identityWordingService 管「行情性质口径」（真实 A 股 vs 虚拟仿真），
 *     扫描 README/免责声明；本服务管「产品叙事导向」（训练 vs 大厅/行情），
 *     扫描首屏渲染文案。两者互不替代。
 *   - 纯函数 + fs 注入，便于无环境单测；不持有路由与网络。
 *   - 与 v15 RQ-175 教训一致：无证据不判合格（空输入 ok=false），
 *     不能让「没扫到」变成「审过且合格」。
 */

import { readFileSync, existsSync } from 'node:fs';

/**
 * 大厅/行情终端导向的旧门面措辞——命中即判叙事错位。
 * 「进入交易大厅」是 2026-11-29 评审时 Login.tsx 仍残留的真实文案。
 */
export const HALL_WORDINGS = Object.freeze([
  '进入交易大厅',
  '模拟交易大厅',
  'A 股模拟交易大厅',
  'A股模拟交易大厅',
  '交易大厅',
  '行情大厅',
  '模拟炒股大厅',
]);

/** 训练/复盘导向锚点——至少命中一个才算「有训练叙事证据」 */
export const TRAINING_ANCHORS = Object.freeze([
  '训练',
  '复盘',
  '练决策',
  '练盘感',
  '逐根做决策',
  '执行纪律',
]);

/**
 * 审计单段文案的叙事导向（纯函数）。
 *
 * @param {string} text
 * @returns {{ok:boolean, verdict:string, hallHits:string[], trainingHits:string[], text:string}}
 *   verdict: training-oriented | hall-oriented | neutral
 */
export function auditNarrative(text) {
  const t = String(text ?? '');
  const hallHits = HALL_WORDINGS.filter((w) => t.includes(w));
  const trainingHits = TRAINING_ANCHORS.filter((w) => t.includes(w));
  // 大厅词优先：一段文案即使同时含「训练」，只要出现「交易大厅」仍判错位
  const verdict = hallHits.length > 0
    ? 'hall-oriented'
    : trainingHits.length > 0
      ? 'training-oriented'
      : 'neutral';
  return {
    ok: verdict === 'training-oriented',
    verdict,
    hallHits,
    trainingHits,
    text: t,
  };
}

/**
 * 审计首屏多字段文案（title/subtitle/cta/hero 等）。
 *
 * 判定规则：
 *   1. 任一字段命中大厅词 → ok=false（硬门，与 v15 RQ-175 假绿教训一致）；
 *   2. 至少一个字段命中训练锚点 → 有训练叙事证据；
 *   3. 无证据（空对象或全 neutral）→ ok=false，verdict=no-evidence，
 *      不能把「没扫到」当成「审过且合格」。
 *
 * @param {object} fields 形如 { title, subtitle, cta, hero }
 * @returns {{ok:boolean, verdict:string, checked:number, hallOffenders:object[], trainingCount:number, reasons:string[], note:string}}
 */
export function auditFirstScreen(fields = {}) {
  const src = fields && typeof fields === 'object' ? fields : {};
  const entries = Object.entries(src).map(([key, value]) => ({
    key,
    ...auditNarrative(value),
  }));
  const hallOffenders = entries.filter((e) => e.hallHits.length > 0);
  const trainingCount = entries.filter((e) => e.trainingHits.length > 0).length;
  const reasons = [];

  for (const e of hallOffenders) {
    reasons.push(`字段 ${e.key} 命中大厅导向措辞：${e.hallHits.join(' / ')}（F-124 门面错位）`);
  }
  if (trainingCount === 0) {
    reasons.push('首屏无「训练/复盘」叙事证据，无法证明门面与训练内核一致');
  }

  const verdict = hallOffenders.length > 0
    ? 'hall-oriented'
    : trainingCount > 0
      ? 'training-oriented'
      : 'no-evidence';
  const ok = reasons.length === 0;

  return {
    ok,
    verdict,
    checked: entries.length,
    hallOffenders,
    trainingCount,
    reasons,
    note: ok
      ? `首屏 ${entries.length} 个字段无大厅导向措辞，${trainingCount} 个字段含训练叙事，门面与内核一致。`
      : reasons.join(' '),
  };
}

/**
 * 剥离 JS/TS 源码的注释，避免历史说明注释里的禁词造成误报。
 * 行注释正则用 (^|[^:]) 前导，避免误伤 https:// 中的双斜杠。
 */
function stripComments(text) {
  return String(text ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * 扫描首屏源文件（前端 tsx/ts）的渲染文案是否残留大厅导向措辞。
 *
 * @param {object} o
 * @param {string[]} o.paths           待扫描文件绝对路径
 * @param {Function} [o.readFn]        readFileSync 注入
 * @param {Function} [o.existsFn]      existsSync 注入
 * @param {boolean} [o.includeComments] 是否连注释一起扫（默认 false，只看渲染文案）
 * @returns {{ok:boolean, checked:string[], offenders:object[], missing:string[], hits:object[]}}
 */
export function scanNarrativeFiles({
  paths = [],
  readFn = readFileSync,
  existsFn = existsSync,
  includeComments = false,
} = {}) {
  const targets = Array.isArray(paths) ? paths : [];
  const offenders = [];
  const missing = [];
  const checked = [];
  const hits = [];

  for (const p of targets) {
    if (!existsFn(p)) {
      missing.push(p);
      continue;
    }
    let raw = '';
    try {
      raw = String(readFn(p, 'utf8'));
    } catch {
      missing.push(p);
      continue;
    }
    checked.push(p);
    const text = includeComments ? raw : stripComments(raw);
    const found = HALL_WORDINGS.filter((w) => text.includes(w));
    if (found.length > 0) {
      const hit = { path: p, words: found };
      hits.push(hit);
      offenders.push(hit);
    }
  }

  // 文件缺失不判 ok——与 v15 教训一致：没扫到 ≠ 审过且合格
  return {
    ok: offenders.length === 0 && missing.length === 0,
    checked,
    missing,
    hits,
    offenders,
  };
}
