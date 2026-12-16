// 音频文件与文件名的纯工具：认编码、算短哈希、把文本洗成能进文件名的样子。

// 网关可能回 wav，也可能回 mp3/ogg。按文件头判断真实编码，文件名后缀别再说谎。
// 只做识别，不做兜底：认不出来就返回空串，让调用方决定是报错还是当 wav 存。
export async function sniffAudioExt(blob) {
    try {
        const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
        const ascii = (start, end) => String.fromCharCode(...head.slice(start, end));
        if (ascii(0, 4) === 'RIFF') return 'wav';
        if (ascii(0, 4) === 'OggS') return 'ogg';
        if (ascii(0, 4) === 'fLaC') return 'flac';
        if (ascii(0, 4) === 'FORM') return 'aiff';
        if (ascii(4, 8) === 'ftyp') return 'm4a';
        if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
        if (ascii(0, 3) === 'ID3') return 'mp3';
        if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
    } catch { /* 读不出文件头就当未知 */ }
    return '';
}

export function safeFilePart(value) {
    // 方括号是文件名里的分隔符，正文里出现也要换掉，不然导入时切不回去。
    return String(value || 'voice').replace(/[<>:"/\\|?*[\]\u0000-\u001f]/g, '_').slice(0, 40) || 'voice';
}

export async function shortHash(text) {
    const data = new TextEncoder().encode(String(text));
    if (globalThis.crypto?.subtle?.digest) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
        return [...new Uint8Array(digest)].slice(0, 4).map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    // 非安全上下文没有 crypto.subtle：退回确定性的 32 位非加密哈希，仍是 8 位小写 hex。
    let hash = 0x811c9dc5;
    for (const byte of data) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return hash.toString(16).padStart(8, '0');
}
