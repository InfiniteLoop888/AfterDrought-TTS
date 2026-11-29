// 文本层：转义、连接符清理、长句切分、字符串转 DOM 节点。
// 这里全是纯函数，不碰设置、不碰播放状态，谁都能直接引。

export function escapeHtmlAttr(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

// 缓存键里有换行和引号（由角色/情绪/台词拼出来），当选择器用之前必须转义。
export function cssEscape(value) {
    const text = String(value ?? '');
    return globalThis.CSS?.escape ? CSS.escape(text) : text.replace(/["\\]/g, '\\$&');
}

// 流式输出时，连接符（「-」「—」「·」之类）夹在同一个词里时有时无。它既不该进缓存键，
// 也不该进请求：键跟着文本变，同一句就会白合成一次。夹在字词中间的连接符一律当作不存在：
// 只认两侧都是中日文的场合，免得误伤 well-known、1-2 这类正常写法；破折号“——”是拖音，不动。
const GLUE_GAP = '[ \\t\\u3000\\u200b-\\u200d\\ufeff]*';
const GLUE_DASH = '[\\-\\u2010\\u2011\\u2012\\u2013\\u2212\\ufe58\\ufe63\\uff0d\\u00ad\\u200b-\\u200d\\ufeff]+';
const GLUE_MARKS = new RegExp(`([\\u3400-\\u9fff\\u3040-\\u30ff])${GLUE_GAP}${GLUE_DASH}${GLUE_GAP}(?=[\\u3400-\\u9fff\\u3040-\\u30ff])`, 'g');

export function glueWords(text) {
    return String(text ?? '').replace(GLUE_MARKS, (match, prev) => prev);
}

// 连字符在流式增量里时有时无，送进网关只会多一个顿点：中日文之间直接连上，
// 其余场合换成空格，免得 well-known 粘成一个词反而读错。破折号“——”是拖音，不动。
export function stripDashes(text) {
    return glueWords(text)
        .replace(/[-\u2010\u2011\u2012\u2013\u2212\ufe58\ufe63\uff0d\u00ad\u200b-\u200d\ufeff]/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

// 拟声标签要和前后文字隔开：中文里贴着写（我说[清嗓子]不要动）容易让网关把方括号
// 当成普通字符念出来。只改送给网关的这份文本，缓存键、显示和比对都不动。
export function spaceAudioTags(text) {
    return stripDashes(text)
        .replace(/\s*(\[[^\[\]]{1,20}\])\s*/g, ' $1 ')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

// ---------- 长句兜底用的切分 ----------
const SPLIT_MARKS = /[，,；;。！？!?…、：:\s]/g;

/** 在中点附近的标点把句子切成两半，切不动就返回 null。 */
export function halves(text) {
    const value = String(text || '').trim();
    if (value.length < 12) return null;
    const middle = value.length / 2;
    const marks = [...value.matchAll(SPLIT_MARKS)].map((match) => match.index + 1);
    if (!marks.length) return null;
    const cut = marks.reduce((best, pos) => (Math.abs(pos - middle) < Math.abs(best - middle) ? pos : best), marks[0]);
    const head = value.slice(0, cut).trim();
    const tail = value.slice(cut).trim();
    if (head.length < 4 || tail.length < 4) return null;
    return [head, tail];
}

// build*Html 产出的是字符串，落地时统一走 template：属性顺序、引号都由浏览器自己决定。
export function htmlToNodes(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html).trim();
    return tpl.content;
}
