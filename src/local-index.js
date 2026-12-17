import { fnv1aHash, isAiFloorMessage } from './host-adapter.js';
import { extractEntities, parseAliasMap, tokenizeChinese } from './chinese-nlp.js';
import { parseDocTimeRange } from './time-parser.js';
import { estimateTokens } from './token-estimator.js';

/**
 * Task 2: Chat/Branch/Floor/Swipe/Revision-isolated incremental local index.
 *
 * Design guarantees:
 * - Strictly read-only on chat messages and `extra.bbs_leaf`.
 * - Isolated per `scopeKey` (character/group + chatId + parent branch + root signature).
 * - Each indexed document is keyed by `floor:<index>` (or `imported:<id>`) and stores
 *   `(leafId, swipeId, contentHash, revision)` for O(changed) incremental updates.
 * - Handles deletion, editing, swipe/regenerate, chat switch, imported ranges, gaps,
 *   and async build races via monotonic `syncVersion`.
 * - Time-sliced async sync limits main-thread blocking.
 * - Fully rebuildable (`clearScope`, `clearAll`, `rebuildSync`).
 * - Never persists raw chat text to localStorage (in-memory only; rebuildable on demand).
 */

function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function yieldMacrotask(ms = 0) {
    return new Promise(resolve => {
        if (typeof setTimeout === 'function') {
            setTimeout(resolve, ms);
        } else {
            Promise.resolve().then(resolve);
        }
    });
}

function createEmptyScopeIndex(scopeKey) {
    return {
        scopeKey,
        lastRevision: null,
        lastChatLength: 0,
        lastAliasHash: '',
        builtAt: 0,
        docs: new Map(),         // docKey -> DocRecord
        postings: new Map(),     // term -> Map<docKey, tf>
        entityPostings: new Map(), // entityLower -> Set<docKey>
        timePostings: new Map(), // dayNum -> Set<docKey> (O(1) calendar day lookup)
        dayCounterPostings: new Map(), // dayCounter -> Set<docKey> (fictional day lookup)
        latestStoryYear: null,
        missingFloors: [],       // AI floors without valid leaf and not covered by imported range
        totalDocLen: 0,
        avgDocLen: 0,
        knownTerms: new Set(),
        stats: {
            totalSyncs: 0,
            incrementalUpdates: 0,
            fullRebuilds: 0,
            lastBuildMs: 0,
        },
    };
}

export class LocalMemoryIndex {
    constructor(hostAdapter, options = {}) {
        this.adapter = hostAdapter;
        this.chunkSize = options.chunkSize ?? 32;
        this.yieldMs = options.yieldMs ?? 4;
        this.sliceBudgetMs = options.sliceBudgetMs ?? 8;
        this.scopes = new Map(); // scopeKey -> ScopeIndex
        this.syncCounter = 0;    // Monotonic token to prevent async race overwrites
        this.activeSyncVersionByScope = new Map();
    }

    getScope(scopeKey) {
        if (!scopeKey) return null;
        return this.scopes.get(scopeKey) ?? null;
    }

    clearScope(scopeKey) {
        if (!scopeKey) return;
        this.scopes.delete(scopeKey);
        this.activeSyncVersionByScope.delete(scopeKey);
    }

    clearAll() {
        this.scopes.clear();
        this.activeSyncVersionByScope.clear();
    }

    _removeDoc(scope, docKey) {
        const old = scope.docs.get(docKey);
        if (!old) return;
        scope.totalDocLen = Math.max(0, scope.totalDocLen - old.termCount);
        for (const [term] of old.tfMap.entries()) {
            const p = scope.postings.get(term);
            if (p) {
                p.delete(docKey);
                if (p.size === 0) scope.postings.delete(term);
            }
        }
        for (const ent of old.entities) {
            const key = ent.toLowerCase();
            const set = scope.entityPostings.get(key);
            if (set) {
                set.delete(docKey);
                if (set.size === 0) scope.entityPostings.delete(key);
            }
        }
        if (old.timeRange) {
            if (old.timeRange.startDay !== null && old.timeRange.endDay !== null) {
                const spanEnd = Math.min(old.timeRange.endDay, old.timeRange.startDay + 60);
                for (let d = old.timeRange.startDay; d <= spanEnd; d++) {
                    const set = scope.timePostings.get(d);
                    if (set) {
                        set.delete(docKey);
                        if (set.size === 0) scope.timePostings.delete(d);
                    }
                }
            }
            if (old.timeRange.dayCounterStart !== null) {
                const cEnd = Math.min(old.timeRange.dayCounterEnd ?? old.timeRange.dayCounterStart, old.timeRange.dayCounterStart + 30);
                for (let c = old.timeRange.dayCounterStart; c <= cEnd; c++) {
                    const set = scope.dayCounterPostings.get(c);
                    if (set) {
                        set.delete(docKey);
                        if (set.size === 0) scope.dayCounterPostings.delete(c);
                    }
                }
            }
        }
        scope.docs.delete(docKey);
    }

    _upsertDoc(scope, docKey, record) {
        if (scope.docs.has(docKey)) {
            this._removeDoc(scope, docKey);
        }
        scope.docs.set(docKey, record);
        scope.totalDocLen += record.termCount;
        for (const [term, tf] of record.tfMap.entries()) {
            let p = scope.postings.get(term);
            if (!p) {
                p = new Map();
                scope.postings.set(term, p);
            }
            p.set(docKey, tf);
        }
        for (const ent of record.entities) {
            const key = ent.toLowerCase();
            let set = scope.entityPostings.get(key);
            if (!set) {
                set = new Set();
                scope.entityPostings.set(key, set);
            }
            set.add(docKey);
            scope.knownTerms.add(ent);
        }
        if (record.timeRange) {
            if (record.timeRange.year !== null) {
                scope.latestStoryYear = record.timeRange.year;
            }
            if (record.timeRange.startDay !== null && record.timeRange.endDay !== null) {
                const spanEnd = Math.min(record.timeRange.endDay, record.timeRange.startDay + 60);
                for (let d = record.timeRange.startDay; d <= spanEnd; d++) {
                    let set = scope.timePostings.get(d);
                    if (!set) {
                        set = new Set();
                        scope.timePostings.set(d, set);
                    }
                    set.add(docKey);
                }
            }
            if (record.timeRange.dayCounterStart !== null) {
                const cEnd = Math.min(record.timeRange.dayCounterEnd ?? record.timeRange.dayCounterStart, record.timeRange.dayCounterStart + 30);
                for (let c = record.timeRange.dayCounterStart; c <= cEnd; c++) {
                    let set = scope.dayCounterPostings.get(c);
                    if (!set) {
                        set = new Set();
                        scope.dayCounterPostings.set(c, set);
                    }
                    set.add(docKey);
                }
            }
        }
    }

    _buildDocRecord({ docKey, kind, floor, floorStart, floorEnd, leafId, swipeId, text, delta, timeStart, timeEnd, timeLabel, createdAt, contentHash, aliasMap, knownTerms, fallbackYear = null }) {
        const entities = extractEntities(text, delta, aliasMap);
        const tokens = tokenizeChinese(text, { aliasMap, knownTerms });
        const timeRange = parseDocTimeRange(timeStart, timeEnd, timeLabel, fallbackYear);
        const tfMap = new Map();
        for (const t of tokens) {
            tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
        }
        // Boost structured entities into term frequencies so exact entity queries score strongly
        for (const ent of entities) {
            const k = ent.toLowerCase();
            tfMap.set(k, (tfMap.get(k) ?? 0) + 1);
        }
        return {
            docKey,
            kind,             // 'floor' | 'imported'
            floor,            // numeric floor index (or floorEnd for imported)
            floorStart,
            floorEnd,
            leafId,
            swipeId,
            text,
            delta: delta ?? null,
            timeStart: timeStart ?? null,
            timeEnd: timeEnd ?? null,
            timeLabel: timeLabel ?? null,
            timeRange,
            createdAt: createdAt ?? 0,
            contentHash,
            entities,
            tfMap,
            termCount: tokens.length + entities.length,
            estimatedTokens: estimateTokens(text),
        };
    }

    /**
     * Incrementally synchronize the current chat's index.
     * Supports both synchronous (for tight tests) and async time-sliced execution.
     */
    async syncCurrentChat({ aliasText = '', forceRebuild = false, asyncSlice = true } = {}) {
        const ctx = this.adapter.getContext();
        const scopeKey = this.adapter.getChatScopeKey();
        if (!ctx || !scopeKey) return null;

        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        const syncToken = ++this.syncCounter;
        this.activeSyncVersionByScope.set(scopeKey, syncToken);

        const t0 = nowMs();
        const aliasHash = fnv1aHash(aliasText);
        let scope = this.scopes.get(scopeKey);
        const isRebuild = forceRebuild || !scope || scope.lastAliasHash !== aliasHash;
        if (isRebuild) {
            scope = createEmptyScopeIndex(scopeKey);
            scope.lastAliasHash = aliasHash;
            this.scopes.set(scopeKey, scope);
        }

        const aliasMap = parseAliasMap(aliasText);
        const importedRanges = this.adapter.getImportedRanges();
        const isInImported = idx => importedRanges.some(r => idx >= r.start && idx <= r.end);

        const activeKeys = new Set();
        const missingFloors = [];
        let changedCount = 0;

        // 1. Index imported ranges (if any)
        for (const imp of importedRanges) {
            if (!imp.text || !imp.text.trim()) continue;
            const docKey = `imported:${imp.id}`;
            activeKeys.add(docKey);
            const contentHash = fnv1aHash(`imp|${imp.start}|${imp.end}|${imp.text}`);
            const existing = scope.docs.get(docKey);
            if (!existing || existing.contentHash !== contentHash) {
                const rec = this._buildDocRecord({
                    docKey,
                    kind: 'imported',
                    floor: imp.end,
                    floorStart: imp.start,
                    floorEnd: imp.end,
                    leafId: imp.id,
                    swipeId: 0,
                    text: imp.text,
                    delta: null,
                    timeStart: imp.timeStart,
                    timeEnd: imp.timeEnd,
                    timeLabel: imp.timeLabel,
                    createdAt: imp.createdAt,
                    contentHash,
                    aliasMap,
                    knownTerms: scope.knownTerms,
                    fallbackYear: scope.latestStoryYear,
                });
                this._upsertDoc(scope, docKey, rec);
                changedCount++;
            }
        }

        // 2. Scan chat floors in time-sliced chunks, always preferring STBaiBaiBook.getFloor(i)
        const totalFloors = chat.length;
        let sliceStart = nowMs();

        for (let i = 0; i < totalFloors; i++) {
            // Abort if a newer sync started or chat switched mid-flight (async race guard)
            if (this.activeSyncVersionByScope.get(scopeKey) !== syncToken) {
                return null;
            }
            if (this.adapter.getChatScopeKey() !== scopeKey) {
                return null;
            }

            if (isInImported(i)) continue;
            const msg = chat[i];
            if (!msg || msg.extra?.bbs_omit) continue;

            if (isAiFloorMessage(msg)) {
                const floorMem = this.adapter.readFloorMemory(i);
                if (!floorMem || !floorMem.valid || !floorMem.summary || !floorMem.summary.trim()) {
                    missingFloors.push(i);
                } else {
                    const docKey = `floor:${i}`;
                    activeKeys.add(docKey);
                    const deltaSig = floorMem.delta ? JSON.stringify(floorMem.delta) : '';
                    const contentHash = fnv1aHash(
                        `${floorMem.id}|${floorMem.swipeId}|${floorMem.timeStart ?? ''}|${floorMem.timeEnd ?? ''}|${floorMem.timeLabel ?? ''}|${deltaSig}|${floorMem.summary}`,
                    );
                    const existing = scope.docs.get(docKey);
                    if (
                        !existing ||
                        existing.contentHash !== contentHash ||
                        existing.swipeId !== floorMem.swipeId ||
                        existing.leafId !== floorMem.id
                    ) {
                        const rec = this._buildDocRecord({
                            docKey,
                            kind: 'floor',
                            floor: i,
                            floorStart: i,
                            floorEnd: i,
                            leafId: floorMem.id,
                            swipeId: floorMem.swipeId,
                            text: floorMem.summary,
                            delta: floorMem.delta,
                            timeStart: floorMem.timeStart,
                            timeEnd: floorMem.timeEnd,
                            timeLabel: floorMem.timeLabel,
                            createdAt: floorMem.createdAt,
                            contentHash,
                            aliasMap,
                            knownTerms: scope.knownTerms,
                        });
                        this._upsertDoc(scope, docKey, rec);
                        changedCount++;
                    }
                }
            }

            if (asyncSlice && i > 0 && i % this.chunkSize === 0 && (nowMs() - sliceStart) >= this.sliceBudgetMs) {
                await yieldMacrotask(this.yieldMs);
                sliceStart = nowMs();
            }
        }

        // Re-verify race guard before committing removals
        if (this.activeSyncVersionByScope.get(scopeKey) !== syncToken || this.adapter.getChatScopeKey() !== scopeKey) {
            return null;
        }

        // 3. Remove deleted / invalidated / swiped-away / omitted docs
        for (const docKey of [...scope.docs.keys()]) {
            if (!activeKeys.has(docKey)) {
                this._removeDoc(scope, docKey);
                changedCount++;
            }
        }

        scope.missingFloors = missingFloors;
        scope.lastChatLength = totalFloors;
        scope.lastRevision = this.adapter.getRevision();
        scope.avgDocLen = scope.docs.size > 0 ? scope.totalDocLen / scope.docs.size : 0;
        scope.builtAt = Date.now();
        scope.stats.totalSyncs += 1;
        if (isRebuild) scope.stats.fullRebuilds += 1;
        else if (changedCount > 0) scope.stats.incrementalUpdates += 1;
        scope.stats.lastBuildMs = Math.max(0, nowMs() - t0);

        return scope;
    }
}
