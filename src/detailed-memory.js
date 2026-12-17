import { neutralizeMacros } from './retriever.js';
import { estimateTokens, truncateTailToTokenBudget, truncateToTokenBudget } from './token-estimator.js';

/**
 * Task 5: Detailed Memory Mode (v1.0.1 hardened)
 *
 * 1. Existing per-floor summaries are reused directly (ZERO batch re-summarization).
 * 2. Append-only detailed summary instruction (target 300-500 tokens/floor) for NEW floors.
 *    NEVER replaces BaiBai Book's full Q0() prompt (preserves {{content}}, {{history_block}},
 *    and all JSON schema / compatibility protocols).
 * 3. Independent resident mainline capping on the ACTUAL live `baibai_book_memory_history` slot
 *    value (including wrapper tags), decoupled from whether dynamic recall returns hits.
 * 4. Honest compression-stop detection: NEVER self-reports stopped via our own hook function.
 *    Reports stopped ONLY when all three native thresholds (leafBatchThreshold, resummaryThreshold,
 *    higherResummaryThreshold) are explicitly < 2, OR a real external patch handshake proof exists.
 */

/**
 * Pure model-only append instruction for BaiBai Book's single-floor summary prompt.
 * CRITICAL: Contains ZERO double-brace placeholders (wn() in reference/pretty.js:6246
 * globally expands them!) and ZERO user-facing operation/rollback instructions.
 */
export const DETAILED_SUMMARY_APPEND_INSTRUCTION = `【附加写作要求：详细逐楼记忆】
在严格遵守上文全部 JSON 结构、字段名与兼容协议的前提下，仅将 JSON 中 "summary" 字段的详略程度扩展为 300～500 token（约 450～750 汉字）的客观第三人称详细逐楼记忆，并以上述目标长度覆盖上文较短的字数限制。请完整保留以下六类信息：
1. 关键对话与表态：保留重要问答、原话要点、语气与潜台词，标明说话者与听者。
2. 物品去向与流转：明确物品名称、数量、交接、藏匿、损坏或消耗后的最新归属与位置。
3. 承诺与约定：记录双方或第三方立下的承诺、条件、期限、交换筹码及当前履约状态。
4. 状态与关系变化：记录地点移动、时间推进、伤势、情绪、好感、立场或身份暴露等前后变化。
5. 知情边界：明确区分谁亲眼看到、亲耳听到或已知晓，与谁仍不知情或存在误解。
6. 伏笔与线索：保留未解疑点、异常细节、提及的旧人旧地与待验证线索。
仅记录本楼新增事实，勿重复抄录历史主线。`;

/** Alias kept for compatibility */
export const DETAILED_SUMMARY_TEMPLATE = DETAILED_SUMMARY_APPEND_INSTRUCTION;

/**
 * Optional, manual-only, reversible helper for capping ONLY the `history` segment
 * (`ho(li(M.summaries, e, d))`) passed into BaiBai Book's single-floor `Zh()` (11086)
 * and batch `wx()` (11230) summary requests.
 *
 * Keeps the most recent history entries within `maxTokens` and NEVER touches current
 * floor `content` or JSON protocol prompts. Inactive unless manually wired by the user.
 */
export function capSummaryRequestHistory(historyText, maxTokens = 1200) {
    const raw = String(historyText ?? '').trim();
    const budget = Math.max(200, Math.round(Number(maxTokens) || 1200));
    if (!raw) return '';
    if (estimateTokens(raw) <= budget) return raw;

    const blocks = raw.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
    const prefix = '[早期历史已按预算截断，仅保留近期历史段供衔接]';
    const prefixTok = estimateTokens(prefix + '\n\n');
    const avail = Math.max(80, budget - prefixTok);

    const kept = [];
    let used = 0;
    const sepTok = estimateTokens('\n\n') + 1;

    // Keep most recent blocks first (closest to the floor being summarized)
    for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        const bt = estimateTokens(b) + (kept.length > 0 ? sepTok : 0);
        if (used + bt <= avail) {
            kept.unshift(b);
            used += bt;
        } else if (kept.length === 0) {
            // Single oversize block: preserve its TAIL so the most recent state is NEVER lost!
            const tail = truncateTailToTokenBudget(b, Math.max(40, avail - 4));
            if (tail) kept.unshift(tail);
            break;
        } else {
            break;
        }
    }

    let out = kept.length ? `${prefix}\n\n${kept.join('\n\n')}` : truncateTailToTokenBudget(raw, budget);
    if (estimateTokens(out) > budget) {
        const bodyBudget = Math.max(40, budget - prefixTok - 2);
        const tailBody = truncateTailToTokenBudget(kept.join('\n\n') || raw, bodyBudget);
        out = `${prefix}\n\n${tailBody}`;
    }
    return out;
}

const RESIDENT_HEADER = '<memory>\n[历史剧情主线·常驻限额]';
const RESIDENT_FOOTER = '</memory>';

/**
 * Cap BaiBai Book's native `baibai_book_memory_history` slot into a strict resident
 * mainline budget (500-1000 tokens, inclusive of wrapper tags).
 *
 * Inspects `actualSlotValue` as the authoritative live prompt text so even when
 * `injectedHistory.nodes` is missing or stale, the final written slot NEVER exceeds `budget`.
 */
export function buildCappedResidentHistory(injectedHistory, residentBudgetTokens = 800, actualSlotValue = '') {
    const budget = Math.min(1000, Math.max(500, Math.round(residentBudgetTokens)));
    const liveText = String(actualSlotValue ?? '').trim();
    const apiText = String(injectedHistory?.relativeText || injectedHistory?.text || '').trim();
    const authoritativeText = liveText || apiText;
    const originalTokens = estimateTokens(authoritativeText);

    const nodes = Array.isArray(injectedHistory?.nodes) ? injectedHistory.nodes : [];
    const includedDocKeys = new Set();
    const includedFloors = new Set();

    if (!authoritativeText) {
        return {
            cappedText: '',
            originalTokens: 0,
            cappedTokens: 0,
            wasCapped: false,
            includedDocKeys,
            includedFloors,
            includedNodeCount: 0,
            totalNodeCount: nodes.length,
        };
    }

    // If the actual live slot value (including its tags) already fits within budget, keep untouched!
    if (originalTokens <= budget) {
        for (const n of nodes) {
            if (n.kind === 'leaf' && typeof n.floorStart === 'number') {
                includedDocKeys.add(`floor:${n.floorStart}`);
                includedFloors.add(n.floorStart);
            } else if (n.kind === 'comp' && n.id) {
                includedDocKeys.add(`comp:${n.id}`);
            }
        }
        return {
            cappedText: authoritativeText,
            originalTokens,
            cappedTokens: originalTokens,
            wasCapped: false,
            includedDocKeys,
            includedFloors,
            includedNodeCount: nodes.length,
            totalNodeCount: nodes.length,
        };
    }

    const wrapperTokens = estimateTokens(`${RESIDENT_HEADER}\n\n${RESIDENT_FOOTER}`);
    const avail = Math.max(80, budget - wrapperTokens);

    // If no structured nodes available, cleanly truncate the actual live slot content within budget
    if (nodes.length === 0) {
        const stripped = neutralizeMacros(
            authoritativeText
                .replace(/^<memory>\s*/i, '')
                .replace(/\s*<\/memory>$/i, '')
                .trim(),
        );
        const truncated = truncateToTokenBudget(stripped, avail);
        const cappedText = `${RESIDENT_HEADER}\n${truncated}\n${RESIDENT_FOOTER}`;
        return {
            cappedText,
            originalTokens,
            cappedTokens: estimateTokens(cappedText),
            wasCapped: true,
            includedDocKeys,
            includedFloors,
            includedNodeCount: 0,
            totalNodeCount: 0,
        };
    }

    const compNodes = nodes.filter(n => n.kind === 'comp');
    const leafNodes = nodes.filter(n => n.kind !== 'comp');
    const chosen = [];
    const chosenIds = new Set();
    let usedTokens = 0;

    const formatNode = n => {
        const t = n.timeStart || n.timeEnd || n.timeLabel || '';
        const prefix = n.kind === 'leaf' && typeof n.floorStart === 'number'
            ? `[#${n.floorStart}${t ? `｜${t}` : ''}] `
            : (t ? `【${t}】` : '');
        return neutralizeMacros(`${prefix}${String(n.text ?? '').trim()}`);
    };

    const sepMargin = estimateTokens('\n\n') + 2;
    const tryAdd = (node, maxForThisNode = Infinity) => {
        if (!node || chosenIds.has(node.id)) return false;
        const remaining = avail - usedTokens;
        if (remaining < 36) return false;
        let line = formatNode(node);
        let tok = estimateTokens(line + '\n\n');
        const cap = Math.min(remaining, maxForThisNode);
        if (tok > cap) {
            // Reserve separator margin so truncated line + '\n\n' ALWAYS fits inside remaining!
            const lineBudget = Math.max(20, cap - sepMargin);
            line = truncateToTokenBudget(line, lineBudget);
            tok = estimateTokens(line + '\n\n');
            if (!line || tok > remaining) {
                // Tight fallback retry subtracting exact overshoot
                const tighter = Math.max(12, lineBudget - Math.max(2, tok - remaining));
                line = truncateToTokenBudget(line, tighter);
                tok = estimateTokens(line + '\n\n');
                if (!line || tok > remaining) return false;
            }
        }
        chosenIds.add(node.id);
        chosen.push({ node, line, order: node.floorStart ?? 0 });
        usedTokens += tok;
        if (node.kind === 'leaf' && typeof node.floorStart === 'number') {
            includedDocKeys.add(`floor:${node.floorStart}`);
            includedFloors.add(node.floorStart);
        } else if (node.id) {
            includedDocKeys.add(`comp:${node.id}`);
        }
        return true;
    };

    for (let i = compNodes.length - 1; i >= 0; i--) {
        if (!tryAdd(compNodes[i])) break;
    }

    const maxBridgeLeaves = compNodes.length > 0 ? 2 : 3;
    const perLeafCap = Math.max(120, Math.floor(avail * 0.38));
    for (let i = leafNodes.length - 1, added = 0; i >= 0 && added < maxBridgeLeaves; i--) {
        if (tryAdd(leafNodes[i], perLeafCap)) added++;
    }

    if (leafNodes.length > 3) {
        tryAdd(leafNodes[0], Math.max(100, Math.floor(avail * 0.25)));
    }

    // Non-empty guarantee: if nodes exist (e.g. single oversize comp), NEVER return empty mainline
    if (chosen.length === 0 && nodes.length > 0) {
        const primary = compNodes.length > 0 ? compNodes[compNodes.length - 1] : leafNodes[leafNodes.length - 1];
        const forcedLine = truncateToTokenBudget(formatNode(primary), Math.max(20, avail - sepMargin));
        if (forcedLine) {
            chosen.push({ node: primary, line: forcedLine, order: primary.floorStart ?? 0 });
            if (primary.kind === 'leaf' && typeof primary.floorStart === 'number') {
                includedDocKeys.add(`floor:${primary.floorStart}`);
                includedFloors.add(primary.floorStart);
            } else if (primary.id) {
                includedDocKeys.add(`comp:${primary.id}`);
            }
        }
    }

    chosen.sort((a, b) => a.order - b.order);
    let body = chosen.map(c => c.line).join('\n\n');
    let cappedText = body ? `${RESIDENT_HEADER}\n${body}\n${RESIDENT_FOOTER}` : '';

    // Final hard guard ensuring cappedText including wrapper tags NEVER exceeds budget
    let guardBudget = avail;
    while (cappedText && estimateTokens(cappedText) > budget && guardBudget > 20) {
        guardBudget -= Math.max(4, estimateTokens(cappedText) - budget + 2);
        body = truncateToTokenBudget(body, Math.max(16, guardBudget));
        cappedText = `${RESIDENT_HEADER}\n${body}\n${RESIDENT_FOOTER}`;
    }

    return {
        cappedText,
        originalTokens,
        cappedTokens: estimateTokens(cappedText),
        wasCapped: true,
        includedDocKeys,
        includedFloors,
        includedNodeCount: chosen.length,
        totalNodeCount: nodes.length,
    };
}

/**
 * Honestly inspect the two distinct Task 5 compliance dimensions:
 * 1. nativeHistoryInjectionControlled: whether main-prompt history injection is budget-controlled.
 * 2. nativeCompressionRequestsStopped: ONLY true when:
 *    (a) ALL THREE BaiBai Book thresholds (leafBatchThreshold, resummaryThreshold,
 *        higherResummaryThreshold) are explicitly configured < 2 (0 or 1), OR
 *    (b) An external handshake proof (`__bbsCompressionHookHandshake`) published by a patched
 *        BaiBai Book itself confirms `Du()` actually checks our skip hook.
 *    NEVER trusts our own `__bbsOptionalSkipCompressionHook` definition alone!
 */
export function inspectDetailedModeCompliance(hostAdapter, settings, env = globalThis) {
    const bbsCfg = hostAdapter.getBaiBaiConfig();
    const isDetailed = settings.mode === 'detailed' && settings.enabled;
    const nativeHistoryInjectionControlled = !!(isDetailed && settings.detailedCapNativeHistory);

    const isDisabledNum = v => typeof v === 'number' && Number.isFinite(v) && v < 2;
    const allThreeThresholdsDisabled = !!(
        bbsCfg &&
        isDisabledNum(bbsCfg.leafBatchThreshold) &&
        isDisabledNum(bbsCfg.resummaryThreshold) &&
        isDisabledNum(bbsCfg.higherResummaryThreshold)
    );

    const handshake = env?.__bbsCompressionHookHandshake;
    const realHandshakeVerified = !!(
        handshake &&
        handshake.installed === true &&
        handshake.patchedDu === true &&
        typeof env?.__bbsOptionalSkipCompressionHook === 'function' &&
        env.__bbsOptionalSkipCompressionHook() === true
    );

    const nativeCompressionRequestsStopped = allThreeThresholdsDisabled || realHandshakeVerified;

    return {
        mode: settings.mode,
        nativeHistoryInjectionControlled,
        nativeCompressionRequestsStopped,
        compressionStopReason: realHandshakeVerified
            ? '已检测到柏宝书侧真实补丁握手证据（__bbsCompressionHookHandshake），原生 Du() 压缩请求已停止'
            : allThreeThresholdsDisabled
                ? '柏宝书三项压缩阈值（leafBatchThreshold / resummaryThreshold / higherResummaryThreshold）均已明确关闭（<2），原生 Du() 压缩请求已停止'
                : '未检测到三项压缩阈值全部关闭，也无原插件真实握手证据；独立扩展不会静默修改原插件，原生 Du() 压缩请求仍按原阈值运行（仅正文历史注入预算受控）',
    };
}
