/*
 * 静态资源 + 分享图存储。
 *
 * 路由：
 *   GET  /api/share       健康检查：返回 { ok }，前端据此决定是否显示「复制图片链接」
 *   POST /api/share       上传 WebP/PNG，返回 { url }，图片存进 KV（SHARE_KV），90 天后自动过期
 *   GET  /i/<id>          直接返回图片字节，缓存期与 KV TTL 对齐，可当 <img src> / og:image 用
 *   其余                   交给静态资源
 *
 * 未绑定 SHARE_KV 时，/api/share 一律返回 ok:false（站点本身不受影响）。
 */

// 单图上限 512KB：前端实测导出 84~120KB，留 4 倍余量；
// 同时把「日上限 × 保留天数 × 单图上限」控制在免费 1GB 内（20 × 90 × 512KB ≈ 900MB）
const MAX_BYTES = 512 * 1024;
const MIN_BYTES = 1024;
// 保留 90 天：分享链接够用，同时把存储上限压在「全站日上限 × 90 × 单图体积」内。
// 免费版 KV 只有 1GB，实测分享图 84~120KB，正常用量 90 天约 100~200MB。
const TTL_SECONDS = 90 * 24 * 60 * 60;
const ALLOWED_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg']);
// 单 IP 每天 4 张（原 10）：正常自己用远超不出，下载留出并发漏计数的余量
const RATE_LIMIT_PER_IP_PER_DAY = 4;
// 全站每天 12 张（原 20）：兜底闸门。KV 计数是读改写且最终一致，只能算软上限
// （并发会漏计数），下调留并发余量；12 × 90 天 × 512KB ≈ 540MB 落在 1GB 内。
// 平台侧 WAF 速率规则见 README「额度说明」，与代码侧限额互补
const DAILY_UPLOAD_CAP = 12;
// 计数/落库写失败（KV 写额度耗尽、服务异常）时 503 的 Retry-After（秒）
const BUSY_RETRY_AFTER_SECONDS = 60;

const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff' };

function json(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            ...SECURITY_HEADERS,
            ...extraHeaders
        }
    });
}

function notFound() {
    return new Response('Not Found', {
        status: 404,
        headers: { 'cache-control': 'no-store', ...SECURITY_HEADERS }
    });
}

// 按魔数判定真实图片类型：只信请求头的 Content-Type 等于让人托管任意字节
function sniffImageType(buf) {
    if (buf.length >= 12
        && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
        && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
        return 'image/webp';
    }
    if (buf.length >= 8
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
        && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) {
        return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
        return 'image/jpeg';
    }
    return null;
}

// 429 的 Retry-After：到下一个 UTC 零点（日额度重置）的秒数
function secondsUntilUtcMidnight(now = Date.now()) {
    const next = new Date(now);
    next.setUTCHours(24, 0, 0, 0);
    return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
}

// KV 写失败（免费档写额度耗尽 / 服务异常）时的 503：不让它冒成 500，并给出重试提示
function shareServiceBusy() {
    return json({ ok: false, error: '分享服务暂时不可用，请稍后再试' }, 503, {
        'retry-after': String(BUSY_RETRY_AFTER_SECONDS)
    });
}

// 当日计数合并存成一个 JSON 键（{ total, ips }）：一次读 + 一次写，比 ip/day 双键少一次 KV 写。
// 结构损坏/旧格式按空计数处理，不因脏数据 500
function parseDailyCounters(raw) {
    const empty = { total: 0, ips: {} };
    if (!raw) return empty;
    let data;
    try { data = JSON.parse(raw); } catch (_) { return empty; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return empty;
    const total = Math.max(0, Math.floor(Number(data.total) || 0));
    const ips = {};
    if (data.ips && typeof data.ips === 'object' && !Array.isArray(data.ips)) {
        for (const [key, value] of Object.entries(data.ips)) {
            const n = Math.floor(Number(value));
            if (Number.isFinite(n) && n > 0) ips[key] = n;
        }
    }
    return { total, ips };
}

// 10 位 base36 id：约 51 bit 熵，碰撞概率可忽略，URL 也短
function makeId() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    let n = 0n;
    for (const b of bytes) n = (n << 8n) | BigInt(b);
    return n.toString(36).padStart(10, '0').slice(-10);
}

function clientIp(request) {
    // 只信 Cloudflare 写入的 cf-connecting-ip；回退到可被客户端伪造的 XFF 只会让人绕过单 IP 限额
    return request.headers.get('cf-connecting-ip') || 'unknown';
}

function sameOrigin(request, url) {
    const origin = request.headers.get('origin');
    // 无 Origin（curl / 服务端）或已是同站，放行；跨站直传拒绝
    return !origin || origin === url.origin;
}

async function handleUpload(request, env, url) {
    if (request.method === 'GET') return json({ ok: !!env.SHARE_KV }, 200);
    if (request.method !== 'POST') {
        return json({ ok: false, error: 'method not allowed' }, 405, { allow: 'GET, POST' });
    }
    if (!env.SHARE_KV) return json({ ok: false, error: '分享服务未配置' }, 503);
    if (!sameOrigin(request, url)) return json({ ok: false, error: 'forbidden' }, 403);

    const type = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) {
        return json({ ok: false, error: '仅支持 webp / png / jpeg' }, 415);
    }

    // 有 content-length 就先快速拒绝（省一次完整传输）；chunked 请求没有该头，
    // 不能依赖它——下面流式读取并累计，超限立即 abort，
    // 避免把整个 body 读进内存后才拒绝（Worker 内存上限 128MB）。
    const declared = Number(request.headers.get('content-length') || 0);
    if (declared > MAX_BYTES) return json({ ok: false, error: '图片过大（上限 512KB）' }, 413);
    // 无 body 的 POST：request.body 为 null，不先拦住会让 getReader() 抛成 500
    if (!request.body) return json({ ok: false, error: '请求体为空' }, 400);

    let size = 0;
    const chunks = [];
    const reader = request.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) {
            try { await reader.cancel(); } catch (_) { /* 已超限，尽快返回 */ }
            return json({ ok: false, error: '图片过大（上限 512KB）' }, 413);
        }
        chunks.push(value);
    }
    const buf = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        buf.set(chunk, offset);
        offset += chunk.byteLength;
    }
    if (size < MIN_BYTES) return json({ ok: false, error: '图片为空' }, 400);

    // 魔数校验：声明的类型与实际字节必须一致，落库类型以嗅探结果为准
    const sniffed = sniffImageType(buf);
    if (!sniffed || sniffed !== type) {
        return json({ ok: false, error: '图片内容与声明的类型不符' }, 415);
    }

    // 两道限额：单 IP 每天 4 张 + 全站每天 12 张，防止被脚本刷爆免费额度
    const day = new Date().toISOString().slice(0, 10);
    const ip = clientIp(request);
    const dayKey = `rl:day:${day}`;
    let dayRaw = null;
    try {
        dayRaw = await env.SHARE_KV.get(dayKey);
    } catch (_) {
        return shareServiceBusy();
    }
    const counters = parseDailyCounters(dayRaw);
    const ipUsed = counters.ips[ip] || 0;

    if (ipUsed >= RATE_LIMIT_PER_IP_PER_DAY) {
        return json({ ok: false, error: '今天的分享次数已用完' }, 429, {
            'retry-after': String(secondsUntilUtcMidnight())
        });
    }
    if (counters.total >= DAILY_UPLOAD_CAP) {
        return json({ ok: false, error: '本站今天的分享额度已用完，明天再来' }, 429, {
            'retry-after': String(secondsUntilUtcMidnight())
        });
    }

    // 先记账再落图（fail-closed）：计数写失败直接 503，不产生「图已存但未计数」的孤儿对象；
    // 计数成功但落图失败最多多占 1 个配额。KV 读改写非原子，并发漏计数由下调后的上限 + WAF 规则兜底
    const counterTtl = 2 * 24 * 60 * 60;
    const nextCounters = {
        total: counters.total + 1,
        ips: { ...counters.ips, [ip]: ipUsed + 1 }
    };
    try {
        await env.SHARE_KV.put(dayKey, JSON.stringify(nextCounters), { expirationTtl: counterTtl });
    } catch (_) {
        return shareServiceBusy();
    }

    const id = makeId();
    try {
        await env.SHARE_KV.put(`img:${id}`, buf, {
            expirationTtl: TTL_SECONDS,
            metadata: { type: sniffed, size: buf.byteLength, ts: Date.now() }
        });
    } catch (_) {
        return shareServiceBusy();
    }

    return json({ ok: true, url: `${url.origin}/i/${id}` });
}

/*
 * 取图：优先命中 Cloudflare 边缘缓存（Cache API），只有未命中才读 KV。
 * 图片一旦写入就不变，可以放心长缓存 —— 这样即使某个链接被反复访问/转发，
 * KV 读额度也不会被线性消耗（每个边缘节点只读一次）。
 */
async function handleImage(request, env, ctx, id, origin) {
    if (!env.SHARE_KV) return notFound();
    if (!/^[0-9a-z]{4,16}$/.test(id)) return notFound();

    const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
    const isHead = request.method === 'HEAD';
    // GET 与 HEAD 共用同一个 GET key，且固定为 /i/<id>（丢掉 query）：
    // 否则 ?x=随机 或 HEAD 会绕过边缘缓存，每次请求都线性消耗 KV 读额度
    const cacheKey = cache ? new Request(`${origin}/i/${id}`, { method: 'GET' }) : null;

    if (cacheKey) {
        const hit = await cache.match(cacheKey);
        if (hit) {
            // 便于排查：hit 表示这次没读 KV
            const headers = new Headers(hit.headers);
            headers.set('x-share-cache', 'hit');
            return new Response(isHead ? null : hit.body, { status: hit.status, headers });
        }
    }

    const { value, metadata } = await env.SHARE_KV.getWithMetadata(`img:${id}`, 'arrayBuffer');
    if (!value) {
        // 404 负缓存 60s：不存在的 id 被刷也不反复读 KV
        const miss = new Response('Not Found', {
            status: 404,
            headers: {
                'cache-control': 'public, max-age=60',
                ...SECURITY_HEADERS
            }
        });
        if (cacheKey && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(cache.put(cacheKey, miss.clone()));
        }
        return isHead ? new Response(null, { status: 404, headers: miss.headers }) : miss;
    }

    const headers = {
        'content-type': metadata?.type || 'image/webp',
        // 缓存期与 KV TTL 对齐：KV 条目 90 天过期后，边缘缓存不应继续
        // 提供超过 TTL 的副本（此前 max-age=31536000 会让「90 天后消失」失效）
        'cache-control': `public, max-age=${TTL_SECONDS}, immutable`,
        'access-control-allow-origin': '*',
        'content-disposition': 'inline',
        'x-share-cache': 'miss',
        ...SECURITY_HEADERS
    };
    const res = new Response(value, { headers });

    if (cacheKey && ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
    }
    // HEAD 复用缓存/回源结果但不返回 body
    if (isHead) return new Response(null, { status: 200, headers: res.headers });

    return res;
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        try {
            if (url.pathname === '/api/share') {
                return await handleUpload(request, env, url);
            }
            if (url.pathname.startsWith('/i/')) {
                if (request.method !== 'GET' && request.method !== 'HEAD') {
                    return new Response('Method Not Allowed', {
                        status: 405,
                        headers: { allow: 'GET, HEAD', ...SECURITY_HEADERS }
                    });
                }
                return await handleImage(request, env, ctx, url.pathname.slice(3), url.origin);
            }
            return await env.ASSETS.fetch(request);
        } catch (e) {
            return json({ ok: false, error: 'server error' }, 500);
        }
    }
};
