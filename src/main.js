import './style.css';
import { cycles, CYCLE_VALUES, cycleLabel } from './cycles.js';
import { computeRemaining } from './calc.js';
import {
    encodeState,
    parseState,
    rateFromErApi,
    rateFromEcb,
    deriveRate,
    withQuoteFields,
    buildCopyMarkdown,
} from './state.js';
import {
    formatDateForDisplay,
    parseQuoteValue,
    prepareDateInputsForExport,
    prepareNumberInputsForExport,
    drawExportShadow,
    readExportShadowOptions,
    prepareQuoteSectionForExport,
    prepareSelectInputsForExport,
} from './export-patches.js';

// Firefox 检测：为 html 添加标识类，供 CSS 针对性处理原生控件差异
if (typeof navigator !== 'undefined' && /firefox/i.test(navigator.userAgent)) {
    document.documentElement.classList.add('is-firefox');
}

const API_URL = 'https://open.er-api.com/v6/latest/CNY';
// 汇率本地缓存时长（小时）。免费 API 一般每天更新一次，12h 足够。
const RATE_CACHE_HOURS = 12;
// 用户手动刷新汇率次数上限（每 RATE_CACHE_HOURS 内）。防止误触刷爆免费 API 配额。
const MANUAL_REFRESH_LIMIT = 2;
const SHARE_IMAGE_MIME_TYPE = 'image/webp';
const SHARE_IMAGE_QUALITY = 0.98;
// 上传体积上限：与服务端 MAX_BYTES（512KB）对齐，留一点余量
const SHARE_UPLOAD_MAX_BYTES = 500 * 1024;
const SHARE_IMAGE_ALT = 'VPS 剩余价值';
// 导出图片的最低像素比与目标物理宽度。手机端 CSS 宽度通常仅 ~360px，
// 若固定 pixelRatio=2 输出仅 ~720px 会发糊。这里按卡片实际 CSS 宽度动态
// 计算 pixelRatio，保证输出至少 SHARE_IMAGE_MIN_WIDTH 物理像素宽。
const SHARE_IMAGE_MIN_PIXEL_RATIO = 2;
const SHARE_IMAGE_MAX_PIXEL_RATIO = 4;
// 低内存设备（deviceMemory <= 4GB 或窄屏）限制 pixelRatio，避免导出时内存峰值过高造成卡顿
// 股眼几乎看不出 3x 与 4x 的区别
const SHARE_IMAGE_LOW_END_MAX_PIXEL_RATIO = 3;
const SHARE_IMAGE_MIN_WIDTH = 1440;

// 输入留存 30 天。此前是 0.5 小时：隔天回来价格/日期/汇率全空，等于每次重新录入。
// 键升到 v2 是为了不把旧结构（没有 rateMeta 等字段）带进来；旧键仍读一次做迁移。
const INPUTS_KEY = 'vps_inputs_v2';
const LEGACY_INPUTS_KEY = 'vps_inputs';
const INPUTS_TTL_HOURS = 30 * 24;

// 汇率源：主源覆盖全部币种（含 TWD）；ECB 作备份，日期是「上一个欧洲工作日」且不含 TWD。
const RATE_API_ECB = (base) => `https://api.frankfurter.dev/v1/latest?base=CNY&symbols=${base}`;
const RATE_SOURCE_LABEL = { 'er-api': 'er-api', ecb: 'ECB' };
const RATE_SOURCE_HOST = {
    'er-api': 'open.er-api.com',
    ecb: 'api.frankfurter.dev',
};
const RATE_FETCH_TIMEOUT_MS = 8000;

let htmlToImageModulePromise = null;
let generatedImageUrl = '';
// 当前生成的图片字节：上传分享时直接复用，不用再从 blob URL 取一遍
let generatedImageBlob = null;
// 已上传得到的分享链接，重复点「复制链接」不重复占存储
let sharedImageUrl = '';

const currencySymbols = {
    'USD': '$', 'EUR': '\u20AC', 'GBP': '\u00A3', 'JPY': '\u00A5',
    'CNY': '\u00A5', 'HKD': 'HK$', 'AUD': 'A$', 'SGD': 'S$',
    'KRW': '\u20A9', 'TWD': 'NT$', 'CAD': 'C$'
};

const els = {
    calcForm: document.getElementById('calcForm'),
    price: document.getElementById('price'),
    currency: document.getElementById('currency'),
    cycles: document.getElementsByName('cycle'),
    dueDate: document.getElementById('dueDate'),
    tradeDate: document.getElementById('tradeDate'),
    customRate: document.getElementById('customRate'),
    apiRateDisplay: document.getElementById('apiRateDisplay'),
    refreshBtn: document.getElementById('refreshRateBtn'),
    refreshIcon: document.getElementById('refreshIcon'),
    symbolDisplay: document.querySelector('.symbol-display'),
    finalValue: document.getElementById('finalValue'),
    originalCurrencyValue: document.getElementById('originalCurrencyValue'),
    amountCopyTip: document.getElementById('amountCopyTip'),
    premiumInput: document.getElementById('premiumInput'),
    salePriceInput: document.getElementById('salePriceInput'),
    daysRemaining: document.getElementById('daysRemaining'),
    progressBar: document.getElementById('progressBar'),
    progressText: document.getElementById('progressText'),
    priceCNYPreview: document.getElementById('priceCNYPreview'),
    toast: document.getElementById('toast'),
    rateLimitTip: document.getElementById('rateLimitTip'),
    themeToggle: document.getElementById('themeToggle'),
    themeToggleKnob: document.getElementById('themeToggleKnob'),
    copyLinkBtn: document.getElementById('copyLinkBtn'),
    copyMdBtn: document.getElementById('copyMdBtn'),
    rateSourceLink: document.getElementById('rateSourceLink')
};

let rateLimitTimer = null;
let toastTimer = null;
// 汇率请求序号：只有最新一次请求（或最新一次币种状态）可以写回结果/清 spinner，
// 同币种在途请求乱序返回时旧响应被丢弃
let rateReqSeq = 0;
// 导出图片进行中守卫：连点不并发跑补丁/恢复
let generatingImage = false;
let remainingValueCNY = 0;
let quoteLastEdited = 'premium';
// customRate 当前对应的币种。切币种后若拉不到新汇率，靠它判断「手上的汇率已经过期」，
// 避免拿 A 币种的汇率去算 B 币种的金额。
let rateCurrency = '';
// 用户是否手动改过汇率：手动值刷新页面后应保留，不能被缓存汇率覆盖。
let rateIsManual = false;
// API 原始汇率（未截断到 4 位）与归属币种：输入框只是展示值，计算优先用原始值，
// 否则 KRW（1 CNY ≈ 195）这类币种会被 toFixed(4) 吃掉约 0.5% 精度。
let apiRate = 0;
let apiRateBase = '';
// 当前汇率的取数日与来源（{ date, source }）：卡片与复制文案要能自证「用的是哪天的汇率」。
let rateMeta = null;
// 只有用户真正动过表单才写 hash，避免一进站 URL 就被塞满默认值。
let hashArmed = false;
// calculate() 的结构化结果：copyResult 从这里取数，不再解析 DOM 文本
// （空汇率时 DOM 里是「请填写汇率」，老实现会把这句话原样复制进 Markdown）
let lastCalc = null;

window.addEventListener('DOMContentLoaded', () => {
    try {
        // 事件绑定最先做：后续任一初始化步骤被脏数据打断，页面交互也不能整体失灵
        setupEventListeners();
        initTheme();
        loadInputsFromCookie();
        // hash 优先于本地留存：链接是别人发来的「一份参数」，不能被我的旧输入覆盖
        applyHashState();
        initQuoteFields();
        initDates();
        syncDateDisplay(els.dueDate);
        syncDateDisplay(els.tradeDate);
        initRates();
        calculate();
    } catch (e) {
        // cookie 里的畸形数据等初始化异常不能让页面停在无响应的骨架上：
        // 至少把错误说出来，事件绑定失败的兜底交给用户刷新
        console.error('init failed', e);
        showToast('初始化失败，请刷新页面重试');
    } finally {
        // 首屏资源已内联：脚本一旦执行到这里，无论成败都解除 inert 并撤掉加载提示，
        // 页面不会卡在遮罩上；脚本整体没跑起来由 index.html 的 load 兜底提示。
        document.getElementById('captureRoot')?.removeAttribute('inert');
        document.getElementById('appLoader')?.remove();
    }
});

function setupEventListeners() {
    const debouncedSave = debounce(saveInputsToCookie, 500);

    // 首次真正操作表单后才接管 URL：静默打开首页不该被写上一串默认参数
    document.addEventListener('input', () => { hashArmed = true; }, { once: true, capture: true });
    document.addEventListener('change', () => { hashArmed = true; }, { once: true, capture: true });

    // 无 action 的 form：在输入框按 Enter 会触发隐式提交，整页 GET 重载并丢失
    // 溢出状态/焦点/滚动位置。这里不需要表单语义，拦掉默认提交即可。
    if (els.calcForm) {
        els.calcForm.addEventListener('submit', (e) => e.preventDefault());
    }

    [els.price, els.dueDate, els.tradeDate, els.customRate].forEach(el => el.addEventListener('input', () => {
        if (el.type === 'date') syncDateDisplay(el);
        // 手动输入汇率：标记为手动值，并记下它属于当前币种
        if (el === els.customRate) {
            rateIsManual = els.customRate.value.trim() !== '';
            rateCurrency = els.currency.value;
            // 手填的值不再属于任何取数源，汇率注脚必须一起失效
            rateMeta = null;
            updateRateSourceDisplay();
        }
        calculate();
        debouncedSave();
    }));

    [els.dueDate, els.tradeDate].forEach(el => el.addEventListener('change', () => {
        syncDateDisplay(el);
        calculate();
        saveInputsToCookie();
    }));
    
    els.cycles.forEach(radio => {
        const { light, dark } = cycles[radio.value];
        radio.nextElementSibling.style.setProperty('--cycle-light', light);
        radio.nextElementSibling.style.setProperty('--cycle-dark', dark);
        radio.addEventListener('change', () => {
            calculate();
            saveInputsToCookie();
        });
    });

    els.currency.addEventListener('change', () => {
        updateCurrencySymbol();
        // 换币种后旧汇率不再有效（手动值也一样）：立刻清空输入框与归属并显示「刷新中」，
        // 避免新汇率返回前的窗口期拿旧币种汇率算出可复制的错误金额
        rateIsManual = false;
        rateCurrency = '';
        rateMeta = null;
        apiRate = 0;
        apiRateBase = '';
        els.customRate.value = '';
        els.apiRateDisplay.textContent = '刷新中';
        els.refreshIcon.classList.add('spin');
        updateRateSourceDisplay();
        initRates();
        calculate();
        saveInputsToCookie();
    });

    els.refreshBtn.addEventListener('click', manualRefreshRate); 
    els.themeToggle.addEventListener('click', toggleTheme);
    els.finalValue.addEventListener('click', copyFinalValueAmount);
    els.finalValue.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        copyFinalValueAmount();
    });

    [els.premiumInput, els.salePriceInput].forEach(el => {
        el.addEventListener('input', () => {
            quoteLastEdited = el === els.salePriceInput ? 'sale' : 'premium';
            syncQuoteFields();
            debouncedSave();
        });

        el.addEventListener('blur', () => {
            syncQuoteFields({ formatActive: true });
            saveInputsToCookie();
        });
    });

    // Firefox：date input 改为 visibility:hidden，不接收点击 → 在 wrapper 上绑定点击来触发 showPicker()
    // 非 Firefox：原生透明日历指示器在 webkit 上会自己响应点击，同时下面的 icon handler 作为后备
    if (document.documentElement.classList.contains('is-firefox')) {
        document.querySelectorAll('.date-input-wrapper').forEach((wrapper) => {
            wrapper.addEventListener('click', () => {
                const input = wrapper.querySelector('input[type="date"]');
                if (!input) return;
                try {
                    if (typeof input.showPicker === 'function') {
                        input.showPicker();
                    } else {
                        input.focus();
                    }
                } catch (err) {
                    // ignore
                }
            });
        });
    } else {
        // 非 Firefox：点击右侧自定义日历图标触发 picker
        document.querySelectorAll('.date-input-wrapper .date-input-icon').forEach((icon) => {
            icon.addEventListener('click', (e) => {
                const input = icon.parentElement && icon.parentElement.querySelector('input[type="date"]');
                if (!input) return;
                e.preventDefault();
                try {
                    if (typeof input.showPicker === 'function') {
                        input.showPicker();
                    } else {
                        input.focus();
                    }
                } catch (err) {
                    input.focus();
                }
            });
        });
    }

    // 价格 / 汇率 输入校验：负数或非法时高亮红边
    [els.price, els.customRate].forEach(el => {
        el.addEventListener('input', () => validateNumberInput(el));
        validateNumberInput(el);
    });

    els.salePriceInput.addEventListener('input', () => validateNumberInput(els.salePriceInput));
    validateNumberInput(els.salePriceInput);

    // ESC 关闭模态 / 限流提示
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (!modal.el.classList.contains('hidden')) closeImageModal();
        if (els.rateLimitTip.classList.contains('show')) hideRateLimitTip();
    });
}

function validateNumberInput(el) {
    const raw = el.value.trim();
    if (raw === '') {
        // type=number 的 bad input（德语区逗号小数等）：视觉上有内容但 .value 是
        // 空串，不能当合法空值放行，否则价格会静默按 0 计算
        const bad = !!(el.validity && el.validity.badInput);
        el.classList.toggle('input-invalid', bad);
        return !bad;
    }
    const v = parseFloat(raw);
    const ok = Number.isFinite(v) && v >= 0;
    el.classList.toggle('input-invalid', !ok);
    return ok;
}

function initQuoteFields() {
    updateQuotePlaceholders();
    syncQuoteFields();
}

function formatMoney(value) {
    return Number.isFinite(value) ? value.toFixed(2) : '';
}

function updatePremiumTone(value) {
    els.premiumInput.classList.remove('premium-positive', 'premium-negative', 'premium-neutral');

    if (!Number.isFinite(value) || value === 0) {
        els.premiumInput.classList.add('premium-neutral');
    } else if (value > 0) {
        els.premiumInput.classList.add('premium-positive');
    } else {
        els.premiumInput.classList.add('premium-negative');
    }
}

function updateSaleTone(isNeutral) {
    els.salePriceInput.classList.toggle('sale-neutral', isNeutral);
}

function updateQuotePlaceholders() {
    els.premiumInput.placeholder = '0.00';
    els.salePriceInput.placeholder = formatMoney(remainingValueCNY) || '0.00';
}

// 有 diff 才写输入框：每次输入都会重算并联动报价，无变化时回写会打断光标/选中
function setInputValue(el, next) {
    if (el.value !== next) el.value = next;
}

function syncQuoteFields(options = {}) {
    const { formatActive = false } = options;
    const premiumRaw = els.premiumInput.value.trim();
    const saleRaw = els.salePriceInput.value.trim();

    updateQuotePlaceholders();

    if (quoteLastEdited === 'sale') {
        const salePrice = parseQuoteValue(saleRaw);

        if (Number.isFinite(salePrice)) {
            const premium = salePrice - remainingValueCNY;
            setInputValue(els.premiumInput, formatMoney(premium));
            if (formatActive) setInputValue(els.salePriceInput, formatMoney(salePrice));
            updatePremiumTone(premium);
            updateSaleTone(false);
        } else {
            setInputValue(els.premiumInput, '');
            updatePremiumTone(NaN);
            updateSaleTone(true);
        }
        return;
    }

    const premium = premiumRaw === '' ? 0 : parseQuoteValue(els.premiumInput.value);

    if (Number.isFinite(premium)) {
        if (premiumRaw === '') {
            setInputValue(els.salePriceInput, '');
            updatePremiumTone(0);
            updateSaleTone(true);
            return;
        }

        const salePrice = remainingValueCNY + premium;
        setInputValue(els.salePriceInput, formatMoney(salePrice));
        if (formatActive) setInputValue(els.premiumInput, formatMoney(premium));
        updatePremiumTone(premium);
        updateSaleTone(premiumRaw === '' || premium === 0);
    } else {
        setInputValue(els.salePriceInput, '');
        updatePremiumTone(NaN);
        updateSaleTone(true);
    }
}

function debounce(func, wait) {
    let timeout;
    return function(...args) {
        clearTimeout(timeout);
        timeout = setTimeout(() => func.apply(this, args), wait);
    };
}

// 隐私模式/禁用站点数据时 localStorage 可能直接抛错：降级到内存 Map，保住本次会话可用
const memoryStorage = new Map();
const safeStorage = {
    getItem(key) {
        try { return localStorage.getItem(key); } catch (_) { return memoryStorage.has(key) ? memoryStorage.get(key) : null; }
    },
    setItem(key, value) {
        try { localStorage.setItem(key, value); } catch (_) { memoryStorage.set(key, String(value)); }
    },
    removeItem(key) {
        try { localStorage.removeItem(key); } catch (_) { memoryStorage.delete(key); }
    }
};

function initTheme() {
    const stored = safeStorage.getItem('theme');
    if (stored === 'dark' || (stored === null && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.classList.add('dark');
        updateToggleUI(true);
    } else {
        document.documentElement.classList.remove('dark');
        updateToggleUI(false);
    }
}

function toggleTheme() {
    const isDark = document.documentElement.classList.toggle('dark');
    safeStorage.setItem('theme', isDark ? 'dark' : 'light');
    updateToggleUI(isDark);
}

function updateToggleUI(isDark) {
    if (isDark) {
        els.themeToggleKnob.classList.add('translate-x-6');
        els.themeToggleKnob.classList.remove('translate-x-1');
    } else {
        els.themeToggleKnob.classList.remove('translate-x-6');
        els.themeToggleKnob.classList.add('translate-x-1');
    }
}

// 注意：函数名沿用历史命名（setCookie / getCookie），实际底层是 localStorage + 过期时间，
// 同时兼容旧版本可能写到 document.cookie 的数据。
function setCookie(name, value, hours) {
    const expiresAt = Date.now() + (hours * 60 * 60 * 1000);
    safeStorage.setItem(name, JSON.stringify({ value, expiresAt }));
}

function getCookie(name) {
    const stored = safeStorage.getItem(name);
    if (stored) {
        try {
            const parsed = JSON.parse(stored);
            if (!parsed.expiresAt || parsed.expiresAt > Date.now()) {
                return parsed.value || "";
            }
            safeStorage.removeItem(name);
        } catch (e) {
            safeStorage.removeItem(name);
        }
    }

    // document.cookie 兼容路径里的历史数据可能含畸形百分号序列，decodeURIComponent
    // 抛出的 URIError 不能外溢（初始化链上的每个消费方都会被打断）
    try {
        const cname = name + "=";
        const decodedCookie = decodeURIComponent(document.cookie);
        const ca = decodedCookie.split(';');
        for(let i = 0; i <ca.length; i++) {
            let c = ca[i];
            while (c.charAt(0) == ' ') {
                c = c.substring(1);
            }
            if (c.indexOf(cname) == 0) {
                return c.substring(cname.length, c.length);
            }
        }
    } catch (e) { /* 非法编码：当无历史数据处理 */ }
    return "";
}

async function getHtmlToImage() {
    if (!htmlToImageModulePromise) {
        htmlToImageModulePromise = import('html-to-image');
    }

    return htmlToImageModulePromise;
}

function canvasToBlob(canvas, type, quality) {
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

/*
 * 生成用于展示/保存/上传的图片二进制。
 *
 * 注意：不支持 WebP 编码的浏览器（Safari 的 canvas.toBlob('image/webp')）会
 * 静默返回 PNG —— 一张卡片 PNG 约 1.8MB，既超上传上限也浪费流量。所以这里
 * 逐级降级：WebP → JPEG(0.92/0.85/0.78/0.7) → 缩到 70% 再试，保证结果 ≤ 500KB。
 */
async function encodeCardImage(canvas) {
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

    const scaled = document.createElement('canvas');
    scaled.width = Math.max(1, Math.round(canvas.width * 0.7));
    scaled.height = Math.max(1, Math.round(canvas.height * 0.7));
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

function resetGeneratedImage() {
    if (generatedImageUrl) {
        URL.revokeObjectURL(generatedImageUrl);
    }
    generatedImageUrl = '';
    generatedImageBlob = null;
    sharedImageUrl = '';
}

function syncDateDisplay(input) {
    const wrapper = input && input.parentElement;
    const display = wrapper && wrapper.querySelector('.date-display-value');
    if (!display) return;
    display.textContent = formatDateForDisplay(input.value);
}

function saveInputsToCookie() {
    const data = {
        price: els.price.value,
        currency: els.currency.value,
        cycle: Array.from(els.cycles).find(r => r.checked)?.value || "365",
        dueDate: els.dueDate.value,
        tradeDate: els.tradeDate.value,
        customRate: els.customRate.value,
        rateIsManual,
        premium: els.premiumInput.value,
        salePrice: els.salePriceInput.value,
        quoteLastEdited
    };
    setCookie(INPUTS_KEY, JSON.stringify(data), INPUTS_TTL_HOURS);
    // 表单一变就把状态同步进 hash：用户随手复制地址栏也是一条可复算链接
    syncHash();
}

function loadInputsFromCookie() {
    const saved = getCookie(INPUTS_KEY) || getCookie(LEGACY_INPUTS_KEY);
    if (saved) {
        try {
            const data = JSON.parse(saved);
            // 本地留存是用户可改的数据：逐项白名单校验，脏字段丢弃而不是把页面带崩
            if (!data || typeof data !== 'object' || Array.isArray(data)) return;
            const scalar = (v) => typeof v === 'string' || typeof v === 'number';
            const validDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
            const validCurrency = typeof data.currency === 'string'
                && Object.prototype.hasOwnProperty.call(currencySymbols, data.currency);
            if (scalar(data.price) && String(data.price) !== '') els.price.value = String(data.price);
            if (validCurrency) els.currency.value = data.currency;
            if (validDate(data.dueDate)) els.dueDate.value = data.dueDate;
            if (validDate(data.tradeDate)) els.tradeDate.value = data.tradeDate;
            if (scalar(data.customRate) && String(data.customRate) !== '') els.customRate.value = String(data.customRate);
            // 手动改过的汇率要活过刷新，不能被缓存汇率覆盖
            if (data.rateIsManual && scalar(data.customRate) && String(data.customRate) !== '') {
                rateIsManual = true;
                rateCurrency = validCurrency ? data.currency : els.currency.value;
            }
            if(data.quoteLastEdited === 'sale' || data.quoteLastEdited === 'premium') {
                quoteLastEdited = data.quoteLastEdited;
                if (quoteLastEdited === 'sale' && scalar(data.salePrice) && String(data.salePrice) !== '') {
                    els.salePriceInput.value = String(data.salePrice);
                } else if (quoteLastEdited === 'premium' && scalar(data.premium) && parseFloat(String(data.premium)) !== 0) {
                    els.premiumInput.value = String(data.premium);
                }
            }
            if (data.cycle !== undefined && data.cycle !== null && data.cycle !== '') {
                const cycle = Number(data.cycle);
                if (CYCLE_VALUES.includes(cycle)) {
                    const radio = document.querySelector(`input[name="cycle"][value="${cycle}"]`);
                    if(radio) radio.checked = true;
                }
            }
            updateCurrencySymbol();
        } catch(e) { console.error("Cookie parse error", e); }
    }
}

function currentCycleDays() {
    for (const radio of els.cycles) {
        if (radio.checked) {
            const days = parseInt(radio.value, 10);
            if (Number.isFinite(days) && days > 0) return days;
        }
    }
    return 365;
}

/*
 * 可复算链接：状态只写进 hash。
 * 用 hash 而不是 query，是因为这里装的是价格和日期——query 会进 CDN/服务端访问日志，
 * hash 不会离开浏览器。
 */
function currentHash() {
    const query = encodeState({
        currency: els.currency.value,
        price: els.price.value,
        // 只带「用户自己钉住」的汇率：自动汇率属于当天行情，让对方按他那天的算更诚实
        rate: rateIsManual ? els.customRate.value : '',
        cycleDays: currentCycleDays(),
        tradeDate: els.tradeDate.value,
        dueDate: els.dueDate.value,
        premium: els.premiumInput.value
    });
    return query ? `#${query}` : '';
}

function syncHash() {
    if (!hashArmed) return;
    const base = location.pathname + location.search;
    const next = base + currentHash();
    if (next === base + location.hash) return;
    history.replaceState(null, '', next);
}

// 把链接里的参数覆盖到表单上。只覆盖合法字段，其余保持用户本地留存的值。
function applyHashState() {
    const state = parseState(location.hash, {
        currencies: Object.keys(currencySymbols),
        cycles: CYCLE_VALUES
    });

    let currencyChanged = false;
    if (state.currency && state.currency !== els.currency.value) {
        els.currency.value = state.currency;
        currencyChanged = true;
    }
    if (state.price !== undefined) els.price.value = String(state.price);
    if (state.cycleDays !== undefined) {
        const radio = document.querySelector(`input[name="cycle"][value="${state.cycleDays}"]`);
        if (radio) radio.checked = true;
    }
    if (state.tradeDate) els.tradeDate.value = state.tradeDate;
    if (state.dueDate) els.dueDate.value = state.dueDate;
    if (state.premium !== undefined) {
        els.premiumInput.value = state.premium > 0 ? String(state.premium) : '';
        quoteLastEdited = 'premium';
    } else if (state.price !== undefined) {
        // 链接带价格但没带溢价：发送方溢价为空，清掉本地残留的溢价/总价，
        // 否则 initQuoteFields → syncQuoteFields 会拿本地旧总价反推出与发送方不一致的溢价
        els.premiumInput.value = '';
        els.salePriceInput.value = '';
        quoteLastEdited = 'premium';
    }
    // 链接里的汇率视同「手动锁定」：否则会被自动汇率覆盖，复算结果对不上
    if (state.rate !== undefined) {
        els.customRate.value = String(state.rate);
        rateIsManual = true;
        rateCurrency = els.currency.value;
    }
    if (currencyChanged) updateCurrencySymbol();
}

function updateRateSourceDisplay() {
    const link = els.rateSourceLink;
    if (!link) return;

    const source = rateMeta && rateMeta.source;
    if (!source || source === 'CNY') {
        link.textContent = '来源';
        link.title = '人民币无需汇率';
        link.href = 'https://www.exchangerate-api.com';
        return;
    }

    const label = RATE_SOURCE_LABEL[source] || source;
    const day = rateMeta.date ? rateMeta.date.slice(5) : '';
    link.textContent = day ? `${label} ${day}` : label;
    link.title = `${RATE_SOURCE_HOST[source] || source} · ${rateMeta.date || '取数日未知'}`;
    link.href = source === 'ecb' ? 'https://www.frankfurter.dev/' : 'https://www.exchangerate-api.com';
}

/*
 * 按源顺序取汇率，先成功先用：
 *   1. open.er-api.com：每日更新、覆盖全部币种（含 TWD），日期是 UTC 更新日；
 *   2. ECB（frankfurter）：欧洲央行工作日参考价，日期是「上一个欧洲工作日」，不含 TWD。
 * 两家都失败才抛错，错误里带上每一家的原因，方便判断是断网还是币种不支持。
 */
async function fetchRate(base) {
    if (base === 'CNY') {
        return { rate: 1, date: new Date().toISOString().slice(0, 10), source: 'CNY' };
    }

    const attempts = [
        { source: 'er-api', url: API_URL, parse: (json) => rateFromErApi(json, base) },
        { source: 'ecb', url: RATE_API_ECB(base), parse: (json) => rateFromEcb(json, base) }
    ];

    const failures = [];
    for (const attempt of attempts) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), RATE_FETCH_TIMEOUT_MS);
        try {
            const response = await fetch(attempt.url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const parsed = attempt.parse(await response.json());
            if (!parsed) throw new Error('该源无此币种报价');
            return parsed;
        } catch (error) {
            const reason = error && error.name === 'AbortError'
                ? `超时 ${RATE_FETCH_TIMEOUT_MS}ms`
                : (error && error.message ? error.message : String(error));
            failures.push(`${attempt.source}: ${reason}`);
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error(failures.join(' / '));
}

async function initRates() {
    const base = els.currency.value;

    // 用户手动填过汇率：不拿缓存值覆盖，只把归属币种对齐
    if (rateIsManual && els.customRate.value.trim() !== '') {
        rateCurrency = base;
        calculate();
        return;
    }

    if (base === 'CNY') {
        finishRateUpdate(1, base, { date: new Date().toISOString().slice(0, 10), source: 'CNY' });
        return;
    }

    const cacheKey = `vps_rate_${base}`;
    const cachedData = getCookie(cacheKey);

    if (cachedData) {
        let data = null;
        try { data = JSON.parse(cachedData); } catch (e) { data = null; }
        const cachedRate = data && typeof data === 'object' && !Array.isArray(data) ? Number(data.rate) : NaN;
        if (Number.isFinite(cachedRate) && cachedRate > 0) {
            // 旧缓存只有 {rate, time}：按取数时间还原日期，来源按主源补
            const timeMs = Number(data.time);
            const timeDate = Number.isFinite(timeMs) && timeMs > 0 ? new Date(timeMs) : null;
            const cachedDate = typeof data.date === 'string' && data.date
                ? data.date
                : (timeDate && !Number.isNaN(timeDate.getTime()) ? timeDate.toISOString().slice(0, 10) : '');
            finishRateUpdate(cachedRate, base, {
                date: cachedDate,
                source: data.source === 'ecb' ? 'ecb' : 'er-api'
            });
        } else {
            // 脏缓存（结构不对/汇率非法）：当无缓存处理，走一次自动刷新
            manualRefreshRate(false);
        }
    } else {
        manualRefreshRate(false);
    }
}

async function manualRefreshRate(isUserClick = true) {
    const base = els.currency.value;
    if (base === 'CNY') return;

    const limitKey = "vps_refresh_limit";
    const rawLimit = getCookie(limitKey);
    let limitData = { count: 0, resetTime: Date.now() + RATE_CACHE_HOURS*3600*1000 };

    if (rawLimit) {
        try {
            const parsed = JSON.parse(rawLimit);
            if (parsed.resetTime && Date.now() < parsed.resetTime) {
                limitData = parsed;
            } else {
                limitData = { count: 0, resetTime: Date.now() + RATE_CACHE_HOURS*3600*1000 };
            }
        } catch(e) {}
    }

    if (isUserClick) {
        if (limitData.count >= MANUAL_REFRESH_LIMIT) {
            showRateLimitTip();
            return;
        }
        limitData.count++;
        const hoursLeft = (limitData.resetTime - Date.now()) / (1000*3600);
        setCookie(limitKey, JSON.stringify(limitData), Math.max(0.1, hoursLeft));
    }

    await fetchExchangeRate();
}

async function fetchExchangeRate() {
    // base 必须在 await 之前捕获并贯穿到底：慢网下用户切走币种后，过期的响应
    // 若还按「当前币种」写回，旧汇率会静默套在新币种上算出错误金额。
    const base = els.currency.value;
    // 请求序号：同币种在途请求乱序（EUR→USD→EUR 或手动刷新）时只有最新一次能写回
    const seq = ++rateReqSeq;
    els.refreshIcon.classList.add('spin');
    els.apiRateDisplay.textContent = "刷新中";

    try {
        const result = await fetchRate(base);

        // 已被更新的请求取代，或响应回来时币种已切换：丢弃这个过期结果
        if (seq !== rateReqSeq || els.currency.value !== base) return;

        finishRateUpdate(result.rate, base, { date: result.date, source: result.source });

        // 缓存连取数日与来源一起存：命中缓存时仍能说清「哪天的汇率」
        const cacheData = JSON.stringify({
            rate: result.rate,
            date: result.date,
            source: result.source,
            time: Date.now()
        });
        setCookie(`vps_rate_${base}`, cacheData, RATE_CACHE_HOURS);
        saveInputsToCookie();
    } catch (error) {
        // 过期请求的失败不能清掉最新请求/当前币种的状态
        if (seq !== rateReqSeq) return;
        console.error(error);
        els.apiRateDisplay.textContent = "汇率刷新";
        els.refreshIcon.classList.remove("spin");
        // 币种已切走（例如切到 CNY 后旧请求失败）：状态由新币种路径接管，什么都不动
        if (els.currency.value !== base) return;
        // 用捕获的 base 判断归属：此时读当前币种不可信
        if (rateCurrency !== base) {
            els.customRate.value = '';
            rateCurrency = '';
            apiRate = 0;
            apiRateBase = '';
            rateMeta = null;
            updateRateSourceDisplay();
            calculate();
            showToast("获取汇率失败，请手动填写");
        } else {
            showToast("获取汇率失败");
        }
    }
}

function finishRateUpdate(rate, base, meta = null) {
    apiRate = rate;
    apiRateBase = base;
    rateMeta = meta ? { date: meta.date || '', source: meta.source || '' } : null;
    els.customRate.value = rate.toFixed(4);
    rateCurrency = base;
    rateIsManual = false;
    els.apiRateDisplay.textContent = "汇率刷新";
    els.refreshIcon.classList.remove('spin');
    updateRateSourceDisplay();
    calculate();
}

function showRateLimitTip() {
    els.rateLimitTip.classList.add('show');
    if (rateLimitTimer) clearTimeout(rateLimitTimer);
    rateLimitTimer = setTimeout(() => {
        hideRateLimitTip();
    }, 2000);
}

function hideRateLimitTip() {
    els.rateLimitTip.classList.remove('show');
    if (rateLimitTimer) {
        clearTimeout(rateLimitTimer);
        rateLimitTimer = null;
    }
}

function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    // 连续 toast 时清掉上一个定时器，避免前一条的收尾把后一条提前隐藏
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        els.toast.classList.remove('show');
        toastTimer = null;
    }, 2000);
}

function getBlackFriday(year) {
    const novemberFirst = new Date(year, 10, 1);
    const firstThursday = 1 + ((4 - novemberFirst.getDay() + 7) % 7);
    const thanksgivingDay = firstThursday + 21;
    return new Date(year, 10, thanksgivingDay + 1);
}

function getNextBlackFriday(date) {
    const currentYearBlackFriday = getBlackFriday(date.getFullYear());
    return date.getTime() < currentYearBlackFriday.getTime()
        ? currentYearBlackFriday
        : getBlackFriday(date.getFullYear() + 1);
}

function initDates() {
    const now = new Date();
    // 交易日期同样要持久化：只有空值时才默认成今天
    if (!els.tradeDate.value) els.tradeDate.value = formatDate(now);
    syncDateDisplay(els.tradeDate);
    if (els.dueDate.value) {
        syncDateDisplay(els.dueDate);
        return;
    }
    const targetDueDate = getNextBlackFriday(now);
    els.dueDate.value = formatDate(targetDueDate);
    syncDateDisplay(els.dueDate);
}

function formatDate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function updateCurrencySymbol() {
    const code = els.currency.value;
    const sym = currencySymbols[code] || code;
    els.symbolDisplay.textContent = sym;
    // Dynamically adjust input left padding to prevent symbol/text overlap
    requestAnimationFrame(() => {
        const symRect = els.symbolDisplay.getBoundingClientRect();
        const inputRect = els.price.getBoundingClientRect();
        const neededPad = symRect.right - inputRect.left + 6;
        els.price.style.paddingLeft = Math.max(neededPad, 32) + 'px';
    });
}

function calculate() {
    const priceRaw = parseFloat(els.price.value);
    const price = Number.isFinite(priceRaw) && priceRaw >= 0 ? priceRaw : 0;
    // 汇率归属收敛到 state.js 的 deriveRate：以 rateCurrency 为准，
    // 非当前币种的残留汇率一律按 0 处理（切币种窗口期不再算错钱）
    const rate = deriveRate({
        currency: els.currency.value,
        rateCurrency,
        rateIsManual,
        apiRate,
        apiRateBase,
        inputValue: els.customRate.value,
    });

    let cycleDays = 365;
    for (const radio of els.cycles) {
        if (radio.checked) { cycleDays = parseInt(radio.value, 10); break; }
    }

    const totalCNY = price * rate;
    els.priceCNYPreview.textContent = `≈${totalCNY.toFixed(2)}元`;

    // 计算全部收敛到 calc.js（纯函数，有单测覆盖）
    const result = computeRemaining({
        price,
        rate,
        cycleDays,
        tradeDate: els.tradeDate.value,
        dueDate: els.dueDate.value
    });

    // 空 / 非法日期：清空结果区，给出占位提示
    if (!result) {
        lastCalc = null;
        remainingValueCNY = 0;
        setFinalValueDisplay('0.00');
        els.originalCurrencyValue.textContent = '请填写到期日 / 交易日';
        els.daysRemaining.textContent = '--';
        els.progressBar.style.width = '0%';
        els.progressText.textContent = '--';
        syncQuoteFields();
        return;
    }

    els.progressBar.style.width = `${result.barPct}%`;
    remainingValueCNY = result.valueCNY;
    setFinalValueDisplay(result.valueCNY.toFixed(2));

    // 汇率为空（如切币种后拉取失败）：提示补汇率，而不是给出 0 元
    if (rate === 0 && price > 0 && els.currency.value !== 'CNY') {
        els.originalCurrencyValue.textContent = '请填写汇率';
    } else {
        els.originalCurrencyValue.textContent = `≈ ${result.valueOrig.toFixed(2)} ${els.currency.value}`;
    }

    els.daysRemaining.textContent = result.days > 0 ? result.days : '0';
    els.progressText.textContent = `${result.labelPct}%`;

    // 先联动报价输入框，再组装 lastCalc：否则这里读到的是联动前的旧溢价/总价
    syncQuoteFields();

    // 结构化留存：copyResult 从这里取数（复制时再叠加输入框实时值）
    lastCalc = {
        price,
        currency: els.currency.value,
        rate,
        days: result.days,
        valueCNY: result.valueCNY,
        valueOrig: result.valueOrig,
        // 周期文案来自常量表，不再读 DOM 的 innerText：改版式不该改掉复制出去的内容
        cycleText: cycleLabel(cycleDays),
        // 汇率取数日与来源：卡片/文案据此自证口径；手动汇率时为 null
        rateMeta,
        premium: els.premiumInput.value || '0.00',
        salePrice: els.salePriceInput.value || '',
        tradeDate: els.tradeDate.value,
        dueDate: els.dueDate.value,
    };
}

function setFinalValueDisplay(value) {
    els.finalValue.textContent = value;
    const numericLength = value.replace(/[^0-9]/g, '').length;
    const isLongValue = numericLength >= 7;
    els.finalValue.classList.toggle('final-value-long', isLongValue);
    els.finalValue.closest('.result-amount-row')?.classList.toggle('final-value-row-long', isLongValue);
}

function copyResult() {
    // 溢价/总价以输入框实时值为准：只改溢价或只改总价不会触发 calculate，
    // 不能沿用 lastCalc 里上一次的快照
    const c = withQuoteFields(lastCalc, {
        premiumRaw: els.premiumInput.value,
        saleRaw: els.salePriceInput.value
    });
    // 汇率为空/日期不全时 DOM 文本是提示语，老实现会把它和 NaN 一起复制出去
    if (!c || !(c.rate > 0)) {
        showToast('请先填写完整价格与汇率');
        return;
    }
    copyTextToClipboard(buildCopyMarkdown(c), flashCopyButton);
}

function copyTextToClipboard(text, done) {
    const fallbackCopy = () => {
        const textArea = document.createElement("textarea");
        textArea.value = text;
        textArea.setAttribute('readonly', '');
        textArea.style.position = 'fixed';
        textArea.style.opacity = '0';
        document.body.appendChild(textArea);
        textArea.select();
        try { document.execCommand("copy"); } catch (_) {}
        document.body.removeChild(textArea);
    };

    if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(text).then(done).catch(() => { fallbackCopy(); done(); });
    } else {
        fallbackCopy();
        done();
    }
}

function copyFinalValueAmount() {
    const amount = els.finalValue.textContent.trim();
    if (!amount) return;
    copyTextToClipboard(amount, flashAmountCopyTip);
}

function flashAmountCopyTip() {
    if (!els.amountCopyTip) return;
    els.amountCopyTip.classList.add('show');
    clearTimeout(flashAmountCopyTip._t);
    flashAmountCopyTip._t = setTimeout(() => {
        els.amountCopyTip.classList.remove('show');
    }, 1500);
}

function flashButton(btn, text) {
    if (!btn) return;
    const label = btn.querySelector('span');
    const originalText = label ? label.textContent : '';
    btn.classList.add('btn-copied');
    if (label) label.textContent = text;
    clearTimeout(flashButton._t);
    flashButton._t = setTimeout(() => {
        btn.classList.remove('btn-copied');
        if (label) label.textContent = originalText;
    }, 1500);
}

function flashCopyButton() {
    flashButton(document.getElementById('copyBtn'), '已复制 ✓');
}

function copyShareLink() {
    // 先把当前状态落到地址栏，再复制：对方打开即是同一套参数
    hashArmed = true;
    syncHash();
    const url = location.origin + location.pathname + currentHash();
    copyTextToClipboard(url, () => flashButton(document.getElementById('linkBtn'), '链接已复制 ✓'));
}

const modal = {
    el: document.getElementById('imageModal'),
    img: document.getElementById('generatedImage'),
    loading: document.getElementById('modalLoading'),
    actions: document.getElementById('modalActions'),
    close: document.getElementById('closeImageModalBtn')
};

// 关闭动画的定时器：重新生成/重开模态框时必须先取消，否则挂起的回调会在
// 生成过程中把模态框藏掉并清空图片
let modalCloseTimer = null;

function openImageModal() {
    if (modalCloseTimer) { clearTimeout(modalCloseTimer); modalCloseTimer = null; }
    modal.el.classList.remove('hidden');
    // Force reflow
    void modal.el.offsetWidth;
    modal.el.classList.add('opacity-100');
    // 焦点进对话框：读屏/键盘用户不会停留在背景内容上
    modal.close?.focus();
    document.addEventListener('keydown', trapModalFocus);
    // 分享能力探测延迟到真正打开图片预览时（一次会话只探一次）：
    // 静态/Node 托管不会在每次页面加载都多打一次无效的 /api/share
    initShareSupport();
}

function closeImageModal() {
    modal.el.classList.remove('opacity-100');
    document.removeEventListener('keydown', trapModalFocus);
    if (modalCloseTimer) clearTimeout(modalCloseTimer);
    modalCloseTimer = setTimeout(() => {
        modalCloseTimer = null;
        modal.el.classList.add('hidden');
        modal.img.classList.add('hidden');
        modal.actions.classList.add('hidden');
        modal.loading.classList.remove('hidden');
        modal.img.src = '';
        resetGeneratedImage();
        document.getElementById('imgBtn')?.focus();
    }, 300);
}

// 对话框内的 Tab 焦点循环：焦点不会落到被 backdrop 遮住的背景元素上
function trapModalFocus(e) {
    if (e.key !== 'Tab' || modal.el.classList.contains('hidden')) return;
    const focusables = [...modal.el.querySelectorAll('button:not([disabled])')];
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
    }
}

// Close modal on background click
modal.el.addEventListener('click', (e) => {
    if (e.target === modal.el) closeImageModal();
});

function generateImage() {
    // 生成期间不重复触发：连点会并发跑导出补丁与恢复，互相踩踏
    if (generatingImage) return;
    generatingImage = true;
    // Show modal immediately to indicate processing
    try {
        openImageModal();
    } catch (e) {
        generatingImage = false;
        showToast(e && e.message ? String(e.message) : '生成出错');
        return;
    }

    // Use setTimeout to allow UI to update before heavy lifting
    setTimeout(async () => {
        let node = null;
        let mainCard = null;
        let restoreQuoteSection = () => {};
        let restoreDateInputs = () => {};
        let restoreNumberInputs = () => {};
        let restoreSelectInputs = () => {};
        try {
            node = document.getElementById('captureRoot');
            mainCard = document.getElementById('mainCard');
            if (!node || !mainCard) throw new Error('页面结构异常，无法生成图片');
            node.classList.add('exporting');
            mainCard.classList.add('exporting');
            restoreQuoteSection = prepareQuoteSectionForExport(mainCard, els.premiumInput.value);
            restoreDateInputs = prepareDateInputsForExport(mainCard);
            restoreNumberInputs = prepareNumberInputsForExport(mainCard);
            restoreSelectInputs = prepareSelectInputsForExport(mainCard);

            const htmlToImage = await getHtmlToImage();
            const rect = node.getBoundingClientRect();
            const cardRect = mainCard.getBoundingClientRect();
            const cssWidth = Math.max(1, Math.ceil(rect.width));
            const widthBasedRatio = SHARE_IMAGE_MIN_WIDTH / cssWidth;
            const isLowEndDevice = (typeof navigator !== 'undefined'
                && typeof navigator.deviceMemory === 'number'
                && navigator.deviceMemory > 0
                && navigator.deviceMemory <= 4)
                || (typeof window !== 'undefined' && window.innerWidth < 400);
            const maxRatio = isLowEndDevice
                ? SHARE_IMAGE_LOW_END_MAX_PIXEL_RATIO
                : SHARE_IMAGE_MAX_PIXEL_RATIO;
            // WebKit/Safari 对非整数 pixelRatio 的 box-shadow 与网格平铺渲染不准确，
            // 会导致导出样式与 Chromium 不一致；这里向上取整为整数，保证跨浏览器一致。
            const rawRatio = Math.max(SHARE_IMAGE_MIN_PIXEL_RATIO, widthBasedRatio);
            const pixelRatio = Math.min(maxRatio, Math.ceil(rawRatio));
            const filter = (element) => {
                if (!element || !element.id) return true;
                // toast / 限流提示 / 金额复制提示都浮在结果区上方，不排除会烙进分享图
                return !['themeToggle', 'btnContainer', 'footerWrap', 'toast', 'rateLimitTip', 'amountCopyTip'].includes(element.id);
            };
            const style = { transform: 'scale(1)' };

            // 两层捕获 + 合成：阴影不再交给 DOM 序列化（WebKit 首次导出会丢），改由 Canvas 直接画。
            // 背景层：卡片 visibility:hidden 保留占位，root 尺寸不变。
            mainCard.style.visibility = 'hidden';
            let bgCanvas;
            try {
                bgCanvas = await htmlToImage.toCanvas(node, {
                    width: Math.ceil(rect.width),
                    height: Math.ceil(rect.height),
                    pixelRatio,
                    filter,
                    style
                });
            } finally {
                mainCard.style.visibility = '';
            }

            // 卡片层：只抓卡片自身，四周天然透明。
            const cardCanvas = await htmlToImage.toCanvas(mainCard, {
                width: Math.ceil(cardRect.width),
                height: Math.ceil(cardRect.height),
                pixelRatio,
                filter,
                style
            });

            const canvas = document.createElement('canvas');
            canvas.width = bgCanvas.width;
            canvas.height = bgCanvas.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(bgCanvas, 0, 0);
            const cardX = Math.round((cardRect.left - rect.left) * pixelRatio);
            const cardY = Math.round((cardRect.top - rect.top) * pixelRatio);
            drawExportShadow(ctx, {
                x: cardX,
                y: cardY,
                width: cardCanvas.width,
                height: cardCanvas.height,
                scale: pixelRatio
            }, readExportShadowOptions(mainCard));
            ctx.drawImage(cardCanvas, cardX, cardY);

            const blob = await encodeCardImage(canvas);
            resetGeneratedImage();
            generatedImageUrl = URL.createObjectURL(blob);
            generatedImageBlob = blob;

            modal.loading.classList.add('hidden');
            modal.img.src = generatedImageUrl;
            modal.img.classList.remove('hidden');
            modal.actions.classList.remove('hidden');
        } catch (e) {
            console.error('Synchronous error during image generation:', e);
            closeImageModal();
            showToast(e && e.message ? String(e.message) : '生成出错');
        } finally {
            try { restoreSelectInputs(); } catch (_) {}
            try { restoreNumberInputs(); } catch (_) {}
            try { restoreDateInputs(); } catch (_) {}
            try { restoreQuoteSection(); } catch (_) {}
            if (mainCard) mainCard.classList.remove('exporting');
            if (node) node.classList.remove('exporting');
            generatingImage = false;
        }
    }, 100);
}

/*
 * 分享图服务：/api/share 由 Worker 提供（KV 存储，90 天过期）。
 * 未配置 KV 时健康检查返回 ok:false，按钮保持隐藏，页面其它功能不受影响。
 * 每次页面加载只探一次（延迟到首次打开图片预览），非 Worker 托管不再反复无效探测。
 */
let shareSupportPromise = null;
function initShareSupport() {
    if (shareSupportPromise) return shareSupportPromise;
    const buttons = [els.copyLinkBtn, els.copyMdBtn].filter(Boolean);
    if (!buttons.length) return Promise.resolve();
    shareSupportPromise = (async () => {
        try {
            const res = await fetch('/api/share', { headers: { accept: 'application/json' } });
            // 静态托管 / Node 回退可能返回 200 + text/html（index.html 或 404 页）：先看 Content-Type
            const contentType = res.headers.get('content-type') || '';
            if (!res.ok || !contentType.includes('application/json')) return;
            const data = await res.json();
            if (data && data.ok) buttons.forEach((btn) => btn.classList.remove('hidden'));
        } catch (_) {
            // 本地 vite dev 或后端未部署：静默隐藏
        }
    })();
    return shareSupportPromise;
}

// 上传当前图片并返回直链；已上传过则直接复用
async function ensureShareUrl() {
    if (sharedImageUrl) return sharedImageUrl;
    if (!generatedImageBlob) throw new Error('请先生成图片');

    const res = await fetch('/api/share', {
        method: 'POST',
        headers: { 'content-type': generatedImageBlob.type || 'image/jpeg' },
        body: generatedImageBlob
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.url) {
        throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    sharedImageUrl = data.url;
    return sharedImageUrl;
}

/*
 * 分享按钮共用流程：确保图片已上传 → 生成目标文本 → 复制 → 给出反馈。
 * 上传只做一次，两个按钮共用同一个直链。
 */
const SHARE_BTN_TEXT = {
    copyLinkBtn: '复制图片链接',
    copyMdBtn: '复制 Markdown'
};

function setShareButtonsBusy(busy) {
    Object.keys(SHARE_BTN_TEXT).forEach((id) => {
        const btn = els[id];
        if (btn) btn.disabled = !!busy;
    });
}

function flashShareButton(btn, text) {
    const label = btn && btn.querySelector('span');
    if (!label) return;
    label.textContent = text;
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
        label.textContent = SHARE_BTN_TEXT[btn.id] || '复制';
    }, 1800);
}

async function copyShareContent(btn, buildText, doneText) {
    if (!btn) return;
    const label = btn.querySelector('span');

    if (!sharedImageUrl) {
        setShareButtonsBusy(true);
        if (label) label.textContent = '上传中…';
    }

    try {
        const url = await ensureShareUrl();
        copyTextToClipboard(buildText(url), () => flashShareButton(btn, doneText));
    } catch (e) {
        console.error('share failed', e);
        const reason = e && e.message ? String(e.message) : '上传失败';
        // 失败原因完整走 toast，不再截断塞进按钮文字；按钮文案由 finally 恢复
        showToast(reason);
    } finally {
        setShareButtonsBusy(false);
        if (label && label.textContent === '上传中…') {
            label.textContent = SHARE_BTN_TEXT[btn.id] || '复制';
        }
    }
}

function shareGeneratedImage() {
    return copyShareContent(els.copyLinkBtn, (url) => url, '链接已复制 ✓');
}

// 图片的 Markdown 引用：![VPS 剩余价值](https://jsq.343177.xyz/i/xxx)
function copyImageMarkdown() {
    return copyShareContent(els.copyMdBtn, (url) => `![${SHARE_IMAGE_ALT}](${url})`, '已复制 ✓');
}

// 用 addEventListener 绑定（替代 inline onclick），保持 HTML 与逻辑解耦
function bindActionButtons() {
    const map = [
        ['copyBtn', copyResult],
        ['linkBtn', copyShareLink],
        ['imgBtn', generateImage],
        ['closeImageModalBtn', closeImageModal],
    ];
    for (const [id, fn] of map) {
        const el = document.getElementById(id);
        if (el) el.addEventListener('click', fn);
    }

    if (els.copyLinkBtn) els.copyLinkBtn.addEventListener('click', shareGeneratedImage);
    if (els.copyMdBtn) els.copyMdBtn.addEventListener('click', copyImageMarkdown);

    // 鼠标悬停 / 键盘聚焦时预热 html-to-image，点击瞬间减少等待。仅触发一次。
    const imgBtn = document.getElementById('imgBtn');
    if (imgBtn) {
        const prefetch = () => {
            imgBtn.removeEventListener('pointerenter', prefetch);
            imgBtn.removeEventListener('focus', prefetch);
            try { getHtmlToImage(); } catch (_) {}
        };
        imgBtn.addEventListener('pointerenter', prefetch, { once: true });
        imgBtn.addEventListener('focus', prefetch, { once: true });
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindActionButtons);
} else {
    bindActionButtons();
}

