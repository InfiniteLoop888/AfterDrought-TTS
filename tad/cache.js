// 缓存账目与存储：内存里的 blob URL 怎么做 LRU、IndexedDB 怎么记账、
// 页面刷新后怎么把音频取回来。只碰数据和库，气泡长什么样由 render 决定。

import { audioStore } from './store.js';
import { runtime, notifyQueueChange } from './state.js';
import { notify } from './notify.js';
import { hooks } from './hooks.js';

// 内存里的 blob URL 会一直占着音频数据，不设上限的话聊一晚上能涨到几百 MB。
// 淘汰只丢内存这一份，IndexedDB 里还留着，下次播放由 ensureCachedUrl 取回来。
export const MEMORY_MAX_ITEMS = 64;
export function forgetVoice(key) {
    if (!key) return;
    runtime.pending.delete(key);
    const queued = runtime.genQueue.findIndex((item) => item.key === key);
    if (queued >= 0) runtime.genQueue.splice(queued, 1);
    for (let i = runtime.autoList.length - 1; i >= 0; i -= 1) {
        if (runtime.autoList[i].key === key) runtime.autoList.splice(i, 1);
    }
}
// 这句现在还要用：正在播的、合成队列里的、自动朗读排着的不回收。
// 播放列表里还没轮到的句子不在此列——真被淘汰了，播到它时 ensureCachedUrl 会从库里取回来。
export function memoryInUse(key) {
    if (!key) return false;
    if (runtime.engine.currentKey === key) return true;
    if (runtime.pending.has(key)) return true;
    if (runtime.genQueue.some((item) => item.key === key)) return true;
    return runtime.autoList.some((item) => item.key === key);
}

// 按插入顺序淘汰最久没动过的：越常播的句子在 Map 里越靠后。
export function trimMemory() {
    if (runtime.memory.size <= MEMORY_MAX_ITEMS) return;
    for (const key of [...runtime.memory.keys()]) {
        if (runtime.memory.size <= MEMORY_MAX_ITEMS) break;
        if (memoryInUse(key)) continue;
        const url = runtime.memory.get(key);
        runtime.memory.delete(key);
        if (url) URL.revokeObjectURL(url);
        runtime.engine.dropBlob(key);
    }
}

export function rememberMemory(key, url) {
    if (!key || !url) return;
    runtime.memory.delete(key);
    runtime.memory.set(key, url);
    trimMemory();
}

// 命中时把它挪到队尾，淘汰才不会先删常听的句子。
export function touchMemory(key) {
    const url = runtime.memory.get(key);
    if (!url) return '';
    runtime.memory.delete(key);
    runtime.memory.set(key, url);
    return url;
}

// 一条语音从库里没了：把内存里的账同步扣掉。
export function forgetCachedStat(key) {
    if (!key) return;
    const size = runtime.cacheSizes.get(key) || 0;
    runtime.cacheSizes.delete(key);
    runtime.cachedKeys.delete(key);
    runtime.cacheStats.bytes = Math.max(0, runtime.cacheStats.bytes - size);
    runtime.cacheStats.count = runtime.cachedKeys.size;
}

// 一条语音写进库里：新条目加条数，覆盖写只改字节差。
export function rememberCachedStat(key, size) {
    if (!key) return;
    const before = runtime.cacheSizes.get(key) || 0;
    runtime.cacheSizes.set(key, size || 0);
    runtime.cachedKeys.add(key);
    runtime.cacheStats.bytes = Math.max(0, runtime.cacheStats.bytes - before + (size || 0));
    runtime.cacheStats.count = runtime.cachedKeys.size;
}

export function dropCachedAudio(key) {
    const url = runtime.memory.get(key);
    if (url) URL.revokeObjectURL(url);
    runtime.memory.delete(key);
    forgetCachedStat(key);
    audioStore.delete(key);
    runtime.engine.dropBlob(key);
    forgetVoice(key);
}

// 播放过的句子要刷新 timestamp，淘汰才算「最近最少使用」，否则只是先进先出。
// 攒 5 秒批量写一次：每播一句就开一个读改写事务太亏。
const touchedCache = new Set();
let cacheTouchTimer = 0;
export function flushCacheTouch() {
    if (cacheTouchTimer) clearTimeout(cacheTouchTimer);
    cacheTouchTimer = 0;
    const keys = [...touchedCache];
    touchedCache.clear();
    if (keys.length) audioStore.touchMany(keys).catch(() => { /* 刷时间戳失败不影响播放 */ });
}
export function touchCacheTime(key) {
    if (!key || !runtime.cachedKeys.has(key)) return;
    touchedCache.add(key);
    if (!cacheTouchTimer) cacheTouchTimer = setTimeout(flushCacheTouch, 5000);
}
// 整库被清空时，攒着还没写的时间戳也一并作废：别再对着空库刷一次 touchMany。
export function discardCacheTouch() {
    if (cacheTouchTimer) clearTimeout(cacheTouchTimer);
    cacheTouchTimer = 0;
    touchedCache.clear();
}

// 刷新后 runtime.memory 是空的，先把「哪些 key 本机有缓存、各占多少」读出来：
// 前者用来画声波，后者是缓存账目的初值。
// 这一步没读完就排队合成就糟了：本机已经有音频的句子会被当成「没生成过」重新请求。
let cacheReady = false;
export async function loadCachedKeys() {
    try {
        const { entries, bytes } = await audioStore.index();
        runtime.cachedKeys.clear();
        runtime.cacheSizes.clear();
        entries.forEach(({ key, size }) => {
            runtime.cachedKeys.add(key);
            runtime.cacheSizes.set(key, size);
        });
        runtime.cacheStats.count = runtime.cachedKeys.size;
        runtime.cacheStats.bytes = bytes;
    } catch {
        /* 缓存读不出来就当全是没生成的，照旧重扫 */
    } finally {
        cacheReady = true;
        hooks.paintCachedStatus();
        hooks.refreshCacheCount();
    }
}
// 刷新后第一次点：把 blob 从 IndexedDB 取回来，换成能播的 blob URL。
/** 库里的名单读完了没：没读完就排队，本机已有的句子会被当成没生成过重新请求。 */
export function isCacheReady() {
    return cacheReady;
}

export async function ensureCachedUrl(key) {
    if (!key) return '';
    const url = touchMemory(key);
    if (url) return url;
    if (runtime.restoring.has(key)) return runtime.restoring.get(key);
    const task = audioStore.get(key).then((record) => {
        if (!record?.blob) {
            // 名单里有、库里没了（被淘汰或手动清过）：退回未生成，再点一次就走正常生成。
            forgetCachedStat(key);
            // 正排着合成时不要退回 waiting，那样气泡会在「排队中 / 生成中」之间闪一下。
            if (!runtime.pending.has(key)) {
                hooks.markWaiting(key);
            }
            notifyQueueChange();
            return '';
        }
        const next = URL.createObjectURL(record.blob);
        rememberMemory(key, next);
        runtime.engine.setBlob(key, record.blob);
        hooks.markReady(key, next);
        return next;
    }).catch(() => '').finally(() => runtime.restoring.delete(key));
    runtime.restoring.set(key, task);
    return task;
}
// 缓存以前只进不出，用久了 IndexedDB 会一路涨到配额。按条数和总字节做 LRU 淘汰。
const CACHE_MAX_ITEMS = 2000;
const CACHE_MAX_BYTES = 400 * 1024 * 1024;
let cachePruneAt = 0;
export async function pruneAudioStore(force = false) {
    const now = Date.now();
    if (!force && now - cachePruneAt < 30000) return 0;
    cachePruneAt = now;
    // 账目已经记在内存里：没超上限就别去把整库读一遍。
    if (!force && runtime.cacheStats.count <= CACHE_MAX_ITEMS && runtime.cacheStats.bytes <= CACHE_MAX_BYTES) return 0;
    const items = await audioStore.all();
    let total = items.reduce((sum, item) => sum + (item?.blob?.size || 0), 0);
    if (items.length <= CACHE_MAX_ITEMS && total <= CACHE_MAX_BYTES) {
        // 内存账和库对不上（比如别的标签页动过），按库里的实际数字校正一次。
        runtime.cacheStats.count = items.length;
        runtime.cacheStats.bytes = total;
        hooks.refreshCacheCount();
        return 0;
    }
    items.sort((a, b) => (a?.timestamp || 0) - (b?.timestamp || 0));
    let left = total;
    let removed = 0;
    const keys = [];
    for (const item of items) {
        if (items.length - removed <= CACHE_MAX_ITEMS && left <= CACHE_MAX_BYTES) break;
        if (!item?.key || runtime.memory.has(item.key)) continue;
        left -= item?.blob?.size || 0;
        removed += 1;
        keys.push(item.key);
    }
    // 一次事务删完，别一条一条开；删完再把账目同步扣掉。
    if (keys.length) {
        await audioStore.removeMany(keys);
        keys.forEach(forgetCachedStat);
        hooks.refreshCacheCount();
    }
    return keys.length;
}
// 生成好的音频统一落缓存、存盘、通知界面；切段拼接的结果也走这里。
export async function storeAudio(segment, blob) {
    const url = URL.createObjectURL(blob);
    // 切段请求出来的半句只用来拼整句，不进缓存也不占存储。
    if (segment.cache === false) return url;
    const previous = runtime.memory.get(segment.key);
    if (previous && previous !== url) URL.revokeObjectURL(previous);
    rememberMemory(segment.key, url);
    runtime.engine.setBlob(segment.key, blob);
    // 换 key 时 forgetVoice 已清掉这句的 pending：在途结果没人引用，别把旧 key 写进库。
    if (!runtime.pending.has(segment.key)) return url;
    const record = {
        key: segment.key,
        blob,
        speaker: segment.speaker,
        emotion: segment.emotion || 'default',
        effect: segment.effect || '',
        text: segment.text,
        timestamp: Date.now(),
    };
    audioStore.put(record).then(() => {
        rememberCachedStat(segment.key, blob.size);
        hooks.refreshCacheCount();
        pruneAudioStore();
    }).catch(async (error) => {
        if (error?.name !== 'QuotaExceededError') return;
        const removed = await pruneAudioStore(true);
        // 配额满按 README.md:49 / CONTEXT.md:64 的「先清理再重试」再落一次；只重试一次，不再循环。
        try {
            await audioStore.put(record);
        } catch {
            notify('warning', removed
                ? `缓存已满，清理了 ${removed} 条旧语音`
                : '浏览器存储已满，本次语音没有写入缓存');
            return;
        }
        rememberCachedStat(segment.key, blob.size);
        hooks.refreshCacheCount();
        if (removed) notify('warning', `缓存已满，清理了 ${removed} 条旧语音`);
        pruneAudioStore();
    });
    return url;
}
