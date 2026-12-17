export const EXTENSION_ID = 'baibao-dynamic-recall';
export const EXTENSION_VERSION = '1.0.3';
export const EXTENSION_DISPLAY_NAME = '柏宝书动态召回';

/**
 * Independent prompt slot registered via SillyTavern setExtensionPrompt.
 * Never overwrites BaiBai Book's native slots unless explicitly configured
 * for reversible resident-history budgeting in detailed mode.
 */
export const RECALL_PROMPT_KEY = 'baibai_dynamic_recall_slot';

/** BaiBai Book 1.3.7 native prompt keys verified in reference/pretty.js:9671,10265 */
export const BBS_NATIVE_SLOTS = Object.freeze({
    LEGACY_MEMORY: 'baibai_book_memory',
    HISTORY: 'baibai_book_memory_history',
    STATE: 'baibai_book_memory_state',
    TIME_TAG: 'baibai_book_time_tag',
    VECTOR_RECALL: 'baibai_book_vector_recall',
});

/** SillyTavern extension_prompt_types & roles (matching pretty.js:9671) */
export const ST_PROMPT_POSITION = Object.freeze({
    IN_PROMPT: 0,
    IN_CHAT: 1,
    BEFORE_PROMPT: 2,
});

export const ST_PROMPT_ROLE = Object.freeze({
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
});

/** Modes */
export const RECALL_MODES = Object.freeze({
    ENHANCED: 'enhanced',     // Task 4: keep native mainline, add <=5 items, default 600 tokens
    DETAILED: 'detailed',     // Task 5: resident mainline 500-1000 + dynamic memory 1000-2000, detailed template for new floors
});

/** Generation types that MUST be skipped (matching pretty.js:10343 + preview/dryRun) */
export const IGNORED_GENERATION_TYPES = Object.freeze(new Set([
    'continue',
    'quiet',
    'impersonate',
    'dry_run',
    'preview',
    'summary',
    'resummary',
]));

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    mode: RECALL_MODES.ENHANCED,

    // Enhanced mode defaults (Task 4)
    enhancedMaxItems: 5,
    enhancedTokenBudget: 600,

    // Detailed mode defaults (Task 5)
    detailedMaxItems: 8,
    detailedResidentBudget: 800,    // 500-1000 token range
    detailedDynamicBudget: 1500,    // 1000-2000 token range
    detailedCapNativeHistory: true, // Reversibly cap baibai_book_memory_history to resident budget in detailed mode

    // Retrieval tuning (Task 3)
    keepRecentAiFloors: 3,
    bm25InitialTopK: 12,
    enableSecondHop: true,
    secondHopMaxEntities: 4,
    secondHopPerEntityLimit: 4,
    minScoreThreshold: 1.35,        // Weak hits below this allow zero-injection

    // Injection & safety (Task 4)
    injectionDepth: 2,
    timeoutMs: 1200,
    yieldToNativeVector: true,      // Avoid double recall when BaiBai Book native vector recall is active

    // Alias dictionary: "正式名=别名1,别名2" per line (no chat text persisted)
    customAliasesText: '',

    // Indexing performance (Task 2)
    indexChunkSize: 32,
    indexYieldMs: 4,
});

export function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const clampInt = (v, min, max, fallback) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, Math.round(n)));
    };
    const clampFloat = (v, min, max, fallback) => {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback;
        return Math.min(max, Math.max(min, n));
    };

    const mode = src.mode === RECALL_MODES.DETAILED ? RECALL_MODES.DETAILED : RECALL_MODES.ENHANCED;
    return {
        enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
        mode,
        enhancedMaxItems: clampInt(src.enhancedMaxItems, 1, 10, DEFAULT_SETTINGS.enhancedMaxItems),
        enhancedTokenBudget: clampInt(src.enhancedTokenBudget, 150, 2000, DEFAULT_SETTINGS.enhancedTokenBudget),
        detailedMaxItems: clampInt(src.detailedMaxItems, 1, 16, DEFAULT_SETTINGS.detailedMaxItems),
        detailedResidentBudget: clampInt(src.detailedResidentBudget, 500, 1000, DEFAULT_SETTINGS.detailedResidentBudget),
        detailedDynamicBudget: clampInt(src.detailedDynamicBudget, 1000, 2000, DEFAULT_SETTINGS.detailedDynamicBudget),
        detailedCapNativeHistory: typeof src.detailedCapNativeHistory === 'boolean'
            ? src.detailedCapNativeHistory
            : DEFAULT_SETTINGS.detailedCapNativeHistory,
        keepRecentAiFloors: clampInt(src.keepRecentAiFloors, 1, 10, DEFAULT_SETTINGS.keepRecentAiFloors),
        bm25InitialTopK: clampInt(src.bm25InitialTopK, 4, 30, DEFAULT_SETTINGS.bm25InitialTopK),
        enableSecondHop: typeof src.enableSecondHop === 'boolean' ? src.enableSecondHop : DEFAULT_SETTINGS.enableSecondHop,
        secondHopMaxEntities: clampInt(src.secondHopMaxEntities, 1, 8, DEFAULT_SETTINGS.secondHopMaxEntities),
        secondHopPerEntityLimit: clampInt(src.secondHopPerEntityLimit, 1, 8, DEFAULT_SETTINGS.secondHopPerEntityLimit),
        minScoreThreshold: clampFloat(src.minScoreThreshold, 0, 10, DEFAULT_SETTINGS.minScoreThreshold),
        injectionDepth: clampInt(src.injectionDepth, 0, 20, DEFAULT_SETTINGS.injectionDepth),
        timeoutMs: clampInt(src.timeoutMs, 100, 5000, DEFAULT_SETTINGS.timeoutMs),
        yieldToNativeVector: typeof src.yieldToNativeVector === 'boolean'
            ? src.yieldToNativeVector
            : DEFAULT_SETTINGS.yieldToNativeVector,
        customAliasesText: typeof src.customAliasesText === 'string' ? src.customAliasesText.slice(0, 4000) : '',
        indexChunkSize: clampInt(src.indexChunkSize, 8, 200, DEFAULT_SETTINGS.indexChunkSize),
        indexYieldMs: clampInt(src.indexYieldMs, 0, 50, DEFAULT_SETTINGS.indexYieldMs),
    };
}
