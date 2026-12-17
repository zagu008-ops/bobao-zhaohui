import { DEFAULT_SETTINGS, EXTENSION_ID, RECALL_MODES, normalizeSettings } from './src/constants.js';
import { capSummaryRequestHistory, inspectDetailedModeCompliance } from './src/detailed-memory.js';
import { GenerationController } from './src/generation-controller.js';
import { createHostAdapter } from './src/host-adapter.js';
import { LocalMemoryIndex } from './src/local-index.js';
import { mountSettingsUi } from './src/ui.js';

/**
 * SillyTavern Extension Entry: 柏宝书动态召回 (baibao-dynamic-recall v1.0.1)
 *
 * Independent extension running AFTER BaiBai Book's `bbs_generateInterceptor`
 * (`loading_order: 200`).
 *
 * Exported `createDynamicRecallExtension(env)` allows both browser auto-init and
 * real entry-point offline regression testing (covering event lifecycle, dryRun
 * cleanup, chat switching, and late async races).
 */

export function createDynamicRecallExtension(env = globalThis) {
    const hostAdapter = createHostAdapter(env);
    let currentSettings = normalizeSettings(DEFAULT_SETTINGS);
    let uiHandle = null;

    const memoryIndex = new LocalMemoryIndex(hostAdapter, {
        chunkSize: currentSettings.indexChunkSize,
        yieldMs: currentSettings.indexYieldMs,
    });

    const controller = new GenerationController({
        hostAdapter,
        index: memoryIndex,
        getSettings: () => currentSettings,
        env,
    });

    function loadSettings() {
        const ctx = hostAdapter.getContext();
        if (!ctx?.extensionSettings) return currentSettings;
        if (!ctx.extensionSettings[EXTENSION_ID]) {
            ctx.extensionSettings[EXTENSION_ID] = { ...DEFAULT_SETTINGS };
        }
        currentSettings = normalizeSettings(ctx.extensionSettings[EXTENSION_ID]);
        return currentSettings;
    }

    function saveSettings(patch = {}) {
        currentSettings = normalizeSettings({ ...currentSettings, ...patch });
        const ctx = hostAdapter.getContext();
        if (ctx?.extensionSettings) {
            // Persist ONLY configuration primitives (never raw chat text or recall snippets!)
            ctx.extensionSettings[EXTENSION_ID] = { ...currentSettings };
            if (typeof ctx.saveSettingsDebounced === 'function') {
                ctx.saveSettingsDebounced();
            }
        }
        if (!currentSettings.enabled) {
            controller.cleanup('用户关闭开关，已恢复原行为');
        } else {
            controller.lastReport = {
                ...controller.lastReport,
                compliance: inspectDetailedModeCompliance(hostAdapter, currentSettings, env),
            };
        }
        return currentSettings;
    }

    /**
     * Optional predicate exposed for users who manually apply Scheme B in
     * `optional-patches/DETAILED_MEMORY_INTEGRATION.md`.
     * PREREQUISITE: Requires `detailedCapNativeHistory === true` so compression is NEVER
     * skipped while main-story resident history capping is turned off.
     * NOTE: Defining this alone NEVER causes compliance reporting to claim compression is stopped.
     */
    env.__bbsOptionalSkipCompressionHook = () => {
        return !!(
            currentSettings.enabled &&
            currentSettings.mode === RECALL_MODES.DETAILED &&
            currentSettings.detailedCapNativeHistory
        );
    };

    /**
     * Optional manual-only helper for truncating ONLY the `history` segment (`ho(li(...))`)
     * in BaiBai Book's single-floor (`Zh`) and batch (`wx`) summary requests.
     * Inactive unless manually called by a user-applied hook; never claims active without handshake.
     */
    env.__bbsOptionalCapSummaryHistory = (historyText, maxTokens = 1200) => {
        if (!currentSettings.enabled || currentSettings.mode !== RECALL_MODES.DETAILED) {
            return String(historyText ?? '');
        }
        return capSummaryRequestHistory(historyText, maxTokens);
    };

    const interceptor = async (coreChat, contextSize, abort, type, _testHook = null) => {
        const report = await controller.onGenerateIntercept(coreChat, contextSize, abort, type, _testHook);
        uiHandle?.refreshDiagnostics();
        return report;
    };
    env.bbs_dynamicRecallInterceptor = interceptor;

    const unsubscribers = [];

    function bindHostEvents() {
        const ctx = hostAdapter.getContext();
        const es = ctx?.eventSource;
        const et = ctx?.eventTypes;
        if (!es || !et) return;

        const on = (eventName, fn) => {
            if (!eventName) return;
            es.on(eventName, fn);
            if (typeof es.off === 'function') {
                unsubscribers.push(() => es.off(eventName, fn));
            }
        };

        const scheduleIncrementalSync = () => {
            if (!currentSettings.enabled) return;
            memoryIndex.syncCurrentChat({
                aliasText: currentSettings.customAliasesText,
                asyncSlice: true,
            }).catch(() => {});
        };

        const onChatChanged = () => {
            controller.cleanup('切换聊天已清空残留');
            uiHandle?.refreshDiagnostics();
            scheduleIncrementalSync();
        };

        // CRITICAL v1.0.1 fix: clear dynamic recall slot AND safely restore native history
        // on BOTH GENERATION_ENDED and GENERATION_STOPPED so subsequent dryRun previews
        // (which bypass interceptors) never see stale recalled memories!
        const onGenFinished = () => {
            controller.finishGeneration('生成结束/终止');
            uiHandle?.refreshDiagnostics();
        };

        on(et.CHAT_CHANGED, onChatChanged);
        on(et.GENERATION_ENDED, onGenFinished);
        on(et.GENERATION_STOPPED, onGenFinished);

        for (const ev of [et.MESSAGE_EDITED, et.MESSAGE_DELETED, et.MESSAGE_SWIPED, et.MESSAGE_UPDATED]) {
            on(ev, scheduleIncrementalSync);
        }

        const attachBbsSub = () => {
            const bbs = hostAdapter.getBaiBaiBook();
            if (bbs && typeof bbs.subscribe === 'function') {
                const unsub = bbs.subscribe(() => scheduleIncrementalSync());
                if (typeof unsub === 'function') unsubscribers.push(unsub);
            }
        };
        attachBbsSub();
        if (typeof env.addEventListener === 'function') {
            env.addEventListener('st-baibai-book:ready', attachBbsSub, { once: true });
        }
    }

    function init() {
        loadSettings();
        bindHostEvents();

        if (env?.document) {
            const mountTarget =
                env.document.getElementById('extensions_settings2') ||
                env.document.getElementById('extensions_settings');
            if (mountTarget) {
                const hostDiv = env.document.createElement('div');
                hostDiv.id = 'baibao-dynamic-recall-container';
                mountTarget.appendChild(hostDiv);
                uiHandle = mountSettingsUi({
                    container: hostDiv,
                    getSettings: () => currentSettings,
                    updateSettings: patch => saveSettings(patch),
                    onClearCache: async () => {
                        memoryIndex.clearAll();
                        await memoryIndex.syncCurrentChat({
                            aliasText: currentSettings.customAliasesText,
                            forceRebuild: true,
                            asyncSlice: true,
                        });
                    },
                    getLastReport: () => controller.getLastReport(),
                    getLiveCompliance: () => inspectDetailedModeCompliance(hostAdapter, currentSettings, env),
                    env,
                });
            }
        }
        return api;
    }

    function destroy() {
        controller.cleanup('扩展卸载');
        while (unsubscribers.length) {
            try { unsubscribers.pop()(); } catch {}
        }
    }

    const api = {
        hostAdapter,
        memoryIndex,
        controller,
        interceptor,
        getSettings: () => currentSettings,
        loadSettings,
        saveSettings,
        init,
        destroy,
    };

    return api;
}

// Auto-initialize only when running inside a real browser/SillyTavern DOM environment
let defaultInstance = null;
if (typeof document !== 'undefined') {
    defaultInstance = createDynamicRecallExtension(globalThis);
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => defaultInstance.init(), { once: true });
    } else {
        defaultInstance.init();
    }
}

export { defaultInstance };
