// 通知层：toastr 提示、失败聚合、正则过滤。
// 只负责文案与聚合；「点击重试」要动气泡和队列，由上层登记（hooks.retryFailed），
// 否则渲染、播放、缓存都调 notify，反向 import 立刻成环。

import { loadSettings } from './settings.js';
import { hooks } from './hooks.js';
export function notify(level, message) {
    notifyAction(level, message);
}

export function notifyAction(level, message, action) {
    const config = loadSettings().notify;
    const category = level === 'info' ? 'success' : level;
    if (config.enabled === false || config[category] === false) return;
    const fn = globalThis.toastr?.[level];
    if (typeof fn !== 'function') return;
    // 带动作的提示加个点击重试，比只弹一行字有用。
    if (action) fn(message, '', { onclick: action, timeOut: 12000, extendedTimeOut: 5000, closeButton: true });
    else fn(message);
}

// 长消息里一句一句失败会刷屏。攒 400ms 合成一条，点一下整批重试。
const failedNotifications = new Map();
let failureTimer = 0;

export function flushFailures() {
    failureTimer = 0;
    const entries = [...failedNotifications.entries()];
    failedNotifications.clear();
    if (!entries.length) return;
    const keys = entries.map(([key]) => key);
    const retry = () => hooks.retryFailed(keys);
    const text = entries.length === 1
        ? `${entries[0][1] || '配音失败'}（点击重试）`
        : `${entries.length} 句配音失败（点击重试）`;
    notifyAction('error', text, retry);
}

export function reportFailure(key, message) {
    const text = message || '配音失败';
    if (!key) {
        notify('error', text);
        return;
    }
    failedNotifications.set(key, text);
    clearTimeout(failureTimer);
    failureTimer = setTimeout(flushFailures, 400);
}

export function parseRegexString(regexStr) {
    if (!regexStr || typeof regexStr !== 'string') return null;
    const trimmed = regexStr.trim();
    const match = trimmed.match(/^\/([\s\S]+)\/([gimsuy]*)$/);
    try {
        if (match) return new RegExp(match[1], match[2]);
        return new RegExp(trimmed, 'g');
    } catch {
        return null;
    }
}

export function applyRegexFilters(text) {
    if (!text) return text;
    const filters = loadSettings().regexFilters;
    if (!Array.isArray(filters) || !filters.length) return text;
    let result = String(text);
    filters.forEach((filter, index) => {
        if (!filter || filter.enabled === false) return;
        const regex = parseRegexString(filter.regex);
        if (!regex) return;
        try {
            result = result.replace(regex, filter.replacement || '');
        } catch (error) {
            console.warn(`[tts-afterdrought] 正则 #${index + 1} 失败`, error);
        }
    });
    return result;
}

