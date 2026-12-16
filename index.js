import { eventSource, event_types } from '../../../../script.js';
import { runtime } from './tad/state.js';
import { hooks } from './tad/hooks.js';
import { loadGatewayCharacters, watchGatewayCharacters } from './tad/roster.js';
import { loadEmotionNames, applyDialoguePrompt } from './tad/prompt.js';
import { flushCacheTouch, loadCachedKeys } from './tad/cache.js';
import { cancelRemote } from './tad/net.js';
import { VOICE_NODE, bubblesByKey, markWaiting, markReady, paintCachedStatus, refreshVoiceKeys } from './tad/render.js';
import { lastMesText, queueLastMessage, scheduleLast, queueLastPending } from './tad/feed.js';
import { stopPlayback, enqueue, paintProgress } from './tad/player.js';
import { hookControls, formatterHooked, ensureFormatterHooks, logSelfCheck, scan, refreshRenderedMessages, scheduleScan } from './tad/draw.js';
import { bindBubbleMenu } from './tad/menu.js';
import { paintControls, refreshCacheCount, restoreFolder, refreshStatus, buildShell, mountExtensionSettings } from './tad/ui.js';
import {
    STORAGE,
    SYNCED_KEYS,
    LEGACY_API,
    DEFAULT_API,
    enabled,
    autoPlay,
    resetSettingsCache,
    playbackSettings,
    compatMode,
    fullScope,
} from './tad/settings.js';

// 扩展入口只剩接线：把各层的回调接上，注册酒馆事件。
// 正文怎么画在 draw.js，气泡被点了之后做什么在 menu.js，设置面板在 ui.js，播放队列在 player.js。

function init() {
    // 下层模块（提示词、名单、通知）不反向 import 上层，靠这几个回调接通。
    hooks.refreshVoiceKeys = refreshVoiceKeys;
    hooks.paintControls = paintControls;
    hooks.refreshPrompt = applyDialoguePrompt;
    hooks.markReady = markReady;
    hooks.markWaiting = markWaiting;
    hooks.paintCachedStatus = paintCachedStatus;
    hooks.refreshCacheCount = refreshCacheCount;
    hooks.retryFailed = (keys) => {
        keys.forEach((key) => {
            bubblesByKey(key).forEach((node) => {
                if (node.dataset.status !== 'error') return;
                node.dataset.status = 'waiting';
                node.classList.remove('error');
                delete node.title;
                enqueue(node, { autoplay: node.dataset.autoplay === '1' });
            });
        });
    };
    if ((localStorage.getItem(STORAGE.api) || '').replace(/\/+$/, '') === LEGACY_API) {
        localStorage.setItem(STORAGE.api, DEFAULT_API);
    }
    // 正文渲染不能等界面搭完：搭界面哪一步抛错，后面的钩子就装上不去，读者只会看到剥了标签的正文。
    ensureFormatterHooks();
    if (enabled()) {
        // 情绪表决定提示词里列哪些词：先把它取回来再注入，第一次生成就用对词表。
        // 但网关没响应时提示词不能一直缺着——最多等 3 秒，之后先按内置短表注入，
        // 情绪表真回来了 loadEmotionNames 内部还会再注入一次。
        const emotionReady = loadEmotionNames().catch(() => {});
        Promise.race([emotionReady, new Promise((resolve) => setTimeout(resolve, 3000))])
            .finally(applyDialoguePrompt)
            .catch(() => { /* 注入失败不影响别的初始化 */ });
        loadGatewayCharacters();
    } else {
        applyDialoguePrompt();
    }
    watchGatewayCharacters();
    restoreFolder();
    refreshCacheCount();
    loadCachedKeys();
    buildShell();
    mountExtensionSettings();
    if (event_types.APP_READY) {
        eventSource.on(event_types.APP_READY, () => {
            mountExtensionSettings();
            // 酒馆这时候一定已经起来了：之前没装上的钩子在这里补一次。
            ensureFormatterHooks();
        });
    }
    bindBubbleMenu();
    // 播放进度统一走这一个回调：播放条进度、当前句高亮都从这里来。
    runtime.engine.onProgress = paintProgress;
    // 设置在内存里留了一份，别的标签页改了之后要跟着失效。
    // key 为 null 表示 localStorage 被整体清空，这种也得跟着刷。
    window.addEventListener('storage', (event) => {
        const key = event.key;
        if (key && !SYNCED_KEYS.has(key)) return;
        resetSettingsCache();
        paintControls();
        applyDialoguePrompt();
        // 总开关 / 渲染方式变了，页面上的气泡还是旧形态：按新设置就地重画一遍。
        if (!key || key === STORAGE.enabled || key === STORAGE.render) refreshRenderedMessages();
        // 换了网关地址或令牌，角色表和连通状态都得重新问一次。
        if (!key || key === STORAGE.api || key === STORAGE.token) {
            loadGatewayCharacters();
            refreshStatus();
        }
    });
    // 关页面/切后台被杀时，网关那边的合成任务还挂着。走 keepalive 一起撤掉。
    window.addEventListener('pagehide', () => {
        const stale = [...runtime.inflightRequests.values()];
        runtime.inflightRequests.clear();
        cancelRemote(stale);
        runtime.speechAbort.abort();
        // 还没攒够 5 秒的播放时间戳先写掉，别让「常听的句子」在下次启动时被当成旧的删掉。
        flushCacheTouch();
    });
    // 移动端（尤其 iOS）只认用户手势里的 AudioContext：点一下/按一下就把上下文启动起来，
    // 否则自动朗读时上下文还挂着，既出不了声、又会把整条队列卡在等 onended 上。
    // 不摘监听：切后台再回来上下文会重新挂起，每次手势都试一次，代价只是一次状态判断。
    const unlockVoice = () => {
        // 总开关关着就别去建音频上下文。
        if (enabled()) runtime.engine.unlock();
    };
    document.addEventListener('pointerdown', unlockVoice, true);
    document.addEventListener('keydown', unlockVoice, true);
    // 只盯聊天区：自己写播放条、设置面板不该触发全量扫描。
    // patch 本身是幂等的（楼里有控件就短路），所以就算自己画的控件引发一轮扫描也不会再改 DOM。
    const observer = new MutationObserver((mutations) => {
        const inChat = mutations.some((mutation) => {
            const node = mutation.target.nodeType === Node.ELEMENT_NODE ? mutation.target : mutation.target.parentElement;
            return node?.closest?.('#chat');
        });
        if (inChat) scheduleScan();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    // 钩子先装：装完让酒馆把已有楼层重画一遍，历史消息也能拿到气泡。
    ensureFormatterHooks();
    logSelfCheck();
    if (formatterHooked) refreshRenderedMessages({ drawPlain: true });
    else scan();
    // 刷新后历史楼层只补画不合成，唯独最后一楼里还没生成过的句子要排进队列。
    queueLastPending();

    if (event_types.GENERATION_ENDED) {
        eventSource.on(event_types.GENERATION_ENDED, () => {
            runtime.streaming = false;
            // 这一轮的「定稿账目」到此作废，下一轮从头记。
            runtime.streamSeen.clear();
            runtime.speakableGeneration = enabled();
            if (!enabled()) return;
            const autoplay = autoPlay();
            if (compatMode()) {
                if (autoplay || playbackSettings().autoInfer) queueLastMessage(autoplay);
            } else {
                scan();
                lastMesText()?.querySelectorAll(`${VOICE_NODE}[data-settled="0"]`).forEach((btn) => {
                    btn.dataset.settled = '1';
                });
                if (fullScope()) {
                    if (autoplay || playbackSettings().autoInfer) queueLastMessage(autoplay);
                } else {
                    scheduleLast(autoplay);
                }
            }
        });
    }
    if (event_types.GENERATION_STARTED) {
        eventSource.on(event_types.GENERATION_STARTED, async (type) => {
            runtime.streaming = type !== 'quiet';
            runtime.streamSeen.clear();
            runtime.speakableGeneration = enabled() && type !== 'quiet';
            if (enabled()) await loadGatewayCharacters();
            applyDialoguePrompt();
        });
    }
    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            runtime.streaming = false;
            stopPlayback();
            hookControls.clear();
            runtime.streamSeen.clear();
            applyDialoguePrompt();
            scheduleScan();
            // 换聊天等于换「最后一楼」：同样只给那一楼补排，历史楼层不动。
            queueLastPending();
        });
    }
    if (event_types.MESSAGE_DELETED) {
        eventSource.on(event_types.MESSAGE_DELETED, () => {
            stopPlayback();
            scheduleScan();
        });
    }
    console.log('[tts-afterdrought] 已加载');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}
