// 运行期共享状态：被两个以上模块读写的值放在这里。
// ES 模块导出的是只读绑定，A 模块写不了 B 模块导出的 let，所以这类值必须挂在对象上。
// 只在一个模块内读写的状态不要放进来——留给那个模块自己持有，搬走时不用二次改造。

import { VoiceEngine } from './audio.js';

export const runtime = {
    // 音频引擎：播放、缓存、试听共用同一个实例（它自己管 AudioContext 和当前音源）。
    engine: new VoiceEngine(),
    // 当前正在读的那条消息。自动播放靠它判断一条读完了没有，入队时也要认。
    readingMes: null,
    // 正文正在流式输出：这时不做整段补画，也不报「一句都没匹配上」。
    streaming: false,
    // 本次回复还允许合成。用户点停止、或这条消息不该读时置 false。
    speakableGeneration: true,
    // WebAudio 不可用时的兜底播放器。设置面板调音量、判断「现在有没有在响」都要看它。
    audio: null,
    // 本机缓存里有哪些键。刷新后 memory 是空的，靠这份名单先画出声波。
    cachedKeys: new Set(),
    // 内存里的 blob URL。淘汰只丢这一份，IndexedDB 里还留着。
    memory: new Map(),
    // 本次朗读的取消阀。停止播放要整体换一个新的，所以放对象上而不是 let。
    speechAbort: new AbortController(),
    // 正在合成的键：气泡据此显示「排队中」。
    pending: new Set(),
    // 流式输出时记「这个 key 第一次出现是什么时候」：稳够一段时间才派发合成。
    streamSeen: new Map(),
    // 合成队列、自动朗读队列、已播过的键：缓存淘汰要避开它们，播放要推进它们。
    genQueue: [],
    autoList: [],
    playedKeys: new Set(),
    // 在途请求与「正在从库里取回」的任务，停止播放时要按它们撤回。
    inflightRequests: new Map(),
    restoring: new Map(),
    // 缓存账目：条数与总字节常驻内存，别每生成一句就把整库读一遍。
    cacheStats: { count: 0, bytes: 0 },
    cacheSizes: new Map(),
};

// 合成队列以前靠每 200ms 轮询等下一句。改成「状态变了就唤醒」，省掉白等。
// 入队、播放、缓存三处都会让队列前进，所以唤醒点放在这一层，谁都能调。
let queueWaiters = [];

export function notifyQueueChange() {
    const waiters = queueWaiters;
    queueWaiters = [];
    waiters.forEach((resolve) => resolve());
}

export function waitQueueChange() {
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            resolve();
        };
        queueWaiters.push(finish);
        setTimeout(finish, 1500);
    });
}
