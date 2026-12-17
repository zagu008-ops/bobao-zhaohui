import { EXTENSION_DISPLAY_NAME, EXTENSION_VERSION, RECALL_MODES } from './constants.js';
import { DETAILED_SUMMARY_APPEND_INSTRUCTION } from './detailed-memory.js';

/**
 * Task 6: Mobile-friendly Chinese Settings & Diagnostics UI (390px safe, v1.0.1).
 *
 * - Never persists raw chat text or memory snippets.
 * - Provides a readonly manual-copy textarea for the append-only detailed summary
 *   instruction so mobile HTTP browsers (without navigator.clipboard) can copy directly.
 */

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function renderDiagnosticsHtml(report, liveCompliance = null) {
    const comp = liveCompliance ?? report?.compliance ?? {};
    const histBadge = comp.nativeHistoryInjectionControlled
        ? '<span class="bdr-badge bdr-badge--ok">当前配置·正文历史注入：已限额控预算</span>'
        : '<span class="bdr-badge">当前配置·正文历史注入：沿用原主线</span>';
    const dupBadge = comp.nativeCompressionRequestsStopped
        ? '<span class="bdr-badge bdr-badge--ok">当前配置·原生二次压缩：已停止</span>'
        : '<span class="bdr-badge bdr-badge--warn">当前配置·原生二次压缩：未停止(独立模式)</span>';

    if (!report) {
        return `<div class="bdr-status-card">
            <div class="bdr-badge-row">${histBadge}${dupBadge}</div>
            <div class="bdr-hint">上次召回实测：尚未触发召回。</div>
        </div>`;
    }

    const items = Array.isArray(report.items) ? report.items : [];
    const hitListHtml = items.length > 0
        ? `<ul class="bdr-hit-list">${items.map(it => {
            const floorTag = it.kind === 'imported' ? `导入#${it.floorStart}-${it.floorEnd}` : `#${it.floor}`;
            const conflict = it.conflictStatus === 'latest'
                ? ' · 最新有效状态'
                : it.conflictStatus === 'superseded'
                    ? ' · 较早状态'
                    : '';
            return `<li class="bdr-hit-item">
                <div class="bdr-hit-meta">${escapeHtml(floorTag)}｜${escapeHtml(it.timeLabel || '时间未注')}｜分值 ${escapeHtml(it.score)}（约 ${escapeHtml(it.tokens)} tok）</div>
                <div class="bdr-hint">理由：${escapeHtml(it.reason)}${escapeHtml(conflict)}</div>
            </li>`;
        }).join('')}</ul>`
        : '<div class="bdr-hint">上次实测无召回注入条目（弱命中或跳过）。</div>';

    const residentLine = report.residentCapped
        ? `<div class="bdr-hint">上次实测常驻主线：${escapeHtml(report.residentOriginalTokens)} → ${escapeHtml(report.residentTokens)} token（已可逆限额）</div>`
        : '';

    return `<div class="bdr-status-card">
        <div class="bdr-badge-row">${histBadge}${dupBadge}</div>
        <div><strong>上次召回实测：</strong>${escapeHtml(report.status || '无')}</div>
        <div class="bdr-hint">实测耗时：${escapeHtml(Number(report.elapsedMs ?? 0).toFixed(1))} ms ｜ 实测动态注入：${escapeHtml(report.estimatedTokens ?? 0)} token</div>
        ${residentLine}
        ${hitListHtml}
    </div>`;
}

export function renderPanelHtml(settings, report, liveCompliance = null) {
    const isDetailed = settings.mode === RECALL_MODES.DETAILED;
    return `<div class="bdr-panel inline-drawer" id="bdr-settings-root">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>${escapeHtml(EXTENSION_DISPLAY_NAME)} v${escapeHtml(EXTENSION_VERSION)}</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="bdr-section">
                <div class="bdr-row bdr-row--inline">
                    <label class="bdr-label" for="bdr-enabled">启用动态召回（关闭即恢复原行为）</label>
                    <input id="bdr-enabled" type="checkbox" ${settings.enabled ? 'checked' : ''} />
                </div>
                <div class="bdr-row">
                    <label class="bdr-label" for="bdr-mode">工作模式</label>
                    <div class="bdr-control">
                        <select id="bdr-mode" class="bdr-select">
                            <option value="enhanced" ${!isDetailed ? 'selected' : ''}>增强模式（原主线 + 600 tok 召回）</option>
                            <option value="detailed" ${isDetailed ? 'selected' : ''}>详细记忆模式（主线/召回分预算）</option>
                        </select>
                    </div>
                </div>
                <p class="bdr-hint">无向量、无额外网络服务、未使用 JEV；采用中文 BM25 初筛 + 稀有实体一次关联扩展。</p>
            </div>

            <div class="bdr-section" id="bdr-budget-enhanced" style="display:${!isDetailed ? 'flex' : 'none'}">
                <div class="bdr-row">
                    <label class="bdr-label" for="bdr-enhanced-budget">召回预算（token，默认 600）</label>
                    <div class="bdr-control">
                        <input id="bdr-enhanced-budget" class="bdr-input" type="number" min="150" max="2000" step="50" value="${escapeHtml(settings.enhancedTokenBudget)}" />
                    </div>
                </div>
                <div class="bdr-row">
                    <label class="bdr-label" for="bdr-enhanced-max">最多召回条数（默认 5）</label>
                    <div class="bdr-control">
                        <input id="bdr-enhanced-max" class="bdr-input" type="number" min="1" max="10" step="1" value="${escapeHtml(settings.enhancedMaxItems)}" />
                    </div>
                </div>
            </div>

            <div class="bdr-section" id="bdr-budget-detailed" style="display:${isDetailed ? 'flex' : 'none'}">
                <div class="bdr-row">
                    <label class="bdr-label" for="bdr-resident-budget">常驻主线预算（500～1000 token）</label>
                    <div class="bdr-control">
                        <input id="bdr-resident-budget" class="bdr-input" type="number" min="500" max="1000" step="50" value="${escapeHtml(settings.detailedResidentBudget)}" />
                    </div>
                </div>
                <div class="bdr-row">
                    <label class="bdr-label" for="bdr-dynamic-budget">动态记忆预算（1000～2000 token）</label>
                    <div class="bdr-control">
                        <input id="bdr-dynamic-budget" class="bdr-input" type="number" min="1000" max="2000" step="50" value="${escapeHtml(settings.detailedDynamicBudget)}" />
                    </div>
                </div>
                <div class="bdr-row bdr-row--inline">
                    <label class="bdr-label" for="bdr-cap-history">生成期可逆限额原历史槽（防全量注入）</label>
                    <input id="bdr-cap-history" type="checkbox" ${settings.detailedCapNativeHistory ? 'checked' : ''} />
                </div>
                <p class="bdr-hint">默认建议保留柏宝书原压缩（本扩展仍可读原逐楼记忆）。本扩展仅限正文请求，不拦截原摘要/批量补摘的历史入参；若手动关闭原压缩，摘要历史输入可能持续增长。</p>
            </div>

            <div class="bdr-section">
                <label class="bdr-label" for="bdr-aliases">人物/物品别名映射（每行：正式名=别名1,别名2）</label>
                <textarea id="bdr-aliases" class="bdr-textarea" placeholder="例：沈清秋=清秋,师尊&#10;青铜钥匙=铜钥匙,生锈钥匙">${escapeHtml(settings.customAliasesText)}</textarea>
                <div class="bdr-btn-group">
                    <button type="button" id="bdr-clear-cache" class="bdr-btn">清缓存并重建索引</button>
                    <button type="button" id="bdr-copy-template" class="bdr-btn">复制/展开附加详细指示</button>
                </div>
                <div id="bdr-action-toast" class="bdr-hint"></div>
                <div id="bdr-template-wrap" style="display:none">
                    <p class="bdr-hint">操作说明：请先备份您原有的柏宝书摘要提示词；将下方纯模型指示<strong>仅追加</strong>到柏宝书完整单楼摘要模板末尾（切勿删去原有占位符与 JSON 协议；批量补摘不受单楼模板影响；回滚时请还原您备份的原模板）。手机 HTTP 环境可直接长按全选手动复制：</p>
                    <textarea id="bdr-template-box" class="bdr-textarea" readonly rows="6">${escapeHtml(DETAILED_SUMMARY_APPEND_INSTRUCTION)}</textarea>
                </div>
            </div>

            <div class="bdr-section">
                <div class="bdr-label">状态与上次召回详情（不持久保存聊天原文）</div>
                <div id="bdr-diagnostics-box">${renderDiagnosticsHtml(report, liveCompliance)}</div>
            </div>
        </div>
    </div>`;
}

export function mountSettingsUi({ container, getSettings, updateSettings, onClearCache, getLastReport, getLiveCompliance = null, env = globalThis }) {
    if (!container) return null;

    const readCompliance = () => (typeof getLiveCompliance === 'function' ? getLiveCompliance() : null);

    const render = () => {
        const s = getSettings();
        container.innerHTML = renderPanelHtml(s, getLastReport(), readCompliance());
        bindEvents();
    };

    const syncModeVisibility = () => {
        const isDetailed = getSettings().mode === RECALL_MODES.DETAILED;
        const enh = container.querySelector('#bdr-budget-enhanced');
        const det = container.querySelector('#bdr-budget-detailed');
        if (enh) enh.style.display = !isDetailed ? 'flex' : 'none';
        if (det) det.style.display = isDetailed ? 'flex' : 'none';
    };

    const refreshDiagnostics = () => {
        const box = container.querySelector('#bdr-diagnostics-box');
        if (box) box.innerHTML = renderDiagnosticsHtml(getLastReport(), readCompliance());
    };

    const setToast = msg => {
        const el = container.querySelector('#bdr-action-toast');
        if (el) el.textContent = msg;
    };

    const bindEvents = () => {
        const q = sel => container.querySelector(sel);
        q('#bdr-enabled')?.addEventListener('change', e => {
            updateSettings({ enabled: !!e.target.checked });
            refreshDiagnostics();
            setToast(e.target.checked ? '已启用动态召回' : '已关闭并恢复原行为');
        });
        q('#bdr-mode')?.addEventListener('change', e => {
            // Update budget panels in-place WITHOUT calling render() so host inline-drawer stays open & focused!
            updateSettings({ mode: e.target.value });
            syncModeVisibility();
            refreshDiagnostics();
        });
        q('#bdr-enhanced-budget')?.addEventListener('change', e => {
            updateSettings({ enhancedTokenBudget: Number(e.target.value) });
        });
        q('#bdr-enhanced-max')?.addEventListener('change', e => {
            updateSettings({ enhancedMaxItems: Number(e.target.value) });
        });
        q('#bdr-resident-budget')?.addEventListener('change', e => {
            updateSettings({ detailedResidentBudget: Number(e.target.value) });
        });
        q('#bdr-dynamic-budget')?.addEventListener('change', e => {
            updateSettings({ detailedDynamicBudget: Number(e.target.value) });
        });
        q('#bdr-cap-history')?.addEventListener('change', e => {
            updateSettings({ detailedCapNativeHistory: !!e.target.checked });
            refreshDiagnostics();
        });
        q('#bdr-aliases')?.addEventListener('change', e => {
            updateSettings({ customAliasesText: String(e.target.value ?? '') });
            setToast('别名已更新（下次检索生效）');
        });
        q('#bdr-clear-cache')?.addEventListener('click', async () => {
            await onClearCache();
            refreshDiagnostics();
            setToast('本地索引缓存已清空并重建');
        });
        q('#bdr-copy-template')?.addEventListener('click', async () => {
            const wrap = q('#bdr-template-wrap');
            const box = q('#bdr-template-box');
            if (wrap) wrap.style.display = 'block';
            try {
                if (env?.navigator?.clipboard?.writeText) {
                    await env.navigator.clipboard.writeText(DETAILED_SUMMARY_APPEND_INSTRUCTION);
                    setToast('已复制附加详细摘要指示，请仅追加到柏宝书摘要提示词末尾');
                    return;
                }
            } catch {
                // Fall through to manual copy box
            }
            if (box) {
                try {
                    box.focus();
                    box.select();
                    if (env?.document?.execCommand?.('copy')) {
                        setToast('已复制附加详细摘要指示，请仅追加到柏宝书摘要提示词末尾');
                        return;
                    }
                } catch {
                    // Keep box visible for manual long-press copy
                }
            }
            setToast('已展开只读文本框（HTTP 环境请长按/全选手动复制，仅追加到柏宝书原摘要提示词末尾）');
        });
    };

    render();
    return { render, refreshDiagnostics };
}
