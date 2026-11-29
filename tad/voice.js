// 气泡与行内控件：缓存键、说话人属性、HTML 字符串。只负责「长什么样」，
// 什么时候插进正文由 render 层决定（见 index.js 的 patchMesText 一带）。

import { escapeHtmlAttr, glueWords, stripDashes } from './text.js';
import { splitEmotion } from './prompt.js';
import { emotionTextMode } from './settings.js';
import { canonicalSpeaker, gatewayCharacter, normalizeName, rosterNames, gatewayCharacters, voiceRevision } from './roster.js';
import { notify } from './notify.js';
import { unmark } from './mark.js';
import { runtime } from './state.js';

// 正文控件的锚点一律用 data-*：酒馆 1.19 的 MESSAGE_SANITIZE 会给 class 加 custom- 前缀，保不住。
const BARS_HTML = '<span data-tad="waves"><span data-tad="bar"></span><span data-tad="bar"></span><span data-tad="bar"></span></span>';
export function bubbleKey(speaker, emotion, text) {
    const who = canonicalSpeaker(speaker);
    // 语气段（第二段）同样会在流式里带「-」、定稿后消失，键里也按同一条规则清掉，
    // 否则文本没变、只有语气少了根连线，照样会重新合成一次。
    return `${who}\n${stripDashes(emotion)}\n${glueWords(text)}\n${voiceRevision(who)}`;
}

/** 本机缓存里有没有这条：有就立刻画成带声波的可点击状态。 */
export function isCached(key) {
    return runtime.cachedKeys.has(key) || runtime.memory.has(key);
}

export function voiceAttrs(speaker, emotion, text, settled) {
    // 别名先归并到显示名，缓存键和播放条才不会同一个角色出现两份。
    speaker = canonicalSpeaker(speaker);
    // 连接符既不该进键，也不该进请求：流式中途带、定稿后没有，同一句只该合成一次。
    text = glueWords(text);
    // 「电话·开心」：标记词只决定播放音效，送给网关的情绪是后面的「开心」。
    const spoken = splitEmotion(emotion);
    const key = bubbleKey(speaker, spoken.emotion, text);
    // 只要本机缓存里有这条就算就绪：刷新后立刻显示声波，点一下就能播。
    const known = isCached(key);
    const status = known ? 'ready' : (runtime.pending.has(key) ? 'queued' : 'waiting');
    const settledAttr = settled ? '' : ' data-settled="0"';
    const effectAttr = spoken.effect ? ` data-effect="${spoken.effect}"` : '';
    const effectName = spoken.effect === 'phone' ? '电话' : (spoken.effect === 'inner' ? '心声' : '');
    const shownEmotion = spoken.emotion && spoken.emotion !== 'default' ? ` · ${spoken.emotion}` : '';
    const label = `播放 ${speaker}${shownEmotion}${effectName ? `（${effectName}音效）` : ''}`;
    // 声波是 span，键盘和读屏都够不着。补上按钮语义和标签。
    // 播放地址不再写到 DOM 上：内存里的 blob URL 会被 LRU 回收，节点指着它就成了坏链接。
    const attrs = ` role="button" tabindex="0" aria-label="${escapeHtmlAttr(label)}" data-status="${status}" data-key="${escapeHtmlAttr(key)}" data-text="${escapeHtmlAttr(text)}" data-voice-name="${escapeHtmlAttr(speaker)}" data-voice-emotion="${escapeHtmlAttr(spoken.emotion)}"${effectAttr}${settledAttr}`;
    return { attrs };
}

export function buildBubbleHtml(speaker, emotion, text, settled = true, inner = false) {
    const state = voiceAttrs(speaker, emotion, text, settled);
    const width = Math.min(220, 60 + Math.max(2, Math.ceil(text.length * 0.25)) * 10);
    const seconds = Math.max(2, Math.ceil(text.length * 0.25));
    // 气泡只显示声波和大致时长，长句不好分辨，用 title 补上说话人和台词开头。
    const excerpt = text.length > 40 ? `${text.slice(0, 40)}…` : text;
    const spoken = splitEmotion(emotion);
    const effectName = spoken.effect === 'phone' ? '电话' : (spoken.effect === 'inner' ? '心声' : '');
    const shown = spoken.emotion && spoken.emotion !== 'default' ? ` · ${spoken.emotion}` : '';
    const tip = `${speaker}${shown}${effectName ? `（${effectName}）` : ''}：${excerpt}`;
    return `<span data-tad="voice" data-tad-kind="bubble" style="width: ${width}px"${state.attrs}${inner ? ' data-inner="1"' : ''} title="${escapeHtmlAttr(tip)}">${BARS_HTML}<span data-tad="duration">${seconds}&quot;</span></span>`;
}

export function spokenColor(html, inner = false) {
    return `<span data-tad="spoken"${inner ? ' data-inner="1"' : ''}>${html}</span>`;
}

export function presentDialogue(text, inner = false) {
    const value = String(text || '').trim();
    // 心声本来就不带引号（斜体显示），和 ST 的 data-sttts-inner 一致。
    if (inner) return value;
    // 中文弯引号（“”）、全角引号也要认，否则会在已有引号外面再套一层半角引号。
    if (/^[「『\u201C\u201D\u2018\u2019\uFF02"]/.test(value)) return value;
    // 补引号时用中文引号：解析时原引号已被剥掉，用半角的话正文和别的楼层对不上。
    return `\u201C${value}\u201D`;
}

// 情绪字段里写着心声就算心声：这类台词在正文里不带引号，斜体显示。
// 语气描述模式里第二段是一整句提示，说到「内心」「独白」只是描述，不是标记。
export function innerVoice(emotion) {
    if (emotionTextMode()) return false;
    return /心声|内心|独白|inner/i.test(emotion || '');
}

export function lineIsInner(line) {
    if (emotionTextMode()) return false;
    return line.inner === true || innerVoice(line.emotion);
}

// 扩展关掉时正文不再改写，把「译文<tts>角色|情绪|文本</tts>」收成读者该看的样子。
// 顺带清掉可能残留的标记字符，免得私用区字符留在正文里。
export function humanizeTtsTags(html) {
    return unmark(String(html || ''))
        .replace(/(["」』\u201D\u2019\uFF02])\s*<(?:i-)?tts>[\s\S]*?<\/(?:i-)?tts>/gi, '$1')
        .replace(/<(?:i-)?tts>([\s\S]*?)<\/(?:i-)?tts>/gi, (match, inner) => {
            const parts = String(inner).replace(/｜/g, '|').split('|');
            const spoken = parts.length >= 2 ? parts[parts.length - 1].trim() : '';
            if (!spoken) return '';
            const emotion = parts.length === 3 ? parts[1].trim() : '';
            return escapeHtmlAttr(presentDialogue(spoken, innerVoice(emotion)));
        });
}

export function buildLineHtml(speaker, emotion, text, settled = true, options = {}) {
    const state = voiceAttrs(speaker, emotion, text, settled);
    const spoken = splitEmotion(emotion);
    const effectName = spoken.effect === 'phone' ? '电话' : (spoken.effect === 'inner' ? '心声' : '');
    const title = `${speaker}${spoken.emotion && spoken.emotion !== 'default' ? ` · ${spoken.emotion}` : ''}${effectName ? `（${effectName}）` : ''}`;
    const display = options.display ?? presentDialogue(text, options.inner);
    const innerAttr = options.inner ? ' data-inner="1"' : '';
    return `<span data-tad="voice" data-tad-kind="line"${state.attrs}${innerAttr} title="${escapeHtmlAttr(title)}"><span data-tad="line-body">${escapeHtmlAttr(display)}</span><span data-tad="line-mark">${BARS_HTML}</span></span>`;
}

export function speakerKnown(name) {
    if (!gatewayCharacters.length) return true;
    return gatewayCharacter(name) !== null;
}

// 同一个名字只提示一次：每楼每句都弹一遍反而看不清。
const warnedSpeakers = new Set();
export function warnUnknownSpeaker(name) {
    const key = normalizeName(name) || String(name || '');
    if (warnedSpeakers.has(key)) return;
    warnedSpeakers.add(key);
    const roster = gatewayCharacters.map((item) => rosterNames(item).name).filter(Boolean).slice(0, 8).join('、');
    console.warn(`[tts-afterdrought] 网关角色表里没有「${name}」，这句可能合不出来。表里有：${roster || '（空）'}`);
    notify('warning', `网关角色表里没有「${name}」，这句可能合不出来。表里有：${roster || '（空）'}`);
}

export function keptFromNode(node) {
    const inner = node.dataset.inner === '1';
    if (node.dataset.tadKind === 'line') {
        return node.querySelector('[data-tad="line-body"]')?.textContent || presentDialogue(node.dataset.text || '', inner);
    }
    // 气泡模式：读者看到的是气泡前面那句译文，退回纯文本时留下的也该是译文，不是原文。
    const spoken = node.previousElementSibling;
    if (spoken?.dataset?.tad === 'spoken') return spoken.textContent || '';
    return presentDialogue(node.dataset.text || '', inner);
}

// 自动连播队列也存 { key, node }：同一楼里重复的台词会被当成两句，各自高亮、各自记已播。
