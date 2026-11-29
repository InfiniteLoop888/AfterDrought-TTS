// 设置层：localStorage 的键名、默认设置、以及「读配置」的那一组纯函数。
// 写入（commitSettings）和界面（paintControls）留在 index.js：它们要碰 DOM 和播放器。

import { DEFAULT_VOICE_FORMAT, formatProblem } from './parse.js';

export const STORAGE = {
    api: 'tad_api',
    token: 'tad_token',
    auto: 'tad_auto',
    enabled: 'tad_enabled',
    inject: 'tad_inject',
    render: 'tad_render',
    settings: 'tad_settings',
    fab: 'tad_fab',
    fabShow: 'tad_fab_show',
};

// 这些键改了，别的标签页要跟着刷。只认设置 JSON 的话，总开关、渲染方式、API 地址
// 都会卡到下次刷新页面才生效。缓存目录句柄存在 IndexedDB 里，不在此列。
export const SYNCED_KEYS = new Set([
    STORAGE.settings,
    STORAGE.enabled,
    STORAGE.render,
    STORAGE.api,
    STORAGE.token,
    STORAGE.auto,
    STORAGE.fab,
    STORAGE.fabShow,
    STORAGE.inject,
]);

export const LEGACY_API = 'http://127.0.0.1:7860';
export const DEFAULT_API = 'http://127.0.0.1:9881';

export function apiBase() {
    let stored = (localStorage.getItem(STORAGE.api) || '').trim();
    if (!stored || stored.replace(/\/+$/, '') === LEGACY_API) stored = DEFAULT_API;
    let base = stored.replace(/\/+$/, '').replace(/\/api\/v1$/, '').replace(/\/v1$/, '');
    try {
        const url = new URL(base);
        const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        let path = url.pathname.replace(/\/+$/, '');
        if (local && path === '/tts') path = '';
        base = url.origin + path;
    } catch { /* 不是绝对地址就用整理过的字符串 */ }
    return base;
}

export function apiHeaders(extra) {
    const headers = extra ? { ...extra } : {};
    const token = (localStorage.getItem(STORAGE.token) || '').trim();
    if (token) headers.authorization = `Bearer ${token}`;
    return headers;
}

export function enabled() {
    return localStorage.getItem(STORAGE.enabled) !== '0';
}

export function fabEnabled() {
    return localStorage.getItem(STORAGE.fabShow) !== '0';
}

export function autoPlay() {
    return localStorage.getItem(STORAGE.auto) === '1';
}

export function defaultSettings() {
    return {
        version: 2,
        prompt: { enabled: true, depth: 1, role: 'system', content: '', builtin: true, format: DEFAULT_VOICE_FORMAT, emotionText: false, textLang: 'zh' },
        playback: { scope: 'dialogue', compat: false, autoInfer: false, progressive: false, bufferSize: 5, volume: 1, rate: 1, follow: true, sfx: true },
        notify: { enabled: true, success: false, warning: true, error: true },
        regexFilters: [
            { enabled: true, regex: '/ thinking[\\s\\S]*?<\\/think>\\n?/g', replacement: '' },
        ],
    };
}

export function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function deepDefaults(target, source) {
    if (!isPlainObject(target)) return JSON.parse(JSON.stringify(source));
    for (const key of Object.keys(source)) {
        if (!Object.prototype.hasOwnProperty.call(target, key)) {
            target[key] = JSON.parse(JSON.stringify(source[key]));
        } else if (isPlainObject(source[key]) && isPlainObject(target[key])) {
            deepDefaults(target[key], source[key]);
        }
    }
    return target;
}

// 设置以前每次调用都 JSON.parse 一遍，被正则、渲染、播放的热路径反复调用。
// 现在只在内存里留一份，写入时同步失效，读到的永远是同一个对象。
let settingsCache = null;

export function loadSettings() {
    if (settingsCache) return settingsCache;
    const defaults = defaultSettings();
    let saved = {};
    try {
        saved = JSON.parse(localStorage.getItem(STORAGE.settings) || '{}');
    } catch { saved = {}; }
    const settings = deepDefaults(isPlainObject(saved) ? saved : {}, defaults);
    if (!localStorage.getItem(STORAGE.settings) && localStorage.getItem(STORAGE.inject) === '0') {
        settings.prompt.enabled = false;
    }
    settings.playback.bufferSize = Math.max(1, Math.min(20, Number(settings.playback.bufferSize) || 5));
    settings.playback.volume = Math.max(0, Math.min(1, Number(settings.playback.volume)));
    if (Number.isNaN(settings.playback.volume)) settings.playback.volume = 1;
    settings.playback.rate = Math.max(0.5, Math.min(2, Number(settings.playback.rate) || 1));
    settings.playback.follow = settings.playback.follow !== false;
    settings.playback.sfx = settings.playback.sfx !== false;
    if (!Array.isArray(settings.regexFilters)) settings.regexFilters = defaults.regexFilters;
    // 存坏了就退回默认模板，不然提示词、解析、渲染三边对不上。
    const storedFormat = String(settings.prompt.format || '').trim();
    settings.prompt.format = storedFormat && !formatProblem(storedFormat) ? storedFormat : DEFAULT_VOICE_FORMAT;
    settings.version = 2;
    settingsCache = settings;
    return settings;
}

export function saveSettings(settings) {
    settings.version = 2;
    settingsCache = settings;
    localStorage.setItem(STORAGE.settings, JSON.stringify(settings));
}

export function resetSettingsCache() {
    settingsCache = null;
}

export function playbackSettings() {
    return loadSettings().playback;
}

export function compatMode() {
    return playbackSettings().compat === true;
}

// 兼容模式只由开关写入，状态存在 localStorage，刷新、关总开关都不会重置。
// 所以报「开着」的时候得说清是几时打开的，否则看着就像它自己冒出来的。
export function compatSince() {
    const at = playbackSettings().compatAt;
    const when = Date.parse(String(at || ''));
    if (!Number.isFinite(when)) return '这一版之前就开着，没有记录。';
    return `上次打开：${new Date(when).toLocaleString()}。`;
}

export function effectsEnabled() {
    return playbackSettings().sfx !== false;
}

export function fullScope() {
    return playbackSettings().scope === 'full';
}

export function skipRewrite() {
    return compatMode();
}

export function renderMode() {
    return localStorage.getItem(STORAGE.render) === 'line' ? 'line' : 'bubble';
}

// 台词格式：提示词、解析、渲染共用同一条模板（见 tad/parse.js 的 compileFormat）。
export function voiceFormat() {
    const stored = String(loadSettings().prompt.format || '').trim();
    return stored && !formatProblem(stored) ? stored : DEFAULT_VOICE_FORMAT;
}

// 语气描述模式：标签第二段写模型自己组织的一句表演提示，网关查不到就当 instruction，
// 所以这里不再贴词表，改教它怎么写。关掉时和以前完全一样，只写情绪词。
export function emotionTextMode() {
    return loadSettings().prompt.emotionText === true;
}

// 文本语言只改标签里念出来的那句：译文/正文保持中文，语气提示也仍然用中文写。
export function promptTextLang() {
    return loadSettings().prompt.textLang === 'ja' ? 'ja' : 'zh';
}
