// 与语音网关的那一段：建请求、重试、长句切段、取消。
// 只管「怎么把音频要回来」，要回来的东西怎么存怎么画由 cache / render 负责。

import { apiBase, apiHeaders, playbackSettings } from './settings.js';
import { halves, stripDashes, spaceAudioTags } from './text.js';
import { sniffAudioExt } from './blob.js';
import { joinBlobs } from './audio.js';
import { storeAudio } from './cache.js';
import { runtime } from './state.js';
const REQUEST_TIMEOUT_MS = 120000;
// 公网入口在 Cloudflare 后面时，约 100 秒拿不到响应头就被换成一张 524 错误页，
// 那张页面不带 CORS 头，浏览器只会给一个笼统的网络错误。所以在它之前自己先超时。
const TUNNEL_REQUEST_MS = 95000;

// 本机直连可以慢慢等；过隧道/公网的请求要赶在边缘掐断之前收手。
function requestTimeout() {
    const budget = playbackSettings().progressive ? 60000 : REQUEST_TIMEOUT_MS;
    try {
        const host = new URL(apiBase()).hostname.replace(/^\[|\]$/g, '');
        const local = host === '127.0.0.1' || host === 'localhost' || host === '::1';
        return local ? budget : Math.min(budget, TUNNEL_REQUEST_MS);
    } catch {
        return budget;
    }
}

export class SkipVoice extends Error {}

export function sessionId() {
    try {
        const context = globalThis.SillyTavern?.getContext?.() || {};
        return String(context.chatId || context.chat_id || context.groupId || 'st-session');
    } catch {
        return 'st-session';
    }
}

// 每次真正提交都换一个 ID。缓存键只用来找音频，不用来标识请求。
export function newRequestId() {
    try {
        if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    } catch { /* 老浏览器没有 randomUUID */ }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 409：合成引擎单并发，正在跑别人的任务（网关会带 Retry-After: 2）；等一下就轮到，
// 重试比直接弹错更合理。
const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const MAX_ATTEMPTS = 3;

// ---------- 长句兜底 ----------
// 网关嫌文本太长时按标点切成两半，各自请求，再把音频拼回一整句。
const TOO_LONG_CODES = new Set(['input_too_long', 'text_too_long', 'max_character_limit_exceeded', 'too_long']);
const TOO_LONG_WORDS = /(?:too (?:long|large)|exceed\w*\s+(?:the\s+)?(?:max\w*|length|limit)|长度超|太长|过长|字数超|超过.{0,6}(?:字|字符|长度))/i;

export function tooLongError(error) {
    // 本地计时器抛的超时不是网关嫌文本长：文案里的「排队太长」别拿去切段。
    if (error?.localTimeout) return false;
    const status = Number(error?.status) || 0;
    if (status && status !== 400 && status !== 413 && status !== 422) return false;
    if (TOO_LONG_CODES.has(String(error?.code || '').toLowerCase())) return true;
    return TOO_LONG_WORDS.test(String(error?.message || ''));
}

// 429/503 常带 Retry-After（秒数或 HTTP 日期）：照着它等，别自顾自指数退避。
// 上限 30 秒——网关给个几百秒的值也不该把整条队列晾在那儿。
const RETRY_MAX_WAIT_MS = 30000;
export function retryDelay(error, attempt) {
    const raw = String(error?.retryAfter || '').trim();
    if (raw) {
        const seconds = Number(raw);
        if (Number.isFinite(seconds) && seconds > 0) return Math.min(RETRY_MAX_WAIT_MS, seconds * 1000);
        const at = Date.parse(raw);
        if (!Number.isNaN(at)) return Math.min(RETRY_MAX_WAIT_MS, Math.max(500, at - Date.now()));
    }
    return 600 * 2 ** attempt;
}

export async function fetchAudio(segment) {
    const signal = runtime.speechAbort.signal;
    if (signal.aborted) throw new DOMException('已取消', 'AbortError');
    if (!segment.fresh && runtime.memory.has(segment.key)) return runtime.memory.get(segment.key);
    let lastError = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        if (signal.aborted) throw new DOMException('已取消', 'AbortError');
        try {
            return await fetchAudioOnce(segment, signal);
        } catch (error) {
            if (error?.name === 'AbortError' || error instanceof SkipVoice) throw error;
            // 网关已经明说过原因（带状态码）时把那句话留着：后面某次重试可能连都没连上，
            // 那时报「连不上」会把「Breeze 合成失败（500）」这种真正的错误盖掉。
            if (error?.status || !lastError?.status) lastError = error;
            // 网关嫌太长：按标点切两半重来，拼好的整句照样按原 key 进缓存。
            const parts = tooLongError(error) && !segment.split ? halves(segment.text) : null;
            if (parts) return fetchSplitAudio(segment, parts);
            // 网关抖动/排队（带状态码）要退避重试；一个字节都没收到（网络层，没有状态码）
            // 多半是连接被对端掐断或隧道抖了一下，换条连接也该再试——浏览器不会替 POST 重试。
            // 参数错误重试没用。
            const retryable = error?.net === true || RETRY_STATUS.has(error?.status);
            if (!retryable || attempt === MAX_ATTEMPTS - 1) throw lastError;
            await new Promise((resolve) => setTimeout(resolve, retryDelay(error, attempt)));
        }
    }
    throw lastError || new Error('语音生成失败');
}

// 半句请求不进缓存（cache:false），拼好之后只留整句那一条。
export async function fetchSplitAudio(segment, parts) {
    const blobs = [];
    for (const [index, part] of parts.entries()) {
        const url = await fetchAudio({
            ...segment,
            key: `${segment.key}#${index}`,
            text: part,
            fresh: true,
            cache: false,
            split: true,
            autoplay: false,
            track: null,
        });
        blobs.push(await (await fetch(url)).blob());
        URL.revokeObjectURL(url);
    }
    const joined = await joinBlobs(blobs);
    if (!joined) throw new Error('长台词切段后没能拼回一整句');
    return storeAudio(segment, joined);
}

export async function fetchAudioOnce(segment, signal) {
    // 边生成边播时用户在等声音，超时给短一点；整段预生成可以多等。
    const timeout = requestTimeout();
    const request = { requestId: newRequestId(), sessionId: sessionId() };
    const controller = new AbortController();
    const relay = () => controller.abort();
    let timedOut = false;
    signal.addEventListener('abort', relay);
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, timeout);
    runtime.inflightRequests.set(segment.key, request);
    try {
        // 整个 request 一起传下去：会话 ID 只在这里取一次，中途切了聊天也不会让
        // 后面重试、取消跑到另一个会话去。
        return await requestAudio(segment, request, controller.signal);
    } catch (error) {
        if (timedOut) {
            cancelRemote([request]);
            // 超时不是「网关不在」：要么合成引擎卡住，要么前面还有任务占着队。
            const timeoutError = new Error(`语音网关 ${Math.round(timeout / 1000)} 秒没有返回（引擎卡住或排队太长）`);
            // 打上本地超时标记：文案里的「排队太长」不该被 tooLongError 当成网关嫌文本长。
            timeoutError.localTimeout = true;
            throw timeoutError;
        }
        if (error?.name === 'AbortError') throw new DOMException('已取消', 'AbortError');
        throw error;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', relay);
        if (runtime.inflightRequests.get(segment.key)?.requestId === request.requestId) runtime.inflightRequests.delete(segment.key);
    }
}

export async function requestAudio(segment, request, signal) {
    // 语气提示也是中文写的，连字符按同一条规则清：中文之间直接连上，其余换空格。
    const preset = segment.emotion && segment.emotion !== 'default' ? stripDashes(segment.emotion) : null;
    const body = {
        request_id: request.requestId,
        session_id: request.sessionId,
        character_id: segment.speaker,
        emotion: { type: 'vector', preset, vector: null, weight: null },
        text: spaceAudioTags(segment.text),
        output: { format: 'wav', sample_rate: 24000, fresh: !!segment.fresh },
    };
    let response;
    try {
        response = await fetch(`${apiBase()}/v1/tts`, {
            method: 'POST',
            headers: apiHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        if (error?.name === 'AbortError') throw error;
        // fetch 只在「一个字节都没收到」时才抛：DNS 挂了、连接被对端重置、隧道掉线，
        // 或者响应没带 CORS 头（隧道/边缘自己的错误页就是这样）。
        // 网关那边可能好好地在跑，所以只说「连不上」，别替它下「未就绪」的结论。
        // 控制台的原始错误（Failed to fetch / net::ERR_* / CORS）才是真正的原因。
        console.warn('[tts-afterdrought] 连不上语音网关', `${apiBase()}/v1/tts`, error);
        const offline = new Error('连不上语音网关（网络或隧道中断）');
        offline.net = true;
        offline.cause = error;
        throw offline;
    }
    const skipHeader = response.headers.get('x-tts-skip');
    const type = response.headers.get('content-type') || '';
    // 429/503 常带 Retry-After：网关自己说了什么时候再来，重试就按它说的等。
    const retryAfter = response.headers.get('retry-after') || '';
    if (response.ok && (skipHeader === 'missing_character' || type.includes('json'))) {
        const data = await response.json().catch(() => ({}));
        if (data && data.skip === 'missing_character') throw new SkipVoice(data.detail || '未找到角色');
        const failure = new Error((data && (data.detail || data.error)) || '语音生成失败');
        failure.status = response.status;
        failure.code = String(data?.code || data?.error_code || '');
        failure.retryAfter = retryAfter;
        throw failure;
    }
    if (!response.ok) {
        let detail = `语音生成失败 (${response.status})`;
        let code = '';
        try {
            const data = await response.json();
            const message = data.detail || data.error;
            if (typeof message === 'string') detail = message;
            code = String(data.code || data.error_code || '');
        } catch { /* 非 JSON 错误体 */ }
        if (response.status === 404 && detail.startsWith('未找到角色')) throw new SkipVoice(detail);
        const failure = new Error(detail);
        failure.status = response.status;
        failure.code = code;
        failure.retryAfter = retryAfter;
        throw failure;
    }
    const blob = await response.blob();
    if (signal.aborted) throw new DOMException('已取消', 'AbortError');
    if (!blob.size) throw new Error('语音网关返回了空音频');
    if (/^text\/|html/i.test(type)) throw new Error('语音网关返回的不是音频');
    // 能不能播交给浏览器判断：wav/mp3/ogg/flac/m4a/webm 都认，只挡住明显不是音频的响应体。
    if (!(await sniffAudioExt(blob))) throw new Error('语音网关返回了无法识别的音频');
    return storeAudio(segment, blob);
}

// 浏览器断开只是停止等待，网关那边的任务要单独撤回。按提交时的会话分组，切了聊天也不会拿错 session。
export function cancelRemote(requests) {
    const groups = new Map();
    for (const item of requests) {
        const requestId = item && item.requestId;
        if (!requestId) continue;
        const key = item.sessionId || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(requestId);
    }
    for (const [session, ids] of groups) {
        fetch(`${apiBase()}/v1/tts/cancel`, {
            method: 'POST',
            headers: apiHeaders({ 'content-type': 'application/json' }),
            body: JSON.stringify({ request_ids: ids, session_id: session }),
            keepalive: true,
        }).catch(() => { /* 旧版网关没有取消接口时忽略 */ });
    }
}
