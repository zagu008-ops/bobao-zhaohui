import { BBS_NATIVE_SLOTS } from './constants.js';

/**
 * Read-only adapter for SillyTavern 1.19.1 + BaiBai Book 1.3.7.
 *
 * Verified against reference/pretty.js:
 * - STBaiBaiBook.getFloor(i) (`aa()`) returns per-floor memory with swipe validation
 *   (`!bbs_omit && wt(msg)`), NEVER collapsing floors into compressed parents.
 * - STBaiBaiBook.getHistory({ before }) (`fr()`) MAY return compressed parent nodes
 *   (`kind === "comp"`). Therefore per-floor indexing MUST prefer `getFloor(i)`.
 * - STBaiBaiBook.getInjectedHistory() (`Cl()`) returns currently injected history
 *   (`Ch(M.summaries, chat)`), used to detect what native mainline already injects.
 * - Never mutates chat messages, `extra.bbs_leaf`, or BaiBai Book's settings.
 */

export function fnv1aHash(str) {
    let h = 2166136261;
    const s = String(str ?? '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
}

export function isAiFloorMessage(msg) {
    if (!msg || msg.is_user || msg.extra?.bbs_omit) return false;
    if (typeof msg.mes !== 'string' || !msg.mes.trim()) return false;
    if (msg.extra?.bbs_internal_notice === 'backlog') return false;
    if (msg.name === '柏宝书' && msg.mes.includes('本次生成已拦截')) return false;
    if (msg.extra?.bbs_hidden) return true;
    return !(msg.is_system && msg.extra?.type);
}

export function getSwipeId(msg) {
    return typeof msg?.swipe_id === 'number' ? msg.swipe_id : 0;
}

export function isLeafValidForMessage(msg) {
    const leaf = msg?.extra?.bbs_leaf;
    if (!leaf || !leaf.id || !leaf.delta || !msg) return false;
    if (msg.extra?.bbs_omit) return false;
    const leafSwipe = typeof leaf.swipe === 'number' ? leaf.swipe : 0;
    return leafSwipe === getSwipeId(msg);
}

/**
 * Build a stable, isolated branch-aware chat scope key.
 * Isolates different characters, groups, chats, and forked branches
 * (via root message fingerprint + branch metadata).
 */
export function buildChatScopeKey(ctx) {
    if (!ctx) return null;
    const chatId = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
    if (!chatId) return null;
    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const charPart = ctx.groupId ? `g:${ctx.groupId}` : `c:${ctx.characterId ?? 'none'}`;
    const mainChat = ctx.chatMetadata?.main_chat ? `|parent:${ctx.chatMetadata.main_chat}` : '';
    const rootSig = chat.length > 0
        ? fnv1aHash(`${chat[0]?.send_date ?? ''}|${(chat[0]?.mes ?? '').slice(0, 120)}`)
        : 'empty';
    return `${charPart}|chat:${chatId}${mainChat}|root:${rootSig}`;
}

/**
 * Create a read-only host adapter bound to a SillyTavern environment.
 *
 * @param {object} [env] Defaults to globalThis (for browser) or injected mock host (for offline tests).
 */
export function createHostAdapter(env = globalThis) {
    function getContext() {
        try {
            return env?.SillyTavern?.getContext?.() ?? null;
        } catch {
            return null;
        }
    }

    function getBaiBaiBook() {
        return env?.STBaiBaiBook ?? null;
    }

    function getBaiBaiConfig() {
        const ctx = getContext();
        return ctx?.extensionSettings?.baibai_book ?? null;
    }

    /** Mirrors D1() / V1() / Yt() in reference/pretty.js:4469-4493 */
    function getActiveSingleCharacterName() {
        const ctx = getContext();
        if (!ctx || ctx.groupId) return null; // Group chats are never matched by excludedChars
        const cid = ctx.characterId;
        if (cid == null || cid === '') return null;
        return ctx.characters?.[Number(cid)]?.name ?? null;
    }

    function isBaiBaiActiveForCurrentChat() {
        const ctx = getContext();
        const cfg = getBaiBaiConfig();
        if (!ctx || !cfg || cfg.enabled === false) return false;
        const excluded = Array.isArray(cfg.excludedChars) ? cfg.excludedChars : [];
        if (excluded.length > 0) {
            const charName = getActiveSingleCharacterName();
            if (charName !== null && excluded.includes(charName)) return false;
        }
        return true;
    }

    function isNativeVectorRecallActive() {
        const ctx = getContext();
        const cfg = getBaiBaiConfig();
        if (cfg?.vector?.enabled) return true;
        // Also check if native vector recall slot actually has non-empty content right now
        const slot = ctx?.extensionPrompts?.[BBS_NATIVE_SLOTS.VECTOR_RECALL]
            ?? env?.extension_prompts?.[BBS_NATIVE_SLOTS.VECTOR_RECALL];
        return !!(slot && typeof slot.value === 'string' && slot.value.trim().length > 0);
    }

    function getNativePromptEntry(key) {
        const ctx = getContext();
        const prompts = ctx?.extensionPrompts ?? env?.extension_prompts ?? null;
        const entry = prompts?.[key];
        return entry && typeof entry === 'object' ? entry : null;
    }

    function getNativePromptValue(key) {
        const entry = getNativePromptEntry(key);
        return typeof entry?.value === 'string' ? entry.value : '';
    }

    function getImportedRanges() {
        const ctx = getContext();
        const summaries = ctx?.chatMetadata?.baibai_book?.summaries;
        if (!Array.isArray(summaries)) return [];
        return summaries
            .filter(s => s && s.imported && Number.isFinite(s.importedFloorEnd))
            .map(s => {
                const start = Math.max(0, Math.floor(s.importedFloorStart ?? 0));
                const end = Math.max(start, Math.floor(s.importedFloorEnd));
                return {
                    id: s.id || `imported_${start}_${end}`,
                    start,
                    end,
                    text: typeof s.text === 'string' ? s.text : '',
                    timeStart: s.timeStart || null,
                    timeEnd: s.timeEnd || null,
                    timeLabel: s.timeLabel || null,
                    createdAt: typeof s.createdAt === 'number' ? s.createdAt : 0,
                };
            });
    }

    /**
     * Read a single floor's effective memory, preferring `STBaiBaiBook.getFloor(i)`.
     * Never uses `getHistory()` for per-floor extraction so compressed parent nodes
     * cannot hide per-floor leaves.
     */
    function readFloorMemory(floorIndex) {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        if (floorIndex < 0 || floorIndex >= chat.length) return null;

        const msg = chat[floorIndex];
        const swipeId = getSwipeId(msg);
        const bbs = getBaiBaiBook();

        if (bbs && typeof bbs.getFloor === 'function') {
            try {
                const floorData = bbs.getFloor(floorIndex);
                const mem = floorData?.memory;
                return {
                    source: 'STBaiBaiBook.getFloor',
                    floor: floorIndex,
                    role: floorData?.role || (msg?.is_user ? 'user' : 'assistant'),
                    name: floorData?.name ?? msg?.name ?? '',
                    swipeId,
                    omitted: !!floorData?.omitted,
                    revision: floorData?.revision ?? null,
                    body: typeof floorData?.body === 'string' ? floorData.body : (typeof msg?.mes === 'string' ? msg.mes : ''),
                    valid: !!mem?.valid,
                    stored: !!mem?.stored,
                    id: mem?.valid ? mem.id : null,
                    summary: mem?.valid && typeof mem.summary === 'string' ? mem.summary : null,
                    delta: mem?.valid ? (mem.delta ?? null) : null,
                    timeStart: mem?.valid ? (mem.timeStart ?? null) : null,
                    timeEnd: mem?.valid ? (mem.timeEnd ?? null) : null,
                    timeLabel: mem?.valid ? (mem.timeLabel ?? null) : null,
                    createdAt: mem?.valid ? (mem.createdAt ?? null) : null,
                    isHidden: !!msg?.extra?.bbs_hidden || msg?.is_system === true,
                };
            } catch {
                // Fall through to safe direct read-only inspection
            }
        }

        const valid = isLeafValidForMessage(msg);
        const leaf = msg?.extra?.bbs_leaf;
        return {
            source: 'chat.extra.bbs_leaf',
            floor: floorIndex,
            role: msg?.is_user ? 'user' : (isAiFloorMessage(msg) ? 'assistant' : 'system'),
            name: typeof msg?.name === 'string' ? msg.name : '',
            swipeId,
            omitted: msg?.extra?.bbs_omit === true,
            revision: null,
            body: typeof msg?.mes === 'string' ? msg.mes : '',
            valid,
            stored: !!leaf,
            id: valid ? leaf.id : null,
            summary: valid && typeof leaf.text === 'string' ? leaf.text : null,
            delta: valid ? (leaf.delta ?? null) : null,
            timeStart: valid ? (leaf.timeStart?.trim?.() || null) : null,
            timeEnd: valid ? (leaf.timeEnd?.trim?.() || null) : null,
            timeLabel: valid ? (leaf.timeLabel?.trim?.() || null) : null,
            createdAt: valid && typeof leaf.createdAt === 'number' ? leaf.createdAt : null,
            isHidden: !!msg?.extra?.bbs_hidden || msg?.is_system === true,
        };
    }

    /**
     * Read what BaiBai Book currently injects into `baibai_book_memory_history`.
     * Used for deduplication (Task 3) and mainline budgeting (Task 5).
     */
    function readInjectedHistory() {
        const bbs = getBaiBaiBook();
        if (bbs && typeof bbs.getInjectedHistory === 'function') {
            try {
                const res = bbs.getInjectedHistory();
                return {
                    source: 'STBaiBaiBook.getInjectedHistory',
                    revision: res?.revision ?? null,
                    text: typeof res?.text === 'string' ? res.text : '',
                    relativeText: typeof res?.relativeText === 'string' ? res.relativeText : '',
                    nodes: Array.isArray(res?.nodes) ? res.nodes : [],
                    coverage: res?.coverage ?? null,
                };
            } catch {
                // fall back
            }
        }
        return {
            source: 'extension_prompts',
            revision: null,
            text: getNativePromptValue(BBS_NATIVE_SLOTS.HISTORY),
            relativeText: getNativePromptValue(BBS_NATIVE_SLOTS.HISTORY),
            nodes: [],
            coverage: null,
        };
    }

    /**
     * Read current state metadata (location, present NPCs, time) without
     * over-polling `getSnapshot()` (respecting auto-summary.js:220).
     */
    function readSceneContext(allowSnapshot = false) {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const bbs = getBaiBaiBook();
        const result = {
            time: '',
            location: '',
            locationPath: [],
            presentNpcs: [],
            recentAiFloors: [],
            latestUserInput: '',
            latestUserFloor: -1,
            windowStartFloor: 0,
            keepRecent: getBaiBaiConfig()?.keepRecent ?? 3,
        };

        // Recent AI floors & sliding window start (mirrors ai() in pretty.js:10715)
        // CRITICAL: keepRecent === 0 is valid and MUST NOT fall back to 3!
        const aiFloors = [];
        for (let i = 0; i < chat.length; i++) {
            if (isAiFloorMessage(chat[i])) aiFloors.push(i);
        }
        const rawKeep = Number(result.keepRecent);
        const keep = Number.isFinite(rawKeep) && rawKeep >= 0 ? Math.floor(rawKeep) : 3;
        result.keepRecent = keep;
        result.windowStartFloor = aiFloors.length === 0
            ? 0
            : keep <= 0
                ? chat.length
                : aiFloors.length <= keep
                    ? 0
                    : aiFloors[aiFloors.length - keep];
        result.recentAiFloors = keep > 0 ? aiFloors.slice(-keep) : aiFloors.slice(-3);

        for (let i = chat.length - 1; i >= 0; i--) {
            if (chat[i]?.is_user && !chat[i]?.extra?.bbs_omit && typeof chat[i]?.mes === 'string' && chat[i].mes.trim()) {
                result.latestUserFloor = i;
                result.latestUserInput = chat[i].mes.trim();
                break;
            }
        }

        // Read state cheaply from recent floor deltas first
        for (let i = chat.length - 1; i >= 0; i--) {
            const leaf = isLeafValidForMessage(chat[i]) ? chat[i].extra.bbs_leaf : null;
            if (!leaf?.delta) continue;
            if (!result.time && (leaf.timeEnd || leaf.delta.time)) {
                result.time = String(leaf.timeEnd || leaf.delta.time).trim();
            }
            if (!result.location && leaf.delta.location) {
                result.location = String(leaf.delta.location).trim();
            }
            if (!result.presentNpcs.length && Array.isArray(leaf.delta.sceneFocus?.participants)) {
                result.presentNpcs = leaf.delta.sceneFocus.participants.map(String).filter(Boolean);
            }
            if (result.time && result.location && result.presentNpcs.length) break;
        }

        // Optionally enrich from STBaiBaiBook.getSnapshot() on demand (at generation time only, never polled)
        if (allowSnapshot && bbs && typeof bbs.getSnapshot === 'function') {
            try {
                const snap = bbs.getSnapshot();
                if (snap?.state?.time) result.time = String(snap.state.time);
                if (snap?.state?.location) result.location = String(snap.state.location);
                if (Array.isArray(snap?.state?.locationPath)) result.locationPath = snap.state.locationPath.map(String);
                const participants = Array.isArray(snap?.state?.sceneFocus?.participants)
                    ? snap.state.sceneFocus.participants
                    : [];
                const presentFromNpcs = Array.isArray(snap?.npcs)
                    ? snap.npcs
                        .filter(n => n && (n.follow || n.presence === 'present' || (result.location && n.location === result.location)))
                        .map(n => n.name)
                    : [];
                result.presentNpcs = Array.from(new Set([...result.presentNpcs, ...participants, ...presentFromNpcs].filter(Boolean)));
            } catch {
                // Keep delta-derived context
            }
        }

        return result;
    }

    function getRevision() {
        const ctx = getContext();
        const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
        const bbs = getBaiBaiBook();
        if (bbs && typeof bbs.getFloor === 'function' && chat.length > 0) {
            try {
                const f = bbs.getFloor(chat.length - 1);
                if (f?.revision != null) return String(f.revision);
            } catch {
                // ignore
            }
        }
        return `len:${chat.length}`;
    }

    return Object.freeze({
        getContext,
        getBaiBaiBook,
        getBaiBaiConfig,
        getChatScopeKey: () => buildChatScopeKey(getContext()),
        isBaiBaiActiveForCurrentChat,
        isNativeVectorRecallActive,
        getNativePromptEntry,
        getNativePromptValue,
        getImportedRanges,
        readFloorMemory,
        readInjectedHistory,
        readSceneContext,
        getRevision,
    });
}
