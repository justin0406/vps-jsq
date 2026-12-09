/*
 * 状态编解码 + 汇率解析：纯函数，无 DOM，便于单测。
 *
 * 只做三件事：
 *   1. encodeState：把表单状态压成 URL hash（价格/日期不进查询串，避免落进任何服务端日志）；
 *   2. parseState：把 hash 还原成「经过校验」的字段，非法值一律丢弃，不猜、不回落默认值；
 *   3. rateFromErApi / rateFromEcb：把两家汇率源的响应解析成统一的 { rate, date, source }。
 *
 * 汇率口径：接口给的是 `1 CNY = x 外币`，我们要的是 `1 外币 = y CNY`，所以统一取倒数。
 */

export const RATE_SOURCE_ER_API = 'er-api';
export const RATE_SOURCE_ECB = 'ecb';

// hash 只放短键：链接要能直接贴进聊天框
export const HASH_FIELDS = {
    currency: 'c',
    price: 'p',
    rate: 'r',
    cycleDays: 'cy',
    tradeDate: 't',
    dueDate: 'd',
    premium: 'pm',
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const MAX_MONEY = 1e9;
const MAX_RATE = 1e6;

function isMoney(v) {
    return Number.isFinite(v) && v >= 0 && v <= MAX_MONEY;
}

function isRate(v) {
    return Number.isFinite(v) && v > 0 && v <= MAX_RATE;
}

// 只认真实的日历日：`2026-02-31` 会被 Date 滚到 3 月，必须回读比对
function isCalendarDate(value) {
    if (!DATE_RE.test(value)) return false;
    const d = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function readNumber(q, key) {
    const raw = q.get(key);
    if (raw === null || raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
}

export function encodeState(state) {
    const q = new URLSearchParams();
    for (const [field, key] of Object.entries(HASH_FIELDS)) {
        const raw = state[field];
        if (raw === undefined || raw === null) continue;
        const text = String(raw).trim();
        if (text === '') continue;
        q.set(key, text);
    }
    return q.toString();
}

export function parseState(hash, { currencies = [], cycles = [] } = {}) {
    const q = new URLSearchParams(String(hash || '').replace(/^#/, ''));
    const out = {};

    const currency = q.get('c');
    if (currency && CURRENCY_RE.test(currency) && (!currencies.length || currencies.includes(currency))) {
        out.currency = currency;
    }

    const price = readNumber(q, 'p');
    if (price !== null && isMoney(price)) out.price = price;

    const rate = readNumber(q, 'r');
    if (rate !== null && isRate(rate)) out.rate = rate;

    const cycleDays = readNumber(q, 'cy');
    if (cycleDays !== null && cycles.includes(cycleDays)) out.cycleDays = cycleDays;

    const tradeDate = q.get('t');
    if (tradeDate && isCalendarDate(tradeDate)) out.tradeDate = tradeDate;

    const dueDate = q.get('d');
    if (dueDate && isCalendarDate(dueDate)) out.dueDate = dueDate;

    const premium = readNumber(q, 'pm');
    if (premium !== null && isMoney(premium)) out.premium = premium;

    return out;
}

// 周期文案放在 JS 里：从 DOM 的 innerText 取，改版式就会静默改掉复制出去的内容
const CYCLE_LABELS = {
    30: '月付',
    90: '季付',
    180: '半年',
    365: '年付',
    730: '两年',
    1095: '三年',
};

export function cycleLabel(days) {
    return CYCLE_LABELS[days] || `${days} 天`;
}

function toIsoDay(value) {
    if (!value) return '';
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

export function rateFromErApi(json, base) {
    if (!json || json.result !== 'success' || !json.rates) return null;
    const quoted = json.rates[base];
    if (!isRate(quoted)) return null;
    return { rate: 1 / quoted, date: toIsoDay(json.time_last_update_utc), source: RATE_SOURCE_ER_API };
}

// ECB 参考价：日期是「上一个欧洲工作日」，且不含 TWD
export function rateFromEcb(json, base) {
    if (!json || !json.rates) return null;
    const quoted = json.rates[base];
    if (!isRate(quoted)) return null;
    const date = DATE_RE.test(json.date || '') ? json.date : '';
    return { rate: 1 / quoted, date, source: RATE_SOURCE_ECB };
}
