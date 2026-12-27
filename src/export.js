/*
 * 导出图片层：像素比计算 + Canvas 编码降级链（无 DOM 依赖注入点，便于单测）。
 *
 * 注意：不支持 WebP 编码的浏览器（Safari 的 canvas.toBlob('image/webp')）会
 * 静默返回 PNG —— 一张卡片 PNG 约 1.8MB，既超上传上限也浪费流量。所以这里
 * 逐级降级：WebP → JPEG(0.92/0.85/0.78/0.7) → 缩到 70% 再试，保证结果 ≤ 500KB。
 */

export const SHARE_IMAGE_MIME_TYPE = 'image/webp';
export const SHARE_IMAGE_QUALITY = 0.98;
// 上传体积上限：与服务端 MAX_BYTES（512KB）对齐，留一点余量
export const SHARE_UPLOAD_MAX_BYTES = 500 * 1024;
// 导出图片的最低像素比与目标物理宽度。手机端 CSS 宽度通常仅 ~360px，
// 若固定 pixelRatio=2 输出仅 ~720px 会发糊。这里按卡片实际 CSS 宽度动态
// 计算 pixelRatio，保证输出至少 SHARE_IMAGE_MIN_WIDTH 物理像素宽。
export const SHARE_IMAGE_MIN_PIXEL_RATIO = 2;
export const SHARE_IMAGE_MAX_PIXEL_RATIO = 4;
// 低内存设备（deviceMemory <= 4GB 或窄屏）限制 pixelRatio，避免导出时内存峰值过高造成卡顿
// 肉眼几乎看不出 3x 与 4x 的区别
export const SHARE_IMAGE_LOW_END_MAX_PIXEL_RATIO = 3;
export const SHARE_IMAGE_MIN_WIDTH = 1440;

/*
 * pixelRatio：按卡片实际 CSS 宽度动态计算，保证输出至少 SHARE_IMAGE_MIN_WIDTH 物理像素宽。
 * WebKit/Safari 对非整数 pixelRatio 的 box-shadow 与网格平铺渲染不准确，
 * 会导致导出样式与 Chromium 不一致；这里向上取整为整数，保证跨浏览器一致。
 */
export function computeExportPixelRatio({ cssWidth, deviceMemory, innerWidth }) {
    const width = Math.max(1, Math.ceil(cssWidth));
    const widthBasedRatio = SHARE_IMAGE_MIN_WIDTH / width;
    const isLowEndDevice = (typeof deviceMemory === 'number' && deviceMemory > 0 && deviceMemory <= 4)
        || (typeof innerWidth === 'number' && innerWidth < 400);
    const maxRatio = isLowEndDevice
        ? SHARE_IMAGE_LOW_END_MAX_PIXEL_RATIO
        : SHARE_IMAGE_MAX_PIXEL_RATIO;
    const rawRatio = Math.max(SHARE_IMAGE_MIN_PIXEL_RATIO, widthBasedRatio);
    return Math.min(maxRatio, Math.ceil(rawRatio));
}

export function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob) {
                resolve(blob);
            } else {
                reject(new Error(`Canvas export failed: ${type}`));
            }
        }, type, quality);
    });
}

function createScaledCanvas(width, height) {
    const scaled = document.createElement('canvas');
    scaled.width = width;
    scaled.height = height;
    return scaled;
}

/*
 * 生成用于展示/保存/上传的图片二进制（`createCanvas` 可注入，默认浏览器 document）。
 */
export async function encodeCardImage(canvas, createCanvas = createScaledCanvas) {
    const limit = SHARE_UPLOAD_MAX_BYTES;

    try {
        const blob = await canvasToBlob(canvas, SHARE_IMAGE_MIME_TYPE, SHARE_IMAGE_QUALITY);
        if (blob.type === SHARE_IMAGE_MIME_TYPE && blob.size <= limit) return blob;
    } catch (_) { /* 落到 JPEG */ }

    for (const quality of [0.92, 0.85, 0.78, 0.7]) {
        try {
            const blob = await canvasToBlob(canvas, 'image/jpeg', quality);
            if (blob.size <= limit) return blob;
        } catch (_) { /* 继续降 */ }
    }

    const scaled = createCanvas(
        Math.max(1, Math.round(canvas.width * 0.7)),
        Math.max(1, Math.round(canvas.height * 0.7))
    );
    scaled.getContext('2d').drawImage(canvas, 0, 0, scaled.width, scaled.height);

    for (const quality of [0.85, 0.75]) {
        try {
            const blob = await canvasToBlob(scaled, 'image/jpeg', quality);
            if (blob.size <= limit) return blob;
        } catch (_) { /* 继续降 */ }
    }

    // 兜底仍超限：明确报错让用户缩短内容，而不是把超限 blob 交给服务端吃 413
    const finalBlob = await canvasToBlob(canvas, 'image/jpeg', 0.7);
    if (finalBlob.size > limit) {
        throw new Error('内容过长，图片压缩后仍超上限，请缩短金额或备注');
    }
    return finalBlob;
}
