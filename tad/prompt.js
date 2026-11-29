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
写一句可执行的表演提示，告诉 TTS 这句具体怎么念，只写念得出来的声音：音量、音色、语速、节奏、重音、停顿、气息、发声状态。先想四个维度：意图、情绪与强度、节奏与重音、气息与发声；但每条只挑最影响这句听感的两三个写，不必写全。要写成“声音选择”的具体指令，避免只写“开心、难过、温柔”这类两三个字的情绪词。说话意图可以点一句，但只用几个字带过；不要写场景、情节、动作、身体位置、心理活动这些念不出来的东西——不写“被突然拽进战局时”“刚跑完步”“坐下来讲”“她心里其实很怕”，把它们换成对应的声音：“气息短促、声音发飘”“句尾带喘”“语速放慢、尾音放柔”。长度通常二十到六十来字；同一角色的连续发言不拆组，但情绪只要前后有变化，就必须写出起点和触发词：先写起始状态（例如“从平静开始”），再写“说到某个词时变成什么”，那个词用台词里原样的词写出来并用中文双引号标出（如「说到“甘雨姐姐”时」）。只写变化后的状态、不写从哪个词开始，算不合格。不要出现 | < >；不要用引号包整句台词，要点重读词时用中文双引号标出，像「重读“敢”」这样；不要写角色名；不要在台词里用括号标情绪；拟声标记只放{文本}，不要写进语气。每条按这一句的实际情况写，不要套用同一句。${promptTextLang() === 'ja' ? '语气用中文写，不用翻成日语。' : ''}

示例（照意思写，不要照抄）：
声音压得很低，语速偏快，尾音收得急。
用自嘲的玩笑盖住紧张，笑着说，尾音有点发虚。
压住怒火，用冷淡带刺的反讽说；重读“你说的都对”和“我错了”，最后两个问句逐渐尖锐，但不要喊。
整体偏慢，说到“现在”这个词时收紧加快，停一拍，最后三个字放轻收住。
气息不稳、句尾带一点喘音，但每个字都要听清。
先带笑温和地打趣，再收起笑意，语速放慢、声音放低。
性感娇喘的语气，带着性欲和喘息。
从迟疑、压低的声音开始，说到“等等”时突然变成惊恐、急促，气息发紧，句尾带一点喘。

NSFW时必须前置“性感娇喘的语气，带着性欲”或类似的描述
语气只写进标签，不要写进角色名，也不要在台词里用括号标出来。`;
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
    const pick = (zh, jp) => (ja ? jp : zh);
    // 四种写错的例子是按默认模板写的，换了模板就不再举例，免得教错。
    const mistakes = format.standard ? `
禁止写以下四种：
① "我其实一直……"<tts>甘雨|${promptEmotion('难过', '难过、声音发闷，往下沉')}|${pick('……想跟你说。', '……ずっと言いたかったんだ。')}</tts>（半句截断，读者只看得到前半句）
② "嗯。""好的。"<tts>甘雨|${promptEmotion('温柔', '温柔、声音放轻，语速略慢')}|${pick('嗯。好的。', 'うん。わかった。')}</tts>（两句独立对白并成一组）
③ 她低下头。<tts>甘雨|${promptEmotion('害羞', '害羞、声音放轻，尾音往下掉')}|${pick('"你回来了。"她低下头。', '「おかえり。」彼女はうつむいた。')}</tts>（旁白混进标签，会被当成台词念）
④ "你回来了。"她低下头，手指绞着衣角，"我等了你很久。"<tts>甘雨|${promptEmotion('害羞', '害羞、声音放轻，尾音往下掉')}|${pick('你回来了。我等了你很久。', 'おかえり。ずっと待ってたんだよ。')}</tts>（中间隔了旁白的两次发言被并进一个标签：旁白被吞掉，读者看到两句、实际只响一次，像一口气说完）
④ 的改法是旁白前后各跟一个标签，两句分开写：
${pick('"你回来了。"', '"おかえり。"')}${say('甘雨', promptEmotion('害羞', '害羞、声音放轻，尾音往下掉'), pick('你回来了。', 'おかえり。'))}她低下头，手指绞着衣角，${pick('"我等了你很久。"', '"ずっと待ってたんだよ。"')}${say('甘雨', promptEmotion('害羞', '害羞、声音放轻，尾音往下掉'), pick('我等了你很久。', 'ずっと待ってたんだよ。'))}` : '';
    // 描述模式下不按情绪拆组，改在语气里写转折，例子里也教一下拟声标记。
    const textMode = emotionTextMode();
    const rule1Body = ja
        ? '1. 完整：译文是读者看到的那句，用引号包住、紧贴标签；文本是这句的日语说法。译文保持中文原样、不要翻译，文本用日常口语的日语把同一句说出来，意思、语气和长短都要对得上，不许漏句或另起一句（前半句放译文、后半句只放标签）；日语不要堆敬语，称呼、专有名词照原样保留。'
        : '1. 完整：译文是读者看到的那句，用引号包住、紧贴标签；文本是念出来的同一句。两边逐字一致、各写完整，不许把一句话拆成两半（前半句放译文、后半句只放标签）。';
    const rule1 = rule1Body;
    const rule2 = textMode
        ? '2. 独立（最容易写错的一条）：一组只对应一个人、一段连续发言、一对引号。一条标签只能包住紧挨它的那一句；两对引号之间夹了旁白、动作或换行，就必须各写一个标签，不许把这两句并进同一个标签。换人、中间插旁白就另起一组；同一个人在不同位置说的几段话，中间只要隔了旁白、动作或换行，就各写一组，不许拼进一个标签，也不许用省略号、逗号把前后两段接起来；描述模式下，同一段连续发言里的情绪变化不拆组，但必须写明从哪个词开始变、变成什么样（如「从迟疑的试探开始，说到“等等”时突然惊恐、急促」）。一两个字的短答（"嗯。"）、感叹、喊叫、被打断的半句都要有标签；两句独立对白不能并成一组，也不要在标签外重复这句台词。'
        : '2. 独立（最容易写错的一条）：一组只对应一个人、一个情绪、一段连续发言、一对引号。一条标签只能包住紧挨它的那一句；两对引号之间夹了旁白、动作或换行，就必须各写一个标签，不许把这两句并进同一个标签。换人、中间插旁白、情绪变了就另起一组；同一个人在不同位置说的几段话，中间只要隔了旁白、动作或换行，就各写一组，不许拼进一个标签，也不许用省略号、逗号把前后两段接起来；一两个字的短答（"嗯。"）、感叹、喊叫、被打断的半句都要有标签；两句独立对白不能并成一组，也不要在标签外重复这句台词。';
    const rule3 = `3. 隔离：动作、神态、环境、心理活动都是旁白，留在正文，不进引号也不进标签。标签里不要出现 | < >${ja ? '' : ' 。'}{文本}里不许出现引号——出现引号就说明你把两句话塞进了一个标签。`;
    // 拟声词换标签：台词里的"呼——""咳咳"留在译文里给读者看，念的时候换成标签，别念字面。
    const mimeRule = `4. 拟声：只表示声音、不表示字义的字（呼——、嘶、咳咳、啧、呵、吸鼻子、呜咽）在译文里照常写，{文本}里换成对应标签，放在原来发声的位置；标签和前后文字之间各留一个半角空格，标签后面不要再重复原来的拟声字：
可用标签：${MIME_TAG_LIST}。
写法：我说 [清嗓子] 不要动、[呼气] 总算弄完了（标签前后各一个空格，句首标签后面也要留）。
这是译文与文本唯一允许不完全一致的地方（只限拟声词换成标签），其余话语两边仍要逐字对应。{文本}里除了标签不许再留"呼""咳咳"这类拟声字，否则会念两遍；不要自造标签，也不要把动作、情绪写进标签。`;
    const longLine = textMode
        ? '长台词不用拆组，保持同一人的连续发言完整（中间夹了旁白的不算连续发言，旁白前后仍要各配一个标签）；描述模式下情绪有变化必须写明从哪个词开始变、变成什么样，不能只写变化后的状态。不要为了格式把一句独白切成碎句，也不要拆成多组。'
        : '长台词按呼吸停顿和情绪转折拆组（一口气念不完才拆），一组大致不超过六十来字；中间夹了旁白就一定是两组，旁白前后各一个标签，不要跨旁白合并；不要为了凑字数把一句独白切成碎句，情绪中途真的变了才另起一组。';
    const breathExample = textMode
        ? `\n她低头笑了一下。${sayBoth('甘雨', '温柔', '温柔、声音放轻，先轻轻笑一声再开口，尾音柔和收住', '[轻笑] 你回来了。', '[轻笑] ただいま。', '你回来了。')}\n`
        : '';
    // 拟声示范：译文留着"咳、咳……"，文本换成 [清嗓子]，两边只差拟声标记。
    const mimeExample = `\n嗓子发干，她咳了两声才开口。${sayBoth('甘雨', '平静', '平稳、克制，带一点刚从咳嗽里缓过来的沙哑', '[清嗓子] 没事，我继续说。', '[清嗓子] 大丈夫、続けるね。', '咳、咳……没事，我继续说。')}`;
    return `[对白语音标记]
每句说出口的对白都写成这一整组：正文里的引号 + 紧跟的标签。
${format.source}

${rule1}
${rule2}
${rule3}
${mimeRule}

不要为了凑格式改剧情、改台词或改人物说话方式。

角色（标签里写谁）：
${characterRosterText()}
用表里的显示名，不用别名、昵称、简称或代词；同一角色全文一个名字，旁白里可以自然用代词。
表里没有的写全名，不要只写姓、职位或称号；无名路人用剧情里的通用称呼（路人、店员、广播声），全篇一致，不要临时起名。
角色名不能省略，也不能写成 {角色} 之类的占位符。

${emotionPromptSection()}

${longLine}

示例（旁白留在正文，每句对白各自一组）：
她把目光挪开，手指绞着衣袖。${sayBoth('甘雨', '害羞', '害羞、声音放轻，尾音往下掉，像在藏着什么', '你、你怎么突然说这种话……', 'あ、な、なんで急にそんなこと言うの……')}她停顿了一下，恢复平日的语气。${sayBoth('甘雨', '平静', '平稳、克制，像结束一天工作后的放松', '今天的工作终于结束了。', '今日の仕事、やっと終わりだね。')}甘雨轻轻点头，声音放柔了些。${sayBoth('甘雨', '温柔', '温柔、声音放柔，语速略慢，带一点安抚的意味', '嗯，那我们走吧。', 'うん、じゃあ行こうか。')}

同一段里夹旁白也照这个写：
${sayBoth('胡桃', '惊喜', '惊喜、起音上扬，语速略快，带一点没料到的雀跃', '专程来找我的？', 'わざわざ会いに来てくれたの？')}胡桃一把推开两扇门板，双马尾晃了晃。${sayBoth('胡桃', '调皮', '调皮、轻快，带一点恶作剧的笑意', '快请进快请进！', 'はいはい、上がって上がって！')}

情绪中途变了，转点写进语气里：
${sayBoth('甘雨', '惊恐', '从迟疑、压低的试探开始，说到“等等”时突然变成惊恐、急促，气息发紧，句尾带一点喘', '我说……等等，你先别过来。', 'あの……待って、こっちに来ないで。')}${breathExample}${mimeExample}${mistakes}

正文里不要解释格式，不要用代码块包台词，不要输出核对过程。预设、角色卡、状态栏、选项、思考过程、变量更新照常完整输出，不要因为加标签而省略或改写。`.trim();
}

// 自由格式：正文照常写，标签只补充「谁、什么情绪、念哪句」。
// 显示文本取自标签前面紧贴的那句话，所以正文一个字都不用改，也不会重复。
export function freeDialoguePrompt(format) {
    const say = (role, emotion, text) => formatExample(format.source, { 角色: role, 情绪: emotion, 文本: text });
    const textMode = emotionTextMode();
    const ja = promptTextLang() === 'ja';
    const pick = (zh, jp) => (ja ? jp : zh);
    const banned = `标签里不要出现 | < >${ja ? '' : ' 。'}，文本里也不许出现引号——出现引号就说明把两句话塞进了一个标签。`;
    const langNote = ja
        ? '文本用日常口语的日语写，正文那句保持中文不翻译，两边意思对得上就行，不要求逐字相同；称呼、专有名词照原样保留。'
        : '';
    // 拟声词换标签：正文那句留着"咳咳"给读者看，念的时候换成 [清嗓子]。
    const mimeNote = `正文里只表示声音、不表示字义的字（呼——、嘶、咳咳、啧、呵、吸鼻子）照常留着，标签的{文本}里换成对应标签，放在原来发声的位置；标签和前后文字之间各留一个半角空格（如「我说 [清嗓子] 不要动」），{文本}里除了标签不要再留这些拟声字，否则会念两遍；可用标签：${MIME_TAG_LIST}，不要自造。`;
    const tagNote = `${textMode
        ? `标签里依次写角色、语气、文本：角色用显示名，语气写这句该怎么念，文本是真正要念的那句。${mimeNote}读者看的是正文那句，听的是标签里的文本，两边可以是同一句，也可以只差语气词和拟声标记（拟声词换成标签就是允许的差别），不要换成另一句话。一句一个标签（标签只包紧挨它的那一对引号，两对引号之间夹了旁白、动作或换行就是两个标签，不许合并）：换人、中间插旁白就另起一个；同一段连续发言里的情绪变化不拆开，写进语气提示里。`
        : `标签里依次写角色、情绪、文本：角色用显示名，情绪从下表单选，文本是真正要念的那句。${mimeNote}读者看的是正文那句，听的是标签里的文本，两边可以是同一句，也可以只差语气词和拟声标记（拟声词换成标签就是允许的差别），不要换成另一句话。一句一个标签（标签只包紧挨它的那一对引号，两对引号之间夹了旁白、动作或换行就是两个标签，不许合并）：换人、中间插旁白、情绪变了就另起一个；一两个字的短答、感叹、喊叫、被打断的半句都要配。`}同一个人在不同位置说的几段话，中间只要隔了旁白、动作或换行，就各配一个标签，不要拼成一个。${langNote}${banned}`;
    const longLine = textMode
        ? '长台词不用拆组，保持同一人的连续发言完整（中间夹了旁白的不算连续发言，旁白前后仍要各配一个标签），每句后面各配一个标签；情绪有变化就写明从哪个词开始变、变成什么样，写进语气提示里，不能只写变化后的状态。'
        : '长台词按呼吸停顿和情绪转折拆，一组大致不超过六十来字，每句后面各配一个标签；中间夹了旁白就一定是两个标签，不要跨旁白合并。';
    const breathExample = textMode
        ? `\n她低头笑了一下。\n${pick('"你回来了。"', '"おかえり。"')}${say('甘雨', '温柔、声音放轻，先轻轻笑一声再开口，尾音柔和收住', pick('[轻笑] 你回来了。', '[轻笑] ただいま。'))}`
        : '';
    // 拟声示范：正文那句保留"咳、咳……"，标签文本换成 [清嗓子]。
    const mimeExample = `\n她咳了两声才开口。\n${pick('"咳、咳……没事，我继续说。"', '"咳、咳……大丈夫、続けるね。"')}${say('甘雨', promptEmotion('平静', '平稳、克制，带一点刚从咳嗽里缓过来的沙哑'), pick('[清嗓子] 没事，我继续说。', '[清嗓子] 大丈夫、続けるね。'))}`;
    return `[对白语音标记]
对白照常写在正文里（用 "" 或「」包住），引号后紧跟一个语音标签；旁白、动作保持原样：
${format.source}

${tagNote}

角色（标签里写谁）：
${characterRosterText()}
用表里的显示名，不用别名、昵称、简称或代词；同一角色全文一个名字。
表里没有的写全名，不要只写姓、职位或称号；无名路人用剧情里的通用称呼（路人、店员、广播声），全篇一致，不要临时起名。
角色名不能省略，也不能写成 {角色} 之类的占位符。

${emotionPromptSection()}

${longLine}

示例：
她停顿了一下，恢复了平日的语气。
${pick('"今天的工作终于结束了。"', '"今日の仕事、やっと終わりだね。"')}${say('甘雨', promptEmotion('平静', '平稳、克制，像结束一天工作后的放松'), pick('今天的工作终于结束了。', '今日の仕事、やっと終わりだね。'))}
甘雨轻轻点头，声音也放柔了些。
${pick('"嗯，那我们走吧。"', '"うん、じゃあ行こうか。"')}${say('甘雨', promptEmotion('温柔', '温柔、声音放柔，语速略慢，带一点安抚的意味'), pick('嗯，那我们走吧。', 'うん、じゃあ行こうか。'))}
她犹豫了一瞬，声音压得很低。
${pick('"我说……等等，你先别过来。"', '"あの……待って、こっちに来ないで。"')}${say('甘雨', promptEmotion('惊恐', '从迟疑、压低的试探开始，说到“等等”时突然变成惊恐、急促，气息发紧，句尾带一点喘'), pick('我说……等等，你先别过来。', 'あの……待って、こっちに来ないで。'))}${breathExample}${mimeExample}

正文里不要解释格式，不要用代码块包台词，不要输出核对过程。预设、角色卡、状态栏、选项、思考过程、变量更新照常完整输出，不要因为加标签而省略或改写。`.trim();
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

