const mongoose = require('mongoose');

const EXCEL_NOISE_WORDS = new Set([
  'INCOMING', 'DISPATCH', 'DESPATCH', 'SUMMARY', 'TRADE', 'PLAN', 'SHEET', 'PLANT',
  'REGISTER', 'REPORT', 'EXCEL', 'FILE', 'DATA', 'LIST', 'FINAL', 'NEW', 'OLD', 'COPY',
  'JAN', 'JANUARY', 'FEB', 'FEBRUARY', 'MAR', 'MARCH', 'APR', 'APRIL', 'MAY',
  'JUN', 'JUNE', 'JUL', 'JULY', 'AUG', 'AUGUST', 'SEP', 'SEPT', 'SEPTEMBER',
  'OCT', 'OCTOBER', 'NOV', 'NOVEMBER', 'DEC', 'DECEMBER',
  'XLS', 'XLSX', 'XLSM', 'CSV'
]);

// Generic corporate/descriptor words that cannot uniquely identify a company alone
const GENERIC_COMPANY_WORDS = new Set([
  'GLASS', 'PERFUME', 'PERFUMES', 'GLOBAL', 'JAMBUSAR', 'AND', 'OF', 'THE',
  'PVT', 'LTD', 'LIMITED', 'PRIVATE', 'INC', 'CO', 'COMPANY',
  'ENTERPRISE', 'ENTERPRISES', 'TRADERS', 'TRADING', 'IND', 'INDUSTRIES', 'INDIA',
  'GOODNESS', 'GLAM'
]);

const SUFFIX_BOUNDARY_WORDS = [
  'INCOMING', 'DISPATCH', 'DESPATCH', 'SUMMARY', 'REGISTER', 'REPORT',
  'SHEET', 'PLAN', 'TRADE', 'EXCEL', 'FINAL', 'DATA', 'FILE'
];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalize a filename into spaced tokens, letter/digit-split tokens, suffix-split tokens, and compact string.
 */
function normalizeFilename(filename) {
  const stem = String(filename || '')
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .toUpperCase();

  // Replace non-alphanumeric separators with spaces
  const spaced = stem.replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

  // Also split letter<->digit boundaries (e.g. MCNORE2026 -> MCNORE 2026)
  const splitAlphaNum = spaced
    .replace(/([A-Z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();

  // Also split glued Excel suffix/prefix words (e.g. PGPINCOMING -> PGP INCOMING, MCNOREDISPATCH -> MCNORE DISPATCH)
  let splitSuffix = splitAlphaNum;
  for (const w of SUFFIX_BOUNDARY_WORDS) {
    splitSuffix = splitSuffix.replace(new RegExp(`([A-Z0-9])(${w})`, 'g'), '$1 $2');
    splitSuffix = splitSuffix.replace(new RegExp(`(${w})([A-Z0-9])`, 'g'), '$1 $2');
  }
  splitSuffix = splitSuffix.replace(/\s+/g, ' ').trim();

  const tokens = splitSuffix.split(' ').filter(Boolean);
  const compact = splitAlphaNum.replace(/\s+/g, '');

  return { stem, spaced, splitAlphaNum, splitSuffix, tokens, compact };
}

/**
 * Resolve a DB company from an Excel filename.
 * Handles exact full names (e.g. "MCNORE", "TPP"), multi-word prefixes (e.g. "PGP GLASS"),
 * and unique leading/distinctive words (e.g. "PGP" -> "PGP GLASS JAMBUSAR", "MAHEK" -> "MAHEK GLASS").
 */
function resolveCompanyFromFilename(filename, companyMasters) {
  if (!filename || !Array.isArray(companyMasters) || companyMasters.length === 0) {
    return { companyId: null, companyName: 'UNKNOWN', matched: false, source: 'filename' };
  }

  const norm = normalizeFilename(filename);
  const activeMasters = companyMasters.filter(c => c && !c.isDeleted && c.name);

  // Count frequency of distinctive tokens across all companies so we only use single-token aliases when unique
  const distinctiveTokenFreq = new Map();
  const companyMeta = activeMasters.map(c => {
    const fullName = String(c.name).trim().toUpperCase().replace(/\s+/g, ' ');
    const words = fullName.replace(/[^A-Z0-9]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    const distinctive = words.filter(w => !GENERIC_COMPANY_WORDS.has(w) && w.length >= 2);
    for (const w of new Set(distinctive)) {
      distinctiveTokenFreq.set(w, (distinctiveTokenFreq.get(w) || 0) + 1);
    }
    return { company: c, fullName, words, distinctive };
  });

  let bestMatch = null;
  const considerMatch = (company, tier, matchLen, pos) => {
    if (
      !bestMatch ||
      tier < bestMatch.tier ||
      (tier === bestMatch.tier && matchLen > bestMatch.matchLen) ||
      (tier === bestMatch.tier && matchLen === bestMatch.matchLen && pos < bestMatch.pos)
    ) {
      bestMatch = { company, tier, matchLen, pos };
    }
  };

  for (const meta of companyMeta) {
    const { company, fullName, words, distinctive } = meta;

    // Tier 1: Exact full company name phrase in spaced / suffix-split filename
    if (fullName) {
      const fullPhrase = words.join(' ');
      const phraseRegex = new RegExp(`(?:^|\\s)${escapeRegex(fullPhrase)}(?:\\s|$)`);
      const m = norm.splitSuffix.match(phraseRegex) || norm.splitAlphaNum.match(phraseRegex);
      if (m) {
        considerMatch(company, 1, fullPhrase.length, m.index ?? 0);
        continue;
      }
      // Compact match when full phrase length >= 4 (e.g. "MCNORE", "PGPGLASSJAMBUSAR")
      const fullCompact = words.join('');
      if (fullCompact.length >= 4) {
        const idx = norm.compact.indexOf(fullCompact);
        if (idx !== -1) {
          considerMatch(company, 1, fullCompact.length, idx);
          continue;
        }
      }
    }

    // Tier 2: Leading multi-word prefix (e.g. "PGP GLASS" for "PGP GLASS JAMBUSAR")
    if (words.length >= 2) {
      for (let len = words.length - 1; len >= 2; len--) {
        const prefixPhrase = words.slice(0, len).join(' ');
        const prefixRegex = new RegExp(`(?:^|\\s)${escapeRegex(prefixPhrase)}(?:\\s|$)`);
        const m = norm.splitSuffix.match(prefixRegex) || norm.splitAlphaNum.match(prefixRegex);
        if (m) {
          considerMatch(company, 2, prefixPhrase.length, m.index ?? 0);
          break;
        }
        const prefixCompact = words.slice(0, len).join('');
        if (prefixCompact.length >= 5) {
          const idx = norm.compact.indexOf(prefixCompact);
          if (idx !== -1) {
            considerMatch(company, 2, prefixCompact.length, idx);
            break;
          }
        }
      }
    }

    // Tier 3: Unique single distinctive token (e.g. "PGP" -> "PGP GLASS JAMBUSAR", "MAHEK" -> "MAHEK GLASS")
    for (const tok of distinctive) {
      if (distinctiveTokenFreq.get(tok) !== 1) continue;
      const tokIdx = norm.tokens.indexOf(tok);
      if (tokIdx !== -1) {
        considerMatch(company, 3, tok.length, tokIdx);
        break;
      }
      if (tok.length >= 4) {
        const idx = norm.compact.indexOf(tok);
        if (idx !== -1) {
          considerMatch(company, 4, tok.length, idx);
          break;
        }
      }
    }
  }

  if (bestMatch) {
    return {
      companyId: bestMatch.company._id.toString(),
      companyName: bestMatch.company.name,
      company: bestMatch.company,
      matched: true,
      source: 'filename'
    };
  }

  // Fallback display label (without noise words) when unmatched
  const leftover = norm.tokens.filter(t => !EXCEL_NOISE_WORDS.has(t) && !/^\d+$/.test(t)).join(' ').trim();
  return {
    companyId: null,
    companyName: leftover || 'UNKNOWN',
    matched: false,
    source: 'filename'
  };
}

/**
 * Authoritative target-company resolver for Incoming & Dispatch imports.
 * Priority:
 *  1. Filename explicit company match (e.g. "mcnore" -> MCNORE, "pgp" -> PGP GLASS JAMBUSAR)
 *  2. Requested companyId (when user opened Import inside a company's list page and filename has no company name)
 *  3. Optional sheet marker fallback (e.g. SHRENO row-1 header when no filename match or requestedCompanyId)
 */
function resolveImportTargetCompany({ filename, requestedCompanyId, companies, fallbackSheetCompanyName = null }) {
  const activeCompanies = (companies || []).filter(c => c && !c.isDeleted);

  const fnRes = resolveCompanyFromFilename(filename, activeCompanies);
  if (fnRes.matched && fnRes.company) {
    return {
      company: fnRes.company,
      source: 'filename',
      filenameMatched: true,
      filenameResult: fnRes
    };
  }

  if (requestedCompanyId && mongoose.Types.ObjectId.isValid(String(requestedCompanyId))) {
    const reqComp = activeCompanies.find(c => String(c._id) === String(requestedCompanyId));
    if (reqComp) {
      return {
        company: reqComp,
        source: 'requestedCompanyId',
        filenameMatched: false,
        filenameResult: fnRes
      };
    }
  }

  if (fallbackSheetCompanyName) {
    const targetUpper = String(fallbackSheetCompanyName).trim().toUpperCase();
    const sheetComp = activeCompanies.find(c => String(c.name || '').trim().toUpperCase() === targetUpper);
    if (sheetComp) {
      return {
        company: sheetComp,
        source: 'sheetMarker',
        filenameMatched: false,
        filenameResult: fnRes
      };
    }
  }

  return {
    company: null,
    source: null,
    filenameMatched: false,
    filenameResult: fnRes
  };
}

module.exports = {
  resolveCompanyFromFilename,
  resolveImportTargetCompany
};
