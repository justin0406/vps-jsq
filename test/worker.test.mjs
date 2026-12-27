// Worker 冒烟测试：mock ASSETS / SHARE_KV，覆盖上传 / 取图 / 限流 / 各类拒绝分支
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const ORIGIN = 'https://jsq.343177.xyz';

const ASSETS = { async fetch() { return new Response('<html>page</html>', { status: 200 }); } };

function makeEnv({ kv = true } = {}) {
    if (!kv) return { ASSETS };
    const store = new Map();
    return {
        ASSETS,
        store,
        SHARE_KV: {
            async get(k) { const v = store.get(k); return v ? v.value : null; },
            async getWithMetadata(k) {
                const v = store.get(k);
                return v ? { value: v.value, metadata: v.metadata } : { value: null, metadata: null };
            },
            async put(k, v, o = {}) { store.set(k, { value: v, metadata: o.metadata }); return null; }
        }
    };
}

const MAGIC = {
    'image/webp': [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50], // RIFF....WEBP
    'image/png': [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A],
    'image/jpeg': [0xFF, 0xD8, 0xFF, 0xE0],
};

function makeImageBody(size, type = 'image/webp') {
    const body = new Uint8Array(size);
    const magic = MAGIC[type] || [];
    body.set(magic.slice(0, size));
    return body;
}

function uploadRequest(size = 200 * 1024, { type = 'image/webp', origin = ORIGIN, ip = '1.1.1.1', body = null } = {}) {
    const headers = { 'content-type': type, origin };
    if (ip) headers['cf-connecting-ip'] = ip;
    return new Request(ORIGIN + '/api/share', {
        method: 'POST', body: body || makeImageBody(size, type), headers
    });
}

test('健康检查：有 KV → ok:true，无 KV → ok:false（前端据此隐藏按钮）', async () => {
    const on = await (await worker.fetch(new Request(ORIGIN + '/api/share'), makeEnv())).json();
    assert.equal(on.ok, true);

    const off = await worker.fetch(new Request(ORIGIN + '/api/share'), makeEnv({ kv: false }));
    assert.equal(off.status, 200);
    assert.equal((await off.json()).ok, false);
});

test('上传 → 取图：字节一致，长缓存，CORS 放开', async () => {
    const env = makeEnv();
    const res = await worker.fetch(uploadRequest(), env);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.match(data.url, /^https:\/\/jsq\.343177\.xyz\/i\/[0-9a-z]{10}$/);

    const got = await worker.fetch(new Request(data.url), env);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('content-type'), 'image/webp');
    // 缓存期与 KV TTL（90 天）对齐：KV 条目过期后边缘缓存不应继续提供副本
    assert.match(got.headers.get('cache-control'), /max-age=7776000,\s*immutable/);
    assert.equal(got.headers.get('access-control-allow-origin'), '*');
    assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await got.arrayBuffer()).byteLength, 200 * 1024);
});

test('取图：不存在的 id / 非法 id 一律 404', async () => {
    const env = makeEnv();
    assert.equal((await worker.fetch(new Request(ORIGIN + '/i/0000000000'), env)).status, 404);
    assert.equal((await worker.fetch(new Request(ORIGIN + '/i/..%2Fetc'), env)).status, 404);
});

test('拒绝分支：类型 / 大小 / 来源', async () => {
    const env = makeEnv();
    assert.equal((await worker.fetch(uploadRequest(4096, { type: 'text/html' }), env)).status, 415);
    assert.equal((await worker.fetch(uploadRequest(2 * 1024 * 1024), env)).status, 413);
    assert.equal((await worker.fetch(uploadRequest(10), env)).status, 400);
    assert.equal((await worker.fetch(uploadRequest(4096, { origin: 'https://evil.example' }), env)).status, 403);
});

test('未绑定 KV 时上传返回 503，不炸站点', async () => {
    const env = makeEnv({ kv: false });
    const res = await worker.fetch(uploadRequest(4096), env);
    assert.equal(res.status, 503);
    assert.ok((await res.json()).error);
});

test('单 IP 每天 10 张上限（429 带 Retry-After）', async () => {
    const env = makeEnv();
    let last;
    for (let i = 0; i < 11; i++) last = await worker.fetch(uploadRequest(4096, { ip: '9.9.9.9' }), env);
    assert.equal(last.status, 429);
    assert.match((await last.json()).error, /次数/);
    const retryAfter = Number(last.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 86400, 'Retry-After 应为到 UTC 零点的秒数');

    // 换 IP 不受影响（此时全站计数才 10）
    assert.equal((await worker.fetch(uploadRequest(4096, { ip: '2.2.2.2' }), env)).status, 200);
});

test('全站每天 20 张上限（换 IP 也挡得住）', async () => {
    const env = makeEnv();
    let last;
    for (let i = 0; i < 21; i++) {
        last = await worker.fetch(uploadRequest(4096, { ip: `10.0.0.${i}` }), env);
    }
    assert.equal(last.status, 429);
    assert.match((await last.json()).error, /额度/);
});

test('存储预算：最坏情况也不超过免费 1GB', async () => {
    // 日上限 20 × 保留 90 天 × 单图上限 512KB ≈ 900MB
    const hardCap = 20 * 90 * 512 * 1024;
    assert.ok(hardCap < 1024 * 1024 * 1024, '硬上限应低于 1GB：' + (hardCap / 1048576).toFixed(0) + 'MB');

    // 正常体积（120KB）下 90 天满额只有 ~215MB
    const normal = 20 * 90 * 120 * 1024;
    assert.ok(normal < 300 * 1024 * 1024);

    // 超过 512KB 的图必须被拒
    const env = makeEnv();
    assert.equal((await worker.fetch(uploadRequest(600 * 1024), env)).status, 413);
    // 实测体积的图正常放行
    assert.equal((await worker.fetch(uploadRequest(120 * 1024), env)).status, 200);
});

test('边缘缓存：命中缓存时不再读 KV', async () => {
    const env = makeEnv();
    const up = await (await worker.fetch(uploadRequest(120 * 1024), env)).json();

    let kvReads = 0;
    const realGet = env.SHARE_KV.getWithMetadata.bind(env.SHARE_KV);
    env.SHARE_KV.getWithMetadata = async (k, t) => { kvReads++; return realGet(k, t); };

    const cacheStore = new Map();
    const original = globalThis.caches;
    globalThis.caches = {
        default: {
            async match(req) { return cacheStore.get(req.url) || undefined; },
            async put(req, res) { cacheStore.set(req.url, res); }
        }
    };
    try {
        const waited = [];
        const ctx = { waitUntil: (p) => waited.push(p) };

        const first = await worker.fetch(new Request(up.url), env, ctx);
        assert.equal(first.status, 200);
        await Promise.all(waited);
        assert.equal(kvReads, 1, '首次请求读一次 KV');
        assert.ok(cacheStore.has(up.url), '响应应写入边缘缓存');

        const second = await worker.fetch(new Request(up.url), env, ctx);
        assert.equal(second.status, 200);
        assert.equal(kvReads, 1, '第二次命中缓存，KV 读次数不再增加');
        assert.equal((await second.arrayBuffer()).byteLength, 120 * 1024);
    } finally {
        globalThis.caches = original;
    }
});

test('其余路径交给静态资源', async () => {
    const res = await worker.fetch(new Request(ORIGIN + '/'), makeEnv());
    assert.match(await res.text(), /<html>/);
});

// chunked 请求没有 content-length：老实现靠 arrayBuffer() 全量缓冲后才校验大小，
// 超限 body 会被整个读进内存。新实现流式累计、超限立即 abort。
function chunkedRequest(totalBytes, chunkBytes = 64 * 1024) {
    let sent = 0;
    const stream = new ReadableStream({
        pull(controller) {
            if (sent >= totalBytes) { controller.close(); return; }
            const n = Math.min(chunkBytes, totalBytes - sent);
            const chunk = new Uint8Array(n);
            if (sent === 0) chunk.set(MAGIC['image/webp'].slice(0, Math.min(MAGIC['image/webp'].length, n)));
            controller.enqueue(chunk);
            sent += n;
        }
    });
    return new Request(ORIGIN + '/api/share', {
        method: 'POST',
        body: stream,
        duplex: 'half',
        headers: { 'content-type': 'image/webp', origin: ORIGIN, 'cf-connecting-ip': '5.5.5.5' }
    });
}

test('chunked 上传（无 content-length）：超限立即 413', async () => {
    const env = makeEnv();
    const over = await worker.fetch(chunkedRequest(600 * 1024), env);
    assert.equal(over.status, 413);
    assert.match((await over.json()).error, /过大/);

    // 正常体积的 chunked 上传仍然成功
    const ok = await worker.fetch(chunkedRequest(120 * 1024), env);
    assert.equal(ok.status, 200);
    assert.ok((await ok.json()).url);
});

test('魔数校验：PNG/JPEG/WebP 合法字节放行，伪装字节一律 415', async () => {
    const env = makeEnv();
    const png = await worker.fetch(uploadRequest(4096, { type: 'image/png', ip: '3.3.3.1' }), env);
    assert.equal(png.status, 200);
    const jpeg = await worker.fetch(uploadRequest(4096, { type: 'image/jpeg', ip: '3.3.3.2' }), env);
    assert.equal(jpeg.status, 200);

    // HTML/JS 伪装成 image/png
    const fake = new Uint8Array(4096).fill(0x3C); // '<'
    const disguised = await worker.fetch(uploadRequest(0, { type: 'image/png', ip: '3.3.3.3', body: fake }), env);
    assert.equal(disguised.status, 415);
    assert.match((await disguised.json()).error, /不符/);

    // 声明的类型与魔数不一致（JPEG 字节声明成 webp）
    const mismatched = await worker.fetch(uploadRequest(0, {
        type: 'image/webp', ip: '3.3.3.4', body: makeImageBody(4096, 'image/jpeg')
    }), env);
    assert.equal(mismatched.status, 415);
    // 被拒的上传不落库（store 里只有成功的两张图）
    const imgKeys = [...env.store.keys()].filter((k) => k.startsWith('img:'));
    assert.equal(imgKeys.length, 2);
});

test('错误边界：无 body POST 400、非 GET/POST 405+Allow、JSON/404 带 nosniff', async () => {
    const env = makeEnv();

    const empty = await worker.fetch(new Request(ORIGIN + '/api/share', {
        method: 'POST',
        headers: { 'content-type': 'image/webp', origin: ORIGIN, 'cf-connecting-ip': '4.4.4.4' }
    }), env);
    assert.equal(empty.status, 400);
    assert.equal(empty.headers.get('x-content-type-options'), 'nosniff');

    const put = await worker.fetch(new Request(ORIGIN + '/api/share', {
        method: 'PUT', headers: { origin: ORIGIN }
    }), env);
    assert.equal(put.status, 405);
    assert.equal(put.headers.get('allow'), 'GET, POST');

    const postImg = await worker.fetch(new Request(ORIGIN + '/i/abcd1234', { method: 'POST' }), env);
    assert.equal(postImg.status, 405);
    assert.equal(postImg.headers.get('allow'), 'GET, HEAD');

    const health = await worker.fetch(new Request(ORIGIN + '/api/share'), env);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

    const missing = await worker.fetch(new Request(ORIGIN + '/i/0000000000'), env);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
});

test('限流 IP 只认 cf-connecting-ip：伪造 X-Forwarded-For 不能绕过单 IP 限额', async () => {
    const env = makeEnv();
    let last;
    for (let i = 0; i < 11; i++) {
        const req = new Request(ORIGIN + '/api/share', {
            method: 'POST',
            body: makeImageBody(4096),
            headers: {
                'content-type': 'image/webp', origin: ORIGIN,
                'x-forwarded-for': `8.8.8.${i}`
            }
        });
        last = await worker.fetch(req, env);
    }
    assert.equal(last.status, 429);
});

function withEdgeCache(fn) {
    return async () => {
        const cacheStore = new Map();
        const original = globalThis.caches;
        globalThis.caches = {
            default: {
                async match(req) { return cacheStore.get(req.url) || undefined; },
                async put(req, res) { cacheStore.set(req.url, res); }
            }
        };
        try {
            await fn(cacheStore);
        } finally {
            globalThis.caches = original;
        }
    };
}

test('缓存 key 去 query、HEAD 复用缓存：均不增加 KV 读', withEdgeCache(async (cacheStore) => {
    const env = makeEnv();
    const up = await (await worker.fetch(uploadRequest(120 * 1024), env)).json();
    let kvReads = 0;
    const realGet = env.SHARE_KV.getWithMetadata.bind(env.SHARE_KV);
    env.SHARE_KV.getWithMetadata = async (k, t) => { kvReads++; return realGet(k, t); };
    const waited = [];
    const ctx = { waitUntil: (p) => waited.push(p) };

    const first = await worker.fetch(new Request(up.url), env, ctx);
    assert.equal(first.status, 200);
    await Promise.all(waited);
    assert.equal(kvReads, 1);
    assert.ok(cacheStore.has(up.url), '缓存 key 固定为 /i/<id>');

    // 随机 query 不应产生新缓存 key
    const withQuery = await worker.fetch(new Request(up.url + '?x=rand1'), env, ctx);
    assert.equal(withQuery.status, 200);
    assert.equal(kvReads, 1, '带 query 命中同一缓存，不再读 KV');

    // HEAD 与 GET 共用缓存 key，且不返回 body
    const head = await worker.fetch(new Request(up.url + '?y=2', { method: 'HEAD' }), env, ctx);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('x-share-cache'), 'hit');
    assert.equal(head.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await head.text(), '');
    assert.equal(kvReads, 1, 'HEAD 命中缓存，不再读 KV');
    assert.equal(cacheStore.size, 1, '只有一个固定缓存 key');
}));

test('404 负缓存 60s：重复请求不读取 KV，HEAD 返回空 body', withEdgeCache(async (cacheStore) => {
    const env = makeEnv();
    let kvReads = 0;
    const realGet = env.SHARE_KV.getWithMetadata.bind(env.SHARE_KV);
    env.SHARE_KV.getWithMetadata = async (k, t) => { kvReads++; return realGet(k, t); };
    const waited = [];
    const ctx = { waitUntil: (p) => waited.push(p) };
    const missingUrl = ORIGIN + '/i/zzzzzzzzzz';

    const first = await worker.fetch(new Request(missingUrl), env, ctx);
    assert.equal(first.status, 404);
    await Promise.all(waited);
    assert.equal(kvReads, 1);
    assert.ok(cacheStore.has(missingUrl));
    assert.match(cacheStore.get(missingUrl).headers.get('cache-control'), /max-age=60/);

    const second = await worker.fetch(new Request(missingUrl + '?retry=1'), env, ctx);
    assert.equal(second.status, 404);
    assert.equal(second.headers.get('x-share-cache'), 'hit');
    assert.equal(kvReads, 1, '负缓存命中，不再读 KV');

    const head = await worker.fetch(new Request(missingUrl, { method: 'HEAD' }), env, ctx);
    assert.equal(head.status, 404);
    assert.equal(await head.text(), '');
}));
