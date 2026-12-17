/**
 * Offline deterministic token estimator.
 * Never makes any network or model call for token counting (Task 4 requirement).
 *
 * Calibrated for Chinese/mixed RP text and aligned with BaiBai Book's Ef()
 * (UTF-8 byte length / 3.35 in reference/pretty.js:9994), while remaining
 * slightly conservative on CJK punctuation and ASCII identifiers.
 */

function utf8ByteLength(str) {
    if (!str) return 0;
    if (typeof TextEncoder !== 'undefined') {
        return new TextEncoder().encode(str).length;
    }
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) {
            bytes += 4;
            i++;
        } else bytes += 3;
    }
    return bytes;
}

/**
 * Estimate token count for a string without calling any model or external API.
 * Uses max(BaiBai Book UTF-8/3.35 formula, CJK/ASCII heuristic) so budget
 * enforcement never under-counts.
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;

    const bbsEstimate = Math.ceil(utf8ByteLength(s) / 3.35);

    let cjk = 0;
    let asciiWordChars = 0;
    let other = 0;
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (
            (c >= 0x4e00 && c <= 0x9fff) ||
            (c >= 0x3400 && c <= 0x4dbf) ||
            (c >= 0x3000 && c <= 0x303f) ||
            (c >= 0xff00 && c <= 0xffef)
        ) {
            cjk++;
        } else if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) {
            asciiWordChars++;
        } else {
            other++;
        }
    }
    // Typical modern LLM tokenizer: ~0.68-0.75 tok/CJK char, ~0.28 tok/ASCII char
    const heuristic = Math.ceil(cjk * 0.72 + asciiWordChars * 0.28 + other * 0.35);
    return Math.max(bbsEstimate, heuristic);
}

/**
 * Truncate text cleanly at sentence/line boundary to stay within maxTokens.
 *
 * @param {string} text
 * @param {number} maxTokens
 * @returns {string}
 */
export function truncateToTokenBudget(text, maxTokens) {
    const s = String(text ?? '').trim();
    if (!s || maxTokens <= 0) return '';
    if (estimateTokens(s) <= maxTokens) return s;

    // Binary search on character length for O(log N) deterministic truncation
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (estimateTokens(s.slice(0, mid) + '…') <= maxTokens) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let cut = s.slice(0, lo);
    // Prefer breaking at newline or Chinese/English sentence punctuation
    const lastBreak = Math.max(
        cut.lastIndexOf('\n'),
        cut.lastIndexOf('。'),
        cut.lastIndexOf('！'),
        cut.lastIndexOf('？'),
        cut.lastIndexOf('；'),
    );
    if (lastBreak > cut.length * 0.6) {
        cut = cut.slice(0, lastBreak + 1);
    }
    return cut.trimEnd() + '…';
}

/**
 * Truncate text from the HEAD, preserving the TAIL (most recent state) within maxTokens.
 *
 * @param {string} text
 * @param {number} maxTokens
 * @returns {string}
 */
export function truncateTailToTokenBudget(text, maxTokens) {
    const s = String(text ?? '').trim();
    if (!s || maxTokens <= 0) return '';
    if (estimateTokens(s) <= maxTokens) return s;

    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (estimateTokens('…' + s.slice(s.length - mid)) <= maxTokens) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let tail = s.slice(s.length - lo);
    const firstBreakCandidates = [
        tail.indexOf('\n'),
        tail.indexOf('。'),
        tail.indexOf('！'),
        tail.indexOf('？'),
        tail.indexOf('；'),
    ].filter(idx => idx >= 0 && idx < tail.length * 0.35);
    if (firstBreakCandidates.length > 0) {
        const cutIdx = Math.min(...firstBreakCandidates);
        const trimmed = tail.slice(cutIdx + 1).trimStart();
        if (trimmed.length > 0) tail = trimmed;
    }
    return '…' + tail;
}
