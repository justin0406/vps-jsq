import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchRate, API_URL, RATE_API_ECB } from '../src/rates.js';

const okJson = (json) => ({ ok: true, status: 200, json: async () => json });
const httpFail = (status = 500) => ({ ok: false, status, json: async () => ({}) });

test('fetchRate：CNY 直接返回 1，不触发任何请求', async () => {
    let calls = 0;
    const result = await fetchRate('CNY', { fetchImpl: async () => { calls++; return okJson({}); } });
    assert.equal(calls, 0);
    assert.equal(result.rate, 1);
    assert.equal(result.source, 'CNY');
    assert.match(result.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('fetchRate：主源成功时返回 er-api 汇率与取数日（含请求 URL）', async () => {
    const urls = [];
    const result = await fetchRate('USD', {
        fetchImpl: async (url) => {
            urls.push(url);
            return okJson({
                result: 'success',
                rates: { USD: 0.14 },
                time_last_update_utc: 'Sat, 26 Dec 2026 00:00:01 +0000',
            });
        },
    });
    assert.deepEqual(urls, [API_URL]);
    assert.equal(result.source, 'er-api');
    assert.equal(result.date, '2026-12-26');
    assert.ok(Math.abs(result.rate - 1 / 0.14) < 1e-12);
});

test('fetchRate：主源 HTTP 失败时自动切 ECB 备源', async () => {
    const urls = [];
    const result = await fetchRate('EUR', {
        fetchImpl: async (url) => {
            urls.push(url);
            if (url === API_URL) return httpFail(503);
            return okJson({ rates: { EUR: 0.125 }, date: '2026-12-24' });
        },
    });
    assert.deepEqual(urls, [API_URL, RATE_API_ECB('EUR')]);
    assert.equal(result.source, 'ecb');
    assert.equal(result.date, '2026-12-24');
    assert.equal(result.rate, 8);
});

test('fetchRate：主源无此币种报价也按失败回落备源', async () => {
    let calls = 0;
    const result = await fetchRate('TWD', {
        fetchImpl: async () => {
            calls++;
            if (calls === 1) return okJson({ result: 'success', rates: { USD: 0.14 } });
            return okJson({ rates: { TWD: 4.5 }, date: '2026-12-24' });
        },
    });
    assert.equal(calls, 2);
    assert.equal(result.source, 'ecb');
});

test('fetchRate：两家都失败时抛错并汇总各自原因', async () => {
    await assert.rejects(
        () => fetchRate('USD', { fetchImpl: async () => { throw new Error('offline'); } }),
        /er-api: offline \/ ecb: offline/
    );
});

test('fetchRate：超时按 AbortError 记为超时并走备源', async () => {
    const slowFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
        });
    });
    await assert.rejects(
        () => fetchRate('USD', { fetchImpl: slowFetch, timeoutMs: 5 }),
        /er-api: 超时 5ms \/ ecb: 超时 5ms/
    );
});
