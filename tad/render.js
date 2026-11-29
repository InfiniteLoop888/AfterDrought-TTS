// 语音控件在正文里的样子：按缓存键找到它，把状态改成可播 / 排队 / 未生成。
// 只碰节点属性，音频数据怎么存怎么取由 cache 负责。
//
// 酒馆 1.19 的 MESSAGE_SANITIZE 会给正文里的每个 class 加 custom- 前缀（只放行 fa-/note-/monospace），
// 所以正文控件的锚点一律用 data-*：DOMPurify 不动 data 属性，class 在 1.19 里保不住。

import { runtime, notifyQueueChange } from './state.js';
import { parseDialogueLines } from './parse.js';
import { markLine } from './mark.js';
import { notify } from './notify.js';
import { canonicalSpeaker, gatewayCharacters } from './roster.js';
import { renderMode, voiceFormat } from './settings.js';
import { cssEscape, escapeHtmlAttr } from './text.js';
import { bubbleKey, keptFromNode, buildBubbleHtml, buildLineHtml, spokenColor, presentDialogue, lineIsInner, speakerKnown, warnUnknownSpeaker } from './voice.js';
import { dropCachedAudio, forgetVoice } from './cache.js';

export const VOICE_NODE = '[data-tad="voice"]';
export function bubblesByKey(key) {
    if (!key) return [];
    // 直接按 data-key 查，不再「先取全部语音控件再过滤」：这句在合成、播放、补状态里被调得很频繁。
    return [...document.querySelectorAll(`#chat ${VOICE_NODE}[data-key="${cssEscape(key)}"]`)];
}

export function effectOfKey(key) {
    return bubblesByKey(key)[0]?.dataset.effect || '';
}

// 库里的音频没了：气泡退回未生成。正排着合成时不要调，那样会在「排队中 / 生成中」之间闪一下。
export function markWaiting(key) {
    bubblesByKey(key).forEach((node) => {
        node.dataset.status = 'waiting';
        node.removeAttribute('data-audio-url');
        node.classList.remove('loading', 'playing', 'paused', 'played', 'error');
    });
}

export function markReady(key, url) {
    bubblesByKey(key).forEach((node) => {
        node.dataset.status = 'ready';
        // 播放地址只留在 runtime.memory 里，节点上不存——旧版本渲染的节点上可能还挂着，顺手清掉。
        delete node.dataset.audioUrl;
        node.classList.remove('loading', 'error');
        node.classList.toggle('played', runtime.playedKeys.has(key));
        delete node.dataset.fresh;
    });
    runtime.engine.prime(key, url);
    notifyQueueChange();
}

export function markQueued(key) {
    bubblesByKey(key).forEach((node) => {
        node.dataset.status = 'queued';
        node.classList.add('loading');
        node.classList.remove('error');
    });
}

// 名单到手或角色表刚刷新过：把还停在 waiting 的气泡按缓存补成 ready。
export function paintCachedStatus() {
    let touched = false;
    document.querySelectorAll(`#chat ${VOICE_NODE}`).forEach((node) => {
        const key = node.dataset.key;
        if (!key || node.dataset.status !== 'waiting' || !runtime.cachedKeys.has(key)) return;
        node.dataset.status = 'ready';
        node.classList.toggle('played', runtime.playedKeys.has(key));
        touched = true;
    });
    if (touched) notifyQueueChange();
}

export function refreshVoiceKeys() {
    document.querySelectorAll(`#chat ${VOICE_NODE}`).forEach((node) => {
        const next = bubbleKey(
            node.dataset.voiceName,
            node.dataset.voiceEmotion || 'default',
            node.dataset.text || '',
        );
        if (!node.dataset.key || node.dataset.key === next) return;
        dropCachedAudio(node.dataset.key);
        node.dataset.key = next;
        node.dataset.status = 'waiting';
        node.removeAttribute('data-audio-url');
        node.classList.remove('loading', 'playing', 'error', 'paused', 'played');
    });
    paintCachedStatus();
}

export function releaseVoiceNode(node) {
    const plain = document.createElement('span');
    plain.dataset.tad = 'kept';
    plain.textContent = keptFromNode(node);
    // 心声退回纯文本时也保留斜体、不带引号。
    if (node.dataset.inner === '1') {
        plain.dataset.inner = '1';
    }
    forgetVoice(node.dataset.key);
    // 气泡模式前面那颗译文节点已经并进 kept 里了，留着会显示两遍。
    const spoken = node.dataset.tadKind === 'line' ? null : node.previousElementSibling;
    node.replaceWith(plain);
    if (spoken?.dataset?.tad === 'spoken') dropSpoken(spoken);
}

export function releaseVoice(key) {
    bubblesByKey(key).forEach(releaseVoiceNode);
}

export function dropSpoken(spoken) {
    if (!spoken) return;
    const gap = spoken.nextSibling;
    if (gap?.nodeType === Node.TEXT_NODE && !gap.textContent.trim()) gap.remove();
    spoken.remove();
}

// 控件当前显示的那句译文：和退回纯文本用的是同一份，换形态时原样搬过去。
export function voiceDisplayOf(node) {
    return keptFromNode(node);
}

// ---------- 正文里的语音标记 → 控件 HTML ----------

// 一组语音标记：正文按行切成「旁白 + 标记 + 旁白 …」，控件 HTML 单独留在 controls 里，
// 等酒馆格式化完再由 waveMarks 换回去。
export function markSpeech(source, streaming = false) {
    const { lines, problems } = parseDialogueLines(source, { streaming, format: voiceFormat() });
    reportDialogueProblems(problems);
    if (!lines.length) return null;
    const controls = [];
    let marked = '';
    let at = 0;
    for (const line of lines) {
        marked += source.slice(at, line.start);
        controls.push(lineVoiceHtml(line));
        const inner = lineIsInner(line);
        // 自由格式且正文里没有可取的显示句时不重复写一遍，只挂控件。
        const display = line.tagOnly ? '' : presentDialogue(line.translation || line.text, inner);
        marked += markLine(controls.length - 1, escapeHtmlAttr(display));
        at = line.end;
    }
    return { text: marked + source.slice(at), controls };
}

// 标签没认出来时给一次提示，别让用户对着一堆原始括号猜。60 秒内不重复。
let lastProblemAt = 0;
let lastProblemText = '';

export function reportDialogueProblems(problems) {
    if (!problems.length) return;
    const unique = [...new Set(problems)];
    const text = unique.slice(0, 3).join('；');
    if (text === lastProblemText && Date.now() - lastProblemAt < 60000) return;
    lastProblemAt = Date.now();
    lastProblemText = text;
    console.info('[AfterDrought TTS] 未识别的语音标记：', unique);
    notify('warning', `有语音标记没认出来：${text}`);
}

export function lineVoiceHtml(line) {
    const speaker = canonicalSpeaker(line.speaker);
    const inner = lineIsInner(line);
    const shown = line.tagOnly ? '' : (line.translation || line.text);
    // 角色表里查不到这个人时，以前整句退成纯文本——读者只会看到「没有气泡也没有请求」。
    // 现在照挂气泡，点下去让网关自己报错，同时提示一次是哪个名字对不上。
    if (gatewayCharacters.length && !speakerKnown(speaker)) warnUnknownSpeaker(speaker);
    if (renderMode() === 'line') {
        const display = shown ? presentDialogue(shown, inner) : '';
        return buildLineHtml(speaker, line.emotion, line.text, line.settled, { display, inner });
    }
    // 气泡模式：先显示那句译文（没有译文就显示念的那句），气泡跟在后面。
    return `${spokenColor(escapeHtmlAttr(presentDialogue(shown, inner)), inner)} ${buildBubbleHtml(speaker, line.emotion, line.text, line.settled, inner)}`;
}
