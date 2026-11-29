// 角色名单与名字归一化：网关角色表、名字的别名归并、轮询刷新。
// 提示词（写谁）、气泡键（谁说的）、播放条（显示谁）共用这一份，名字只在这里认。

import { apiBase, apiHeaders, enabled } from './settings.js';
import { chatContext, currentCharacterName } from './chat.js';
import { hooks } from './hooks.js';

// 网关 /v1/characters 读回来的原始表。
export let gatewayCharacters = [];

export function rosterNames(item) {
    // 第三方网关只回 name 也认，不然整个角色表读出来是空的，气泡全被判成陌生角色。
    const name = String(item.display_name || item.character_id || item.name || '').trim();
    const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
        .map((alias) => String(alias || '').trim())
        .filter((alias) => alias && alias !== name);
    return { name, aliases };
}

export function rosterLabel(item) {
    const { name, aliases } = rosterNames(item);
    if (!name) return '';
    return aliases.length ? `${name}（${aliases.join('、')}）` : name;
}

// 最近几条消息的正文和说话人，用来判断谁在这段剧情里露过面。
export function sceneChatText() {
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
    if (!chat.length) return '';
    return chat.slice(-6).map((entry) => `${entry?.name || ''}\n${entry?.mes || ''}`).join('\n');
}

export function characterRosterText() {
    if (!gatewayCharacters.length) {
        return '（角色表还没有读到。）';
    }
    const labels = gatewayCharacters.map(rosterLabel).filter(Boolean);
    if (!labels.length) return '（角色表还没有读到。）';
    // 只发这段剧情里露过面的人：大世界卡的角色表很长，没出场的人写进去既费 token，
    // 又会让模型以为他们就在场。一个都认不出来（新聊天、或还叫别的名字）就退回完整表。
    const scene = sceneChatText();
    let names = labels;
    if (scene) {
        const seen = gatewayCharacters.filter((item) => {
            const { name, aliases } = rosterNames(item);
            if (name && scene.includes(name)) return true;
            return aliases.some((alias) => scene.includes(alias));
        }).map(rosterLabel).filter(Boolean);
        if (seen.length) {
            // 当前角色这几条里可能只用了代词，也一并列上。
            const active = canonicalSpeaker(currentCharacterName());
            const entry = gatewayCharacters.find((item) => rosterNames(item).name === active);
            const label = entry ? rosterLabel(entry) : '';
            if (label && !seen.includes(label)) seen.push(label);
            names = seen;
        }
    }
    // 逐条 "- 名字" 换成一行分号分隔，语义不变，注入长度大约省一半。
    return names.join('；');
}

export function rosterSignature(list) {
    return list.map((item) => {
        const name = String(item.display_name || item.character_id || '').trim();
        const aliases = (Array.isArray(item.aliases) ? item.aliases : [])
            .map((alias) => String(alias || '').trim())
            .filter(Boolean)
            .join('\u0001');
        return `${name}\u0002${aliases}\u0002${item.version ?? ''}\u0002${item.voice_revision ?? ''}\u0002${item.synthesis_revision ?? ''}`;
    }).join('\n');
}

let characterLoad = null;

let characterLoadError = false;
let characterPollTimer = 0;

export async function loadGatewayCharacters() {
    if (characterLoad) return characterLoad;
    characterLoad = (async () => {
        const response = await fetch(`${apiBase()}/v1/characters`, {
            headers: apiHeaders(),
            cache: 'no-store',
        });
        if (!response.ok) throw new Error(String(response.status));
        const data = await response.json();
        if (!Array.isArray(data.characters)) throw new Error('bad roster');
        characterLoadError = false;
        const next = data.characters.filter((item) => item && typeof item === 'object');
        const changed = rosterSignature(next) !== rosterSignature(gatewayCharacters);
        gatewayCharacters = next;
        // 角色表没变就别碰 DOM。以前轮询每 3 秒把所有气泡重新算一遍缓存键。
        if (changed) {
            hooks.refreshVoiceKeys();
            hooks.refreshPrompt();
            hooks.paintControls();
        }
        return changed;
    })().catch(() => {
        characterLoadError = true;
        return false;
    });
    try {
        return await characterLoad;
    } finally {
        characterLoad = null;
    }
}

export function watchGatewayCharacters() {
    let delay = 3000;
    const schedule = (wait) => {
        clearTimeout(characterPollTimer);
        characterPollTimer = setTimeout(pull, wait);
    };
    async function pull() {
        if (!enabled() || document.visibilityState === 'hidden') {
            schedule(3000);
            return;
        }
        await loadGatewayCharacters();
        // 网关没响应就逐步退到 30 秒，恢复后回到 3 秒，别在白屏/断网时空转。
        delay = characterLoadError ? Math.min(30000, Math.max(3000, delay * 2)) : 3000;
        schedule(delay);
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            delay = 3000;
            schedule(0);
        }
    });
    schedule(delay);
}


export function gatewayCharacter(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    const fields = (entry) => [entry.character_id, entry.display_name, entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])]
        .map((part) => String(part || '').trim())
        .filter(Boolean);
    const exact = gatewayCharacters.find((entry) => fields(entry).some((part) => part.toLowerCase() === key));
    if (exact) return exact;
    // 角色表里叫「胡桃｜HuTao」、正文里写「胡桃」，或者反过来带空格/标点，都算同一个人。
    // 只认全等的话，这些楼会被当成陌生角色整句退成纯文本——气泡不出现，自然也不会有语音请求。
    const fuzzy = normalizeName(name);
    if (!fuzzy) return null;
    return gatewayCharacters.find((entry) => fields(entry).some((part) => normalizeName(part) === fuzzy)) || null;
}


// 名字比较用：去空格、去包装标点，大小写不敏感。
export function normalizeName(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(/[·・•‧∙⋅/／\\|｜_\-—–~～.,，。:：;；!！?？'"""''()（）\[\]【】<>《》]/g, '');
}

// 同一个角色的不同写法归到一个显示名：模型有时写别名（甘雨/王小美），有时只写全名的一段。
// 不归并的话，缓存键、data-voice-name、播放条会各算一份。
const ROLE_SEP = /[·・•‧∙⋅/／\\\s]+/u;

export function canonicalSpeaker(name) {
    const raw = String(name || '').trim();
    if (!raw || !gatewayCharacters.length) return raw;
    const exact = gatewayCharacter(raw);
    if (exact) return rosterNames(exact).name || raw;
    const parts = raw.split(ROLE_SEP).filter(Boolean);
    if (parts.length < 2) return raw;
    const hits = gatewayCharacters.filter((item) => {
        const { name: full, aliases } = rosterNames(item);
        return [full, ...aliases].filter(Boolean).some((candidate) => {
            if (candidate === raw) return true;
            const own = candidate.split(ROLE_SEP).filter(Boolean);
            // 卡里写全名、模型只写其中一段（或反过来）都算同一个人。
            if (own.length > 1) return parts.every((part) => own.includes(part));
            return parts.includes(candidate);
        });
    });
    const names = [...new Set(hits.map((item) => rosterNames(item).name).filter(Boolean))];
    return names.length === 1 ? names[0] : raw;
}

// 网关照它实际用的参考音频和推理配置给版本号。网关没给时退回角色配置的修改时间。
export function voiceRevision(speaker) {
    const item = gatewayCharacter(speaker);
    if (!item) return '';
    const voice = item.voice_revision ?? item.version ?? '';
    const synthesis = item.synthesis_revision ?? '';
    return `${voice}\u0003${synthesis}`;
}

