/**
 * Shared Bottle Matching Utility
 * Used across Incoming, Shreno Incoming, and Dispatch Excel importers.
 */

const UNIT_TOKENS = new Set(['ML', 'GM', 'G', 'OZ', 'MM', 'KG', 'LTR', 'L', 'PCS']);

/**
 * Basic normalization preserving existing exact-match behaviour:
 * uppercase, trim, collapse spaces, normalize ROLL ON / ROLL-ON.
 */
const normalizeBottleForMatching = (str) => {
    if (!str) return '';
    return String(str)
        .trim()
        .replace(/\s+/g, ' ')
        .toUpperCase()
        .replace(/\bROLL\s+ON\b/g, 'ROLLON')
        .replace(/\bROLL-ON\b/g, 'ROLLON');
};

/**
 * Levenshtein distance between two strings.
 */
const levenshteinDistance = (str1, str2) => {
    const len1 = str1.length;
    const len2 = str2.length;
    const matrix = Array(len2 + 1).fill(null).map(() => Array(len1 + 1).fill(0));

    for (let i = 0; i <= len1; i++) matrix[0][i] = i;
    for (let j = 0; j <= len2; j++) matrix[j][0] = j;

    for (let j = 1; j <= len2; j++) {
        for (let i = 1; i <= len1; i++) {
            const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
            matrix[j][i] = Math.min(
                matrix[j][i - 1] + 1,
                matrix[j - 1][i] + 1,
                matrix[j - 1][i - 1] + indicator
            );
        }
    }

    return matrix[len2][len1];
};

/**
 * Calculate similarity score (0-1) between two strings.
 */
const getSimilarityScore = (str1, str2) => {
    const maxLen = Math.max(str1.length, str2.length);
    if (maxLen === 0) return 1.0;
    const distance = levenshteinDistance(str1, str2);
    return 1 - (distance / maxLen);
};

/**
 * Alphanumeric-only normalization.
 */
const normalizeBottle = (str) => {
    if (!str) return '';
    return String(str).toUpperCase().replace(/[^A-Z0-9]/g, '');
};

/**
 * Extract normalized bracket contents and outside-bracket separator-normalized text.
 * Treats -, _, ., / and whitespace as the same single separator and removes spaces next to brackets.
 */
const splitBracketsAndNormalize = (str) => {
    let raw = String(str || '').toUpperCase().trim();
    raw = raw.replace(/\s*([()[\]{}])\s*/g, '$1');

    const brackets = [];
    const outside = raw.replace(/\(([^()]*)\)|\[([^\[\]]*)\]/g, (_, p1, p2) => {
        const inner = (p1 !== undefined ? p1 : p2 || '')
            .replace(/[-_./\s]+/g, ' ')
            .trim();
        if (inner) {
            brackets.push(inner.replace(/\s+/g, ''));
        } else {
            brackets.push('');
        }
        return ' ';
    });

    const outsideSpaced = outside
        .replace(/[-_./]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const compactKey = outsideSpaced.replace(/\s+/g, '') + brackets.map(b => `(${b})`).join('');

    return { outsideSpaced, brackets, compactKey };
};

/**
 * Tokenize outside text into numbers, measurement units, alphanumeric codes, and alphabetic words.
 * Also collects all numeric digits across outside text and brackets for strict safety checks.
 */
const buildTokenProfile = (str) => {
    const { outsideSpaced, brackets, compactKey } = splitBracketsAndNormalize(str);
    const rawTokens = outsideSpaced ? outsideSpaced.split(' ').filter(Boolean) : [];

    const expandedTokens = [];
    for (const tok of rawTokens) {
        // Split leading digits + trailing letters (e.g. 50ML -> 50, ML; 24OZ -> 24, OZ; 3WICK -> 3, WICK)
        // Keeps letter-first codes like T11FC, WB500, TH7HG intact.
        const splitMatch = tok.match(/^(\d+(?:\.\d+)?)([A-Z]+)$/);
        if (splitMatch) {
            expandedTokens.push(splitMatch[1], splitMatch[2]);
        } else {
            expandedTokens.push(tok);
        }
    }

    const numbers = [];
    const units = [];
    const codes = [];
    const rawWords = [];

    for (const tok of expandedTokens) {
        if (/^\d+(?:\.\d+)?$/.test(tok)) {
            numbers.push(tok);
        } else if (UNIT_TOKENS.has(tok)) {
            units.push(tok);
        } else if (/[A-Z]/.test(tok) && /\d/.test(tok)) {
            codes.push(tok);
        } else if (/^[A-Z]+$/.test(tok)) {
            rawWords.push(tok);
        } else if (tok) {
            codes.push(tok);
        }
    }

    // Fold standalone stray "S" following a word of length >= 3 (e.g. SINGLE S PREMIUM -> SINGLE PREMIUM)
    const words = [];
    for (let i = 0; i < rawWords.length; i++) {
        if (rawWords[i] === 'S' && words.length > 0 && words[words.length - 1].length >= 3) {
            continue;
        }
        words.push(rawWords[i]);
    }

    return {
        outsideSpaced,
        brackets,
        compactKey,
        numbers,
        units,
        codes,
        words
    };
};

const arraysEqual = (a, b) => a.length === b.length && a.every((v, idx) => v === b[idx]);

const passesStrictSafety = (pA, pB, { allowCompactCodeJoin = false } = {}) => {
    if (!arraysEqual(pA.brackets, pB.brackets)) return false;

    if (allowCompactCodeJoin) {
        // When compactKey matches, every alphanumeric character (including unit letters and digits) is identical
        const dA = pA.compactKey.replace(/[^0-9]/g, '');
        const dB = pB.compactKey.replace(/[^0-9]/g, '');
        if (dA !== dB) return false;
        return true;
    }

    if (!arraysEqual(pA.units, pB.units)) return false;
    if (!arraysEqual(pA.numbers, pB.numbers)) return false;
    if (!arraysEqual(pA.codes, pB.codes)) return false;
    return true;
};

const isPluralOrStraySEqual = (wA, wB) => {
    if (wA === wB) return true;
    if (wA.length >= 3 && !wB.endsWith('SS') && `${wA}S` === wB) return true;
    if (wB.length >= 3 && !wA.endsWith('SS') && `${wB}S` === wA) return true;
    return false;
};

const getBottleDisplayName = (bottle) => bottle.plainBottleName || bottle.bottleName || '';

const getPrimaryNamesForBottle = (bottle) => {
    const names = [];
    const seen = new Set();
    const pushName = (val) => {
        if (!val) return;
        const s = String(val).trim();
        if (s && !seen.has(s)) {
            seen.add(s);
            names.push(s);
        }
    };
    pushName(bottle.plainBottleName);
    pushName(bottle.bottleName);
    if (Array.isArray(bottle.rawBottleNames)) {
        bottle.rawBottleNames.forEach(pushName);
    } else if (Array.isArray(bottle.bottleNames)) {
        // When expandBottleWithAliases isn't distinguished by rawBottleNames, still check stored names
        bottle.bottleNames.forEach(pushName);
    }
    return names;
};

const getExactNamesForBottle = (bottle) => {
    return (bottle.bottleNames && bottle.bottleNames.length > 0)
        ? bottle.bottleNames
        : [bottle.bottleName, bottle.plainBottleName].filter(Boolean);
};

/**
 * Shared tolerant bottle matching across Incoming, Shreno Incoming, and Dispatch Excel imports.
 *
 * Stages:
 * 1. Existing exact match (case-insensitive, trimmed, collapsed spaces, aliases) -> EXACT
 * 2. Normalised exact match (separators -_./spaces equivalent, no spaces next to brackets, missing spaces/hyphens ignored) -> NORMALIZED
 * 3. Strict tolerant match (plural/stray S, or max 1-letter edit in a word >= 5 letters and max 1 in whole name) -> PLURAL_S / FUZZY_TYPO
 *    Rejects numeric/unit/bracket/code mismatches and marks multiple matches as ambiguous.
 */
const matchBottleNameFromMaster = (excelText, allBottles) => {
    if (!excelText || !Array.isArray(allBottles) || allBottles.length === 0) {
        return {
            bottleName: 'MISSING',
            plainBottleName: null,
            bottleId: null,
            matchedBottle: null,
            unmatched: true,
            ambiguous: false,
            ambiguousCandidates: [],
            isFuzzy: false,
            matchMethod: 'NONE',
            matchNote: null,
            suggestedBottles: [],
            suggestion: null
        };
    }

    const searchText = String(excelText).trim();
    const normalizedSearch = normalizeBottleForMatching(searchText);

    // Stage 1: Existing exact match (trimmed, collapsed spaces, uppercase, including aliases)
    for (const bottle of allBottles) {
        const namesToCheck = getExactNamesForBottle(bottle);
        for (const name of namesToCheck) {
            if (normalizeBottleForMatching(name) === normalizedSearch) {
                return {
                    bottleName: bottle.bottleName,
                    plainBottleName: getBottleDisplayName(bottle),
                    bottleId: bottle._id ? String(bottle._id) : null,
                    matchedBottle: bottle,
                    unmatched: false,
                    ambiguous: false,
                    ambiguousCandidates: [],
                    isFuzzy: false,
                    matchMethod: 'EXACT',
                    matchNote: null,
                    suggestedBottles: [],
                    suggestion: null
                };
            }
        }
    }

    const searchProfile = buildTokenProfile(searchText);

    // Stage 2: Normalised exact match (same compactKey and strict safety)
    const normalizedCandidates = [];
    const seenNormIds = new Set();
    for (const bottle of allBottles) {
        const bKey = bottle._id ? String(bottle._id) : getBottleDisplayName(bottle);
        if (seenNormIds.has(bKey)) continue;
        const primaryNames = getPrimaryNamesForBottle(bottle);
        for (const name of primaryNames) {
            const masterProfile = buildTokenProfile(name);
            if (
                masterProfile.compactKey &&
                masterProfile.compactKey === searchProfile.compactKey &&
                passesStrictSafety(searchProfile, masterProfile, { allowCompactCodeJoin: true })
            ) {
                seenNormIds.add(bKey);
                normalizedCandidates.push({ bottle, displayName: getBottleDisplayName(bottle) });
                break;
            }
        }
    }

    if (normalizedCandidates.length === 1) {
        const { bottle, displayName } = normalizedCandidates[0];
        return {
            bottleName: bottle.bottleName,
            plainBottleName: displayName,
            bottleId: bottle._id ? String(bottle._id) : null,
            matchedBottle: bottle,
            unmatched: false,
            ambiguous: false,
            ambiguousCandidates: [],
            isFuzzy: false,
            matchMethod: 'NORMALIZED',
            matchNote: null,
            suggestedBottles: [],
            suggestion: null
        };
    }

    if (normalizedCandidates.length > 1) {
        const candNames = normalizedCandidates.map(c => c.displayName);
        return {
            bottleName: 'MISSING',
            plainBottleName: null,
            bottleId: null,
            matchedBottle: null,
            unmatched: true,
            ambiguous: true,
            ambiguousCandidates: candNames,
            isFuzzy: false,
            matchMethod: 'AMBIGUOUS',
            matchNote: null,
            suggestedBottles: normalizedCandidates.map(c => ({
                bottleName: c.bottle.bottleName,
                plainBottleName: c.displayName,
                similarity: 1.0
            })),
            suggestion: `bottle name is ambiguous: ${candNames.join(', ')}`
        };
    }

    // Stage 3: Strict tolerant match (plural / stray S / at most one 1-letter typo in a word >= 5 chars)
    const tolerantCandidates = [];
    const seenTolIds = new Set();

    for (const bottle of allBottles) {
        const bKey = bottle._id ? String(bottle._id) : getBottleDisplayName(bottle);
        if (seenTolIds.has(bKey)) continue;

        const primaryNames = getPrimaryNamesForBottle(bottle);
        let bestForBottle = null;

        for (const name of primaryNames) {
            const masterProfile = buildTokenProfile(name);
            if (!passesStrictSafety(searchProfile, masterProfile, { allowCompactCodeJoin: false })) {
                continue;
            }

            if (searchProfile.words.length !== masterProfile.words.length) {
                continue;
            }

            let spellingEdits = 0;
            let pluralFolded = false;
            let valid = true;

            for (let i = 0; i < searchProfile.words.length; i++) {
                const ew = searchProfile.words[i];
                const mw = masterProfile.words[i];
                if (ew === mw) continue;

                if (isPluralOrStraySEqual(ew, mw)) {
                    pluralFolded = true;
                    continue;
                }

                // Allow at most 1 edit on a word with >= 5 letters, and at most 1 edit in the whole name
                if (Math.max(ew.length, mw.length) >= 5 && Math.min(ew.length, mw.length) >= 4) {
                    const dist = levenshteinDistance(ew, mw);
                    if (dist === 1) {
                        spellingEdits += 1;
                        if (spellingEdits > 1) {
                            valid = false;
                            break;
                        }
                        continue;
                    }
                }

                valid = false;
                break;
            }

            if (valid) {
                const candidate = {
                    bottle,
                    displayName: getBottleDisplayName(bottle),
                    spellingEdits,
                    pluralFolded
                };
                if (!bestForBottle || candidate.spellingEdits < bestForBottle.spellingEdits) {
                    bestForBottle = candidate;
                }
            }
        }

        if (bestForBottle) {
            seenTolIds.add(bKey);
            tolerantCandidates.push(bestForBottle);
        }
    }

    if (tolerantCandidates.length === 1) {
        const win = tolerantCandidates[0];
        const displayName = win.displayName;
        const matchMethod = win.spellingEdits > 0 ? 'FUZZY_TYPO' : 'PLURAL_S';
        return {
            bottleName: win.bottle.bottleName,
            plainBottleName: displayName,
            bottleId: win.bottle._id ? String(win.bottle._id) : null,
            matchedBottle: win.bottle,
            unmatched: false,
            ambiguous: false,
            ambiguousCandidates: [],
            isFuzzy: true,
            matchMethod,
            matchNote: `matched to master: ${displayName}`,
            suggestedBottles: [{
                bottleName: win.bottle.bottleName,
                plainBottleName: displayName,
                similarity: win.spellingEdits === 0 ? 0.99 : 0.95
            }],
            suggestion: `matched to master: ${displayName}`
        };
    }

    if (tolerantCandidates.length > 1) {
        const candNames = tolerantCandidates.map(c => c.displayName);
        return {
            bottleName: 'MISSING',
            plainBottleName: null,
            bottleId: null,
            matchedBottle: null,
            unmatched: true,
            ambiguous: true,
            ambiguousCandidates: candNames,
            isFuzzy: false,
            matchMethod: 'AMBIGUOUS',
            matchNote: null,
            suggestedBottles: tolerantCandidates.map(c => ({
                bottleName: c.bottle.bottleName,
                plainBottleName: c.displayName,
                similarity: c.spellingEdits === 0 ? 0.99 : 0.95
            })),
            suggestion: `bottle name is ambiguous: ${candNames.join(', ')}`
        };
    }

    // Fallback for Excel texts carrying a parenthetical label (e.g. "IBR-850-360 (EVA)")
    // when the master bottle itself has no brackets ("IBR 850 360"), matching Stage 1/2 only.
    if (searchProfile.brackets.length > 0) {
        const outsideOnly = searchProfile.outsideSpaced;
        const outsideCompact = outsideOnly.replace(/\s+/g, '');
        const unbracketedMasters = [];
        const seenUnbr = new Set();
        for (const bottle of allBottles) {
            const bKey = bottle._id ? String(bottle._id) : getBottleDisplayName(bottle);
            if (seenUnbr.has(bKey)) continue;
            const primaryNames = getPrimaryNamesForBottle(bottle);
            for (const name of primaryNames) {
                const mp = buildTokenProfile(name);
                if (mp.brackets.length === 0 && mp.compactKey && mp.compactKey === outsideCompact) {
                    seenUnbr.add(bKey);
                    unbracketedMasters.push({ bottle, displayName: getBottleDisplayName(bottle) });
                    break;
                }
            }
        }
        if (unbracketedMasters.length === 1) {
            const { bottle, displayName } = unbracketedMasters[0];
            return {
                bottleName: bottle.bottleName,
                plainBottleName: displayName,
                bottleId: bottle._id ? String(bottle._id) : null,
                matchedBottle: bottle,
                unmatched: false,
                ambiguous: false,
                ambiguousCandidates: [],
                isFuzzy: false,
                matchMethod: 'NORMALIZED',
                matchNote: null,
                suggestedBottles: [],
                suggestion: null
            };
        }
    }

    return {
        bottleName: 'MISSING',
        plainBottleName: null,
        bottleId: null,
        matchedBottle: null,
        unmatched: true,
        ambiguous: false,
        ambiguousCandidates: [],
        isFuzzy: false,
        matchMethod: 'NONE',
        matchNote: null,
        suggestedBottles: [],
        suggestion: null
    };
};

module.exports = {
    normalizeBottleForMatching,
    levenshteinDistance,
    getSimilarityScore,
    normalizeBottle,
    splitBracketsAndNormalize,
    buildTokenProfile,
    matchBottleNameFromMaster
};
