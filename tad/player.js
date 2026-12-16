// 播放：把一句音频放出来、播放条上的上一句/下一句、自动朗读的排队与接续。
// 音频从哪来（内存缓存还是网关）由 cache / net 决定，这里只管什么时候放、放完接哪句。

import { runtime, notifyQueueChange, waitQueueChange } from './state.js';
import { touchMemory, touchCacheTime, ensureCachedUrl } from './cache.js';
import { fetchAudio, cancelRemote, SkipVoice } from './net.js';
import { VOICE_NODE, bubblesByKey, effectOfKey, markReady, markQueued, releaseVoice } from './render.js';
import { reportFailure } from './notify.js';
import { playbackSettings, effectsEnabled } from './settings.js';

// 播放期状态：只在下面这些函数之间流动，不进 runtime。
let playToken = 0;
let draining = false;
let pumping = false;
export function pushAuto(track) {
    if (!track?.key) return;
    if (runtime.autoList.some((item) => item.key === track.key && (item.node || null) === (track.node || null))) return;
    runtime.autoList.push(track);
}

export function stopPlayback() {
    const stale = [...runtime.inflightRequests.values()];
    runtime.inflightRequests.clear();
    playToken += 1;
    runtime.readingMes = null;
    runtime.speechAbort.abort();
    runtime.speechAbort = new AbortController();
    runtime.genQueue.splice(0, runtime.genQueue.length);
    runtime.pending.clear();
    runtime.autoList.splice(0, runtime.autoList.length);
    runtime.engine.stop();
    if (runtime.audio) {
        runtime.audio.pause();
        runtime.audio = null;
    }
    notifyQueueChange();
    hidePlayer();
    document.querySelectorAll(VOICE_NODE).forEach((node) => {
        node.classList.remove('playing', 'loading', 'paused');
        delete node.dataset.autoplay;
        if (node.dataset.status === 'generating' || node.dataset.status === 'queued') {
            node.dataset.status = 'waiting';
        }
    });
    cancelRemote(stale);
}

export async function playUrl(url, key = '', effect = '') {
    if (!url) return;
    // 播到它就说明这句还在用：把淘汰顺序往后挪一位。
    touchCacheTime(key);
    let handled = false;
    // 上一句走 <audio> 兜底时会留在 runtime.audio；audio.js:307 的 stop() 不管它。
    // handled 要到 audio.js:338-344 的 begin Promise 播完才返回，故在起播前
    // 按 stopPlayback:32-35 同一口径 pause 并清 null，补上成功分支缺的停旧句。
    // drainAutoplay 不递增 playToken：这里 pause 旧句会让旧 playBubble 的收尾
    // markPlayed/hidePlayer 盖掉刚 showPlayer 的新播放条（C-40/C-47 同族，待人工），故该链沿用基线。
    if (runtime.audio && !draining) {
        runtime.audio.pause();
        runtime.audio = null;
    }
    try {
        handled = await runtime.engine.play(url, key || url, { effect: effectsEnabled() ? effect : '' });
    } catch {
        handled = false;
    }
    if (handled) return;
    // 没有 WebAudio 或解码失败时退回原来的 <audio>。音效链依赖 WebAudio，这里只保底出声。
    if (runtime.audio) runtime.audio.pause();
    const next = new Audio(url);
    next.playbackRate = runtime.engine.rate;
    // 走 <audio> 时音量由元素自己管，不设的话设置面板里的音量对这条路径完全无效。
    next.volume = runtime.engine.volume;
    next.addEventListener('timeupdate', () => {
        const duration = Number.isFinite(next.duration) ? next.duration : 0;
        paintProgress({
            key,
            time: next.currentTime,
            duration,
            progress: duration ? Math.min(1, next.currentTime / duration) : 0,
        });
    });
    runtime.audio = next;
    await new Promise((resolve) => {
        const finish = () => {
            if (runtime.audio === next) runtime.audio = null;
            resolve();
        };
        next.onended = finish;
        next.onpause = finish;
        next.onerror = finish;
        next.play().catch(finish);
    });
}

// ---------- 迷你播放条：当前句字幕 + 逐句进度 ----------
// playList 是「这次朗读的句子顺序」，每条是 { key, node }：node 是这一句对应的那个气泡。
// 同一楼里重复的台词（两次「嗯。」）各有各的 node，上一句/下一句不会都指回第一处。
const playList = [];
let playPos = -1;
let liveTrack = null;
// 进度每 200ms 刷一次，别每次都全页扫一遍气泡，只记住当前这句的节点。
let progressNodes = [];

export function playerBarNode() {
    return document.querySelector('#tad-player');
}

export function trackOf(node) {
    return node?.dataset?.key ? { key: node.dataset.key, node } : null;
}

export function trackOfKey(key) {
    return key ? { key, node: null } : null;
}

// 这句要亮哪些节点：点出来的句子只亮自己；全文朗读没有节点，才按 key 找。
export function trackNodes(track) {
    if (track?.node) return [track.node];
    return bubblesByKey(track?.key || '');
}

export function tracksOfMessage(node) {
    const holder = node?.closest('.mes_text') || node?.closest('.mes');
    const single = trackOf(node);
    if (!holder) return single ? [single] : [];
    const tracks = [...holder.querySelectorAll(VOICE_NODE)].map(trackOf).filter(Boolean);
    return tracks.length ? tracks : (single ? [single] : []);
}

export function setPlayList(tracks) {
    const list = (Array.isArray(tracks) ? tracks : []).filter((track) => !!track?.key);
    playList.splice(0, playList.length, ...list);
    playPos = -1;
}

export function clockText(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function playerLabel(node) {
    if (!node) return '';
    const speaker = node.dataset.voiceName || '';
    const emotion = node.dataset.voiceEmotion && node.dataset.voiceEmotion !== 'default' ? ` · ${node.dataset.voiceEmotion}` : '';
    const effect = node.dataset.effect === 'phone' ? '（电话）' : (node.dataset.effect === 'inner' ? '（心声）' : '');
    return `${speaker}${emotion}${effect}`;
}

export function queueNote() {
    if (!playList.length || playPos < 0) return '';
    const left = playList.length - playPos - 1;
    return left > 0 ? `还有 ${left} 句` : '最后一句';
}

export function syncPlayerPause() {
    const bar = playerBarNode();
    if (!bar) return;
    const button = bar.querySelector('[data-tad-player="pause"]');
    if (!button) return;
    const playing = !!runtime.engine.current && !runtime.engine.paused;
    button.textContent = playing ? '暂停' : '继续';
    // <audio> 兜底没有暂停点，别给一个点了会跳句的按钮。
    button.hidden = !runtime.engine.current;
}

export function paintPlayerInfo(track) {
    const bar = playerBarNode();
    if (!bar) return;
    const node = track?.node || bubblesByKey(track?.key || '')[0];
    bar.querySelector('.tad-player-who').textContent = playerLabel(node);
    bar.querySelector('.tad-player-text').textContent = node?.dataset.text || '';
    bar.querySelector('[data-tad-player="queue"]').textContent = queueNote();
    syncPlayerPause();
}

export function showPlayer(track) {
    if (track) liveTrack = track;
    if (!liveTrack) return;
    // playList 的项与 liveTrack 常是两次 trackOf 产出的不同对象，indexOf 按对象身份定位会落空。
    // 有 node 时按 node 身份认这一句（同楼重复台词各有各的 node），无 node 仍按身份与 key 回退。
    const index = liveTrack.node
        ? playList.findIndex((item) => item.node === liveTrack.node)
        : playList.indexOf(liveTrack);
    playPos = index >= 0 ? index : playList.findIndex((item) => item.key === liveTrack.key);
    progressNodes = trackNodes(liveTrack);
    const bar = playerBarNode();
    if (bar) bar.hidden = false;
    paintPlayerInfo(liveTrack);
    paintProgress({ progress: 0 });
}

export function hidePlayer() {
    liveTrack = null;
    progressNodes.forEach((node) => node.style.removeProperty('--tad-progress'));
    progressNodes = [];
    const bar = playerBarNode();
    if (bar) {
        bar.hidden = true;
        bar.style.setProperty('--tad-progress', '0%');
    }
}

// 进度：播放条上一条线，当前句上也跟着走一格，算是逐句高亮。
export function paintProgress({ progress = 0, duration = 0, time = 0 } = {}) {
    const pct = Math.max(0, Math.min(100, Math.round((Number(progress) || 0) * 100)));
    const bar = playerBarNode();
    if (bar) {
        bar.style.setProperty('--tad-progress', `${pct}%`);
        const clock = bar.querySelector('[data-tad-player="time"]');
        if (clock) clock.textContent = duration ? `${clockText(time)} / ${clockText(duration)}` : '';
    }
    progressNodes.forEach((node) => node.style.setProperty('--tad-progress', `${pct}%`));
}

export function pauseCurrent() {
    if (!runtime.engine.current || runtime.engine.paused) return false;
    if (!runtime.engine.pause()) return false;
    trackNodes(liveTrack).forEach((node) => {
        node.classList.remove('playing');
        node.classList.add('paused');
    });
    syncPlayerPause();
    return true;
}

export function resumeCurrent() {
    if (!runtime.engine.paused || !runtime.engine.current) return false;
    if (!runtime.engine.resume()) return false;
    trackNodes(liveTrack).forEach((node) => {
        node.classList.remove('paused');
        node.classList.add('playing');
    });
    syncPlayerPause();
    return true;
}

export function togglePause() {
    // 先认 WebAudio 的暂停点；退回 <audio> 时只能整体暂停。
    if (runtime.engine.current) {
        if (runtime.engine.paused) resumeCurrent();
        else pauseCurrent();
        return;
    }
    if (runtime.audio) {
        // <audio> 兜底时没有「从暂停点续播」，空格就当停止。
        stopPlayback();
        return;
    }
    if (playList.length) stepPlay(1);
}

// 上一句/下一句：没生成好的那句交给「从这句继续」，把后面的句子一起排上。
export function stepPlay(delta) {
    if (!playList.length || !delta) return;
    const base = playPos >= 0 ? playPos : (delta > 0 ? -1 : playList.length);
    const index = Math.max(0, Math.min(playList.length - 1, base + delta));
    const track = playList[index];
    const node = track?.node || bubblesByKey(track?.key || '')[0];
    if (!node) return;
    playPos = index;
    if (node.dataset.status === 'ready') {
        playBubble(node);
        return;
    }
    playFromNode(node);
}

export function bindPlayerBar(bar) {
    const hit = (name, handler) => {
        const button = bar.querySelector(`[data-tad-player="${name}"]`);
        if (button) button.addEventListener('click', handler);
    };
    hit('prev', () => stepPlay(-1));
    hit('next', () => stepPlay(1));
    hit('pause', () => togglePause());
    hit('close', () => stopPlayback());
}

export function segmentFromButton(btn, autoplay) {
    return {
        key: btn.dataset.key,
        speaker: btn.dataset.voiceName,
        emotion: btn.dataset.voiceEmotion || 'default',
        effect: btn.dataset.effect || '',
        text: btn.dataset.text,
        fresh: btn.dataset.fresh === '1',
        autoplay: !!autoplay,
        track: trackOf(btn),
    };
}

export function markPlayed(track) {
    const key = track?.key;
    if (!key) return;
    runtime.playedKeys.add(key);
    trackNodes(track).forEach((node) => node.classList.add('played'));
}

export function enqueue(btn, { autoplay = false } = {}) {
    if (!btn || (btn.dataset.status !== 'waiting' && btn.dataset.status !== 'error')) return;
    if (autoplay) btn.dataset.autoplay = '1';
    btn.dataset.status = 'waiting';
    enqueueSegment(segmentFromButton(btn, autoplay || btn.dataset.autoplay === '1'));
}

export function enqueueSegment(segment) {
    const key = segment?.key;
    if (!key || runtime.speechAbort.signal.aborted) return;
    const generation = runtime.speechAbort.signal;
    if (segment.autoplay) pushAuto(segment.track || trackOfKey(key));
    if (!segment.fresh && runtime.memory.has(key)) {
        markReady(key, runtime.memory.get(key));
        considerDrain();
        return;
    }
    if (runtime.pending.has(key)) {
        markQueued(key);
        return;
    }
    runtime.pending.add(key);
    markQueued(key);
    if (!segment.fresh) {
        // 和 ensureCachedUrl 走同一条路：同一句并发取回时只建一个 blob URL，不会有孤儿 URL 漏着不释放。
        // 先等取回结果再决定这段进不进 genQueue：命中就不必让 pump() 白发一次网关请求。
        ensureCachedUrl(key).then((url) => {
            if (generation.aborted) return;
            if (url && runtime.pending.has(key)) {
                const index = runtime.genQueue.findIndex((item) => item.key === key);
                if (index >= 0) runtime.genQueue.splice(index, 1);
                runtime.pending.delete(key);
                markReady(key, url);
                considerDrain();
            } else if (runtime.pending.has(key)) {
                runtime.genQueue.push(segment);
            }
            pump();
        }).catch(() => {
            // 没有持久缓存就继续向网关请求。
            if (!generation.aborted && runtime.pending.has(key)
                && !runtime.genQueue.some((item) => item.key === key)) runtime.genQueue.push(segment);
            pump();
        });
        return;
    }
    runtime.genQueue.push(segment);
    pump();
}

// 跟随滚动：这句已经不在聊天框视口里时才滚一下，用户自己滚到别处时不硬拽回去。
export function revealNode(node) {
    if (!node || !playbackSettings().follow) return;
    const chat = document.getElementById('chat');
    if (!chat) return;
    const box = chat.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.top >= box.top && rect.bottom <= box.bottom) return;
    chat.scrollTop += rect.top - box.top - Math.max(0, (box.height - rect.height) / 2);
}

export async function playBubble(btn) {
    const key = btn?.dataset.key;
    // 取地址前先认下这次朗读的取消阀与播放期代次：await 回来时它们可能已被 stopPlayback 换新。
    const generation = runtime.speechAbort.signal;
    const tokenBefore = playToken;
    // 播放地址只从 runtime.memory 取；刷新后、或这句被 LRU 收回时，由 ensureCachedUrl 从 IndexedDB 取回来。
    let url = touchMemory(key);
    if (!url) url = await ensureCachedUrl(key);
    if (generation.aborted || tokenBefore !== playToken || !url) return;
    // 点正在播的这句 → 暂停；点暂停的这句 → 接着播，不再从头开始。
    if (runtime.engine.currentKey === key && !runtime.engine.paused) {
        pauseCurrent();
        return;
    }
    if (runtime.engine.paused && runtime.engine.currentKey === key) {
        resumeCurrent();
        return;
    }
    // 没有 WebAudio（或解码失败）时用的是 <audio>，暂停只能整体停掉。
    if (runtime.audio && btn?.classList.contains('playing')) {
        stopPlayback();
        return;
    }
    const token = ++playToken;
    runtime.autoList.splice(0, runtime.autoList.length);
    const track = trackOf(btn);
    // 单句点击也要有上一句/下一句：按同一条消息里的气泡顺序建列表。
    if (!playList.some((item) => item.node === btn)) setPlayList(tracksOfMessage(btn));
    const same = trackNodes(track);
    document.querySelectorAll(`${VOICE_NODE}.playing, ${VOICE_NODE}.paused`).forEach((node) => {
        node.classList.remove('playing', 'paused');
    });
    same.forEach((node) => node.classList.add('playing'));
    revealNode(same[0]);
    showPlayer(track);
    await playUrl(url, key, btn.dataset.effect || '');
    if (token === playToken) {
        same.forEach((node) => node.classList.remove('playing', 'paused'));
        markPlayed(track);
        hidePlayer();
    }
}

export function considerDrain() {
    if (draining) return;
    const playback = playbackSettings();
    const buffer = Math.max(1, Math.min(20, Number(playback.bufferSize) || 1));
    while (runtime.autoList.length && !runtime.memory.has(runtime.autoList[0].key) && !runtime.pending.has(runtime.autoList[0].key) && !runtime.genQueue.some((item) => item.key === runtime.autoList[0].key)) {
        runtime.autoList.shift();
    }
    let ready = 0;
    for (const track of runtime.autoList) {
        if (!runtime.memory.has(track.key)) break;
        ready += 1;
    }
    const busy = pumping || runtime.genQueue.length > 0 || runtime.pending.size > 0;
    if (!ready) return;
    if (playback.progressive) {
        if (ready < buffer && busy) return;
    } else if (busy) {
        return;
    }
    drainAutoplay();
}

export async function drainAutoplay() {
    if (draining) return;
    draining = true;
    const token = playToken;
    try {
        while (runtime.autoList.length && token === playToken) {
            const track = runtime.autoList[0];
            const key = track.key;
            if (!runtime.memory.has(key)) {
                if (runtime.pending.has(key) || runtime.genQueue.some((item) => item.key === key)) {
                    await waitQueueChange();
                    continue;
                }
                runtime.autoList.shift();
                continue;
            }
            runtime.autoList.shift();
            const same = trackNodes(track);
            document.querySelectorAll(`${VOICE_NODE}.playing, ${VOICE_NODE}.paused`).forEach((node) => {
                node.classList.remove('playing', 'paused');
            });
            same.forEach((node) => node.classList.add('playing'));
            revealNode(same[0]);
            showPlayer(track);
            await playUrl(runtime.memory.get(key), key, track.node?.dataset.effect || effectOfKey(key));
            if (token === playToken) {
                same.forEach((node) => node.classList.remove('playing', 'paused'));
                markPlayed(track);
                // 下一句如果已经就绪，先解码好，播完这句就能直接接上。
                const nextKey = runtime.autoList[0]?.key;
                if (nextKey && runtime.memory.has(nextKey)) runtime.engine.prime(nextKey, runtime.memory.get(nextKey));
            }
        }
    } finally {
        draining = false;
        if (runtime.autoList.length && token === playToken) considerDrain();
        else if (token === playToken) {
            runtime.readingMes = null;
            hidePlayer();
        }
    }
}

export async function pump() {
    if (pumping) return;
    pumping = true;
    try {
        while (runtime.genQueue.length) {
            const segment = runtime.genQueue.shift();
            const key = segment?.key;
            if (!key) continue;
            if (runtime.memory.has(key) && !segment.fresh) {
                runtime.pending.delete(key);
                markReady(key, runtime.memory.get(key));
                continue;
            }
            try {
                bubblesByKey(key).forEach((node) => {
                    node.dataset.status = 'generating';
                    node.classList.add('loading');
                });
                const url = await fetchAudio(segment);
                markReady(key, url);
            } catch (error) {
                if (error?.name === 'AbortError') continue;
                if (error instanceof SkipVoice) {
                    releaseVoice(key);
                    continue;
                }
                const message = error.message || String(error);
                bubblesByKey(key).forEach((node) => {
                    node.dataset.status = 'error';
                    node.classList.remove('loading');
                    node.classList.add('error');
                    node.title = message;
                });
                reportFailure(key, message);
            } finally {
                runtime.pending.delete(key);
                notifyQueueChange();
                considerDrain();
            }
        }
    } finally {
        pumping = false;
        notifyQueueChange();
        considerDrain();
        if (runtime.genQueue.length) pump();
    }
}

// 从这一句开始，把同一楼里后面的气泡全部排队朗读。
export function playFromNode(btn) {
    const holder = btn?.closest('.mes_text');
    if (!holder) {
        playBubble(btn);
        return;
    }
    const nodes = [...holder.querySelectorAll(VOICE_NODE)];
    const from = nodes.indexOf(btn);
    if (from < 0) return;
    stopPlayback();
    setPlayList(nodes.map(trackOf));
    nodes.slice(from).forEach((node) => {
        enqueueSegment({
            key: node.dataset.key,
            speaker: node.dataset.voiceName,
            emotion: node.dataset.voiceEmotion || 'default',
            effect: node.dataset.effect || '',
            text: node.dataset.text,
            fresh: false,
            autoplay: true,
            track: trackOf(node),
        });
    });
}
