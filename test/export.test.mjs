import test from 'node:test';
import assert from 'node:assert/strict';
import { drawExportShadow, readExportShadowOptions } from '../src/export-patches.js';
import { computeExportPixelRatio, encodeCardImage, SHARE_UPLOAD_MAX_BYTES } from '../src/export.js';

function makeCtx() {
    const calls = [];
    const ctx = {
        calls,
        save() { calls.push(['save']); },
        restore() { calls.push(['restore']); },
        beginPath() { calls.push(['beginPath']); },
        moveTo(...a) { calls.push(['moveTo', ...a]); },
        arcTo(...a) { calls.push(['arcTo', ...a]); },
        closePath() { calls.push(['closePath']); },
        fill() { calls.push(['fill']); },
    };
    return ctx;
}

test('drawExportShadow：按 scale 缩放传入的阴影参数并绘制圆角矩形', () => {
    const ctx = makeCtx();
    drawExportShadow(ctx, { x: 10, y: 20, width: 400, height: 300, scale: 2 }, {
        radius: 18,
        blur: 30,
        offsetY: 6,
        color: 'rgba(1, 2, 3, 0.5)',
        fill: '#123456',
    });
    assert.equal(ctx.shadowColor, 'rgba(1, 2, 3, 0.5)');
    assert.equal(ctx.shadowBlur, 60);
    assert.equal(ctx.shadowOffsetY, 12);
    assert.equal(ctx.fillStyle, '#123456');
    // calls: save, beginPath, moveTo, arcTo...
    // 圆角 = 18 * scale = 36
    assert.deepEqual(ctx.calls[2], ['moveTo', 46, 20]);
    assert.deepEqual(ctx.calls[3], ['arcTo', 410, 20, 410, 320, 36]);
    assert.equal(ctx.calls.filter((c) => c[0] === 'arcTo').length, 4);
    assert.deepEqual(ctx.calls.at(-1), ['restore']);
});

test('drawExportShadow：缺省参数回落到旧版硬编码值，半径不超过半宽/半高', () => {
    const ctx = makeCtx();
    drawExportShadow(ctx, { x: 0, y: 0, width: 30, height: 20, scale: 1 }, { radius: 99 });
    assert.equal(ctx.shadowColor, 'rgba(15, 23, 42, 0.2)');
    assert.equal(ctx.shadowBlur, 26);
    assert.equal(ctx.shadowOffsetY, 8);
    assert.equal(ctx.fillStyle, '#f7f8fa');
    // min(99, 15, 10) = 10
    assert.deepEqual(ctx.calls[2], ['moveTo', 10, 0]);
});

test('readExportShadowOptions：优先读计算样式与 CSS 变量，非法/缺失时回落默认值', () => {
    const prevWindow = globalThis.window;
    const vars = {
        '--export-shadow-blur': '28px',
        '--export-shadow-offset-y': '10px',
        '--export-shadow-color': ' rgba(0, 0, 0, 0.42) ',
        '--export-shadow-fill': '#18181e',
    };
    globalThis.window = {
        getComputedStyle: () => ({
            borderTopLeftRadius: '16px',
            getPropertyValue: (name) => vars[name] || '',
        }),
    };
    try {
        assert.deepEqual(readExportShadowOptions({}), {
            radius: 16,
            blur: 28,
            offsetY: 10,
            color: 'rgba(0, 0, 0, 0.42)',
            fill: '#18181e',
        });

        globalThis.window = {
            getComputedStyle: () => ({
                borderTopLeftRadius: '',
                getPropertyValue: () => '',
            }),
        };
        assert.deepEqual(readExportShadowOptions({}), {
            radius: 20,
            blur: 26,
            offsetY: 8,
            color: 'rgba(15, 23, 42, 0.2)',
            fill: '#f7f8fa',
        });
    } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
    }
});

function fakeBlob(bytes, type) {
    // encodeCardImage 只读 blob.type / blob.size，不需要真的分配字节
    return { type, size: bytes };
}

function makeFakeCanvas({ width = 1000, height = 500, respond }) {
    const calls = [];
    return {
        width,
        height,
        calls,
        toBlob(cb, type, quality) {
            calls.push([type, quality]);
            cb(respond(type, quality, calls.length));
        },
    };
}

test('computeExportPixelRatio：按宽度取整且受上下限约束', () => {
    assert.equal(computeExportPixelRatio({ cssWidth: 900 }), 2);
    assert.equal(computeExportPixelRatio({ cssWidth: 480 }), 3);
    assert.equal(computeExportPixelRatio({ cssWidth: 360 }), 4);
    assert.equal(computeExportPixelRatio({ cssWidth: 360, deviceMemory: 8, innerWidth: 1280 }), 4);
    // 低内存设备 / 窄屏：上限 3
    assert.equal(computeExportPixelRatio({ cssWidth: 360, deviceMemory: 4, innerWidth: 1280 }), 3);
    assert.equal(computeExportPixelRatio({ cssWidth: 360, deviceMemory: 8, innerWidth: 375 }), 3);
    assert.equal(computeExportPixelRatio({ cssWidth: 0 }), 4);
});

test('encodeCardImage：WebP 可用且不超限时直接返回 WebP', async () => {
    const canvas = makeFakeCanvas({ respond: () => fakeBlob(100, 'image/webp') });
    const blob = await encodeCardImage(canvas);
    assert.equal(blob.type, 'image/webp');
    assert.equal(blob.size, 100);
    assert.deepEqual(canvas.calls, [['image/webp', 0.98]]);
});

test('encodeCardImage：Safari 不支持 WebP（返回 PNG）时降级 JPEG 0.92', async () => {
    const canvas = makeFakeCanvas({
        respond: (type) => (type === 'image/webp' ? fakeBlob(1800, 'image/png') : fakeBlob(400, 'image/jpeg')),
    });
    const blob = await encodeCardImage(canvas);
    assert.equal(blob.type, 'image/jpeg');
    assert.deepEqual(canvas.calls, [['image/webp', 0.98], ['image/jpeg', 0.92]]);
});

test('encodeCardImage：全尺寸 JPEG 都超限时缩到 70% 再编码', async () => {
    let scaledCanvas = null;
    const scaledCalls = [];
    const createCanvas = (w, h) => {
        scaledCanvas = {
            width: w,
            height: h,
            drawImageArgs: null,
            toBlob(cb, type, quality) {
                scaledCalls.push([type, quality, w, h]);
                cb(fakeBlob(300, 'image/jpeg'));
            },
            getContext() {
                return { drawImage: (...args) => { scaledCanvas.drawImageArgs = args; } };
            },
        };
        return scaledCanvas;
    };
    const canvas = makeFakeCanvas({
        respond: (type) => (type === 'image/webp'
            ? fakeBlob(1800, 'image/png')
            : fakeBlob(SHARE_UPLOAD_MAX_BYTES + 1, 'image/jpeg')),
    });
    const blob = await encodeCardImage(canvas, createCanvas);
    assert.equal(blob.size, 300);
    assert.equal(scaledCanvas.width, 700);
    assert.equal(scaledCanvas.height, 350);
    assert.deepEqual(scaledCanvas.drawImageArgs, [canvas, 0, 0, 700, 350]);
    assert.deepEqual(scaledCalls, [['image/jpeg', 0.85, 700, 350]]);
    // 原尺寸尝试：webp + 4 档 JPEG
    assert.equal(canvas.calls.length, 5);
});

test('encodeCardImage：压缩后仍超上限时明确报错（不把超限 blob 交给服务端）', async () => {
    const big = SHARE_UPLOAD_MAX_BYTES + 1;
    const canvas = makeFakeCanvas({ respond: (type) => fakeBlob(big, type === 'image/webp' ? 'image/png' : 'image/jpeg') });
    const createCanvas = (w, h) => ({
        width: w,
        height: h,
        toBlob(cb) { cb(fakeBlob(big, 'image/jpeg')); },
        getContext() { return { drawImage() {} }; },
    });
    await assert.rejects(() => encodeCardImage(canvas, createCanvas), /内容过长，图片压缩后仍超上限/);
    assert.equal(canvas.calls.length, 6, '原 canvas：webp + 4 档 JPEG + 兜底 0.7');
});
