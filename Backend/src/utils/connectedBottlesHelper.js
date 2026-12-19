const mongoose = require("mongoose");
const BottleConnection = require("../models/BottleConnection");
const BottlePerBox = require("../models/BottlePerBox");
const { getOrLoadMaster } = require("./erpCache");

async function getAllBottleConnectionsCached() {
  return getOrLoadMaster("bottleConnections:all", async () => {
    return BottleConnection.find({ isDeleted: false }).populate("bottles").lean();
  });
}

function getStockRecompute() {
  return require("./stockRecompute");
}

/**
 * Normalizes bottle name for flexible case/space-insensitive matching
 */
function normalizeName(str) {
  if (!str) return "";
  return String(str).toUpperCase().replace(/[\s\-+]+/g, "");
}

/**
 * Shared backend helper for connected interchangeable bottles.
 * 
 * Takes a companyId and a bottle reference (id or name),
 * and returns the full set of canonical bottle documents and IDs in its active connection,
 * or just that bottle if it has no connection.
 * 
 * "Resolve company strictly: connections never cross companies."
 * 
 * @param {string|ObjectId} companyId - Company ID
 * @param {string|ObjectId} bottleRef - Bottle ObjectId, string ID, or bottle name
 * @param {ClientSession} session - Optional MongoDB session
 * @returns {Promise<Object>} Object containing:
 *   - isConnected: boolean
 *   - connection: BottleConnection doc or null
 *   - bottles: Array of BottlePerBox docs
 *   - bottleIds: Array of ObjectId
 *   - bottleIdStrings: Array of string IDs
 *   - bottleNames: Array of string names
 *   - normalizedNames: Array of normalized uppercase strings
 *   - primaryBottle: BottlePerBox doc or null
 *   - connectionName: string
 */
const { getMasterVersion } = require("./erpCache");
const _connInfoCache = new Map();
let _connInfoCacheVersion = -1;

async function getConnectedBottleInfo(companyId, bottleRef, session = null) {
  if (!bottleRef || bottleRef === "all") {
    return {
      isConnected: false,
      connection: null,
      bottles: [],
      bottleIds: [],
      bottleIdStrings: [],
      bottleNames: [],
      normalizedNames: [],
      primaryBottle: null,
      connectionName: ""
    };
  }

  if (!session && (typeof bottleRef === "string" || typeof bottleRef === "number" || mongoose.isValidObjectId(bottleRef))) {
    const ver = getMasterVersion();
    if (_connInfoCacheVersion !== ver) {
      _connInfoCache.clear();
      _connInfoCacheVersion = ver;
    }
    const cacheKey = `${companyId ? String(companyId) : ""}|${String(bottleRef).trim()}`;
    const cached = _connInfoCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const res = await _getConnectedBottleInfoUncached(companyId, bottleRef, null);
    if (_connInfoCache.size < 2000) {
      _connInfoCache.set(cacheKey, res);
    }
    return res;
  }
  return _getConnectedBottleInfoUncached(companyId, bottleRef, session);
}

async function _getConnectedBottleInfoUncached(companyId, bottleRef, session = null) {

  // 1. Check if bottleRef is already a connection ID (e.g. conn_<id> or BottleConnection._id)
  let directConnId = null;
  const refStr = String(bottleRef).trim();
  if (refStr.startsWith("conn_")) {
    directConnId = refStr.replace("conn_", "");
  } else if (mongoose.Types.ObjectId.isValid(refStr)) {
    // Check if this ID is directly a BottleConnection ID
    let isConn = null;
    if (!session) {
      const allConns = await getAllBottleConnectionsCached();
      isConn = allConns.find(c => String(c._id) === refStr) || null;
    } else {
      isConn = await BottleConnection.findOne({ _id: refStr, isDeleted: false }).populate("bottles").lean();
    }
    if (isConn) {
      const validBottles = (isConn.bottles || []).filter(b => b && !b.isDeleted);
      const bIds = validBottles.map(b => b._id);
      const bNames = validBottles.flatMap(b => [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])].filter(Boolean));
      return {
        isConnected: validBottles.length > 1,
        connection: isConn,
        bottles: validBottles,
        bottleIds: bIds,
        bottleIdStrings: bIds.map(id => id.toString()),
        bottleNames: Array.from(new Set(bNames)),
        normalizedNames: Array.from(new Set(bNames.map(normalizeName))),
        primaryBottle: validBottles[0] || null,
        connectionName: isConn.name || validBottles.map(b => b.plainBottleName || b.bottleName).join(" + ")
      };
    }
  }

  if (directConnId && mongoose.Types.ObjectId.isValid(directConnId)) {
    let connDoc = null;
    if (!session) {
      const allConns = await getAllBottleConnectionsCached();
      connDoc = allConns.find(c => String(c._id) === String(directConnId)) || null;
    } else {
      connDoc = await BottleConnection.findOne({ _id: directConnId, isDeleted: false }).populate("bottles").lean();
    }
    if (connDoc) {
      const validBottles = (connDoc.bottles || []).filter(b => b && !b.isDeleted);
      const bIds = validBottles.map(b => b._id);
      const bNames = validBottles.flatMap(b => [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])].filter(Boolean));
      return {
        isConnected: validBottles.length > 1,
        connection: connDoc,
        bottles: validBottles,
        bottleIds: bIds,
        bottleIdStrings: bIds.map(id => id.toString()),
        bottleNames: Array.from(new Set(bNames)),
        normalizedNames: Array.from(new Set(bNames.map(normalizeName))),
        primaryBottle: validBottles[0] || null,
        connectionName: connDoc.name || validBottles.map(b => b.plainBottleName || b.bottleName).join(" + ")
      };
    }
  }

  // 2. Resolve to canonical BottlePerBox document
  const bp = await getStockRecompute().resolveBottlePerBoxDoc(bottleRef, session);
  if (!bp) {
    // Bottle not found in master - return fallback with raw reference
    const rawName = String(bottleRef);
    return {
      isConnected: false,
      connection: null,
      bottles: [],
      bottleIds: mongoose.Types.ObjectId.isValid(refStr) ? [new mongoose.Types.ObjectId(refStr)] : [],
      bottleIdStrings: mongoose.Types.ObjectId.isValid(refStr) ? [refStr] : [],
      bottleNames: [rawName],
      normalizedNames: [normalizeName(rawName)],
      primaryBottle: null,
      connectionName: rawName
    };
  }

  // 3. Look up active connection containing this bottle
  let connection = null;
  if (companyId) {
    let cIdObj = null;
    let cIdStr = null;
    let cName = null;

    if (typeof companyId === 'object' && companyId !== null) {
      if (companyId._id) {
        cIdStr = companyId._id.toString();
      }
      if (companyId.name) {
        cName = String(companyId.name).trim();
      }
    } else if (companyId) {
      cIdStr = String(companyId).trim();
    }

    if (cIdStr && mongoose.Types.ObjectId.isValid(cIdStr)) {
      cIdObj = new mongoose.Types.ObjectId(cIdStr);
    }

    // Try to get company name if we only have ID
    if (!cName && cIdObj) {
      try {
        const Company = mongoose.model("Company");
        let compDoc = null;
        if (!session) {
          const allComps = await getOrLoadMaster("companies:all", () =>
            require("../models/Company").find({ isDeleted: { $ne: true } }).select("_id name").lean()
          );
          compDoc = allComps.find(c => String(c._id) === String(cIdObj)) || null;
        } else {
          compDoc = await Company.findById(cIdObj).lean();
        }
        if (compDoc) {
          cName = compDoc.name;
        }
      } catch (e) {}
    }

    // Build query conditions for this company (old field 'company' or new field 'companyId', by ID or name)
    const companyConditions = [];
    if (cIdObj) {
      companyConditions.push({ companyId: cIdObj });
      companyConditions.push({ company: cIdObj });
    }
    if (cIdStr) {
      companyConditions.push({ companyId: cIdStr });
      companyConditions.push({ company: cIdStr });
    }
    if (cName) {
      companyConditions.push({ company: cName });
      companyConditions.push({ companyName: cName });
      const escaped = cName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      companyConditions.push({ company: new RegExp(`^${escaped}$`, 'i') });
      companyConditions.push({ companyName: new RegExp(`^${escaped}$`, 'i') });
    }

    if (companyConditions.length > 0) {
      if (!session) {
        const allConns = await getAllBottleConnectionsCached();
        const bpIdStr = String(bp._id);
        const cNameLower = cName ? cName.toLowerCase() : "";
        connection = allConns.find(c =>
          (c.bottles || []).some(b => String(b._id || b) === bpIdStr) &&
          (
            (cIdStr && (String(c.companyId || "") === cIdStr || String(c.company || "") === cIdStr)) ||
            (cNameLower && (String(c.company || "").toLowerCase() === cNameLower || String(c.companyName || "").toLowerCase() === cNameLower))
          )
        ) || null;
      } else {
        connection = await BottleConnection.findOne({
          bottles: bp._id,
          isDeleted: false,
          $or: companyConditions
        }).populate("bottles").lean();
      }
    }
  }

  // If no company-specific connection found, check for global connection (no company)
  if (!connection) {
    if (!session) {
      const allConns = await getAllBottleConnectionsCached();
      const bpIdStr = String(bp._id);
      connection = allConns.find(c =>
        (c.bottles || []).some(b => String(b._id || b) === bpIdStr) &&
        !c.companyId && !c.company && !c.companyName
      ) || null;
    } else {
      connection = await BottleConnection.findOne({
        bottles: bp._id,
        isDeleted: false,
        $and: [
          { $or: [{ companyId: null }, { companyId: { $exists: false } }] },
          { $or: [{ company: null }, { company: { $exists: false } }, { company: "" }] },
          { $or: [{ companyName: null }, { companyName: { $exists: false } }, { companyName: "" }] }
        ]
      }).populate("bottles").lean();
    }
  }

  if (connection && Array.isArray(connection.bottles) && connection.bottles.length > 0) {
    const validMembers = connection.bottles.filter(b => b && !b.isDeleted);
    if (validMembers.length > 0) {
      // Ensure primary bottle is present
      const hasBp = validMembers.some(b => b._id.toString() === bp._id.toString());
      if (!hasBp) {
        validMembers.unshift(bp);
      }

      const bIds = validMembers.map(b => b._id);
      const bNames = validMembers.flatMap(b => [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])].filter(Boolean));

      return {
        isConnected: validMembers.length > 1,
        connection,
        bottles: validMembers,
        bottleIds: bIds,
        bottleIdStrings: bIds.map(id => id.toString()),
        bottleNames: Array.from(new Set(bNames)),
        normalizedNames: Array.from(new Set(bNames.map(normalizeName))),
        primaryBottle: bp,
        connectionName: connection.name || validMembers.map(b => b.plainBottleName || b.bottleName).join(" + ")
      };
    }
  }

  // 4. Single bottle with no connection
  const singleNames = [bp.plainBottleName, bp.bottleName, ...(bp.bottleNames || [])].filter(Boolean);
  return {
    isConnected: false,
    connection: null,
    bottles: [bp],
    bottleIds: [bp._id],
    bottleIdStrings: [bp._id.toString()],
    bottleNames: Array.from(new Set(singleNames)),
    normalizedNames: Array.from(new Set(singleNames.map(normalizeName))),
    primaryBottle: bp,
    connectionName: bp.plainBottleName || bp.bottleName
  };
}

/**
 * Checks if a given item's bottle references match any bottle in the connected set.
 */
function itemMatchesConnectedBottles(item, connectedInfo) {
  if (!item || !connectedInfo) return false;
  if (!connectedInfo.isConnected && connectedInfo.bottleIds.length === 0) return true;

  // Check bottleId
  const rawId = item.bottleId?._id || item.bottleId || item.plainBottle?._id || item.plainBottle;
  if (rawId) {
    const idStr = rawId.toString();
    if (connectedInfo.bottleIdStrings.includes(idStr)) return true;
  }

  // Check bottleName / plainBottleName
  const rawName = item.plainBottleName || item.bottleName || item.productName || item.plainBottle?.plainBottleName;
  if (rawName) {
    if (connectedInfo.bottleNames.includes(rawName)) return true;
    const norm = normalizeName(rawName);
    if (connectedInfo.normalizedNames.includes(norm)) return true;
  }

  return false;
}

/**
 * Builds formatted lines for Available Plain Stock popup and entry fields
 * per PROMPT BK rules:
 * - Company/source whose bottle has no connection: Shayona: 70000
 * - Company/source whose bottle has a connection: TPP · 8 ML SQ ROLL ON: 35000
 */
function buildSourceBottleLines({
  sources = [],
  rowCompanyId = null,
  rowBottleId = null,
  connectedBottles = []
}) {
  const lines = [];
  const rowCidStr = rowCompanyId ? (rowCompanyId._id || rowCompanyId).toString() : null;
  const rowBidStr = rowBottleId ? (rowBottleId._id || rowBottleId).toString() : null;

  for (const src of sources) {
    const sCidStr = (src.companyId?._id || src.companyId)?.toString();
    const sName = src.companyName || 'Company';
    const bBreakdown = Array.isArray(src.bottleBreakdown) ? src.bottleBreakdown : [];

    // A source has connection lines if it has more than 1 bottle in breakdown,
    // or multiple bottles have stock/incoming/carried usage
    const isRowConnected = Array.isArray(connectedBottles) && connectedBottles.length > 1;
    const isSourceConnected = isRowConnected || bBreakdown.length > 1;
    const activeBottles = isSourceConnected
      ? [...bBreakdown]
      : bBreakdown.filter(b => {
          const avail = Number(b.available) || 0;
          const op = Number(b.openingStock) || 0;
          const sameDay = (Number(b.sameDayCoated) || 0) + (Number(b.sameDayPrinted) || 0);
          const bId = (b.bottleId?._id || b.bottleId)?.toString();
          const isSelected = Boolean(rowBidStr && bId === rowBidStr);
          return avail > 0 || op > 0 || sameDay > 0 || isSelected;
        });

    // Sort so that the selected row bottle comes first
    activeBottles.sort((a, b) => {
      const aId = (a.bottleId?._id || a.bottleId)?.toString();
      const bId = (b.bottleId?._id || b.bottleId)?.toString();
      const aMatch = (rowBidStr && aId === rowBidStr) ? -1 : 0;
      const bMatch = (rowBidStr && bId === rowBidStr) ? -1 : 0;
      return aMatch - bMatch;
    });

    if (isSourceConnected) {
      for (const b of activeBottles) {
        const bIdStr = (b.bottleId?._id || b.bottleId)?.toString();
        const bName = b.bottleName || 'Bottle';
        const isDefault = (rowCidStr && sCidStr === rowCidStr) && (!rowBidStr || bIdStr === rowBidStr);
        lines.push({
          key: `${sCidStr}_${bIdStr}`,
          companyId: sCidStr,
          companyName: sName,
          bottleId: bIdStr,
          bottleName: bName,
          label: `${sName} · ${bName}`,
          available: Number(b.available) || 0,
          openingStock: Number(b.openingStock) || 0,
          remaining: Number(b.remaining) || 0,
          sameDayCoated: Number(b.sameDayCoated) || 0,
          sameDayPrinted: Number(b.sameDayPrinted) || 0,
          bottlePerBox: Number(b.bottlePerBox) || null,
          boxWeight: Number(b.boxWeight) || null,
          hasMaster: Boolean(Number(b.bottlePerBox) > 0),
          isConnected: true,
          isDefault,
          noTrackingStart: Boolean(b.noTrackingStart),
          hasTrackingStart: b.hasTrackingStart !== false
        });
      }
    } else {
      // Single line as today: e.g. Shayona: 70000
      const b0 = activeBottles[0] || bBreakdown[0] || {};
      const bIdStr = (b0.bottleId?._id || b0.bottleId || rowBidStr)?.toString() || null;
      const bName = b0.bottleName || '';
      const bPerBox = Number(b0.bottlePerBox) || null;
      const isDefault = Boolean(rowCidStr && sCidStr === rowCidStr);
      lines.push({
        key: `${sCidStr}_${bIdStr || 'single'}`,
        companyId: sCidStr,
        companyName: sName,
        bottleId: bIdStr,
        bottleName: bName,
        label: sName,
        available: Number(src.available) || 0,
        openingStock: Number(src.openingStock) || 0,
        remaining: Number(src.remaining) || 0,
        sameDayCoated: Number(src.sameDayCoated) || 0,
        sameDayPrinted: Number(src.sameDayPrinted) || 0,
        bottlePerBox: bPerBox,
        boxWeight: Number(b0.boxWeight) || null,
        hasMaster: bPerBox ? bPerBox > 0 : true,
        isConnected: false,
        isDefault,
        noTrackingStart: Boolean(src.noTrackingStart),
        hasTrackingStart: src.hasTrackingStart !== false
      });
    }
  }

  return lines;
}

module.exports = {
  getConnectedBottleInfo,
  itemMatchesConnectedBottles,
  normalizeName,
  buildSourceBottleLines
};
