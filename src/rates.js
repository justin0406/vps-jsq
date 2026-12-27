/*
 * 汇率数据层：常量 + 双源取数（纯函数 + 可注入 fetch，无 DOM，便于单测）。
 *
 * 按源顺序取汇率，先成功先用：
 *   1. open.er-api.com：每日更新、覆盖全部币种（含 TWD），日期是 UTC 更新日；
 *   2. ECB（frankfurter）：欧洲央行工作日参考价，日期是「上一个欧洲工作日」，不含 TWD。
 * 两家都失败才抛错，错误里带上每一家的原因，方便判断是断网还是币种不支持。
 */
import { rateFromErApi, rateFromEcb } from './state.js';

export const API_URL = 'https://open.er-api.com/v6/latest/CNY';
// 汇率本地缓存时长（小时）。免费 API 一般每天更新一次，12h 足够。
export const RATE_CACHE_HOURS = 12;
// 用户手动刷新汇率次数上限（每 RATE_CACHE_HOURS 内）。防止误触刷爆免费 API 配额。
export const MANUAL_REFRESH_LIMIT = 2;
// 汇率源：主源覆盖全部币种（含 TWD）；ECB 作备份，日期是「上一个欧洲工作日」且不含 TWD。
export const RATE_API_ECB = (base) => `https://api.frankfurter.dev/v1/latest?base=CNY&symbols=${base}`;
export const RATE_SOURCE_LABEL = { 'er-api': 'er-api', ecb: 'ECB' };
export const RATE_SOURCE_HOST = {
    'er-api': 'open.er-api.com',
    ecb: 'api.frankfurter.dev',
};
export const RATE_FETCH_TIMEOUT_MS = 8000;

export async function fetchRate(base, options = {}) {
    const {
        fetchImpl = (...args) => fetch(...args),
        timeoutMs = RATE_FETCH_TIMEOUT_MS,
    } = options;

    if (base === 'CNY') {
        return { rate: 1, date: new Date().toISOString().slice(0, 10), source: 'CNY' };
    }

    const attempts = [
        { source: 'er-api', url: API_URL, parse: (json) => rateFromErApi(json, base) },
        { source: 'ecb', url: RATE_API_ECB(base), parse: (json) => rateFromEcb(json, base) }
    ];

    const failures = [];
    for (const attempt of attempts) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const response = await fetchImpl(attempt.url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const parsed = attempt.parse(await response.json());
            if (!parsed) throw new Error('该源无此币种报价');
            return parsed;
        } catch (error) {
            const reason = error && error.name === 'AbortError'
                ? `超时 ${timeoutMs}ms`
                : (error && error.message ? error.message : String(error));
            failures.push(`${attempt.source}: ${reason}`);
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error(failures.join(' / '));
}
