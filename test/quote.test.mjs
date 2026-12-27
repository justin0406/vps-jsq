import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMoney, deriveQuoteValues } from '../src/quote.js';

test('formatMoney：有限数字保留两位，非有限值返回空串', () => {
    assert.equal(formatMoney(0), '0.00');
    assert.equal(formatMoney(130.5), '130.50');
    assert.equal(formatMoney(-5), '-5.00');
    assert.equal(formatMoney(NaN), '');
    assert.equal(formatMoney(undefined), '');
});

test('deriveQuoteValues：编辑总价时反推溢价，formatActive 才回写总价', () => {
    const base = { quoteLastEdited: 'sale', remainingValueCNY: 120, premiumRaw: '180.00', saleRaw: '200' };
    assert.deepEqual(deriveQuoteValues(base), {
        premiumValue: '80.00',
        saleValue: undefined,
        premiumTone: 80,
        saleNeutral: false,
    });
    assert.deepEqual(deriveQuoteValues({ ...base, formatActive: true }), {
        premiumValue: '80.00',
        saleValue: '200.00',
        premiumTone: 80,
        saleNeutral: false,
    });
});

test('deriveQuoteValues：编辑总价但输入非法/为空 → 清空溢价并标中性', () => {
    for (const saleRaw of ['', 'abc']) {
        const out = deriveQuoteValues({
            quoteLastEdited: 'sale',
            remainingValueCNY: 120,
            premiumRaw: '80.00',
            saleRaw,
        });
        assert.equal(out.premiumValue, '');
        assert.equal(out.saleValue, undefined);
        assert.ok(Number.isNaN(out.premiumTone));
        assert.equal(out.saleNeutral, true);
    }
});

test('deriveQuoteValues：编辑溢价时正向算总价；formatActive 才回写溢价', () => {
    const base = { quoteLastEdited: 'premium', remainingValueCNY: 120, premiumRaw: '10', saleRaw: '' };
    assert.deepEqual(deriveQuoteValues(base), {
        premiumValue: undefined,
        saleValue: '130.00',
        premiumTone: 10,
        saleNeutral: false,
    });
    assert.deepEqual(deriveQuoteValues({ ...base, premiumRaw: '10.5', formatActive: true }), {
        premiumValue: '10.50',
        saleValue: '130.50',
        premiumTone: 10.5,
        saleNeutral: false,
    });
    // 负溢价：总价低于剩余价值，色调标负
    assert.deepEqual(deriveQuoteValues({ ...base, premiumRaw: '-5' }), {
        premiumValue: undefined,
        saleValue: '115.00',
        premiumTone: -5,
        saleNeutral: false,
    });
});

test('deriveQuoteValues：溢价为 0 → 总价等于剩余价值且标中性', () => {
    const out = deriveQuoteValues({
        quoteLastEdited: 'premium',
        remainingValueCNY: 120,
        premiumRaw: '0',
        saleRaw: '999',
    });
    assert.equal(out.saleValue, '120.00');
    assert.equal(out.premiumTone, 0);
    assert.equal(out.saleNeutral, true);
    assert.equal(out.premiumValue, undefined);
});

test('deriveQuoteValues：溢价为空 → 清空总价且不写回溢价；非法溢价 → 清空总价标中性', () => {
    assert.deepEqual(deriveQuoteValues({
        quoteLastEdited: 'premium',
        remainingValueCNY: 120,
        premiumRaw: '',
        saleRaw: '999',
    }), { premiumValue: undefined, saleValue: '', premiumTone: 0, saleNeutral: true });

    const bad = deriveQuoteValues({
        quoteLastEdited: 'premium',
        remainingValueCNY: 120,
        premiumRaw: 'abc',
        saleRaw: '999',
    });
    assert.equal(bad.saleValue, '');
    assert.ok(Number.isNaN(bad.premiumTone));
    assert.equal(bad.saleNeutral, true);
    assert.equal(bad.premiumValue, undefined);
});
