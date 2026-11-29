// 语音控件在正文里的样子：按缓存键找到它，把状态改成可播 / 排队 / 未生成。
// 只碰节点属性，音频数据怎么存怎么取由 cache 负责。
//
// 酒馆 1.19 的 MESSAGE_SANITIZE 会给正文里的每个 class 加 custom- 前缀（只放行 fa-/note-/monospace），
// 所以正文控件的锚点一律用 data-*：DOMPurify 不动 data 属性，class 在 1.19 里保不住。

import { runtime, notifyQueueChange } from './state.js';
import { cssEscape } from './text.js';
import { bubbleKey } from './voice.js';
import { dropCachedAudio } from './cache.js';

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
