/**
 * Lightweight zero-dependency Chinese NLP & alias/entity extractor.
 * Designed for mobile WebKit / SillyTavern with zero network calls and no JEV.
 *
 * Strategy:
 * 1. Normalize full-width/case and strip markdown/HTML tags.
 * 2. Match known domain/entity/alias lexicon longest-first (from chat entities + user aliases).
 * 3. Emit Chinese 2-gram & 3-gram terms (skipping pure stopwords) + meaningful ASCII/number tokens.
 * 4. Canonicalize aliases (e.g. "清秋" / "师尊" -> "沈清秋") so queries and docs share canonical tokens.
 * 5. Extract candidate entities (NPC names, locations, items, quoted/bracketed terms, noun phrases)
 *    for Task 3's 1-hop rare-entity expansion.
 */

const STOPWORDS = new Set([
    '的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '这', '那', '就', '都', '而', '及',
    '与', '和', '或', '但', '却', '并', '也', '还', '很', '太', '更', '最', '被', '把', '让', '给',
    '对', '向', '从', '到', '于', '为', '以', '之', '着', '过', '呢', '吧', '啊', '呀', '吗', '嘛',
    '哦', '嗯', '哈', '呵', '一个', '一种', '一些', '什么', '怎么', '如何', '为什么', '哪里', '时候',
    '已经', '正在', '可以', '能够', '应该', '需要', '没有', '不是', '不会', '不能', '自己', '大家',
    '他们', '她们', '我们', '你们', '这里', '那里', '这样', '那样', '因为', '所以', '如果', '虽然',
    '但是', '然后', '接着', '于是', '之后', '之前', '以后', '以前', '今天', '昨天', '明天', '现在',
    '刚才', '刚刚', '突然', '立刻', '马上', '一直', '一起', '一边', '一面', '继续', '开始', '结束',
    '觉得', '认为', '知道', '看到', '听到', '说道', '问道', '回答', '告诉', '表示', '发现', '决定',
    '进行', '出来', '进来', '回去', '过去', '起来', '下去', '过来', '似乎', '好像', '可能', '大概',
    '非常', '十分', '有点', '稍微', '稍微', '只是', '只有', '只要', '关于', '经过', '通过', '再次',
]);

const ENTITY_STOP_PREFIXES = new Set(['这', '那', '其', '某', '每', '各', '本', '该', '此', '前', '后', '上', '下', '一', '两', '三']);

/**
 * Pure structural / grammatical particles that NEVER start or end a meaningful
 * Chinese content bigram (eliminates cross-boundary noise like "里的", "生在", "的拉").
 */
const PARTICLE_CHARS = new Set([
    '的', '了', '着', '过', '在', '是', '和', '与', '或', '把', '被', '让', '给', '对',
    '向', '从', '到', '于', '为', '以', '之', '呢', '吧', '啊', '呀', '吗', '嘛', '哦',
    '嗯', '么', '这', '那', '我', '你', '他', '她', '它', '们', '也', '都', '就', '还',
    '很', '太', '更', '却', '并', '而', '但', '若', '则', '已', '曾',
]);

/**
 * High-precision domain-neutral Chinese RP synonym groups used ONLY as
 * secondary low-weight query expansion (weight 0.42) so paraphrased queries
 * (e.g. "家书" <-> "遗信", "誓言" <-> "承诺", "地窖" <-> "地下室") still recall
 * without hurting unrelated-query zero-injection precision.
 */
const BUILTIN_RP_SYNONYM_GROUPS = [
    ['信件', '遗信', '家书', '密信', '书信'],
    ['承诺', '誓言', '约定', '立誓', '密约'],
    ['钥匙', '铜钥匙', '青铜钥匙', '铁钥匙'],
    ['账本', '账册', '卷宗', '名册'],
    ['地下室', '地窖', '密室', '暗室'],
    ['投毒', '下毒', '中毒', '毒素', '毒药', '解毒', '解药'],
    ['药瓶', '药水', '药剂'],
    ['玉佩', '玉坠', '吊坠'],
    ['怀表', '银表', '金表'],
    ['转手', '转交', '交给', '交出', '暂存', '保管'],
    ['遗失', '丢失', '失踪'],
];

const SYNONYM_LOOKUP = (() => {
    const map = new Map();
    for (const group of BUILTIN_RP_SYNONYM_GROUPS) {
        for (const word of group) {
            const others = group.filter(w => w !== word);
            const prev = map.get(word) || [];
            map.set(word, Array.from(new Set([...prev, ...others])));
        }
    }
    return map;
})();

/**
 * Expand a Chinese query text with secondary RP core synonyms.
 * Returns only synonym terms (excluding words already verbatim in text).
 */
export function expandQuerySynonyms(text) {
    const clean = normalizeText(text);
    if (!clean) return [];
    const out = new Set();
    for (const [key, peers] of SYNONYM_LOOKUP.entries()) {
        if (clean.includes(key)) {
            for (const p of peers) {
                if (!clean.includes(p)) out.add(p);
            }
        }
    }
    return Array.from(out);
}

/**
 * Parse custom alias lines:
 *   沈清秋=清秋,阿秋,师尊
 *   青铜钥匙=铜钥匙,生锈钥匙
 * Returns Map<aliasLower, canonical>.
 */
export function parseAliasMap(aliasText, extraEntries = null) {
    const map = new Map();
    const lines = String(aliasText ?? '').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.search(/[=:：]/);
        if (eqIdx <= 0) continue;
        const canonical = line.slice(0, eqIdx).trim();
        const rhs = line.slice(eqIdx + 1).trim();
        if (!canonical || !rhs) continue;
        map.set(canonical.toLowerCase(), canonical);
        for (const part of rhs.split(/[,，、;|/]+/)) {
            const alias = part.trim();
            if (alias.length >= 1) {
                map.set(alias.toLowerCase(), canonical);
            }
        }
    }
    if (extraEntries && typeof extraEntries[Symbol.iterator] === 'function') {
        for (const [alias, canonical] of extraEntries) {
            if (alias && canonical) {
                map.set(String(alias).toLowerCase(), String(canonical));
            }
        }
    }
    return map;
}

export function normalizeText(text) {
    return String(text ?? '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[\u3000\t\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extract Chinese/ASCII segments and tokenize into BM25 terms.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {Map<string,string>} [opts.aliasMap]
 * @param {Set<string>} [opts.knownTerms] Optional lexicon of entities/items/locations
 * @returns {string[]}
 */
export function tokenizeChinese(text, opts = {}) {
    const clean = normalizeText(text);
    if (!clean) return [];

    const aliasMap = opts.aliasMap instanceof Map ? opts.aliasMap : null;
    const knownTerms = opts.knownTerms instanceof Set ? opts.knownTerms : null;
    const tokens = [];

    // 1. Collect matched aliases & known terms directly (so multi-char names stay intact)
    const lowerClean = clean.toLowerCase();
    if (aliasMap && aliasMap.size > 0) {
        for (const [alias, canonical] of aliasMap.entries()) {
            if (alias.length >= 2 && lowerClean.includes(alias)) {
                tokens.push(canonical.toLowerCase());
            }
        }
    }
    if (knownTerms && knownTerms.size > 0) {
        for (const term of knownTerms) {
            const tLower = term.toLowerCase();
            if (tLower.length >= 2 && lowerClean.includes(tLower)) {
                const canon = aliasMap?.get(tLower)?.toLowerCase() ?? tLower;
                tokens.push(canon);
            }
        }
    }

    // 2. Split into CJK runs and alphanumeric runs
    const chunks = clean.match(/[\u4e00-\u9fff\u3400-\u4dbf]+|[a-zA-Z0-9_]+/g) || [];
    for (const chunk of chunks) {
        if (/^[a-zA-Z0-9_]+$/.test(chunk)) {
            const low = chunk.toLowerCase();
            if (low.length >= 2) {
                tokens.push(aliasMap?.get(low)?.toLowerCase() ?? low);
            }
            continue;
        }

        // CJK chunk
        const len = chunk.length;
        if (len === 1) {
            if (!STOPWORDS.has(chunk)) tokens.push(chunk);
            continue;
        }

        // Emit bigrams (and trigrams for 3-6 char noun-like runs)
        for (let i = 0; i < len - 1; i++) {
            const bg = chunk.slice(i, i + 2);
            if (STOPWORDS.has(bg)) continue;
            // Skip bigrams starting or ending with pure grammatical particles (e.g. "里的", "生在")
            if (PARTICLE_CHARS.has(bg[0]) || PARTICLE_CHARS.has(bg[1])) continue;
            const canon = aliasMap?.get(bg)?.toLowerCase() ?? bg;
            tokens.push(canon);
        }

        if (len >= 3) {
            for (let i = 0; i < len - 2; i++) {
                const tg = chunk.slice(i, i + 3);
                if (STOPWORDS.has(tg[0]) || STOPWORDS.has(tg[2])) continue;
                const canon = aliasMap?.get(tg)?.toLowerCase() ?? tg;
                tokens.push(canon);
            }
        }
    }

    return tokens;
}

/**
 * Extract structured/lexical candidate entities from a summary and optional BaiBai Book delta.
 * Used for:
 * - Building per-document entity sets
 * - 1-hop rare-entity expansion in Task 3
 * - Conflict tracking (items, NPCs, locations, commitments)
 */
export function extractEntities(text, delta = null, aliasMap = null) {
    const entities = new Set();
    const add = raw => {
        const s = String(raw ?? '').trim();
        if (!s || s.length < 2 || s.length > 16) return;
        if (STOPWORDS.has(s)) return;
        if (ENTITY_STOP_PREFIXES.has(s[0]) && s.length <= 2) return;
        const canon = aliasMap?.get(s.toLowerCase()) ?? s;
        if (!STOPWORDS.has(canon)) entities.add(canon);
    };

    // 1. Structured BaiBai Book delta fields (highest precision)
    if (delta && typeof delta === 'object') {
        if (typeof delta.location === 'string') add(delta.location);
        if (Array.isArray(delta.sceneFocus?.participants)) {
            for (const p of delta.sceneFocus.participants) add(p);
        }
        const scanList = arr => {
            if (!Array.isArray(arr)) return;
            for (const x of arr) {
                if (typeof x === 'string') add(x);
                else if (x && typeof x === 'object') {
                    if (x.name) add(x.name);
                    if (x.location) add(x.location);
                    if (x.who) add(x.who);
                    if (x.subject) add(x.subject);
                }
            }
        };
        scanList(delta.items?.add);
        scanList(delta.items?.update);
        scanList(delta.items?.remove);
        scanList(delta.npcs?.add);
        scanList(delta.npcs?.update);
        scanList(delta.scenes?.add);
        scanList(delta.scenes?.update);
        scanList(delta.knowledge?.add);
    }

    // 2. Quoted / bracketed entity mentions in text: 「...」, 《...》, “...”, 『...』
    const clean = normalizeText(text);
    const bracketRe = /[「『《“"【]([\u4e00-\u9fffA-Za-z0-9·]{2,12})[」』》”"】]/g;
    let m;
    while ((m = bracketRe.exec(clean)) !== null) {
        add(m[1]);
    }

    // 3. Domain entity suffixes (places, items, containers, documents, roles — longest/specific first)
    const verbSplitRe = /(?:可以|能够|用来|用于|开启|打开|通往|通向|指向|进入|来到|回到|离开|前往|经过|发现|藏在|藏着|放在|拿到|交出|转交|交给|递给|带走|找到|看到|听到|提到|透露|写着|留在|失去|保管|封存着|压着|展示|留下|目击|揭露了)/g;
    const suffixRe = /([\u4e00-\u9fff]{1,5})((?:地下室|档案室|办公室|配方本|钥匙|密室|地窖|暗格|暗盒|铁盒|木箱|信件|遗信|家书|密信|日记|契约|地契|誓言|卷宗|账本|账册|戒指|玉佩|吊坠|怀表|药瓶|药水|解药|毒药|令牌|印章|手帕|匕首|地图|书房|仓库|工坊|诊所|医馆|教堂|医院|旅馆|客栈|码头|渡口|灯塔|车站|学院|阁楼|酒馆|茶楼|山庄|古堡|庄园|公馆|祠堂|地牢|密道|旧宅(?!地下室)|管家|医生|郎中|船工|律师|警官|队长|教授|老板|小姐|先生|夫人))/g;
    while ((m = suffixRe.exec(clean)) !== null) {
        let prefix = m[1];
        const suffix = m[2];
        const parts = prefix.split(verbSplitRe);
        prefix = (parts[parts.length - 1] || '').replace(/^[的了在是以把被向从到有只把块半封张]/, '');
        const ent = `${prefix}${suffix}`.trim();
        if (ent.length >= 2) add(ent);
    }

    // 4. Known aliases present in text
    if (aliasMap && aliasMap.size > 0) {
        const lower = clean.toLowerCase();
        for (const [alias, canonical] of aliasMap.entries()) {
            if (alias.length >= 2 && lower.includes(alias)) {
                add(canonical);
            }
        }
    }

    return Array.from(entities);
}
