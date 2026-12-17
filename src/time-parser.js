/**
 * Zero-dependency Chinese Story-Time Parser & Relative Temporal Backward-Tracer (v1.0.3).
 *
 * Designed for BaiBai Book 1.3.7 (`timeStart`, `timeEnd`, `timeLabel`) and Chinese RP inputs.
 * - Parses ISO dates (`2026-04-12 21:00`), Chinese dates (`2026年4月12日`, `四月初五`, `3月中旬`),
 *   time-of-day periods (`清晨/上午/下午/傍晚/晚上/深夜/子时`), and fictional day counters (`第12天`).
 * - Resolves relative past expressions (`昨晚`, `前天晚上`, `三天前`, `上周`, `上个月`, `半个月前`)
 *   against the current story time anchor with exact calendar arithmetic (handling month/year rollovers).
 * - Explicitly ignores future expressions (`明天`, `后天`, `下周`, `下个月`) so unrelated/future queries
 *   never trigger false past recalls.
 */

const CN_DIGIT = {
    '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};

/**
 * Parse small Chinese or Arabic integer (1..999), e.g. "三" -> 3, "十二" -> 12, "二十五" -> 25.
 */
export function parseCnOrArabicInt(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    }
    if (s === '十') return 10;
    if (s.includes('百')) {
        const parts = s.split('百');
        const hundreds = parts[0] ? (CN_DIGIT[parts[0]] ?? null) : 1;
        if (hundreds === null) return null;
        const rest = parts[1] ? parseCnOrArabicInt(parts[1].replace(/^零/, '')) : 0;
        return rest === null ? null : hundreds * 100 + rest;
    }
    if (s.includes('十')) {
        const [l, r] = s.split('十');
        const tens = l ? (CN_DIGIT[l] ?? null) : 1;
        const ones = r ? (CN_DIGIT[r] ?? null) : 0;
        if (tens === null || ones === null) return null;
        return tens * 10 + ones;
    }
    if (s.length === 1 && s in CN_DIGIT) return CN_DIGIT[s];
    // Digit-by-digit (e.g. "二〇二六" -> 2026)
    let acc = 0;
    for (const ch of s) {
        if (!(ch in CN_DIGIT)) return null;
        acc = acc * 10 + CN_DIGIT[ch];
    }
    return acc;
}

export function toDayNum(year, month, day) {
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

export function fromDayNum(dayNum) {
    const d = new Date(dayNum * 86400000);
    return {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
    };
}

export function formatDayNum(dayNum) {
    const { year, month, day } = fromDayNum(dayNum);
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function daysInMonth(year, month) {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function extractPeriod(str) {
    const s = String(str ?? '');
    if (!s) return null;
    // Check explicit HH:MM first
    const hm = s.match(/(?:^|\D)([01]?\d|2[0-3]):([0-5]\d)(?:\D|$)/);
    if (hm) {
        const h = Number(hm[1]);
        if (h >= 5 && h < 12) return 'morning';
        if (h >= 12 && h < 18) return 'afternoon';
        if (h >= 18 && h < 20) return 'evening';
        return 'night';
    }
    if (/(?:昨晚|昨夜|前晚|今晚|今夜|那晚|夜里|夜晚|晚上|深夜|半夜|午夜|凌晨|子时|丑时|亥时|入夜|夜半)/.test(s)) return 'night';
    if (/(?:傍晚|黄昏|薄暮|日落|酉时|戌时)/.test(s)) return 'evening';
    if (/(?:清晨|早晨|早上|上午|黎明|拂晓|晨间|辰时|巳时|卯时)/.test(s)) return 'morning';
    if (/(?:中午|正午|午后|下午|晌午|午时|未时|申时)/.test(s)) return 'afternoon';
    return null;
}

/**
 * Parse a single story-time string into normalized day number, period, or fictional day counter.
 *
 * @param {string} raw
 * @param {number|null} [fallbackYear]
 */
export function parseStoryTime(raw, fallbackYear = null) {
    const s = String(raw ?? '').trim();
    if (!s) return null;

    const period = extractPeriod(s);

    // 1. Fictional / campaign day counter: "第12天", "第十二日", "Day 12"
    const dcMatch = s.match(/第\s*([0-9一二两三四五六七八九十百零〇]+)\s*[天日]|(?:^|\b)Day\s*(\d+)\b/i);
    const dayCounter = dcMatch ? parseCnOrArabicInt(dcMatch[1] || dcMatch[2]) : null;

    // 2. Full ISO/slash/dot date: 2026-04-12 / 2026/4/12 / 2026.04.12
    const iso = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (iso) {
        const y = Number(iso[1]);
        const m = Number(iso[2]);
        const d = Number(iso[3]);
        const dayNum = toDayNum(y, m, d);
        if (dayNum !== null) {
            return { dayNum, startDay: dayNum, endDay: dayNum, year: y, month: m, day: d, period, dayCounter, hasYear: true };
        }
    }

    // 3. Chinese full or partial date: 2026年4月12日 / 四月十二号 / 三月初五 / 3月中旬 / 3月底
    const cnFull = s.match(/(?:([0-9零〇一二三四五六七八九]{2,4})\s*年)?\s*([0-9一二三四五六七八九十]{1,2})\s*月\s*(?:初([0-9一二三四五六七八九十])|([0-9一二三四五六七八九十]{1,3})\s*[日号]|(初|上旬|中旬|下旬|底|末))?/);
    if (cnFull && cnFull[2]) {
        const parsedYear = cnFull[1] ? parseCnOrArabicInt(cnFull[1]) : null;
        const y = parsedYear && parsedYear >= 100 ? parsedYear : (fallbackYear ?? 2000);
        const m = parseCnOrArabicInt(cnFull[2]);
        if (m !== null && m >= 1 && m <= 12) {
            const explicitDayStr = cnFull[3] || cnFull[4];
            if (explicitDayStr) {
                const d = parseCnOrArabicInt(explicitDayStr);
                const dayNum = toDayNum(y, m, d);
                if (dayNum !== null) {
                    return { dayNum, startDay: dayNum, endDay: dayNum, year: y, month: m, day: d, period, dayCounter, hasYear: parsedYear !== null };
                }
            } else if (cnFull[5]) {
                const seg = cnFull[5];
                const maxD = daysInMonth(y, m);
                let d1 = 1;
                let d2 = maxD;
                if (seg === '初' || seg === '上旬') { d1 = 1; d2 = 10; }
                else if (seg === '中旬') { d1 = 11; d2 = 20; }
                else if (seg === '下旬' || seg === '底' || seg === '末') { d1 = 21; d2 = maxD; }
                const startDay = toDayNum(y, m, d1);
                const endDay = toDayNum(y, m, d2);
                if (startDay !== null && endDay !== null) {
                    return { dayNum: startDay, startDay, endDay, year: y, month: m, day: null, period, dayCounter, hasYear: parsedYear !== null };
                }
            }
        }
    }

    // 4. Short numeric MM-DD or MM/DD (only if fallbackYear is known and not part of a version/time)
    if (fallbackYear !== null) {
        const md = s.match(/(?:^|[^\d.])(\d{1,2})[-/](\d{1,2})(?:$|[^\d.:])/);
        if (md) {
            const m = Number(md[1]);
            const d = Number(md[2]);
            const dayNum = toDayNum(fallbackYear, m, d);
            if (dayNum !== null) {
                return { dayNum, startDay: dayNum, endDay: dayNum, year: fallbackYear, month: m, day: d, period, dayCounter, hasYear: false };
            }
        }
    }

    if (dayCounter !== null || period !== null) {
        return { dayNum: null, startDay: null, endDay: null, year: null, month: null, day: null, period, dayCounter, hasYear: false };
    }
    return null;
}

/**
 * Parse a floor's time metadata into a normalized interval for indexing.
 */
export function parseDocTimeRange(timeStart, timeEnd, timeLabel, fallbackYear = null) {
    const pStart = parseStoryTime(timeStart, fallbackYear);
    const yr = pStart?.hasYear ? pStart.year : fallbackYear;
    const pEnd = parseStoryTime(timeEnd, yr);
    const yr2 = pEnd?.hasYear ? pEnd.year : yr;
    const pLabel = parseStoryTime(timeLabel, yr2);

    const parsedList = [pStart, pEnd, pLabel].filter(Boolean);
    if (parsedList.length === 0) return null;

    const startDays = parsedList.map(p => p.startDay).filter(v => v !== null);
    const endDays = parsedList.map(p => p.endDay).filter(v => v !== null);
    const dayCounters = parsedList.map(p => p.dayCounter).filter(v => v !== null);
    const periods = Array.from(new Set(parsedList.map(p => p.period).filter(Boolean)));
    const year = parsedList.find(p => p.hasYear)?.year ?? null;

    return {
        startDay: startDays.length ? Math.min(...startDays) : null,
        endDay: endDays.length ? Math.max(...endDays) : null,
        dayCounterStart: dayCounters.length ? Math.min(...dayCounters) : null,
        dayCounterEnd: dayCounters.length ? Math.max(...dayCounters) : null,
        periods,
        year,
    };
}

/**
 * Extract concrete past temporal targets from user query using `currentStoryTime` as anchor.
 * Explicitly ignores future-only words ("明天", "后天", "下周", "下个月").
 *
 * Returns array of target descriptors:
 *   { startDay, endDay, exactDay, dayCounter, period, label, specificity }
 * where `specificity`: 'exact' | 'window' | 'broad'
 */
export function extractQueryTimeTargets(queryText, currentStoryTime = '') {
    const q = String(queryText ?? '').trim();
    if (!q) return [];

    // Guard: ignore pure future references unless query also explicitly mentions a past date
    const anchor = parseStoryTime(currentStoryTime);
    const curDay = anchor?.endDay ?? anchor?.dayNum ?? null;
    const curYear = anchor?.year ?? null;
    const curDayCounter = anchor?.dayCounter ?? null;

    const targets = [];
    const seen = new Set();
    const pushTarget = t => {
        const key = `${t.startDay}|${t.endDay}|${t.dayCounter ?? ''}|${t.period ?? ''}`;
        if (seen.has(key)) return;
        seen.add(key);
        targets.push(t);
    };

    const qPeriod = extractPeriod(q);

    // 1. Relative past day expressions (require current story day anchor!)
    if (curDay !== null) {
        if (/(?:昨晚|昨天晚上|昨夜|昨日晚)/.test(q)) {
            pushTarget({
                startDay: curDay - 1,
                endDay: curDay - 1,
                exactDay: curDay - 1,
                dayCounter: null,
                period: 'night',
                label: `昨晚(${formatDayNum(curDay - 1)})`,
                specificity: 'exact',
            });
        } else if (/(?:昨天|昨日)/.test(q)) {
            pushTarget({
                startDay: curDay - 1,
                endDay: curDay - 1,
                exactDay: curDay - 1,
                dayCounter: null,
                period: qPeriod,
                label: `昨天(${formatDayNum(curDay - 1)})`,
                specificity: 'exact',
            });
        }

        if (/(?:前晚|前天晚上|前夜)/.test(q)) {
            pushTarget({
                startDay: curDay - 2,
                endDay: curDay - 2,
                exactDay: curDay - 2,
                dayCounter: null,
                period: 'night',
                label: `前天晚上(${formatDayNum(curDay - 2)})`,
                specificity: 'exact',
            });
        } else if (/(?:大前天|大前日)/.test(q)) {
            pushTarget({
                startDay: curDay - 3,
                endDay: curDay - 3,
                exactDay: curDay - 3,
                dayCounter: null,
                period: qPeriod,
                label: `大前天(${formatDayNum(curDay - 3)})`,
                specificity: 'exact',
            });
        } else if (/(?:前天|前日)/.test(q)) {
            pushTarget({
                startDay: curDay - 2,
                endDay: curDay - 2,
                exactDay: curDay - 2,
                dayCounter: null,
                period: qPeriod,
                label: `前天(${formatDayNum(curDay - 2)})`,
                specificity: 'exact',
            });
        }

        // "N天前" / "N日前" / "半个月前"
        const nDaysRe = /([0-9一二两三四五六七八九十百]+)\s*[天日]\s*(?:前|之前|以前)/g;
        let m;
        while ((m = nDaysRe.exec(q)) !== null) {
            const n = parseCnOrArabicInt(m[1]);
            if (n !== null && n >= 1 && n <= 365) {
                const target = curDay - n;
                // Allow ±1 day tolerance for natural human recall while giving exactDay bonus
                pushTarget({
                    startDay: target - 1,
                    endDay: target + 1,
                    exactDay: target,
                    dayCounter: null,
                    period: qPeriod,
                    label: `${n}天前(${formatDayNum(target)})`,
                    specificity: 'exact',
                });
            }
        }

        if (/半个?月(?:前|之前|以前)/.test(q)) {
            const target = curDay - 15;
            pushTarget({
                startDay: target - 3,
                endDay: target + 3,
                exactDay: target,
                dayCounter: null,
                period: qPeriod,
                label: `半个月前(${formatDayNum(target)})`,
                specificity: 'window',
            });
        }

        if (/(?:上周|上星期|上礼拜)/.test(q)) {
            pushTarget({
                startDay: curDay - 10,
                endDay: curDay - 4,
                exactDay: curDay - 7,
                dayCounter: null,
                period: qPeriod,
                label: `上周(${formatDayNum(curDay - 10)}~${formatDayNum(curDay - 4)})`,
                specificity: 'window',
            });
        }

        if (/(?:上个月|上月)/.test(q) && curYear !== null && anchor?.month) {
            const prevYear = anchor.month === 1 ? curYear - 1 : curYear;
            const prevMonth = anchor.month === 1 ? 12 : anchor.month - 1;
            const sDay = toDayNum(prevYear, prevMonth, 1);
            const eDay = toDayNum(prevYear, prevMonth, daysInMonth(prevYear, prevMonth));
            if (sDay !== null && eDay !== null) {
                pushTarget({
                    startDay: sDay,
                    endDay: eDay,
                    exactDay: null,
                    dayCounter: null,
                    period: qPeriod,
                    label: `上个月(${prevYear}-${String(prevMonth).padStart(2, '0')})`,
                    specificity: 'broad',
                });
            }
        }

        if (/(?:几天前|前几天|前阵子)/.test(q)) {
            pushTarget({
                startDay: curDay - 7,
                endDay: curDay - 2,
                exactDay: null,
                dayCounter: null,
                period: qPeriod,
                label: `前几天(${formatDayNum(curDay - 7)}~${formatDayNum(curDay - 2)})`,
                specificity: 'window',
            });
        }

        // "N天前" on fictional dayCounter anchor
    } else if (curDayCounter !== null) {
        const nDaysRe = /([0-9一二两三四五六七八九十百]+)\s*[天日]\s*(?:前|之前|以前)/;
        const m = q.match(nDaysRe);
        if (m) {
            const n = parseCnOrArabicInt(m[1]);
            if (n !== null && n >= 1 && curDayCounter - n >= 1) {
                const dc = curDayCounter - n;
                pushTarget({
                    startDay: null,
                    endDay: null,
                    exactDay: null,
                    dayCounter: dc,
                    period: qPeriod,
                    label: `${n}天前(第${dc}天)`,
                    specificity: 'exact',
                });
            }
        }
    }

    // 2. Explicit absolute date or fictional day counter in query (e.g. "4月5日", "三月初", "第3天")
    //    Skip if query is purely talking about future ("明天/后天/下周") without an explicit date
    const explicit = parseStoryTime(q, curYear);
    if (explicit) {
        if (explicit.startDay !== null && explicit.endDay !== null) {
            let sDay = explicit.startDay;
            let eDay = explicit.endDay;
            // If user omitted year and the parsed date is in the future relative to curDay, assume previous year
            if (!explicit.hasYear && curDay !== null && curYear !== null && sDay > curDay + 1) {
                const prevS = toDayNum(curYear - 1, explicit.month, explicit.day ?? 1);
                const prevE = toDayNum(curYear - 1, explicit.month, explicit.day ?? daysInMonth(curYear - 1, explicit.month));
                if (prevS !== null && prevE !== null) {
                    sDay = prevS;
                    eDay = prevE;
                }
            }
            // Ignore explicit future dates beyond current story time
            if (curDay === null || sDay <= curDay) {
                pushTarget({
                    startDay: sDay,
                    endDay: eDay,
                    exactDay: sDay === eDay ? sDay : null,
                    dayCounter: null,
                    period: explicit.period ?? qPeriod,
                    label: sDay === eDay ? formatDayNum(sDay) : `${formatDayNum(sDay)}~${formatDayNum(eDay)}`,
                    specificity: sDay === eDay ? 'exact' : 'window',
                });
            }
        } else if (explicit.dayCounter !== null) {
            if (curDayCounter === null || explicit.dayCounter <= curDayCounter) {
                pushTarget({
                    startDay: null,
                    endDay: null,
                    exactDay: null,
                    dayCounter: explicit.dayCounter,
                    period: explicit.period ?? qPeriod,
                    label: `第${explicit.dayCounter}天`,
                    specificity: 'exact',
                });
            }
        }
    }

    return targets;
}

/**
 * Score how well a document's indexed `timeRange` matches a list of query `timeTargets`.
 * Returns `{ matched: boolean, score: number, label: string, exact: boolean }`.
 */
export function matchDocTimeTargets(docTimeRange, timeTargets) {
    if (!docTimeRange || !Array.isArray(timeTargets) || timeTargets.length === 0) {
        return { matched: false, score: 0, label: '', exact: false };
    }

    let best = { matched: false, score: 0, label: '', exact: false };

    for (const t of timeTargets) {
        // 1. Fictional dayCounter match
        if (t.dayCounter !== null && docTimeRange.dayCounterStart !== null) {
            const dStart = docTimeRange.dayCounterStart;
            const dEnd = docTimeRange.dayCounterEnd ?? dStart;
            if (t.dayCounter >= dStart && t.dayCounter <= dEnd) {
                let s = 4.6;
                if (t.period && docTimeRange.periods.includes(t.period)) s += 1.4;
                if (s > best.score) best = { matched: true, score: s, label: t.label, exact: true };
            }
            continue;
        }

        // 2. Calendar day interval overlap check
        if (t.startDay === null || t.endDay === null || docTimeRange.startDay === null) continue;
        const dStart = docTimeRange.startDay;
        const dEnd = docTimeRange.endDay ?? dStart;
        const overlaps = dStart <= t.endDay && dEnd >= t.startDay;
        if (!overlaps) continue;

        const hitsExactDay = t.exactDay !== null && t.exactDay >= dStart && t.exactDay <= dEnd;
        let s = hitsExactDay ? 4.8 : (t.specificity === 'exact' ? 2.6 : (t.specificity === 'window' ? 2.4 : 1.7));

        if (t.period) {
            if (docTimeRange.periods.includes(t.period)) {
                s += 1.6; // Strong boost when period (e.g. night) matches "昨晚/前天晚上"
            } else if (docTimeRange.periods.length > 0) {
                s -= 0.7; // Mild penalty when doc explicitly happened at a different period (e.g. morning vs night)
            }
        }

        if (s > best.score) {
            best = { matched: true, score: s, label: t.label, exact: hitsExactDay };
        }
    }

    return best;
}
