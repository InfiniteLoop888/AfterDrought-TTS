// 切段与入队：把一条消息拆成「角色|情绪|文本」的句子，按需要排进合成队列。
// 什么时候该排（流式、定稿、切聊天）、排哪些（最后一楼）都在这里；怎么合成由 net / player 负责。

import { runtime } from './state.js';
import { VOICE_NODE, markSpeech } from './render.js';
import { isCacheReady } from './cache.js';
import { stopPlayback, enqueue, enqueueSegment, pump, pushAuto, setPlayList, trackOf, trackOfKey, segmentFromButton } from './player.js';
import { notify, applyRegexFilters } from './notify.js';
import { chatContext, currentCharacterName } from './chat.js';
import { canonicalSpeaker, gatewayCharacters } from './roster.js';
import { enabled, fullScope, voiceFormat } from './settings.js';
import { parseDialogueLines, splitSentences } from './parse.js';
import { bubbleKey, speakerKnown } from './voice.js';

export function generating() {
    const stop = document.querySelector('#mes_stop');
    if (!stop) return false;
    return getComputedStyle(stop).display !== 'none';
}

export function replyStreaming() {
    return runtime.streaming || generating();
}

export function lastMesText() {
    const nodes = document.querySelectorAll('.mes_text');
    return nodes.length ? nodes[nodes.length - 1] : null;
}

// DOM 里没有控件时（比如刚编辑过的楼层），从原始正文里现拼一份出来，顺序和正文一致。
export function segmentsFromPlain(text) {
    const marked = markSpeech(applyRegexFilters(text));
    if (!marked) return [];
    const holder = document.createElement('div');
    holder.innerHTML = marked.controls.join('');
    return [...holder.querySelectorAll(VOICE_NODE)].map((node) => ({
        key: node.dataset.key,
        speaker: node.dataset.voiceName,
        emotion: node.dataset.voiceEmotion || 'default',
        effect: node.dataset.effect || '',
        text: node.dataset.text,
        fresh: false,
        autoplay: false,
    }));
}

const SPEECH_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function decodeSpeechEntities(text) {
    return String(text || '').replace(/&(#?\w+);/g, (match, name) => SPEECH_ENTITIES[name] ?? match);
}

// 念的文本要去掉排版符号：HTML、代码块、Markdown、表格、分隔线、列表符号。
export function stripForSpeech(html) {
    const plain = String(html || '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/~~~[\s\S]*?~~~/g, ' ')
        .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, ' ')
        .replace(/^\s*\|.*\|\s*$/gm, ' ')
        .replace(/^\s*(?:[-*+]|\d+[.、)])\s+/gm, '')
        .replace(/^\s*>\s?/gm, '')
        .replace(/[*_~`#>|]+/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n');
    return decodeSpeechEntities(plain).trim();
}

export function markupToSpeech(text) {
    const source = applyRegexFilters(String(text || ''))
        .replace(/<(tucao|advice|think)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    // 每句台词只念标签里的文本。line.start 已经把前面那句译文圈进去了（自由格式只圈标签），
    // 所以直接按区间替换成念的文本，一句不会念两遍，也不挑模板。
    const { lines } = parseDialogueLines(source, { format: voiceFormat() });
    let spoken = '';
    let at = 0;
    for (const line of lines) {
        spoken += source.slice(at, line.start);
        spoken += line.text ? `\n${line.text}\n` : ' ';
        at = line.end;
    }
    return stripForSpeech(spoken + source.slice(at));
}

export function fullSegments(text, speaker) {
    const who = canonicalSpeaker(speaker);
    return splitSentences(markupToSpeech(text)).map((line) => ({
        key: bubbleKey(who, 'default', line),
        speaker: who,
        emotion: 'default',
        text: line,
        fresh: false,
        autoplay: false,
    }));
}

export function queueMessage(mes, autoplay, full = false) {
    if (!enabled() || !mes || mes.getAttribute('is_user') === 'true') return;
    stopPlayback();
    const id = Number(mes.getAttribute('mesid'));
    const entry = chatContext()?.chat?.[id];
    const raw = typeof entry?.mes === 'string' ? entry.mes : (mes.querySelector('.mes_text')?.innerText || '');
    const speaker = String(entry?.name || currentCharacterName() || '').trim();
    if (!speaker || (gatewayCharacters.length && !speakerKnown(speaker))) {
        notify('warning', speaker ? `${speaker} 没有配音` : '没有可朗读的内容');
        return;
    }
    const segments = (full || fullScope()) ? fullSegments(raw, speaker) : segmentsFromPlain(raw);
    if (!segments.length) {
        notify('warning', '没有可朗读的内容');
        return;
    }
    runtime.readingMes = mes;
    // 整楼连播时先记下句子顺序，播放条才能上一句/下一句。
    setPlayList(segments.map((segment) => trackOfKey(segment.key)));
    segments.forEach((segment) => enqueueSegment({ ...segment, autoplay: !!autoplay }));
}

export function queueLastMessage(autoplay) {
    const mes = [...document.querySelectorAll('#chat .mes')].pop();
    queueMessage(mes, autoplay, fullScope());
}

export function mountFullButtons() {
    const active = enabled() && fullScope();
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        const existing = mes.querySelector('.tad-full-play');
        if (!active || mes.getAttribute('is_user') === 'true') {
            existing?.remove();
            return;
        }
        const row = mes.querySelector('.mes_buttons');
        if (!row || existing) return;
        const btn = document.createElement('div');
        btn.className = 'mes_button tad-full-play';
        btn.title = '朗读这条消息';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-volume-high';
        btn.append(icon);
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (runtime.readingMes === mes) {
                stopPlayback();
                return;
            }
            queueMessage(mes, true, true);
        });
        row.append(btn);
    });
}

// 句子已经在合成队列里（流式期间提前排过队），自动朗读不能因为 enqueue 被 queued 挡掉
// 就漏播：这里补一个自动播放位。同一句只推一次，免得播两遍。
export function promoteAuto(btn) {
    const key = btn?.dataset?.key;
    if (!key) return;
    if (runtime.autoList.some((item) => item.key === key)) return;
    pushAuto(trackOf(btn));
}

export function scheduleLast(autoplay) {
    if (!enabled()) return;
    const last = lastMesText();
    if (!last) return;
    last.querySelectorAll(VOICE_NODE).forEach((btn) => {
        if (btn.dataset.settled === '0') return;
        // 「本机有缓存」但内存里没有 URL（刷新后、或被 LRU 收回）：自动朗读要主动取回来排在后面。
        if (btn.dataset.status === 'ready' && !runtime.memory.has(btn.dataset.key)) {
            if (!autoplay) return;
            btn.dataset.autoplay = '1';
            enqueueSegment(segmentFromButton(btn, true));
            return;
        }
        if (autoplay && btn.dataset.status !== 'ready' && btn.dataset.status !== 'error') btn.dataset.autoplay = '1';
        if (btn.dataset.status === 'waiting') enqueue(btn, { autoplay });
        else if (autoplay && btn.dataset.status === 'queued') promoteAuto(btn);
    });
    pump();
}

// 刷新页面 / 切聊天进楼之后要排的只有「最后一楼」：历史楼层里没生成过的句子读者没
// 打开就不该替他花网关，而最后一楼正是接下来要读的那一条，提前合成好，点一下就有声。
// 这里只入队不播放（autoplay=false），要不要出声由读者点，或者自动朗读设置决定。
// 酒馆把楼层渲染出来是异步的，首屏拿不到 .mes_text 就短间隔重试，最多约 5 秒。
let pendingLastTimer = 0;
const PENDING_LAST_RETRIES = 8;
export function queueLastPending(attempt = 0) {
    clearTimeout(pendingLastTimer);
    if (!enabled() || generating()) return;
    const last = lastMesText();
    // 缓存清单没读完之前别下结论：那一楼可能本来就有音频，排上去等于白合成一遍。
    if (!isCacheReady() || !last || !last.querySelector(VOICE_NODE)) {
        if (attempt >= PENDING_LAST_RETRIES) return;
        pendingLastTimer = setTimeout(() => queueLastPending(attempt + 1), 600);
        return;
    }
    scheduleLast(false);
}

// 流式输出时同一句话会随着 token 一直变长，而缓存键由文本拼出来——文本一变就是另一句。
// 所以这里只给「同一个 key 连续扫描都在、并且至少稳了这么久」的句子派发：半截台词不会
// 骗走请求，已定稿的句子又能边生成边合成。生成结束时 GENERATION_ENDED 仍会兜底排一遍。
const STREAM_STABLE_MS = 300;
// key → 第一次看到它的时间戳。放 runtime：切聊天、重新生成时外面要一把清空。
// （见 runtime.streamSeen，这里整个换掉，不是原地清）

export function queueStreamStable() {
    if (!enabled() || !replyStreaming()) return;
    const last = lastMesText();
    if (!last) return;
    const now = Date.now();
    const seen = new Map();
    last.querySelectorAll(VOICE_NODE).forEach((btn) => {
        if (btn.dataset.settled === '0' || btn.dataset.status !== 'waiting') return;
        const key = btn.dataset.key;
        if (!key) return;
        const firstSeen = runtime.streamSeen.get(key);
        // 这一轮才冒出来的句子先记账不下发，等下一次扫描还是同一句话才认它定稿。
        if (firstSeen === undefined) {
            seen.set(key, now);
            return;
        }
        seen.set(key, firstSeen);
        if (now - firstSeen < STREAM_STABLE_MS) return;
        // 流式中途只入队不播放，免得正文还在写就出声；自动朗读由生成结束统一接管。
        enqueue(btn, { autoplay: false });
    });
    runtime.streamSeen = seen;
}
