// 气泡的交互：点击播放/补排、长按或右键弹出菜单（下载、重新生成、从这句继续）。

import { runtime } from './state.js';
import { notify } from './notify.js';
import { dropCachedAudio, touchMemory, ensureCachedUrl } from './cache.js';
import { VOICE_NODE, bubblesByKey } from './render.js';
import { playBubble, playFromNode, enqueue, pump } from './player.js';
import { enabled } from './settings.js';
import { sniffAudioExt, safeFilePart, shortHash } from './blob.js';

// 手机上没有右键：按住不放超过这个时长算一次菜单请求。鼠标走 contextmenu，不必等。
const LONG_PRESS_MS = 550;

function rerollBubble(btn) {
    if (!btn) return;
    const key = btn.dataset.key;
    runtime.playedKeys.delete(key);
    runtime.engine.stop();
    dropCachedAudio(key);
    bubblesByKey(key).forEach((node) => {
        node.dataset.status = 'waiting';
        node.removeAttribute('data-audio-url');
        node.classList.remove('loading', 'playing', 'paused', 'played', 'error');
    });
    btn.dataset.fresh = '1';
    enqueue(btn, { autoplay: false });
    pump();
}

async function downloadBubble(btn) {
    const key = btn?.dataset.key;
    const url = touchMemory(key) || await ensureCachedUrl(key);
    if (!url) return;
    const speaker = btn.dataset.voiceName || 'voice';
    let blob = null;
    try {
        blob = await (await fetch(url)).blob();
    } catch {
        blob = null;
    }
    if (!blob || !blob.size) {
        notify('error', '这段语音已经取不到了，重新生成一次');
        return;
    }
    const ext = (await sniffAudioExt(blob)) || 'wav';
    const emotion = btn.dataset.voiceEmotion || 'default';
    const name = `[${safeFilePart(speaker)}]_[${safeFilePart(emotion)}]_${safeFilePart(btn.dataset.text)}_${await shortHash(btn.dataset.key || url)}.${ext}`;
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 30000);
}

export function bindBubbleMenu() {
    const menu = document.createElement('div');
    menu.id = 'tad-bubble-menu';
    menu.hidden = true;
    const download = document.createElement('button');
    download.type = 'button';
    download.textContent = '下载语音';
    const reroll = document.createElement('button');
    reroll.type = 'button';
    reroll.textContent = '重新生成';
    const from = document.createElement('button');
    from.type = 'button';
    from.textContent = '从这句继续';
    menu.append(download, reroll, from);
    document.body.append(menu);

    let target = null;
    let press = null;
    let suppressUntil = 0;

    function closeMenu() {
        menu.hidden = true;
        target = null;
    }

    function openMenu(btn, x, y) {
        if (btn.dataset.status !== 'ready') return;
        target = btn;
        menu.hidden = false;
        const width = 140;
        const height = 110;
        menu.style.left = `${Math.max(8, Math.min(x + 8, window.innerWidth - width - 8))}px`;
        menu.style.top = `${Math.max(8, Math.min(y + 8, window.innerHeight - height - 8))}px`;
    }

    download.addEventListener('click', (event) => {
        event.stopPropagation();
        downloadBubble(target);
        closeMenu();
    });
    reroll.addEventListener('click', (event) => {
        event.stopPropagation();
        const btn = target;
        closeMenu();
        if (btn && window.confirm('确定要重新生成这段语音吗？')) rerollBubble(btn);
    });
    from.addEventListener('click', (event) => {
        event.stopPropagation();
        const btn = target;
        closeMenu();
        if (btn) playFromNode(btn);
    });
    document.addEventListener('click', (event) => {
        // 长按开菜单后抬指补发的 click 先到这个监听，早于后面吞 click 的拦截；
        // 它与 suppressUntil 指向同一次手势，别让它把刚开的菜单关掉。
        if (Date.now() < suppressUntil) return;
        if (!menu.hidden && !menu.contains(event.target)) closeMenu();
    });
    document.addEventListener('contextmenu', (event) => {
        const btn = event.target.closest?.(VOICE_NODE);
        if (!btn) return;
        event.preventDefault();
        openMenu(btn, event.clientX, event.clientY);
    });
    document.addEventListener('pointerdown', (event) => {
        const btn = event.target.closest?.(VOICE_NODE);
        if (!btn || event.pointerType === 'mouse' || event.button !== 0 || btn.dataset.status !== 'ready') return;
        press = { id: event.pointerId, x: event.clientX, y: event.clientY, btn, triggered: false };
        press.timer = setTimeout(() => {
            if (!press) return;
            press.triggered = true;
            suppressUntil = Date.now() + 900;
            openMenu(press.btn, press.x, press.y);
        }, LONG_PRESS_MS);
    });
    document.addEventListener('pointermove', (event) => {
        if (!press || event.pointerId !== press.id) return;
        if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) {
            clearTimeout(press.timer);
            press = null;
        }
    });
    const endPress = () => {
        if (!press) return;
        clearTimeout(press.timer);
        if (press.triggered) suppressUntil = Date.now() + 900;
        press = null;
    };
    document.addEventListener('pointerup', endPress);
    document.addEventListener('pointercancel', endPress);

    document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const btn = event.target.closest?.(VOICE_NODE);
        if (!btn) return;
        event.preventDefault();
        btn.click();
    });

    document.addEventListener('click', (event) => {
        const btn = event.target.closest?.(VOICE_NODE);
        if (!btn) return;
        if (Date.now() < suppressUntil) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!enabled()) return;
        if (btn.dataset.status === 'ready') {
            // 状态是「本机有缓存」而不是「URL 已在手」时，playBubble 自己会去取。
            playBubble(btn);
            return;
        }
        if (btn.dataset.status !== 'waiting' && btn.dataset.status !== 'error') return;
        btn.dataset.status = 'waiting';
        btn.classList.remove('error');
        enqueue(btn, { autoplay: false });
        pump();
    });
}
