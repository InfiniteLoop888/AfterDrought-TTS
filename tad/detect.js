// 「这条正文像不像语音格式」：渲染和入队都要先问一遍。

import { compileFormat, hasBracketLine } from './parse.js';
import { voiceFormat } from './settings.js';

// 楼层里有没有语音标签。标准形状只认 <tts>；换了自定义模板就按模板里第一段固定文字找，
// 不再要求那段必须长成 HTML 标签——`【{角色}, {情绪}】…` 这种模板以前一律判成「没有标记」，
// 于是整楼既不渲染也不入队。
export function literalAppears(raw, literal) {
    const base = String(literal || '').trim();
    if (!base) return false;
    const variants = new Set([base]);
    if (base.includes('|')) variants.add(base.replace(/\|/g, '｜'));
    if (base.includes('｜')) variants.add(base.replace(/｜/g, '|'));
    return [...variants].some((part) => part && raw.includes(part));
}

// 只认完整的 `<tts>` 会漏两种常见写法：模型抄成 `<tts >`（多一个空格），
// 以及边生成边显示时还没写完的 `<tts`。漏掉的后果是整楼既不渲染也不入队，还一句提示都没有。
const TTS_OPEN = /<(?:i-)?tts(?=[\s/>]|$)/i;

export function looksLikeVoice(raw) {
    if (!raw) return false;
    if (TTS_OPEN.test(raw)) return true;
    const format = compileFormat(voiceFormat());
    // 标准形状除了 `<tts>` 还接受 `[甘雨, 害羞] "……"`：只认标签会把模型最常见的写法拦在门外。
    if (format.standard) return hasBracketLine(raw);
    const literal = format.literals.map((part) => String(part || '')).find((part) => part.trim());
    // 模板里连一段固定文字都没有时判断不了，交给解析器去看。
    if (!literal) return true;
    return literalAppears(raw, literal);
}
