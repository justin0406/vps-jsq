import test from 'node:test';
import assert from 'node:assert/strict';
import {
    encodeState,
    parseState,
    cycleLabel,
    rateFromErApi,
    rateFromEcb,
    deriveRate,
    withQuoteFields,
    buildCopyMarkdown,
    RATE_SOURCE_ECB,
    RATE_SOURCE_ER_API,
} from '../src/state.js';

const CURRENCIES = ['CNY', 'USD', 'EUR', 'GBP', 'JPY', 'KRW', 'AUD', 'HKD', 'TWD', 'CAD', 'SGD'];
const CYCLES = [30, 90, 180, 365, 730, 1095];

const full = {
    currency: 'USD',
    price: '99',
    rate: '7.1234',
    cycleDays: 365,
    tradeDate: '2026-08-23',
    dueDate: '2026-11-27',
    premium: '10',
};

test('encodeState：只写入有值的字段，顺序稳定', () => {
    assert.equal(
        encodeState(full),
        'c=USD&p=99&r=7.1234&cy=365&t=2026-08-23&d=2026-11-27&pm=10'
    );
    assert.equal(encodeState({ currency: 'CNY', price: '' }), 'c=CNY');
    assert.equal(encodeState({}), '');
});

test('parseState：往返一致', () => {
    assert.deepEqual(parseState(`#${encodeState(full)}`, { currencies: CURRENCIES, cycles: CYCLES }), {
        currency: 'USD',
        price: 99,
        rate: 7.1234,
        cycleDays: 365,
        tradeDate: '2026-08-23',
        dueDate: '2026-11-27',
        premium: 10,
    });
});

test('parseState：非法字段一律丢弃，不抛错', () => {
    const parsed = parseState('#c=usd&p=-1&r=0&cy=31&t=2026-02-31&d=oops&pm=abc', {
        currencies: CURRENCIES,
        cycles: CYCLES,
    });
    assert.deepEqual(parsed, {});
});

test('parseState：未知币种/周期被拒（选项表是唯一真相）', () => {
    assert.deepEqual(parseState('#c=XXX&cy=45', { currencies: CURRENCIES, cycles: CYCLES }), {});
    // 不传选项表时只做格式校验
    assert.equal(parseState('#c=XXX').currency, 'XXX');
});

test('parseState：0 价格与空串区别对待', () => {
    assert.equal(parseState('#p=0').price, 0);
    assert.equal('price' in parseState('#p='), false);
    assert.equal('price' in parseState('#p=%20'), false);
});

test('parseState：换行/空白 hash 不炸', () => {
    assert.deepEqual(parseState(''), {});
    assert.deepEqual(parseState('#'), {});
    assert.deepEqual(parseState('#c=USD&unknown=1'), { currency: 'USD' });
});

test('cycleLabel：已知周期取中文，未知按天兜底', () => {
    assert.equal(cycleLabel(30), '月付');
    assert.equal(cycleLabel(365), '年付');
    assert.equal(cycleLabel(1095), '三年');
    assert.equal(cycleLabel(45), '45 天');
});

test('rateFromErApi：取倒数并保留取数日', () => {
    const json = {
        result: 'success',
        time_last_update_utc: 'Wed, 09 Dec 2026 00:02:32 +0000',
        rates: { CNY: 1, USD: 0.1404 },
    };
    const got = rateFromErApi(json, 'USD');
    assert.equal(got.source, RATE_SOURCE_ER_API);
    assert.equal(got.date, '2026-12-09');
    assert.equal(got.rate.toFixed(4), (1 / 0.1404).toFixed(4));
});

test('rateFromErApi：失败态/缺币种/脏数据返回 null', () => {
    assert.equal(rateFromErApi({ result: 'error', rates: { USD: 0.14 } }, 'USD'), null);
    assert.equal(rateFromErApi({ result: 'success', rates: { EUR: 0.14 } }, 'USD'), null);
    assert.equal(rateFromErApi({ result: 'success', rates: { USD: 0 } }, 'USD'), null);
    assert.equal(rateFromErApi({ result: 'success', rates: { USD: 'x' } }, 'USD'), null);
    assert.equal(rateFromErApi(null, 'USD'), null);
});

test('rateFromEcb：日期用接口给的参考日，来源标记为 ecb', () => {
    const got = rateFromEcb({ amount: 1, base: 'CNY', date: '2026-12-08', rates: { USD: 0.14985 } }, 'USD');
    assert.equal(got.source, RATE_SOURCE_ECB);
    assert.equal(got.date, '2026-12-08');
    assert.equal(got.rate.toFixed(6), (1 / 0.14985).toFixed(6));
});

test('rateFromEcb：不含 TWD 时返回 null（交给主源或手填）', () => {
    assert.equal(rateFromEcb({ date: '2026-12-08', rates: { USD: 0.14985 } }, 'TWD'), null);
});

test('deriveRate：汇率归属以 rateCurrency 为唯一真相，切币种窗口期一律返回 0', () => {
    const base = { currency: 'USD', rateCurrency: 'USD', rateIsManual: false, apiRate: 7.1234, apiRateBase: 'USD' };
    // 自动汇率：API 原始精度优先于输入框展示值
    assert.equal(deriveRate({ ...base, inputValue: '7.0000' }), 7.1234);
    // 手动汇率：用输入框的值，不再被 API 值覆盖
    assert.equal(deriveRate({ ...base, rateIsManual: true, inputValue: '7.5' }), 7.5);
    // 刚切到 EUR 但 rateCurrency 仍是 USD/空：输入框里残留的 7.1234 不能当 EUR 汇率
    assert.equal(deriveRate({ ...base, currency: 'EUR', inputValue: '7.1234' }), 0);
    assert.equal(deriveRate({ ...base, currency: 'EUR', rateCurrency: '', inputValue: '7.1234' }), 0);
    // 归属正确但输入为空且无 API 值 → 0
    assert.equal(deriveRate({ ...base, rateIsManual: true, inputValue: '' }), 0);
    assert.equal(deriveRate({ ...base, apiRate: 0, inputValue: '' }), 0);
    // 非法的输入框值不参与计算
    assert.equal(deriveRate({ ...base, rateIsManual: true, inputValue: '-3' }), 0);
});

const calcBase = {
    price: 10,
    currency: 'USD',
    rate: 7.2,
    days: 100,
    valueCNY: 20,
    valueOrig: 20 / 7.2,
    cycleText: '年付',
    rateMeta: { date: '2026-12-09', source: RATE_SOURCE_ER_API },
    premium: '0.00',
    salePrice: '',
    tradeDate: '2026-12-27',
    dueDate: '2027-01-01',
};

test('buildCopyMarkdown：改价后总价/剩余价值跟随最新计算结果', () => {
    const md = buildCopyMarkdown({
        ...calcBase,
        valueCNY: 50,
        valueOrig: 50 / 7.2,
        premium: '10.00',
        salePrice: '60.00',
    });
    assert.match(md, /1 USD ≈ 7\.2000 CNY（er-api · 2026-12-09）/);
    assert.match(md, /续费价格：10 USD\/年付（约 72\.00 元）/);
    assert.match(md, /剩余价值：50\.00元（约 6\.94 USD）/);
    assert.match(md, /溢价 \/ 总价：10\.00元 \/ 60\.00元/);
});

test('withQuoteFields + buildCopyMarkdown：只改溢价/只填溢价时用实时输入值', () => {
    // 用户只输入溢价 10：syncQuoteFields 会把总价联动为 剩余价值 20 + 10 = 30.00
    const onlyPremium = buildCopyMarkdown(withQuoteFields(calcBase, { premiumRaw: '10', saleRaw: '30.00' }));
    assert.match(onlyPremium, /溢价 \/ 总价：10元 \/ 30\.00元/);
    assert.doesNotMatch(onlyPremium, /0\.00元 \/ 剩余价值/);
});

test('withQuoteFields + buildCopyMarkdown：只填总价时用联动后的溢价与总价', () => {
    // 用户只输入总价 50：syncQuoteFields 反推溢价 30.00
    const onlySale = buildCopyMarkdown(withQuoteFields(calcBase, { premiumRaw: '30.00', saleRaw: '50' }));
    assert.match(onlySale, /溢价 \/ 总价：30\.00元 \/ 50元/);
});

test('withQuoteFields：溢价为空回落 0.00、总价为空回落剩余价值；null 不进文案', () => {
    const empty = buildCopyMarkdown(withQuoteFields(calcBase, { premiumRaw: '  ', saleRaw: '' }));
    assert.match(empty, /溢价 \/ 总价：0\.00元 \/ 20\.00元/);
    assert.equal(withQuoteFields(null, { premiumRaw: '1', saleRaw: '2' }), null);
});

test('buildCopyMarkdown：KRW 小汇率用 6 位有效数字，无 meta 时不带取数日', () => {
    const md = buildCopyMarkdown({
        ...calcBase,
        currency: 'KRW',
        rate: 0.0051234,
        rateMeta: null,
        premium: '0',
        salePrice: '20.00',
    });
    assert.match(md, /1 KRW ≈ 0\.00512340 CNY\n/);
    assert.doesNotMatch(md, /CNY（/);
});
