/**
 * 埋点写入侧隔离（RQ-263 / F-139）
 *
 * 问题根因（v41 §3 F-139，2026-12-08 实证）：
 *   `guest_training_*` / `blind_*` / `signup` 这些**服务端埋点**全部走
 *   `telemetryIntegrityService.trackOnce()`，而它的两条 INSERT 都不写 `is_test` 列，
 *   于是 `analytics_events.is_test` 落成 schema 默认的 FALSE。
 *   结果：集成测试同一秒密集注入的游客埋点（`user_id` 为空、`is_test=f`）与真人流量
 *   混进同一个漏斗——F-127 `blind_resume` 2.18:1 的老剧本在 `guest_training_*` 上重演。
 *
 * 对照：`analyticsService.track()`（前端 `/api/analytics/track` 上报）本来就在写入侧
 *   调 `classifyIngest` 判 `is_test`，但它的调用方也没传请求头/用户证据，等于判定形同虚设。
 *
 * 本模块把「从请求上下文提取判定证据」做成**纯函数**，让两条写入路径共用同一口径：
 *   - 不重复实现 classifyIngest 的判定规则（唯一事实来源仍是 testIsolationService）；
 *   - 纯函数无库依赖，可无库单测（v8 起的分层约定）；
 *   - 所有字段先判空，规避 `Number(null)===0` 同族坑（v10/v13/v45 三次复发）。
 */

import { classifyIngest, DEFAULT_TRAFFIC_SCOPE } from './testIsolationService.js';

/**
 * 从 Express 风格的 req（或等价对象）提取埋点判定证据（纯函数）。
 *
 * 只做形状归一与判空，不产生副作用、不查库。这样单测可以喂一个普通对象，
 * 集成链路则喂真实 req，两条路径走的是同一个判定函数。
 *
 * @param {object} [reqLike] req 或等价对象：{ headers, ip, socket, user, body }
 * @returns {{headers:object, ua:string, privateIp:boolean, user:object|null, body:object, isTest:boolean}}
 */
export function evidenceFromRequest(reqLike) {
  const r = reqLike && typeof reqLike === 'object' ? reqLike : {};
  const headers = r.headers && typeof r.headers === 'object' ? r.headers : {};
  const body = r.body && typeof r.body === 'object' ? r.body : {};
  const user = r.user && typeof r.user === 'object' ? r.user : null;

  // user-agent 大小写都可能（Node/fetch 常见小写，浏览器/代理可能大写），两种都取。
  const rawUa = headers['user-agent'] ?? headers['User-Agent'] ?? r.ua ?? '';
  const ua = String(rawUa ?? '');

  // 客户端 IP：优先 Express 还原后的 req.ip（trust proxy 已在 index.js 设置），
  // 退化为 socket 对端地址。::ffff:127.0.0.1 / ::1 都算本机。
  const rawIp = r.ip ?? r.socket?.remoteAddress ?? '';
  const ip = String(rawIp ?? '').trim();
  const privateIp = isLoopbackOrPrivate(ip);

  // 显式声明：客户端自报 x-test-mode:1，或 payload 里的 isTest 标记。
  const declared =
    String(headers['x-test-mode'] ?? headers['X-Test-Mode'] ?? '').trim() === '1' ||
    body.isTest === true ||
    r.isTest === true;

  return { headers, ua, privateIp, user, body, isTest: declared };
}

/**
 * 回环 / 私网 / 链路本地地址判定（纯函数）。
 *
 * 复用 publicAccessService 的内网段口径（10/8、172.16/12、192.168/16、169.254/16），
 * 额外覆盖 IPv4-mapped IPv6 回环 `::ffff:127.0.0.1` 与 `::1`——Express 在双栈监听下
 * 会把本机连接报成这两种形态，集成测试走 createApp + fetch 命中的正是它们。
 *
 * @param {string} ip
 * @returns {boolean} 本机/内网来源返回 true；空值、非法值、公网、IPv6 全局地址返回 false
 */
export function isLoopbackOrPrivate(ip) {
  const s = String(ip ?? '').trim().toLowerCase();
  if (!s) return false;
  if (s === '::1' || s === 'localhost' || s === 'unknown') return true;
  // IPv4-mapped IPv6：::ffff:127.0.0.1 → 取后半段再判
  const mapped = s.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  const v4 = mapped ? mapped[1] : s;
  const m = v4.match(/^(\d{1,3})\.(\d{1,3})\./);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * 对一条埋点写入给出 is_test 判定（纯函数，唯一判定入口）。
 *
 * 复用 classifyIngest 作为唯一事实来源——这里不复制它的规则，
 * 只把证据对象喂进去，并把结果归一成写入侧需要的形状。
 *
 * @param {object} [evidence] evidenceFromRequest 的输出，或等价对象
 * @returns {{isTest:boolean, reason:string, source:string}}
 */
export function isTestIngestOf(evidence) {
  const e = evidence && typeof evidence === 'object' ? evidence : {};
  return classifyIngest({
    isTest: e.isTest === true,
    headers: e.headers || {},
    ua: e.ua || '',
    privateIp: e.privateIp === true,
    user: e.user || null,
    body: e.body || {},
  });
}

/**
 * 一步到位：从 req 到写入所需的 is_test 证据对象。
 * 供 `trackOnce(..., { evidence: ingestEvidenceOf(req) })` 与前端上报共用。
 *
 * @returns {{isTest:boolean, headers:object, ua:string, privateIp:boolean, user:object|null, verdict:object}}
 */
export function ingestEvidenceOf(reqLike) {
  const evidence = evidenceFromRequest(reqLike);
  const verdict = isTestIngestOf(evidence);
  return { ...evidence, verdict, isTest: verdict.isTest };
}

export default {
  evidenceFromRequest,
  isLoopbackOrPrivate,
  isTestIngestOf,
  ingestEvidenceOf,
  DEFAULT_TRAFFIC_SCOPE,
};
