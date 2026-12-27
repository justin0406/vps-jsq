/*
 * 报价联动纯计算（无 DOM，便于单测）：溢价 ↔ 总价互为换算，输出应写回的输入值
 * 与色调状态，由 main.js 的 syncQuoteFields 负责写 DOM。
 *
 * 返回字段约定：值为 undefined 表示「该输入框不写回」（用户正在编辑的字段不打断光标）。
 */
import { parseQuoteValue } from './export-patches.js';

export function formatMoney(value) {
    return Number.isFinite(value) ? value.toFixed(2) : '';
}

export function deriveQuoteValues({
    quoteLastEdited,
    remainingValueCNY,
    premiumRaw,
    saleRaw,
    formatActive = false,
}) {
    if (quoteLastEdited === 'sale') {
        const salePrice = parseQuoteValue(saleRaw);

        if (Number.isFinite(salePrice)) {
            const premium = salePrice - remainingValueCNY;
            return {
                premiumValue: formatMoney(premium),
                saleValue: formatActive ? formatMoney(salePrice) : undefined,
                premiumTone: premium,
                saleNeutral: false,
            };
        }
        return { premiumValue: '', saleValue: undefined, premiumTone: NaN, saleNeutral: true };
    }

    const premium = premiumRaw === '' ? 0 : parseQuoteValue(premiumRaw);

    if (Number.isFinite(premium)) {
        if (premiumRaw === '') {
            return { premiumValue: undefined, saleValue: '', premiumTone: 0, saleNeutral: true };
        }
        const salePrice = remainingValueCNY + premium;
        return {
            premiumValue: formatActive ? formatMoney(premium) : undefined,
            saleValue: formatMoney(salePrice),
            premiumTone: premium,
            saleNeutral: premiumRaw === '' || premium === 0,
        };
    }
    return { premiumValue: undefined, saleValue: '', premiumTone: NaN, saleNeutral: true };
}
