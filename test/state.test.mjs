import test from 'node:test';
import assert from 'node:assert/strict';
import {
    encodeState,
    parseState,
    cycleLabel,
    rateFromErApi,
    rateFromEcb,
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
