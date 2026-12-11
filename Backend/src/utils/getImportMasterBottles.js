/**
 * getImportMasterBottles.js
 * 
 * Get the authoritative bottle list for imports from BottleSpec (Design & Code entries),
 * falling back to BottlePerBox for plain bottles without design specs.
 * 
 * This ensures that imports resolve bottles against the master data (BottleSpec) which
 * is the source of truth for which bottles exist under which companies/brands.
 */

const BottleSpec = require('../models/Bottlespecs');
const BottlePerBox = require('../models/BottlePerBox');
const Brand = require('../models/Brand');
const Company = require('../models/Company');

/**
 * Get bottles available for import in the target company.
 * 
 * Priority:
 * 1. Bottles from BottleSpec for this company's brands (design & code master)
 * 2. Bottles from BottlePerBox that don't have a BottleSpec (newly created plain bottles)
 * 
 * Returns an array of bottle objects with { bottleName, plainBottleName, _id, source }
 * where source is 'BottleSpec' or 'BottlePerBox'.
 * 
 * @param {string|ObjectId} companyId - The import's target company
 * @returns {Promise<Array>} - Array of bottle objects for matching
 */
async function getImportMasterBottles(companyId) {
    const bottles = [];
    const bottleNamesSeen = new Set(); // Track by bottleName to avoid duplicates

    if (companyId) {
        // 1. Get all BottleSpec entries for this company (via its brands)
        const brands = await Brand.find({ companyId, isDeleted: { $ne: true } }).select('_id').lean();
        const brandIds = brands.map(b => b._id);

        if (brandIds.length > 0) {
            const specs = await BottleSpec.find({ 
                brandId: { $in: brandIds }, 
                isDeleted: { $ne: true } 
            }).select('bottleName code _id').lean();

            for (const spec of specs) {
                const bottleName = (spec.bottleName || '').trim();
                const code = (spec.code || '').trim();
                if (!bottleName) continue;

                const aliases = [bottleName];
                if (code) {
                    aliases.push(code, `${bottleName} ${code}`, `${bottleName} (${code})`);
                }

                if (bottleNamesSeen.has(bottleName)) {
                    const existing = bottles.find(b => b.bottleName === bottleName && b.source === 'BottleSpec');
                    if (existing && code) {
                        for (const a of aliases) {
                            if (!existing.bottleNames.includes(a)) existing.bottleNames.push(a);
                        }
                    }
                    continue;
                }
                
                bottleNamesSeen.add(bottleName);
                bottles.push({
                    bottleName: bottleName,
                    plainBottleName: bottleName,  // BottleSpec maps 1:1 with plain name in display
                    _id: spec._id,
                    source: 'BottleSpec',
                    bottleNames: aliases,  // For compatibility with matching functions
                    code: spec.code
                });
            }
        }

        // 2. Also check for BottleSpec entries created with this company but no brand
        const specsNoBrand = await BottleSpec.find({
            companyId,
            brandId: { $in: [null, undefined] },
            isDeleted: { $ne: true }
        }).select('bottleName code _id').lean();

        for (const spec of specsNoBrand) {
            const bottleName = spec.bottleName || '';
            if (!bottleName || bottleNamesSeen.has(bottleName)) continue;
            
            bottleNamesSeen.add(bottleName);
            bottles.push({
                bottleName: bottleName,
                plainBottleName: bottleName,
                _id: spec._id,
                source: 'BottleSpec',
                bottleNames: [bottleName],
                code: spec.code
            });
        }
    }

    // 3. Fall back to BottlePerBox for bottles without BottleSpec (generic/plain bottles)
    // These are plain bottles that don't have a design spec for this company.
    // Only include them if they're not already in the company's BottleSpec list.
    const allBottlePerBox = await BottlePerBox.find({ isDeleted: { $ne: true } }).select('plainBottleName bottleName bottleNames _id').lean();
    
    for (const bottle of allBottlePerBox) {
        const bottleName = bottle.plainBottleName || bottle.bottleName || '';
        if (!bottleName || bottleNamesSeen.has(bottleName)) continue;
        
        // Only include if not already found in BottleSpec
        bottleNamesSeen.add(bottleName);
        bottles.push({
            bottleName: bottleName,
            plainBottleName: bottleName,
            _id: bottle._id,
            source: 'BottlePerBox',
            bottleNames: bottle.bottleNames || [bottleName]
        });
    }

    return bottles;
}

/**
 * Get bottles by company filter, ensuring the import uses the correct company's bottles first.
 * 
 * When a bottle name exists in multiple companies (via BottleSpec), prefer the target company.
 * This prevents "ambiguous" or "not found" errors when importing sheets for a specific company.
 * 
 * @param {string|ObjectId} companyId - The import's target company
 * @param {Array} allBottles - Full list of available bottles (from getImportMasterBottles)
 * @returns {Array} - Filtered bottles with company-matching bottles sorted first
 */
function sortBottlesByCompany(companyId, allBottles) {
    // For now, return all bottles - the matching logic will handle company-specific resolution
    // This function exists for future optimization if needed
    return allBottles;
}

module.exports = {
    getImportMasterBottles,
    sortBottlesByCompany
};
