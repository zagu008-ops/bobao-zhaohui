import {
    BBS_NATIVE_SLOTS,
    IGNORED_GENERATION_TYPES,
    RECALL_MODES,
    RECALL_PROMPT_KEY,
    ST_PROMPT_POSITION,
    ST_PROMPT_ROLE,
} from './constants.js';
import { buildCappedResidentHistory, inspectDetailedModeCompliance } from './detailed-memory.js';
import { retrieveMemories } from './retriever.js';

/**
 * Task 4 & Task 5 Generation Controller (v1.0.1 hardened).
 *
 * Hardening guarantees:
 * - Monotonic `runCounter` epoch invalidation: cleanup(), finishGeneration(), and new runs
 *   increment `runCounter`, so late/timed-out async tasks can NEVER write to any slot or
 *   clear a newer run's slot.
 * - Strict slot ownership check on native `baibai_book_memory_history` restore:
 *   only restores when BOTH `currentScopeKey === saved.scopeKey` AND live slot value still
 *   equals `saved.writtenValue`, preserving `saved.filter`. Never writes Chat A's history
 *   into Chat B and never overwrites a newer auto-repair `St()` update.
 * - Independent Detailed Mode resident-history capping: runs BEFORE and INDEPENDENTLY of
 *   dynamic recall, covering empty index, native vector yield, `continue`, and retrieval
 *   timeout/error so uncompressed detailed history cannot full-dump on those paths.
 * - `finishGeneration()` clears `RECALL_PROMPT_KEY` on GENERATION_ENDED / GENERATION_STOPPED
 *   so subsequent `dryRun` previews (which bypass interceptors) have zero pollution.
 */

const SKIP_RECALL_ONLY_TYPES = new Set([
    ...IGNORED_GENERATION_TYPES,
]);

const SKIP_ALL_INCLUDING_CAP_TYPES = new Set([
    'quiet',
    'impersonate',
    'dry_run',
    'preview',
    'summary',
    'resummary',
]);

function withTimeout(promise, timeoutMs, timerApi = globalThis) {
    if (typeof timerApi?.setTimeout !== 'function') {
        return promise;
    }
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
        timer = timerApi.setTimeout(() => reject(new Error(`动态召回超时 (${timeoutMs}ms)`)), timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timer !== null && typeof timerApi.clearTimeout === 'function') {
            timerApi.clearTimeout(timer);
        }
    });
}

export class GenerationController {
    constructor({ hostAdapter, index, getSettings, env = globalThis }) {
        this.adapter = hostAdapter;
        this.index = index;
        this.getSettings = getSettings;
        this.env = env;

        this.runCounter = 0;
        // { scopeKey, value, position, depth, scan, role, filter, writtenValue, ownerRunId }
        this.savedNativeHistory = null;
        this.lastRecallOwnerRunId = 0;
        this.lastReport = this._createIdleReport('尚未触发召回');
    }

    _createIdleReport(status, extra = {}) {
        return {
            at: Date.now(),
            status,
            mode: this.getSettings().mode,
            injected: false,
            elapsedMs: 0,
            estimatedTokens: 0,
            residentTokens: 0,
            residentOriginalTokens: 0,
            residentCapped: false,
            items: [], // Metadata only (NO raw chat text)
            expansionEntitiesUsed: [],
            compliance: inspectDetailedModeCompliance(this.adapter, this.getSettings(), this.env),
            ...extra,
        };
    }

    getLastReport() {
        return this.lastReport;
    }

    _isCurrentRun(runId, scopeKeyAtStart) {
        if (runId !== this.runCounter) return false;
        if (scopeKeyAtStart && this.adapter.getChatScopeKey() !== scopeKeyAtStart) return false;
        return true;
    }

    clearRecallSlot(onlyIfOwnerRunId = null) {
        if (onlyIfOwnerRunId !== null && this.lastRecallOwnerRunId !== onlyIfOwnerRunId && this.runCounter !== onlyIfOwnerRunId) {
            return false;
        }
        const ctx = this.adapter.getContext();
        const setPrompt = ctx?.setExtensionPrompt;
        if (typeof setPrompt === 'function') {
            const settings = this.getSettings();
            setPrompt(
                RECALL_PROMPT_KEY,
                '',
                ST_PROMPT_POSITION.IN_CHAT,
                settings.injectionDepth,
                false,
                ST_PROMPT_ROLE.SYSTEM,
                null,
            );
            this.lastRecallOwnerRunId = 0;
            return true;
        }
        return false;
    }

    /**
     * Restore `baibai_book_memory_history` ONLY if:
     * 1. Current chat scope matches the scope where we capped it (never restore Chat A into Chat B).
     * 2. The live slot still holds our exact `writtenValue` (never clobber a newer `St()` / auto-repair update).
     * 3. Preserves original `position`, `depth`, `scan`, `role`, and `filter`.
     */
    restoreNativeHistoryIfCapped(onlyIfOwnerRunId = null) {
        if (!this.savedNativeHistory) return false;
        const saved = this.savedNativeHistory;
        if (onlyIfOwnerRunId !== null && saved.ownerRunId !== onlyIfOwnerRunId) {
            return false;
        }

        const currentScope = this.adapter.getChatScopeKey();
        const liveEntry = this.adapter.getNativePromptEntry(BBS_NATIVE_SLOTS.HISTORY);
        const liveValue = typeof liveEntry?.value === 'string' ? liveEntry.value : '';

        // Always drop our tracking handle once evaluated so stale state cannot linger
        this.savedNativeHistory = null;

        if (!currentScope || currentScope !== saved.scopeKey) {
            return false; // Chat switched -> do NOT write old chat's history into new chat!
        }
        if (liveValue !== saved.writtenValue) {
            return false; // Native plugin / auto-repair already updated slot -> do NOT overwrite!
        }

        const ctx = this.adapter.getContext();
        const setPrompt = ctx?.setExtensionPrompt;
        if (typeof setPrompt === 'function') {
            setPrompt(
                BBS_NATIVE_SLOTS.HISTORY,
                saved.value,
                saved.position,
                saved.depth,
                saved.scan,
                saved.role,
                saved.filter ?? null,
            );
            return true;
        }
        return false;
    }

    /**
     * Called on GENERATION_ENDED / GENERATION_STOPPED:
     * Invalidates any in-flight async run, clears dynamic recall slot (preventing dryRun preview
     * pollution), and safely restores native history slot if still owned by us.
     */
    finishGeneration(_reason = '生成结束') {
        this.runCounter++;
        this.clearRecallSlot();
        this.restoreNativeHistoryIfCapped();
        this.lastReport = {
            ...this.lastReport,
            compliance: inspectDetailedModeCompliance(this.adapter, this.getSettings(), this.env),
        };
    }

    /**
     * Called on disable or chat switch:
     * Invalidates any in-flight async run, clears recall slot, and safely restores native history
     * (only if still on the same chat & same written value).
     */
    cleanup(reason = '已清理') {
        this.runCounter++;
        this.clearRecallSlot();
        this.restoreNativeHistoryIfCapped();
        if (reason) {
            this.lastReport = {
                ...this.lastReport,
                compliance: inspectDetailedModeCompliance(this.adapter, this.getSettings(), this.env),
            };
        }
    }

    /**
     * Independently enforce Detailed Mode resident history budget on the live
     * `baibai_book_memory_history` slot BEFORE retrieval runs.
     */
    _applyDetailedResidentHistoryCap(runId, scopeKey, settings) {
        const isDetailed = settings.mode === RECALL_MODES.DETAILED;
        const injectedHistory = this.adapter.readInjectedHistory();
        const liveEntry = this.adapter.getNativePromptEntry(BBS_NATIVE_SLOTS.HISTORY);
        const liveSlotValue = typeof liveEntry?.value === 'string' ? liveEntry.value : '';

        if (!isDetailed || !settings.detailedCapNativeHistory) {
            // Even in Enhanced Mode, exclude any uncompressed leaf already injected by BaiBai Book
            // (by floor number!) so short (<6 char) injected leaves are also deduplicated cleanly.
            const enhancedExclude = new Set();
            const injectedNodes = Array.isArray(injectedHistory?.nodes) ? injectedHistory.nodes : [];
            for (const n of injectedNodes) {
                if (n && n.kind === 'leaf' && typeof n.floorStart === 'number') {
                    enhancedExclude.add(`floor:${n.floorStart}`);
                }
            }
            return {
                residentSummaryText: liveSlotValue || injectedHistory.relativeText || injectedHistory.text || '',
                residentTokens: 0,
                residentOriginalTokens: 0,
                residentCapped: false,
                excludeDocKeys: enhancedExclude,
            };
        }

        const capResult = buildCappedResidentHistory(
            injectedHistory,
            settings.detailedResidentBudget,
            liveSlotValue,
        );

        const ctx = this.adapter.getContext();
        if (
            capResult.wasCapped &&
            this._isCurrentRun(runId, scopeKey) &&
            typeof ctx?.setExtensionPrompt === 'function'
        ) {
            const pos = liveEntry?.position ?? ST_PROMPT_POSITION.IN_CHAT;
            const depth = liveEntry?.depth ?? 9999;
            const scan = !!liveEntry?.scan;
            const role = liveEntry?.role ?? ST_PROMPT_ROLE.SYSTEM;
            const filter = typeof liveEntry?.filter === 'function' ? liveEntry.filter : null;

            this.savedNativeHistory = {
                scopeKey,
                value: liveSlotValue,
                position: pos,
                depth,
                scan,
                role,
                filter,
                writtenValue: capResult.cappedText,
                ownerRunId: runId,
            };
            ctx.setExtensionPrompt(
                BBS_NATIVE_SLOTS.HISTORY,
                capResult.cappedText,
                pos,
                depth,
                scan,
                role,
                filter,
            );
        }

        return {
            residentSummaryText: capResult.cappedText,
            residentTokens: capResult.cappedTokens,
            residentOriginalTokens: capResult.originalTokens,
            residentCapped: capResult.wasCapped,
            excludeDocKeys: capResult.includedDocKeys,
        };
    }

    /**
     * Main entry registered as `globalThis.bbs_dynamicRecallInterceptor`.
     */
    async onGenerateIntercept(_coreChat, _contextSize, _abort, type = 'normal', _testHook = null) {
        const settings = this.getSettings();
        const runId = ++this.runCounter;

        // Clean up any leftover slots from previous run before inspecting live state
        this.clearRecallSlot();
        this.restoreNativeHistoryIfCapped();

        // 1. Disabled -> restore original behavior immediately
        if (!settings.enabled) {
            this.lastReport = this._createIdleReport('插件已关闭（保持原行为）');
            return this.lastReport;
        }

        const normType = String(type || 'normal').toLowerCase();

        // 2. Skip completely non-story generation types (quiet/impersonate/preview/summary)
        if (SKIP_ALL_INCLUDING_CAP_TYPES.has(normType)) {
            this.lastReport = this._createIdleReport(`跳过非正文生成类型: ${normType}`);
            return this.lastReport;
        }

        // 3. Ensure BaiBai Book is active for this character/chat (D1/V1/Yt semantics)
        if (!this.adapter.isBaiBaiActiveForCurrentChat()) {
            this.lastReport = this._createIdleReport('当前角色未启用柏宝书或已被排除，跳过处理');
            return this.lastReport;
        }

        const scopeKeyAtStart = this.adapter.getChatScopeKey();
        if (!scopeKeyAtStart) {
            this.lastReport = this._createIdleReport('无活动聊天，跳过处理');
            return this.lastReport;
        }

        // 4. INDEPENDENT Detailed Mode resident-history budget enforcement BEFORE retrieval!
        //    Protects against full-dump even on `continue`, native vector yield, empty index, or retrieval timeout.
        const residentState = this._applyDetailedResidentHistoryCap(runId, scopeKeyAtStart, settings);
        const residentMeta = {
            residentTokens: residentState.residentTokens,
            residentOriginalTokens: residentState.residentOriginalTokens,
            residentCapped: residentState.residentCapped,
        };

        // 5. `continue` skips dynamic recall injection, while keeping resident history capped in Detailed Mode
        if (SKIP_RECALL_ONLY_TYPES.has(normType)) {
            this.lastReport = this._createIdleReport(
                residentState.residentCapped
                    ? `续写(${normType})跳过动态召回，已保持常驻主线限额`
                    : `跳过非正文生成类型: ${normType}`,
                residentMeta,
            );
            return this.lastReport;
        }

        // 6. Native vector double-recall guard (keeps resident history capped in Detailed Mode!)
        if (settings.yieldToNativeVector && this.adapter.isNativeVectorRecallActive()) {
            this.lastReport = this._createIdleReport(
                residentState.residentCapped
                    ? '检测到原生向量召回已启用，动态召回退让（常驻主线限额保持生效）'
                    : '检测到柏宝书原生向量召回已启用，自动退让避免双重召回',
                residentMeta,
            );
            return this.lastReport;
        }

        let runCancelled = false;
        const isAlive = () => !runCancelled && this._isCurrentRun(runId, scopeKeyAtStart);

        const executeWork = async () => {
            if (typeof _testHook === 'function') {
                await _testHook();
            }

            if (!isAlive()) return null;

            const scope = await this.index.syncCurrentChat({
                aliasText: settings.customAliasesText,
                asyncSlice: true,
            });

            if (!isAlive()) return null;

            if (!scope || scope.docs.size === 0) {
                return this._createIdleReport(
                    residentState.residentCapped
                        ? '索引暂无逐楼记忆（常驻主线限额保持生效）'
                        : '暂无可检索的历史逐楼记忆',
                    residentMeta,
                );
            }

            const ctx = this.adapter.getContext();
            const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            const scene = this.adapter.readSceneContext(true);
            const recentAiTexts = scene.recentAiFloors
                .map(i => chat[i]?.mes ?? '')
                .filter(Boolean);

            const isDetailed = settings.mode === RECALL_MODES.DETAILED;
            const maxItems = isDetailed ? settings.detailedMaxItems : settings.enhancedMaxItems;
            const tokenBudget = isDetailed ? settings.detailedDynamicBudget : settings.enhancedTokenBudget;

            const result = retrieveMemories(
                scope,
                {
                    userInput: scene.latestUserInput,
                    recentAiTexts,
                    presentNpcs: scene.presentNpcs,
                    location: scene.location,
                    currentStoryTime: scene.time,
                    windowStartFloor: scene.windowStartFloor,
                    maxFloorExclusive: chat.length,
                    residentSummaryText: residentState.residentSummaryText,
                    excludeDocKeys: residentState.excludeDocKeys,
                },
                {
                    maxItems,
                    tokenBudget,
                    bm25InitialTopK: settings.bm25InitialTopK,
                    enableSecondHop: settings.enableSecondHop,
                    secondHopMaxEntities: settings.secondHopMaxEntities,
                    secondHopPerEntityLimit: settings.secondHopPerEntityLimit,
                    minScoreThreshold: settings.minScoreThreshold,
                    aliasText: settings.customAliasesText,
                },
            );

            // Final epoch + scope ownership verification before writing prompt slot!
            if (!isAlive()) {
                return null;
            }

            if (result.injected && result.promptText && typeof ctx?.setExtensionPrompt === 'function') {
                ctx.setExtensionPrompt(
                    RECALL_PROMPT_KEY,
                    result.promptText,
                    ST_PROMPT_POSITION.IN_CHAT,
                    settings.injectionDepth,
                    false,
                    ST_PROMPT_ROLE.SYSTEM,
                    null,
                );
                this.lastRecallOwnerRunId = runId;
            } else {
                this.clearRecallSlot(runId);
            }

            return {
                at: Date.now(),
                status: result.status,
                mode: settings.mode,
                injected: result.injected,
                elapsedMs: Number(result.elapsedMs.toFixed(2)),
                estimatedTokens: result.estimatedTokens,
                tokenBudget,
                ...residentMeta,
                items: result.items.map(it => ({
                    floor: it.floor,
                    floorStart: it.floorStart,
                    floorEnd: it.floorEnd,
                    kind: it.kind,
                    hop: it.hop,
                    score: it.score,
                    reason: it.reason,
                    timeLabel: it.timeLabel,
                    conflictStatus: it.conflictStatus,
                    tokens: it.tokens,
                })),
                expansionEntitiesUsed: result.expansionEntitiesUsed,
                compliance: inspectDetailedModeCompliance(this.adapter, settings, this.env),
            };
        };

        try {
            const report = await withTimeout(executeWork(), settings.timeoutMs, this.env);
            if (report && isAlive()) {
                this.lastReport = report;
            }
            return this.lastReport;
        } catch (err) {
            // CRITICAL: Mark this run cancelled immediately so a late-resolving syncCurrentChat()
            // or executeWork() can NEVER write back to RECALL_PROMPT_KEY after timeout!
            runCancelled = true;
            // Only clean up slots if this failed/timed-out run is STILL the active run!
            // Never let an old timed-out run clobber a newer run's slot!
            if (this._isCurrentRun(runId, scopeKeyAtStart)) {
                this.clearRecallSlot();
                this.runCounter++;
                // In Detailed Mode, KEEP the capped resident history for this generation so a retrieval
                // timeout never causes a full-dump (it will be restored cleanly on GENERATION_ENDED/STOPPED).
                if (settings.mode !== RECALL_MODES.DETAILED || !settings.detailedCapNativeHistory) {
                    this.restoreNativeHistoryIfCapped(runId);
                }
                const msg = err instanceof Error ? err.message : String(err);
                this.lastReport = this._createIdleReport(
                    residentState.residentCapped
                        ? `检索异常/超时已降级为零召回（常驻主线限额保持生效）: ${msg}`
                        : `异常/超时已降级恢复原行为: ${msg}`,
                    residentMeta,
                );
            }
            return this.lastReport;
        }
    }
}
