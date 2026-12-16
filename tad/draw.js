// 正文怎么画：格式化钩子、钩子没跑到时的文本节点级补画、DOM 变动后的扫描、开关切换时的就地重画。
// 只改「标记那一段文字」，楼层里别的节点（折叠块、前端卡、iframe）一概不碰。
// 自检和渲染诊断也在这里：它们查的就是这条流水线断在哪一层。

import { parseDialogueLines } from './parse.js';
import { waveMarks } from './mark.js';
import { chatContext } from './chat.js';
import { gatewayCharacters, canonicalSpeaker } from './roster.js';
import { notify, applyRegexFilters } from './notify.js';
import { buildBubbleHtml, buildLineHtml, spokenColor, presentDialogue, lineIsInner } from './voice.js';
import { VOICE_NODE, releaseVoiceNode, dropSpoken, voiceDisplayOf, markSpeech, lineVoiceHtml } from './render.js';
import { looksLikeVoice } from './detect.js';
import { generating, replyStreaming, mountFullButtons, queueLastPending, queueStreamStable } from './feed.js';
import { enabled, compatMode, compatSince, skipRewrite, renderMode, voiceFormat, emotionTextMode } from './settings.js';
import { escapeHtmlAttr, htmlToNodes } from './text.js';

// 扫描的定时器和重入闸：正文一直在变（流式输出、别的扩展插节点），全楼重画也只该有一个在跑。
let scanTimer = 0;
let refreshing = false;

// 气泡 ↔ 台词就地换形态：只替换这一个控件（和它自己的译文节点），别的 DOM 一个都不碰。
function recastVoiceNode(node, mode) {
    const kind = node.dataset.tadKind;
    if (!node.dataset.voiceName || !mode || kind === mode) return;
    const name = node.dataset.voiceName;
    const emotion = node.dataset.voiceEmotion || 'default';
    // 标记词只决定播放音效，不写进 data-voice-emotion；换形态要按 data-effect 复原成带标记词的情绪串，
    // 否则重建节点丢掉 data-effect 与（电话）/（心声）文案（键仍由剥后情绪算）。
    // 语气描述模式下 splitEmotion 原样返回：反译会把标记词混进缓存键与网关情绪，沿用基线降级。
    const effectWord = emotionTextMode() ? '' : (node.dataset.effect === 'phone' ? '电话' : (node.dataset.effect === 'inner' ? '心声' : ''));
    const fullEmotion = effectWord ? `${effectWord}·${emotion}` : emotion;
    const text = node.dataset.text || '';
    const inner = node.dataset.inner === '1';
    const settled = node.dataset.settled !== '0';
    const display = voiceDisplayOf(node);
    if (mode === 'line') {
        const spoken = node.previousElementSibling?.dataset?.tad === 'spoken' ? node.previousElementSibling : null;
        node.replaceWith(htmlToNodes(buildLineHtml(name, fullEmotion, text, settled, { display, inner })));
        dropSpoken(spoken);
        return;
    }
    node.replaceWith(htmlToNodes(`${spokenColor(escapeHtmlAttr(display), inner)} ${buildBubbleHtml(name, fullEmotion, text, settled, inner)}`));
}

function recastVoices(mode) {
    document.querySelectorAll(`#chat ${VOICE_NODE}`).forEach((node) => {
        try {
            recastVoiceNode(node, mode);
        } catch { /* 单个节点换形态失败就保持原样，别把整楼搭进去 */ }
    });
}

// 关掉总开关时控件退回纯文本（data-tad="kept"），再开时按楼层顺序还原回控件。
// 行数和退回的纯文本对不上就整楼跳过：这说明这一楼被别的东西改过，重建反而会插错位置。
function reviveKeptVoices() {
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat) return 0;
    const mode = renderMode();
    let revived = 0;
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        const text = mes.querySelector('.mes_text');
        if (!text || text.querySelector(VOICE_NODE)) return;
        const kept = [...text.querySelectorAll('[data-tad="kept"]')];
        if (!kept.length) return;
        const id = Number(mes.getAttribute('mesid'));
        const entry = Number.isInteger(id) ? chat[id] : null;
        const raw = rawOf(entry);
        if (!looksLikeVoice(raw)) return;
        const { lines } = parseDialogueLines(raw, { format: voiceFormat() });
        if (lines.length !== kept.length) return;
        kept.forEach((stale, index) => {
            const line = lines[index];
            const inner = lineIsInner(line);
            const display = stale.textContent ?? '';
            const speaker = canonicalSpeaker(line.speaker);
            if (mode === 'line') {
                stale.replaceWith(htmlToNodes(buildLineHtml(speaker, line.emotion, line.text, line.settled, { display, inner })));
            } else {
                const spoken = stale.previousElementSibling?.dataset?.tad === 'spoken' ? stale.previousElementSibling : null;
                const html = `${spokenColor(escapeHtmlAttr(display), inner)} ${buildBubbleHtml(speaker, line.emotion, line.text, line.settled, inner)}`;
                stale.replaceWith(htmlToNodes(html));
                dropSpoken(spoken);
            }
            revived += 1;
        });
    });
    return revived;
}

// 启动时钩子还没赶上历史楼：正文里是剥掉标签的「角色|情绪|文本」裸串。走同一套文本节点
// patch，只替换标记那一段，楼层里别的节点（折叠块、前端卡）原样留着。
function reclaimPlainMessages() {
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat) return 0;
    let drawn = 0;
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        const text = mes.querySelector('.mes_text');
        if (!text || text.tagName !== 'DIV' || text.querySelector('#curEditTextarea')) return;
        if (text.querySelector(VOICE_NODE) || text.querySelector('[data-tad="kept"]')) return;
        drawn += patchMesText(text, Number(mes.getAttribute('mesid')), chat).patched;
    });
    return drawn;
}

// <tts> 不是标准标签，酒馆格式化正文时会把它剥掉，DOM 里只剩「角色|情绪|文本」这串裸文字。
// 所以带标签的楼层从原始消息重画：先换成标记，过一遍酒馆的格式化，再把标记换回语音控件。
// 重画失败的两种原因只报一次：正文停在剥完标签的样子最难看出问题出在哪。
let warnedRenderGap = false;
function warnRenderGap(reason) {
    if (warnedRenderGap) return;
    warnedRenderGap = true;
    console.warn(`[tts-afterdrought] 带 <tts> 的楼层没能重画：${reason}`);
    // 只写控制台等于没说：用户看到的就是「没气泡、也没请求」，不知道该改哪儿。
    notify('warning', `这句没能渲染成语音：${reason}`);
}

// 标记换控件时被丢掉（格式化的标签不配对，多半是正则过滤把一句话切开）——
// 以前只留译文、什么都不说，看着就是「气泡凭空没了」。
function reportDroppedBubble() {
    warnRenderGap('这句的格式化结果里有没配对的标签，控件没挂上（检查正则过滤是不是切断了这句）');
}

function rawTtsHtml(raw, entry, id) {
    // 边生成边显示时，还没闭合的标签先整段砍掉，译文已经写在前面，读者照样能看。
    const streaming = replyStreaming();
    const text = streaming ? raw.replace(/<(?:i-)?tts>(?:(?!<\/(?:i-)?tts>)[\s\S])*$/i, '') : raw;
    const marked = markSpeech(text, streaming);
    if (!marked) {
        if (!streaming) warnRenderGap(`按当前台词格式（${voiceFormat()}）一句都没匹配上，模型写的是另一种写法`);
        return null;
    }
    const ctx = chatContext();
    if (!ctx || typeof ctx.messageFormatting !== 'function') {
        warnRenderGap('拿不到 SillyTavern 的 messageFormatting');
        return null;
    }
    let formatted;
    try {
        formatted = ctx.messageFormatting(marked.text, entry.name || '', !!entry.is_system, !!entry.is_user, id, {}, false);
    } catch (err) {
        warnRenderGap(`messageFormatting 抛错：${err?.message || err}`);
        return null;
    }
    return waveMarks(String(formatted), marked.controls, reportDroppedBubble);
}

// 酒馆显示的是 extra.display_text（有的话），读原始正文时跟着取那一份，才算和页面上是同一段字。
function rawOf(entry) {
    const shown = entry?.extra?.display_text;
    if (typeof shown === 'string' && shown) return shown;
    return typeof entry?.mes === 'string' ? entry.mes : '';
}

// 上面这条路只在酒馆没有格式化钩子时才走。新版酒馆在正文渲染的每一步都留了钩子，
// ST-iPhonie 用的就是它：标记插在酒馆自己那遍正则/Markdown 之前，控件在 Markdown 之后换回来。
// 这样气泡是酒馆渲染结果的一部分；渲染完再去改 innerHTML，酒馆一重画楼层（刷新、切 swipe、
// 滚回历史都算）就把控件冲掉，正文只剩下被剥掉标签的那串「角色|情绪|文本」。
export const hookControls = new Map();
export let formatterHooked = false;

function hookApplies(meta) {
    return enabled()
        && Number(meta?.messageId) >= 0
        && !meta?.isUser
        && !meta?.isSystem
        && !meta?.isReasoning;
}

/** 装上钩子；酒馆太老没有钩子时返回 false，让上面那条改 DOM 的路兜底。 */
function installFormatterHooks() {
    if (formatterHooked) return true;
    const formatter = chatContext()?.messageFormatter;
    if (typeof formatter?.addHook !== 'function') return false;
    const stage = formatter.stage || {};
    const before = stage.BEFORE_REGEX || 'BEFORE_REGEX';
    const after = stage.AFTER_MARKDOWN || null;
    formatter.addHook((text, meta) => {
        if (typeof text !== 'string' || !hookApplies(meta)) return text;
        // 抽对白之前按顺序替换一次：markSpeech 会立刻 parseDialogueLines，之后不再过滤。
        const filtered = applyRegexFilters(text);
        if (!looksLikeVoice(filtered)) return filtered;
        const marked = markSpeech(filtered, replyStreaming());
        if (!marked) return filtered;
        hookControls.set(Number(meta.messageId), marked.controls);
        // 没有 Markdown 之后的阶段就把控件直接插在这里，标记等不到换回来的时机。
        return after ? marked.text : waveMarks(marked.text, marked.controls, reportDroppedBubble);
    }, { stage: before, order: 100 });
    if (after) {
        formatter.addHook((text, meta) => {
            const controls = hookControls.get(Number(meta?.messageId));
            if (typeof text !== 'string' || !controls || !hookApplies(meta)) return text;
            return waveMarks(text, controls, reportDroppedBubble);
        }, { stage: after, order: 100 });
    }
    formatterHooked = true;
    return true;
}

// 扩展是 before_body 加载的，有的酒馆版本这时 getContext() 还没把 messageFormatter 挂上去。
// 以前只在启动时试一次，装不上就静默退回改 DOM 那条老路；现在隔一会儿再试，最多二十秒。
let hookRetries = 0;
export function ensureFormatterHooks() {
    if (installFormatterHooks()) return true;
    if (hookRetries >= 40) return false;
    hookRetries += 1;
    setTimeout(() => {
        if (ensureFormatterHooks()) {
            logSelfCheck();
            refreshRenderedMessages({ drawPlain: true });
            // 钩子装得晚，首屏那次排队多半扑了空，这里按最后一楼补一次。
            queueLastPending();
        }
    }, 500);
    return false;
}

// 一次性自检：正文没被改写时，先看这几项，省得来回猜是开关、兼容模式还是酒馆接口拿不到。
export function logSelfCheck() {
    const ctx = chatContext();
    console.info('[tts-afterdrought] 自检', {
        总开关: enabled(),
        兼容模式: compatMode(),
        台词格式: voiceFormat(),
        聊天记录: Array.isArray(ctx?.chat) ? ctx.chat.length : '取不到',
        角色表: `${gatewayCharacters.length} 人`,
        格式化钩子: formatterHooked ? '已接管' : (typeof ctx?.messageFormatter?.addHook === 'function' ? '可装' : '没有，走改 DOM'),
    });
}

// 「为什么没有气泡」一次查到底：开关、钩子、台词格式、原始正文、解析结果、页面上的控件。
// 逐层打印，第一次断在哪一层就是结论，不用再猜是设置、模型写法还是钩子没跑。
export function diagnoseRender() {
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    const mes = [...document.querySelectorAll('#chat .mes')].pop() || null;
    const id = Number(mes?.getAttribute('mesid'));
    const entry = Number.isInteger(id) ? chat?.[id] : null;
    const raw = rawOf(entry);
    const format = voiceFormat();
    let lines = 0;
    let problems = [];
    try {
        const parsed = parseDialogueLines(raw, { format });
        lines = parsed.lines.length;
        problems = parsed.problems;
    } catch (error) {
        problems = [`解析抛错：${error?.message || error}`];
    }
    const controls = document.querySelectorAll(`#chat ${VOICE_NODE}`).length;
    const report = {
        总开关: enabled(),
        渲染方式: renderMode(),
        前端卡兼容: compatMode() ? `开着（${compatSince()}）` : '关着',
        台词格式: format,
        格式化钩子: formatterHooked
            ? '已装上'
            : (typeof ctx?.messageFormatter?.addHook === 'function' ? '酒馆有，还没装上' : '酒馆没有这个钩子，走改 DOM'),
        聊天记录: chat ? `${chat.length} 条` : '取不到（SillyTavern.getContext() 没返回 chat）',
        最后一条: entry ? `#${id} ${entry.name || ''}` : '取不到',
        正文长度: raw.length,
        正文里有语音标签: looksLikeVoice(raw),
        解析出几句: lines,
        解析问题: problems.length ? problems : '无',
        页面上的语音控件: controls,
        别的扩展在接管正文: !!document.querySelector('[data-sttts-token], [data-sttts-line], .sttts-wave'),
    };
    console.info('[tts-afterdrought] 渲染诊断', report);
    if (raw) console.info('[tts-afterdrought] 正文开头 200 字：', raw.slice(0, 200));
    let verdict = '看不出来断在哪一层，把这些发出去';
    if (!enabled()) verdict = '总开关是关的';
    else if (compatMode()) verdict = `开着「前端卡兼容」，不会改写正文，也就不会有气泡（${compatSince()}去「播放」页或点上面的「关掉并重画」）`;
    else if (!chat) verdict = '取不到聊天记录：SillyTavern.getContext() 没返回 chat';
    else if (!raw) verdict = '最后一条正文是空的';
    else if (!looksLikeVoice(raw)) verdict = '正文里没有语音标签：模型没按台词格式写，或者提示词没注入';
    else if (!lines) verdict = `正文里有标签，但按当前格式解析不出来：${problems[0] || '格式不匹配'}`;
    else if (!controls) verdict = '能解析出台词，但页面上没有控件：格式化钩子没被调用（刷新一次页面再看）';
    else verdict = `正常：解析出 ${lines} 句，页面上有 ${controls} 个控件`;
    notify('warning', `诊断：${verdict}`);
    return report;
}

// ---------- 文本节点级补画 ----------
// 钩子没跑到的楼层，正文里只剩下被剥掉标签的「角色|情绪|文本」裸文字。
// 这里只替换那一段文字（Range），控件就地插入，楼层里别的节点一概不碰：
// 别的扩展注入的折叠块、前端卡、iframe 都留在原地。
const NEEDLE_ESCAPE = /[.*+?^${}()|[\]\\]/g;

// 「角色|情绪|文本」在正文里可能被换成全角竖线、被塞进空格甚至换行，这里构造宽松正则。
function needlePattern(inner) {
    const text = String(inner || '').trim();
    if (!text) return null;
    let src = '';
    for (const ch of text) {
        if (ch === '|' || ch === '｜') src += '\\s*[|｜]\\s*';
        else if (/\s/.test(ch)) src += '\\s*';
        else src += ch.replace(NEEDLE_ESCAPE, '\\$&');
    }
    return new RegExp(src);
}

// 一行标记在正文里的原始形状：角色|情绪|文本。自由格式没有情绪段。
function lineNeedle(line) {
    const parts = [line.speaker];
    if (line.emotion && line.emotion !== 'default') parts.push(line.emotion);
    parts.push(line.text);
    return parts.filter(Boolean).join('|');
}

// 拼出整楼的可见文字，同时记住每个文本节点在全文里的起点，好在跨节点时换算回 Range。
function textIndex(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
            const parent = node.parentElement;
            // 已经画好的控件、气泡前的译文都跳过，免得把自己的 DOM 当成原文再匹配一遍。
            if (parent?.closest?.(VOICE_NODE) || parent?.closest?.('[data-tad="spoken"]')) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
        },
    });
    const spans = [];
    let full = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        spans.push({ node, start: full.length });
        full += node.nodeValue;
    }
    return { full, spans };
}

function locateIn(spans, pos) {
    for (let i = spans.length - 1; i >= 0; i -= 1) {
        if (pos >= spans[i].start) return { node: spans[i].node, offset: pos - spans[i].start };
    }
    return null;
}

function rangeOf(spans, start, length) {
    const from = locateIn(spans, start);
    const to = locateIn(spans, start + length);
    if (!from || !to) return null;
    const range = document.createRange();
    range.setStart(from.node, Math.min(from.offset, from.node.nodeValue.length));
    range.setEnd(to.node, Math.min(to.offset, to.node.nodeValue.length));
    return range;
}

// 译文和标记之间可能夹着的收尾符号：模板 `"{译文}"<tts>…` 里那对引号就落在这里。
const WIDEN_GAP = /^[\s"」』"'）)】\]]*$/;

// 钩子正常工作时，控件会连前面那句译文一起替掉（line.start 圈到了引号句）。
// 补画要还原同样的结果：把紧邻标记前面的那句译文一起圈进来，不然正文会多一句重复的译文。
// 以前这里只认空白，于是标准格式永远判不出紧邻，补画出来的楼层每句都重复一遍译文。
function widenToTranslation(full, index, length, translation) {
    let start = index;
    let end = index + length;
    const quoted = String(translation || '').trim();
    if (!quoted) return { start, end };
    const head = full.slice(0, index);
    const at = head.lastIndexOf(quoted);
    // 中间只剩空白/收尾引号才算「紧邻」；隔着别的内容就不敢吞，宁可留着重复也不删错东西。
    if (at < 0 || !WIDEN_GAP.test(head.slice(at + quoted.length))) return { start, end };
    start = at;
    // 译文外面那对引号一起收掉，否则会剩下孤零零的「"」。
    while (start > 0 && '「"『"'.includes(full[start - 1])) start -= 1;
    while (end < full.length && '」"』"'.includes(full[end])) end += 1;
    return { start, end };
}

// index 是调用方拼好的全文（{ full, spans }），省掉「每行都重拼一次整楼文本」。
function patchLineNode(root, line, index) {
    const pattern = needlePattern(lineNeedle(line));
    if (!pattern) return false;
    const { full, spans } = index || textIndex(root);
    const match = pattern.exec(full);
    if (!match) return false;
    const { start, end } = widenToTranslation(full, match.index, match[0].length, line.translation);
    const range = rangeOf(spans, start, end - start);
    if (!range) return false;
    const inner = lineIsInner(line);
    const shown = line.tagOnly ? '' : (line.translation || line.text);
    // 关掉总开关时只收成译文（kept），再开启时 reviveKeptVoices 能把这份认回来。
    const html = enabled()
        ? lineVoiceHtml(line)
        : `<span data-tad="kept"${inner ? ' data-inner="1"' : ''}>${escapeHtmlAttr(presentDialogue(shown, inner))}</span>`;
    range.deleteContents();
    range.insertNode(htmlToNodes(html));
    return true;
}

// 把一楼的标记裸串就地换成控件。成功过就记 patch，避免每次 DOM 变动都重扫这一楼。
function patchMesText(text, id, chat) {
    const result = { patched: 0, missed: 0 };
    if (!(text instanceof HTMLElement)) return result;
    if (text.querySelector(VOICE_NODE)) {
        // 已经有控件：这是钩子（或上一次 patch）画的，记下归属就够。
        if (text.dataset.tadRender !== 'hook') text.dataset.tadRender = 'hook';
        return result;
    }
    // 酒馆流式输出时会反复重写同一个 .mes_text 的 innerHTML（元素本身不换），dataset 却留了下来：
    // 只认 dataset 的话，生成完那一次重写就永远补不回来，要刷新页面才看得到气泡。
    // 所以按「上次画完时的文字长度」核对：长度变了说明正文被重写过，得重新补。
    // miss 也照样记账：一处都没补上的楼层如果不记，每次 DOM 变动都要把它重新解析、匹配一遍。
    const rendered = text.dataset.tadRender;
    if ((rendered === 'patch' || rendered === 'miss')
        && Number(text.dataset.tadLen) === text.textContent.length) return result;
    const entry = Number.isInteger(id) ? chat?.[id] : null;
    // 退回路径同样只在抽对白前替换一次：lines 的区间按过滤后的 raw 算。
    const raw = applyRegexFilters(rawOf(entry));
    if (!looksLikeVoice(raw)) return result;
    const { lines } = parseDialogueLines(raw, { format: voiceFormat() });
    if (!lines.length) return result;
    // 全文只在开始时拼一次；插进控件后偏移全变了，那之后才重拼。
    let index = null;
    for (const line of lines) {
        if (!index) index = textIndex(text);
        if (patchLineNode(text, line, index)) {
            result.patched += 1;
            index = null;
        } else {
            result.missed += 1;
        }
    }
    if (result.patched) {
        text.dataset.tadRender = 'patch';
        text.dataset.tadLen = String(text.textContent.length);
    } else if (result.missed) {
        text.dataset.tadRender = 'miss';
        text.dataset.tadLen = String(text.textContent.length);
    }
    return result;
}

// 钩子装上去了，但有些酒馆版本正文走的不是这条格式化路径（或者被别的扩展整个接管），
// 钩子一次都不会被调用：正文里有 <tts>，楼里却没有控件。这里按文本节点补画，不重建楼层。
let repairLogged = false;
function repairMissingBubbles() {
    if (generating() || !enabled() || skipRewrite()) return false;
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    if (!chat) return false;
    let patched = 0;
    let missed = 0;
    document.querySelectorAll('#chat .mes').forEach((mes) => {
        const text = mes.querySelector('.mes_text');
        if (!text || text.tagName !== 'DIV' || text.querySelector('#curEditTextarea')) return;
        const result = patchMesText(text, Number(mes.getAttribute('mesid')), chat);
        patched += result.patched;
        missed += result.missed;
    });
    if (!repairLogged && patched) {
        repairLogged = true;
        console.debug(`[tts-afterdrought] 补画控件 ${patched} 句（文本节点级 patch）`);
    }
    if (!repairLogged && missed) {
        repairLogged = true;
        // 这条是「本该有气泡却没有」的信号，保留 warning，别埋进 debug。
        console.warn(`[tts-afterdrought] 有 ${missed} 处语音标记没能补画：正文里的标记串和原始消息对不上，已原样跳过`);
    }
    return patched > 0;
}

export function scan() {
    mountFullButtons();
    if (!enabled() || skipRewrite()) return;
    // 钩子接手了正文，这里再改 DOM 只会跟酒馆的渲染抢同一个节点；
    // 只有「正文有标签、楼里却没有控件」时才动手。
    if (formatterHooked) {
        repairMissingBubbles();
        // 流式中途只派发「已经定稿」的句子，其余交给生成结束。
        queueStreamStable();
        return;
    }
    const ctx = chatContext();
    const chat = Array.isArray(ctx?.chat) ? ctx.chat : null;
    // 老酒馆没有格式化钩子：同样只做文本节点级的就地补画，绝不重写整楼。
    document.querySelectorAll('#chat .mes_text').forEach((node) => {
        if (!node.isConnected || node.closest(VOICE_NODE) || node.querySelector?.('#curEditTextarea')) return;
        const mesid = Number(node.closest('.mes')?.getAttribute('mesid'));
        patchMesText(node, mesid, chat);
    });
    // scan 不会给历史楼层派发合成：它被任何 DOM 变动触发（切聊天、删楼、开关面板），
    // 在这里无脑发请求就会把历史里没生成过的句子一起扫一遍。刷新/切聊天后要排的只有
    // 最后一楼，由 queueLastPending() 做；流式中的定稿句子由 queueStreamStable() 排；
    // 生成结束再由 GENERATION_ENDED 兜底排一次。
    queueStreamStable();
}

// drawPlain 只给启动用：钩子装上之前，历史楼已经由酒馆渲染过一次，正文里只剩剥掉标签的
// 裸文字，只能整楼重画一遍。用户切开关/切渲染方式时绝不能走那条路——那时正文里已经挂着
// 别的扩展注入的折叠块、前端卡、iframe，innerHTML 一写就全没了。
export function refreshRenderedMessages({ drawPlain = false } = {}) {
    if (refreshing) return;
    refreshing = true;
    try {
        if (enabled()) {
            reviveKeptVoices();
            recastVoices(renderMode());
        } else {
            document.querySelectorAll(`#chat ${VOICE_NODE}`).forEach(releaseVoiceNode);
        }
        if (drawPlain) reclaimPlainMessages();
        scan();
    } finally {
        refreshing = false;
    }
}

// 0ms 去抖等于每个 DOM 变更都扫全页。给渲染留一点合并窗口，流式输出时更明显。
const SCAN_DEBOUNCE_MS = 120;
// 纯去抖在流式输出里永远等不到空档：酒馆一路在改 DOM，计时器被不停重置，scan 要等生成结束才跑，
// 「边生成边合成」等于没开。所以再加一个最长等待：连续变动时也至少这么久扫一次。
const SCAN_MAX_WAIT_MS = 400;
let scanFirstAt = 0;

function runScheduledScan() {
    // 先清账再扫：scan 自己会改 DOM，不能让它把这轮当成新的变动算进去，否则会变成每帧一扫。
    scanTimer = 0;
    scanFirstAt = 0;
    scan();
}

export function scheduleScan() {
    if (refreshing || !enabled()) return;
    clearTimeout(scanTimer);
    // 最长等待只在流式输出里用得上：那时 DOM 一直在变，纯去抖永远等不到空档。
    // 平时变动是零星的，保持原来的纯去抖，不必平白多扫。
    if (!replyStreaming()) {
        scanFirstAt = 0;
        scanTimer = setTimeout(runScheduledScan, SCAN_DEBOUNCE_MS);
        return;
    }
    const now = Date.now();
    if (!scanFirstAt) scanFirstAt = now;
    const wait = Math.min(SCAN_DEBOUNCE_MS, Math.max(0, scanFirstAt + SCAN_MAX_WAIT_MS - now));
    scanTimer = setTimeout(runScheduledScan, wait);
}
