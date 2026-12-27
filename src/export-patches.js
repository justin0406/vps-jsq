/*
 * 导出前的 DOM 补丁层。
 *
 * 为什么不是一个渲染库的事：html-to-image 把 DOM 序列化成 SVG <foreignObject> 再交给浏览器，
 * 于是「浏览器自己在截图时不肯渲染的东西」全都会丢——不同引擎丢的部位还不一样：
 *   - Safari：丢 box-shadow、丢表单控件的原生外观渲染；
 *   - Firefox：number input 的上下按钮（-moz-appearance）会在截图里复活；
 *   - 任何引擎：<select> 的选中项由 UA 内部状态决定，序列化后不一定保留。
 * 这些函数只做「导出窗口内临时替换/预烘焙」，返回 restore，调用方负责在 finally 里复原。
 * 拆成模块是为了让导出引擎的 A/B 回归能复用同一套补丁（见 repo-audit/vps-jsq/export-lab）。
 */
export function formatDateForDisplay(value) {
    return value ? value.replace(/-/g, '/') : '--/--/--';
}

export function parseQuoteValue(value) {
    if (typeof value !== 'string' || value.trim() === '') return NaN;
    return parseFloat(value);
}

export function prepareDateInputsForExport(node) {
    const restoreTasks = [];
    const inputs = node.querySelectorAll('input[type="date"]');

    inputs.forEach((input) => {
        const wrapper = input.parentElement;
        if (!wrapper) return;
        const display = wrapper.querySelector('.date-display-value') || document.createElement('span');
        const hadDisplay = wrapper.contains(display);
        if (!hadDisplay) {
            display.className = 'date-display-value text-xs md:text-sm font-medium tabular-nums';
            wrapper.insertBefore(display, input.nextSibling);
        }
        display.classList.add('date-display-export');
        display.textContent = formatDateForDisplay(input.value);
        // visibility:hidden 而非 display:none：保留 input 在文档流中的占位高度，
        // 避免 wrapper 塌陷导致 position:absolute 的 display 层变为 0px 高度。
        input.style.visibility = 'hidden';

        restoreTasks.push(() => {
            input.style.visibility = '';
            display.classList.remove('date-display-export');
            if (!hadDisplay) display.remove();
        });
    });

    return () => {
        restoreTasks.reverse().forEach((restore) => restore());
    };
}

/*
 * html-to-image 序列化时无法可靠保留 -webkit-/-moz-appearance 这类伪元素相关样式，
 * Firefox 截图里 number input 会重新出现上下调节按钮。导出前用 div 替换，导出后还原。
 */
export function prepareNumberInputsForExport(node) {
    const restoreTasks = [];
    const inputs = node.querySelectorAll('input[type="number"]');

    inputs.forEach((input) => {
        const display = document.createElement('div');
        display.className = input.className;
        const cs = window.getComputedStyle(input);
        // 保留输入框的对齐方式（部分 number 框是居中显示的）
        display.style.display = 'flex';
        display.style.alignItems = 'center';
        display.style.justifyContent = cs.textAlign === 'center'
            ? 'center'
            : (cs.textAlign === 'right' ? 'flex-end' : 'flex-start');
        // 保留动态计算的左内边距，防止多字符货币符号（如 NT$）在截图时与数值重叠
        display.style.paddingLeft = cs.paddingLeft;
        display.textContent = input.value || input.placeholder || '';
        input.style.display = 'none';
        input.parentElement && input.parentElement.insertBefore(display, input);

        restoreTasks.push(() => {
            input.style.display = '';
            display.remove();
        });
    });

    return () => {
        restoreTasks.reverse().forEach((restore) => restore());
    };
}

/*
 * 卡片投影：直接画在输出 canvas 上，不再走 DOM。
 *
 * 早先是把 Canvas 烘焙的阴影 PNG 塞进 DOM（div+background-image，后来换成 <img>）让
 * html-to-image 一起序列化。实测 WebKit 下这条路不可靠：div/canvas 载体直接被丢，
 * <img> 载体在「页面内第一次导出」时仍被丢（Chromium 首次即正常），而真实用户正是
 * 「打开页面生成一次」。decode()、延时、双 rAF、预热捕获四种补救都无效，不是时序问题。
 *
 * 改成两层捕获 + 合成：背景层（隐藏卡片）→ 画阴影 → 贴卡片层（透明底）。
 * 阴影由 Canvas 2D 的 shadowBlur 直接产生，不经过任何序列化，跨引擎确定。
 *
 * rect 用输出 canvas 的像素坐标（已乘 pixelRatio），blur/offset/radius 同样按比例放大。
 * 圆角/模糊/偏移/颜色/填充色全部来自 #mainCard 的 CSS 变量与计算样式
 * （style.css 中 --export-shadow-*）：改卡片样式时导出图自动联动，不再两处硬编码。
 */
const SHADOW_DEFAULTS = {
    radius: 20,
    blur: 26,
    offsetY: 8,
    color: 'rgba(15, 23, 42, 0.2)',
    fill: '#f7f8fa',
};

export function readExportShadowOptions(el) {
    const cs = window.getComputedStyle(el);
    const readPx = (name) => {
        const v = parseFloat(cs.getPropertyValue(name));
        return Number.isFinite(v) ? v : NaN;
    };
    const computedRadius = parseFloat(cs.borderTopLeftRadius);
    const radius = Number.isFinite(computedRadius) ? computedRadius : readPx('--export-shadow-radius');
    const blur = readPx('--export-shadow-blur');
    const offsetY = readPx('--export-shadow-offset-y');
    const color = cs.getPropertyValue('--export-shadow-color').trim();
    const fill = cs.getPropertyValue('--export-shadow-fill').trim();
    return {
        radius: Number.isFinite(radius) ? radius : SHADOW_DEFAULTS.radius,
        blur: Number.isFinite(blur) ? blur : SHADOW_DEFAULTS.blur,
        offsetY: Number.isFinite(offsetY) ? offsetY : SHADOW_DEFAULTS.offsetY,
        color: color || SHADOW_DEFAULTS.color,
        fill: fill || SHADOW_DEFAULTS.fill,
    };
}

export function drawExportShadow(ctx, rect, options = {}) {
    const { x, y, width: rw, height: rh, scale } = rect;
    const radiusPx = Number.isFinite(options.radius) ? options.radius : SHADOW_DEFAULTS.radius;
    const blurPx = Number.isFinite(options.blur) ? options.blur : SHADOW_DEFAULTS.blur;
    const offsetYPx = Number.isFinite(options.offsetY) ? options.offsetY : SHADOW_DEFAULTS.offsetY;
    const color = options.color || SHADOW_DEFAULTS.color;
    const fill = options.fill || SHADOW_DEFAULTS.fill;
    const radius = Math.min(Math.max(radiusPx, 0), rw / 2, rh / 2) * scale;
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = blurPx * scale;
    ctx.shadowOffsetY = offsetYPx * scale;
    // 填充色只是阴影的形状来源，真正的卡片像素由卡片层盖上去
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + rw, y, x + rw, y + rh, radius);
    ctx.arcTo(x + rw, y + rh, x, y + rh, radius);
    ctx.arcTo(x, y + rh, x, y, radius);
    ctx.arcTo(x, y, x + rw, y, radius);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
}

export function prepareQuoteSectionForExport(mainCard, premiumRaw) {
    const premium = parseQuoteValue(premiumRaw);
    const shouldHideQuote = !Number.isFinite(premium) || premium === 0;
    mainCard.classList.toggle('quote-export-empty', shouldHideQuote);

    return () => {
        mainCard.classList.remove('quote-export-empty');
    };
}

export function prepareSelectInputsForExport(node) {
    const restoreTasks = [];
    const selects = node.querySelectorAll('select');

    selects.forEach((select) => {
        const selectedValue = select.value;
        const selectedIndex = select.selectedIndex;
        const optionSnapshots = Array.from(select.options).map((option) => ({
            defaultSelected: option.defaultSelected,
            hasSelectedAttr: option.hasAttribute('selected')
        }));

        Array.from(select.options).forEach((option) => {
            const isCurrent = option.value === select.value;
            option.defaultSelected = isCurrent;
            option.toggleAttribute('selected', isCurrent);
        });

        restoreTasks.push(() => {
            Array.from(select.options).forEach((option, index) => {
                const snapshot = optionSnapshots[index];
                option.defaultSelected = snapshot.defaultSelected;
                option.toggleAttribute('selected', snapshot.hasSelectedAttr);
            });
            select.value = selectedValue;
            if (select.value !== selectedValue) select.selectedIndex = selectedIndex;
        });
    });

    return () => {
        restoreTasks.reverse().forEach((restore) => restore());
    };
}

