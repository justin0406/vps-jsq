import test from 'node:test';
import assert from 'node:assert/strict';
import { drawExportShadow, readExportShadowOptions } from '../src/export-patches.js';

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
