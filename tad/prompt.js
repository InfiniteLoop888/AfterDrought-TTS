// 提示词层：情绪表、台词格式的说明书、把提示词注入酒馆。
// 提示词、解析、渲染三边共用同一条格式模板（见 parse.js 的 compileFormat）。

import { setExtensionPrompt, extension_prompt_types, extension_prompt_roles } from '../../../../../script.js';
import { compileFormat, voiceEffect } from './parse.js';
import { apiBase, apiHeaders, enabled, loadSettings, voiceFormat, emotionTextMode, promptTextLang } from './settings.js';
import { currentCharacterName } from './chat.js';
import { characterRosterText } from './roster.js';
import { runtime } from './state.js';
import { hooks } from './hooks.js';
export const PROMPT_KEY = 'tts-afterdrought-dialogue';
// 情绪词表按大类排：提示词里分组列出来，模型挑词比在一长串近义词里翻快得多。
// 网关 /v1/emotions 返回的默认就是这一套；多出来或改名的词落到「其他」，不会丢。
export const EMOTION_GROUPS = [
    { label: '平稳', names: ['平静', '日常', '自然', '认真', '严肃', '坚定', '敷衍', '冷淡', '疲惫', '困倦', '慵懒'] },
    { label: '积极', names: ['温柔', '轻松', '开心', '高兴', '喜悦', '兴奋', '狂喜', '惊喜', '期待', '得意', '自信', '调皮', '俏皮', '欣慰', '感动', '幸福', '温暖', '如释重负', '释然'] },
    { label: '恼怒', names: ['不满', '不悦', '恼火', '生气', '愤怒', '暴怒', '恼羞成怒', '气愤', '压抑怒火', '冷淡不满', '委屈地生气', '嫌弃', '厌恶', '反感', '鄙夷', '嫌弃地吐槽', '无奈', '无可奈何'] },
    { label: '低落', names: ['失落', '难过', '悲伤', '伤心', '低落', '沮丧', '绝望', '心碎', '强忍悲伤', '悲伤地微笑', '哽咽', '哭泣', '痛哭', '苦笑', '自嘲'] },
    { label: '不安', names: ['紧张', '不安', '担忧', '害怕', '恐惧', '惊恐', '慌张', '焦虑', '忐忑', '惊讶', '震惊', '意外', '疑惑', '困惑', '难以置信', '恍然大悟', '尴尬'] },
    { label: '亲近', names: ['害羞', '羞涩', '脸红', '不好意思', '羞恼', '撒娇', '委屈撒娇', '依恋', '宠溺', '暧昧', '温存', '深情', '吃醋', '占有欲', '眷恋', '傲娇', '温柔地责备', '耳语'] },
    { label: 'NSFW', names: ['娇喘', '喘息', '呻吟', '私密耳语', '沉醉', '诱惑', '娇软', '情欲', '压抑', '高潮边缘', '事后', '媚态', '渴望', '轻哼'] },
];
export const FALLBACK_EMOTIONS = EMOTION_GROUPS.flatMap((group) => group.names);
export let emotionNames = FALLBACK_EMOTIONS.slice();


export function promptEmotionNames() {
    return emotionNames;
}

/** 提示词里的情绪表：按大类一行一组，网关多给或改名的词落到「其他」。 */
export function emotionTableText() {
    const names = promptEmotionNames();
    const listed = new Set();
    const lines = [];
    for (const group of EMOTION_GROUPS) {
        const picked = group.names.filter((name) => names.includes(name));
        picked.forEach((name) => listed.add(name));
        if (picked.length) lines.push(`${group.label}：${picked.join('、')}`);
    }
    const rest = names.filter((name) => !listed.has(name));
    if (rest.length) lines.push(`其他：${rest.join('、')}`);
    return lines.join('\n');
}

/** 提示词里「第二段写什么」这一段：情绪词模式给词表，描述模式给写法示例。 */
export function emotionPromptSection() {
    if (emotionTextMode()) {
        return `语气（标签第二段写这句该怎么念）：
写 20~60 字能照做的声音指令，只写听得出来的：音色、音量、语速、节奏、停顿、重音、气息、发声状态。不要写场景、情节、动作、心理，也不要只写“开心”“难过”这类情绪词——把“她很害怕”换成“气息短促、声音发颤”。${promptTextLang() === 'ja' ? '语气用中文写，不用翻成日语。' : ''}
情绪变化不拆组，但要写清起点和触发词：先写起始状态，再写说到哪个词时变成什么样，那个词用台词里原样的词、拿中文双引号标出，如「从迟疑、压低的声音开始，说到“等等”时突然变得惊恐、急促，尾音带喘」；只写变化后的状态算不合格。
重读的词用中文双引号标出，如「重读“现在”」；不要用引号包整句台词；不要出现 | < >；不要写角色名，也不要在台词里用括号标情绪；拟声标记只放{文本}。
示例（照意思写，不要照抄）：用自嘲的玩笑盖住紧张，笑着说，尾音有点发虚。／整体偏慢，说到“现在”时收紧加快，停一拍，最后三个字放轻收住。／气息不稳、句尾带一点喘音，但每个字都要听清。
NSFW 必须以“性感娇喘的语气，带着性欲”开头。`;
    }
    return `情绪（只能从下面单选，不许自造、缩写或组合；没有明显起伏用平静，不要硬加戏）：
${emotionTableText()}
平静是克制地保持平稳，日常是普通交流，自然是不刻意。情绪只写进标签，不要写进角色名，也不要在台词里用括号标出来。`;
}

/** 提示词示例里的第二段：描述模式写表演提示，词表模式写情绪词。 */
export function promptEmotion(word, description) {
    return emotionTextMode() ? description : word;
}

/** 语气描述模式不做「电话/心声」标记词剥离，整句原样送给网关。 */
export function splitEmotion(emotion) {
    const raw = String(emotion ?? '');
    if (emotionTextMode()) return { effect: '', emotion: raw };
    return voiceEffect(raw);
}

export const EMOTION_CACHE_KEY = 'tad_emotions_v1';

export async function loadEmotionNames() {
    // 情绪表很少变，本地存一小时，省掉每次进酒馆的一次请求。
    try {
        const cached = JSON.parse(localStorage.getItem(EMOTION_CACHE_KEY) || 'null');
        if (cached && Array.isArray(cached.names) && cached.names.length && Date.now() - cached.at < 3600000) {
            emotionNames = cached.names;
            return;
        }
    } catch { /* 缓存坏了就当没有 */ }
    try {
        const response = await fetch(`${apiBase()}/v1/emotions`, { headers: apiHeaders() });
        if (!response.ok) return;
        const data = await response.json();
        if (Array.isArray(data.names) && data.names.length) {
            emotionNames = data.names;
            try {
                localStorage.setItem(EMOTION_CACHE_KEY, JSON.stringify({ at: Date.now(), names: data.names }));
            } catch { /* 存不下就每次重新取 */ }
            applyDialoguePrompt();
            hooks.paintControls();
        }
    } catch { /* 网关不在时继续用短列表 */ }
}

/** 把占位符换成示例值，提示词里的例子就不用手写三遍格式。 */
export function formatExample(format, values) {
    return format.replace(/\{(译文|角色|情绪|文本)\}/g, (match, field) => (
        values[field] === undefined ? match : String(values[field])
    ));
}

// 台词里只表示声音、不表示字义的字，统一换成这组标签再送网关：标签只发声，不念字面。
// 两套提示词共用这一份表，增删标签只改这里，规则和示例会跟着变。
export const MIME_TAGS = [
    ['[呼气]', '呼——、吐气'],
    ['[吸气]', '嘶——、吸气'],
    ['[叹气]', '唉、长叹'],
    ['[喘息]', '喘、气息不稳'],
    ['[呻吟]', '轻轻、呻吟'],
    ['[笑]', '自然地笑'],
    ['[轻笑]', '呵、轻声笑'],
    ['[大笑]', '哈哈、放声笑'],
    ['[清嗓子]', '咳咳、哼一声清喉咙'],
    ['[咳嗽]', '咳嗽'],
    ['[哽咽]', '忍哭、声音发堵'],
    ['[咂嘴]', '啧'],
    ['[哈欠]', '打哈欠'],
];
export const MIME_TAG_LIST = MIME_TAGS.map(([tag, hint]) => `${tag}（${hint}）`).join('、');

export function dialoguePrompt() {
    const format = compileFormat(voiceFormat());
    if (format.free) return freeDialoguePrompt(format);
    const say = (role, emotion, text, translation = text) => formatExample(format.source, {
        译文: translation, 角色: role, 情绪: emotion, 文本: text,
    });
    const ja = promptTextLang() === 'ja';
    // 例子的第二段：日语模式念日语，译文仍是中文那句。
    const sayBoth = (role, word, desc, zh, jp, zhLine = zh) => (ja
        ? say(role, promptEmotion(word, desc), jp, zhLine)
        : say(role, promptEmotion(word, desc), zh, zhLine));
    // 标签起始写法：规则和示例共用，换模板时自动跟着变。
    const openTag = (format.source.match(/<(?:i-)?tts\s*>/i) || ['<tts>'])[0];
    // 闭引号触发：模板里 {译文} 后面紧跟的那个引号；模板不带引号就退化成「台词后面」。
    const afterTrans = format.literals[format.names.indexOf('译文') + 1] || '';
    const closeQuote = (afterTrans.match(/[”」』"＂]/) || [''])[0];
    // 只给正确示例：完整的错误结构很容易被模型当成模板照抄，不再展示。
    const contrast = format.standard ? `
旁白会切断语音段，两段对白必须分别标记：
${sayBoth('甘雨', '害羞', '害羞、声音放轻，尾音往下掉', '你回来了。', 'おかえり。')}她低下头，手指绞着衣角。${sayBoth('甘雨', '害羞', '害羞、声音放轻，尾音往下掉', '我等了你很久。', 'ずっと待ってたんだよ。')}

注意：前一个标签必须在旁白出现之前完成；后一个标签只能包含后一个语音段，绝对不能包含前一句。` : '';
    const rule1 = `1. 语音段一段一标（最高优先级）：

语音段定义：同一个角色连续说出的一段话，中间没有插入旁白、动作描写、心理描写或其他角色的发言。

每个语音段必须满足：
- 用一对外层对白引号包住完整对白。
- 闭引号后立即接一个完整的语音标签，中间不允许有空格、换行、旁白或其他字符。
- 一个语音段只能有一个标签，一个标签也只能对应紧邻它前面的一个语音段。
- 无论对白有多短，都必须标记。一两个字、语气词、感叹、回应、喊叫、被打断的半句话全部适用。

强制切分：只要两段对白之间出现旁白、动作、心理描写、换行叙述或角色切换，就必须立即结束前一个语音段并添加标签，之后再开始新的语音段。

严禁：
- 把前一句对白留到后一句的标签中。
- 将旁白放进标签的译文或文本。
- 把标签放在旁白之后，导致它同时对应旁白前后的对白。
- 漏掉短句的标签。
- 把两段不连续的对白合并成一个标签。

${closeQuote
        ? `每遇到一个外层对白闭引号（${closeQuote}），立即完成这一语音段的标记。`
        : '每段对白结束后，立即完成这一语音段的标记。'}`;
    const rule2 = `2. 对应：{译文}是读者看到的那句，原样保留、不要翻译；{文本}是念出来的同一句${ja
        ? '，用日常口语的日语说，意思和长短都对得上，不要堆敬语，称呼和专有名词照原样保留'
        : '，与译文逐字一致'}。不许把一句话拆成两半（前半句放译文、后半句只放标签），也不许漏句或另起一句。`;
    const rule3 = `3. 隔离：动作、神态、环境、心理描写都是旁白，留在正文，不进引号也不进标签。标签里不要出现 | < >${ja ? '' : ' 和句号'}；{文本}里出现引号，就说明你把两句话塞进了一个标签。`;
    // 拟声词换标签：台词里的"呼——""咳咳"留在译文里给读者看，念的时候换成标签，别念字面。
    const rule4 = `4. 拟声：只表示声音、不表示字义的字（呼——、嘶、咳咳、啧、呵、吸鼻子、呜咽）在{译文}里照常写，{文本}里换成对应标签，放在原来发声的位置，标签和前后文字之间各留一个半角空格，标签后面不要再重复原来的拟声字（否则会念两遍）。
可用：${MIME_TAG_LIST}
写法：我说 [清嗓子] 不要动、[呼气] 总算弄完了
这是译文与文本唯一允许不一致的地方，其余话语两边仍逐字对应；不要自造标签，也不要把动作、情绪写进标签。`;
    // 描述模式下不按情绪拆组，改在语气里写转折，例子里也教一下拟声标记。
    const textMode = emotionTextMode();
    const longLine = textMode
        ? '同一语音段可以包含多个连续句子，不需要因为句号而强行拆分。旁白、动作、心理描写、角色切换都是强制切分边界。每个连续语音段单独添加一个标签。情绪变化写进语气描述。'
        : '同一语音段可以根据呼吸停顿和情绪转折适当拆分，每组尽量不超过六十字。旁白、动作、心理描写、角色切换都是不可跨越的切分边界。每个连续语音段单独添加一个标签，不要跨段合并。';
    const breathExample = textMode
        ? `\n她低头笑了一下。${sayBoth('甘雨', '温柔', '温柔、声音放轻，先轻轻笑一声再开口，尾音柔和收住', '[轻笑] 你回来了。', '[轻笑] ただいま。', '你回来了。')}\n`
        : '';
    // 拟声示范：译文留着"咳、咳……"，文本换成 [清嗓子]，两边只差拟声标记。
    const mimeExample = `\n嗓子发干，她咳了两声才开口。${sayBoth('甘雨', '平静', '平稳、克制，带一点刚从咳嗽里缓过来的沙哑', '[清嗓子] 没事，我继续说。', '[清嗓子] 大丈夫、続けるね。', '咳、咳……没事，我继续说。')}`;
    // 短句最容易漏标：单独列一组，明确「再短也要一整组」。
    const shortExample = `\n\n短句、语气词和感叹也必须完整标记：
${sayBoth('甘雨', '平静', '自然、简短、轻声', '嗯。', 'うん。')}她抬起眼睛。${sayBoth('甘雨', '惊讶', '短促、略微上扬', '啊？', 'えっ？')}甘雨轻轻点头。${sayBoth('甘雨', '温柔', '轻柔、简短', '好。', 'うん、いいよ。')}`;
    return `[对白语音标记]
正文里每一个语音段（同一角色连续说出、中间没有旁白的一段话）都写成这一整组：引号台词 + 紧跟的标签，一段一组。
${format.source}

铁律（优先级最高）
${rule1}
${rule2}
${rule3}
${rule4}
${contrast}

不要为了凑格式改剧情、改台词或改人物说话方式。

角色（标签里写谁）：
${characterRosterText()}
只用表里的显示名，不用别名、昵称、简称或代词（旁白里可以用代词），全文一个名字；表里没有的写全名，路人用剧情里的通用称呼（路人、店员、广播声）并全篇一致；角色名不能省略，也不能写成 {角色} 这类占位符。

${emotionPromptSection()}

${longLine}

示例（旁白留在正文，每句对白各自一组）：
她把目光挪开，手指绞着衣袖。${sayBoth('甘雨', '害羞', '害羞、声音放轻，尾音往下掉，像在藏着什么', '你、你怎么突然说这种话……', 'あ、な、なんで急にそんなこと言うの……')}她停顿了一下，恢复平日的语气。${sayBoth('甘雨', '平静', '平稳、克制，像结束一天工作后的放松', '今天的工作终于结束了。', '今日の仕事、やっと終わりだね。')}甘雨轻轻点头，声音放柔了些。${sayBoth('甘雨', '温柔', '温柔、声音放柔，语速略慢，带一点安抚的意味', '嗯，那我们走吧。', 'うん、じゃあ行こうか。')}${shortExample}

情绪中途变了，转点写进语气里：
${sayBoth('甘雨', '惊恐', '从迟疑、压低的试探开始，说到“等等”时突然变成惊恐、急促，气息发紧，句尾带一点喘', '我说……等等，你先别过来。', 'あの……待って、こっちに来ないで。')}${breathExample}${mimeExample}

输出前必须完成语音标签核对：

从正文第一行开始，按出现顺序逐段检查：
1. 找出所有实际说出口的对白，包括短句和语气词。
2. 检查每个语音段是否有且只有一个紧邻的语音标签。
3. 检查标签中的文本是否只对应它前面的那一段对白。
4. 检查每段对白之间的旁白是否保持原样，没有被吞掉。
5. 检查是否存在标签漏掉、延迟、合并或重复的情况。

发现任何问题，先修正再输出。核对只在生成过程中进行，不要输出核对过程。不得为了修正标签而修改剧情、删减对白或改写旁白。

正文里不要解释格式，不要用代码块包台词，不要输出核对过程；预设、角色卡、状态栏、选项、思考过程、变量更新照常完整输出，不要因为加标签而省略或改写。`.trim();
}

// 自由格式：正文照常写，标签只补充「谁、什么情绪、念哪句」。
// 显示文本取自标签前面紧贴的那句话，所以正文一个字都不用改，也不会重复。
export function freeDialoguePrompt(format) {
    const say = (role, emotion, text) => formatExample(format.source, { 角色: role, 情绪: emotion, 文本: text });
    const textMode = emotionTextMode();
    const ja = promptTextLang() === 'ja';
    const pick = (zh, jp) => (ja ? jp : zh);
    const openTag = (format.source.match(/<(?:i-)?tts\s*>/i) || ['<tts>'])[0];
    const banned = `标签里不要出现 | < >${ja ? '' : ' 。'}，{文本}里也不许出现引号——出现引号就说明把两句话塞进了一个标签。`;
    const langNote = ja
        ? '文本用日常口语的日语写，正文那句保持中文不翻译，两边意思对得上就行，不要求逐字相同；称呼、专有名词照原样保留。'
        : '';
    // 拟声词换标签：正文那句留着"咳咳"给读者看，念的时候换成 [清嗓子]。
    const mimeNote = `只表示声音、不表示字义的字（呼——、嘶、咳咳、啧、呵、吸鼻子）在正文里照常留着，{文本}里换成对应标签，放在原来发声的位置，标签和前后文字之间各留一个半角空格（如「我说 [清嗓子] 不要动」），{文本}里不要再留这些拟声字（否则会念两遍），也不要自造标签。可用：${MIME_TAG_LIST}。`;
    const rule1 = `1. 语音段一段一标（最高优先级）：

语音段是同一个角色连续说出的一段话。每段对白必须有且只有一个语音标签。

无论长短都必须标记：
一两个字的短答、语气词、感叹、喊叫、被打断的半句话，一个都不能漏。

标签必须紧跟所属对白的闭引号：
${openTag} 是标签的起始格式，中间不允许插入旁白、动作、换行或其他字符。

旁白、动作、心理描写和角色切换都是强制切分边界：
前一段对白先结束并添加标签，旁白照常输出，下一段对白重新开始并添加自己的标签。

一个标签只允许包含它紧邻前面的那段对白。绝对不允许跨越旁白合并两段对白。

${textMode
        ? '同一连续语音段里的情绪变化写进语气描述，不因为情绪变化而强制拆分。'
        : '同一连续语音段里的情绪发生明显变化时，可以另起语音段。'}

严禁漏标、延迟标记、跨旁白合并标记。`;
    const rule2 = `2. 同一句：读者看的是正文那句，听的是标签里的{文本}，两边必须是同一句，只允许差语气词和拟声标记，不要换成另一句话。${langNote}`;
    const rule3 = `3. ${textMode
        ? '标签里依次写角色、语气、文本：角色用显示名，语气写这句该怎么念，文本是真正要念的那句。'
        : '标签里依次写角色、情绪、文本：角色用显示名，情绪从下表单选，文本是真正要念的那句。'}${banned}`;
    const rule4 = `4. 拟声：${mimeNote}`;
    const longLine = textMode
        ? '同一语音段可以包含多个连续句子，不需要因为句号而强行拆分。旁白、动作、心理描写、角色切换都是强制切分边界。每个连续语音段单独添加一个标签。情绪变化写进语气描述。'
        : '同一语音段可以根据呼吸停顿和情绪转折适当拆分，每组尽量不超过六十字。旁白、动作、心理描写、角色切换都是不可跨越的切分边界。每个连续语音段单独添加一个标签，不要跨段合并。';
    const breathExample = textMode
        ? `\n她低头笑了一下。\n“你回来了。”${say('甘雨', '温柔、声音放轻，先轻轻笑一声再开口，尾音柔和收住', pick('[轻笑] 你回来了。', '[轻笑] ただいま。'))}`
        : '';
    // 拟声示范：正文那句保留"咳、咳……"，标签文本换成 [清嗓子]。
    const mimeExample = `\n她咳了两声才开口。\n“咳、咳……没事，我继续说。”${say('甘雨', promptEmotion('平静', '平稳、克制，带一点刚从咳嗽里缓过来的沙哑'), pick('[清嗓子] 没事，我继续说。', '[清嗓子] 大丈夫、続けるね。'))}`;
    // 短句最容易漏标：单独列一组，明确「再短也要一整组」。
    const shortExample = `

短句也必须逐段标记：
“嗯。”${say('甘雨', promptEmotion('平静', '自然、简短、轻声'), pick('嗯。', 'うん。'))}
她抬起眼睛。
“啊？”${say('甘雨', promptEmotion('惊讶', '短促、略微上扬'), pick('啊？', 'えっ？'))}
甘雨轻轻点头。
“好。”${say('甘雨', promptEmotion('温柔', '轻柔、简短'), pick('好。', 'うん、いいよ。'))}`;
    return `[对白语音标记]
对白照常写在正文里（用 "" 或「」包住），引号后紧跟一个语音标签；旁白、动作保持原样：
${format.source}

铁律（优先级最高）
${rule1}
${rule2}
${rule3}
${rule4}

角色（标签里写谁）：
${characterRosterText()}
只用表里的显示名，不用别名、昵称、简称或代词（旁白里可以用代词），全文一个名字；表里没有的写全名，路人用剧情里的通用称呼（路人、店员、广播声）并全篇一致；角色名不能省略，也不能写成 {角色} 这类占位符。

${emotionPromptSection()}

${longLine}

示例：
她停顿了一下，恢复了平日的语气。
“今天的工作终于结束了。”${say('甘雨', promptEmotion('平静', '平稳、克制，像结束一天工作后的放松'), pick('今天的工作终于结束了。', '今日の仕事、やっと終わりだね。'))}
甘雨轻轻点头，声音也放柔了些。
“嗯，那我们走吧。”${say('甘雨', promptEmotion('温柔', '温柔、声音放柔，语速略慢，带一点安抚的意味'), pick('嗯，那我们走吧。', 'うん、じゃあ行こうか。'))}
她犹豫了一瞬，声音压得很低。
“我说……等等，你先别过来。”${say('甘雨', promptEmotion('惊恐', '从迟疑、压低的试探开始，说到“等等”时突然变成惊恐、急促，气息发紧，句尾带一点喘'), pick('我说……等等，你先别过来。', 'あの……待って、こっちに来ないで。'))}${breathExample}${mimeExample}${shortExample}

输出前必须完成语音标签核对：

从正文第一行开始，按出现顺序逐段检查：
1. 找出所有实际说出口的对白，包括短句和语气词。
2. 检查每个语音段是否有且只有一个紧邻的语音标签。
3. 检查标签中的文本是否只对应它前面的那一段对白。
4. 检查每段对白之间的旁白是否保持原样，没有被吞掉。
5. 检查是否存在标签漏掉、延迟、合并或重复的情况。

发现任何问题，先修正再输出。核对只在生成过程中进行，不要输出核对过程。不得为了修正标签而修改剧情、删减对白或改写旁白。

正文里不要解释格式，不要用代码块包台词，不要输出核对过程；预设、角色卡、状态栏、选项、思考过程、变量更新照常完整输出，不要因为加标签而省略或改写。`.trim();
}

export function promptRole(role) {
    if (role === 'user') return extension_prompt_roles.USER;
    if (role === 'assistant') return extension_prompt_roles.ASSISTANT;
    return extension_prompt_roles.SYSTEM;
}

export function activePrompt() {
    const prompt = loadSettings().prompt;
    if (prompt.builtin === false && String(prompt.content || '').trim()) {
        return String(prompt.content)
            .replaceAll('{{CHAR}}', currentCharacterName())
            .replaceAll('{{CHARACTERS}}', characterRosterText())
            .replaceAll('{{EMOTIONS}}', promptEmotionNames().join('、'))
            .replaceAll('{{格式}}', voiceFormat())
            .replaceAll('{{FORMAT}}', voiceFormat());
    }
    return dialoguePrompt();
}

export function applyDialoguePrompt() {
    const prompt = loadSettings().prompt;
    const on = enabled() && prompt.enabled !== false;
    const text = on ? activePrompt() : '';
    const depth = Math.max(0, Number(prompt.depth) || 0);
    setExtensionPrompt(
        PROMPT_KEY,
        text,
        extension_prompt_types.IN_CHAT,
        depth,
        false,
        promptRole(prompt.role),
        () => runtime.speakableGeneration && enabled(),
    );
}

