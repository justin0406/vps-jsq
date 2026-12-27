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

/*
 * 汇率归属：以 rateCurrency 为唯一真相。
 * 不属于当前币种（刚切币种、尚未拿到新汇率）时一律返回 0，
 * 绝不能拿旧币种残留在输入框里的汇率去算新币种金额。
 */
export function deriveRate({ currency, rateCurrency, rateIsManual, apiRate, apiRateBase, inputValue }) {
    if (!currency || rateCurrency !== currency) return 0;
    const raw = Number(inputValue);
    const inputRate = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (!rateIsManual && apiRateBase === currency && Number(apiRate) > 0) return Number(apiRate);
    return inputRate;
}

/*
 * 复制文案：premium / salePrice 由调用方传入「当前输入框里的值」，
 * 不再依赖上一次 calculate() 时留下的快照（用户只改溢价/总价时不会触发 calculate）。
 */
export function withQuoteFields(calc, { premiumRaw = '', saleRaw = '' } = {}) {
    if (!calc) return null;
    const premium = String(premiumRaw ?? '').trim();
    const salePrice = String(saleRaw ?? '').trim();
    return {
        ...calc,
        premium: premium === '' ? '0.00' : premium,
        salePrice,
    };
}

const COPY_SOURCE_LABEL = { 'er-api': 'er-api', ecb: 'ECB' };

export function formatRateMeta(meta) {
    if (!meta || !meta.source || meta.source === 'CNY') return '';
    const label = COPY_SOURCE_LABEL[meta.source] || meta.source;
    return meta.date ? `（${label} · ${meta.date}）` : `（${label}）`;
}

export function buildCopyMarkdown(calc) {
    const c = calc || {};
    const rate = Number(c.rate);
    // KRW 这类小汇率：4 位小数丢失精度，展示用 6 位有效数字
    const rateText = rate >= 0.01 ? rate.toFixed(4) : rate.toPrecision(6);
    const cnyPrice = (c.price * rate).toFixed(2);
    const salePrice = c.salePrice || c.valueCNY.toFixed(2);
    return `## 🐔 VPS 剩余价值
- 📅 交易日期：${c.tradeDate}
- 💹 外币汇率：1 ${c.currency} ≈ ${rateText} CNY${formatRateMeta(c.rateMeta)}
- 💰 续费价格：${c.price} ${c.currency}/${c.cycleText}（约 ${cnyPrice} 元）
- ⏳ 剩余天数：${c.days}天（${c.dueDate} 到期）
- 💎 剩余价值：${c.valueCNY.toFixed(2)}元（约 ${c.valueOrig.toFixed(2)} ${c.currency}）
- 🧾 溢价 / 总价：${c.premium}元 / ${salePrice}元`;
}
