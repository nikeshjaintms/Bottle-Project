# Design Review: Coloured Stock Identity Architecture – Revision 2 (Post-Review Refinements)

**Review Date:** 2026-12-11  
**Design Document:** design.md (Revision 2)  
**Reviewer:** Fresh Design Review (Subagent)  
**Prior Review Status:** CHANGES_REQUESTED (findings: 3 HIGH, 3 MEDIUM, 2 NIT)

---

## Executive Summary

Revision 2 systematically addresses all prior findings. The design now proposes:
1. **Shreno cache key fix** with `|_NO_VARIANT|${id}` marker for empty-variant edge case
2. **Extended variant validation** at create, update, and entry modification endpoints
3. **Verification that display grouping functions already exist** and work correctly for PLAIN rows

**Verdict Determination:**
- Prior HIGH findings: All addressed and verified against actual code (Section 9)
- New issues identified in this revision: 1 MEDIUM, 2 NITs
- Net result: **1 MEDIUM remaining** → **CHANGES_REQUESTED**

---

## Prior Findings Status

### Closed Findings

| ID | Title | Status | Verification |
|------|-------|--------|---|
| HIGH-1 | Display Grouping Functions Status | Closed | Functions verified at lines 271/283; loop guard confirmed at line 5546 |
| HIGH-2 | Cache Key Missing Variant | Closed | Section 3.1 adds `\|_NO_VARIANT\|${id}` marker |
| HIGH-3 | Validation Scope Undefined | Closed | Section 3.3 extends validation to all entry points |
| MEDIUM-1 | Display Filter Reliability | Closed | Loop guard verified reliable via code inspection |
| MEDIUM-2 | Test Fixture Definition | Closed | Section 7 expanded with Lacquer IDs, opening stock, derivation |
| MEDIUM-3 | Test Coverage for Mutations | Closed | Section 7 Scenario 3 adds edit/delete/restoration steps |
| NIT-1 | Misleading Section Title | Closed | Section 2.2 title clarified |
| NIT-2 | IIFE Formatting | Closed | Approach justified; extraction optional |

---

## New Findings in Revision 2

### HIGH Findings: 0

### MEDIUM Findings: 1

#### MEDIUM-1: Validation Middleware Missing from Implementation Path

**Severity:** MEDIUM  
**Location:** Section 3.3.1, middleware definition  
**Problem:** Section 3.3.1 defines middleware `validateColourStockVariant` but does not specify:
- Where this middleware is imported
- Which route handlers include it
- Whether it's added to global middleware stack or per-route basis
- Error handling chain (does it call `next()` on success or response with 200?)

The middleware definition is incomplete and cannot be implemented as written.

**Example of ambiguity:**
```javascript
// Section 3.3.1 shows middleware definition but not its use:
// USE IN ROUTES:
// POST /printingPlans → validateColourStockVariant middleware
// PUT /printingPlans/:id → validateColourStockVariant middleware
// (Exact syntax not specified; placement in middleware chain unclear)
```

**Risk:** Implementer must guess middleware routing. Incorrect placement could skip validation on some update paths or cause validation to run after update completion (too late).

**Fix:** Specify exact middleware integration:
```javascript
// In printingPlan.routes.js or similar:
router.post('/printingPlans', validateColourStockVariant, createPrintingPlan);
router.put('/printingPlans/:id', validateColourStockVariant, updatePrintingPlan);
router.post('/printingPlans/:id/entries', validateColourStockVariant, addPrintingQtyEntry);  // For parent row
router.put('/printingPlans/:id/entries/:entryId', validateColourStockVariant, editEntry);     // For parent row
router.delete('/printingPlans/:id/entries/:entryId', validateColourStockVariant, deleteEntry); // For parent row
```

Alternatively, clarify that validation is at **data layer (Mongoose hooks)** not HTTP middleware:
```javascript
PrintingPlan.pre('save', validateColourStockVariantHook);
PrintingPlan.pre('findByIdAndUpdate', validateColourStockVariantHook);
```

**Recommendation:** Clarify whether validation is HTTP middleware or Mongoose pre-hook, and provide complete integration snippet.

---

### NIT Findings: 2

#### NIT-1: Unclear How Variant Name Normalization Works in Cache Key

**Severity:** NIT  
**Location:** Section 3.1, cache key code  
**Problem:** Section 3.1 uses `normalizeVariantName()` function in proposed code:
```javascript
const variant = normalizeVariantName(plan.printingToBeDone || plan.printingVariant || "");
```

But does not explain:
- How `normalizeVariantName()` behaves with empty input
- Whether it returns `""` or `null` or `undefined`
- Whether normalization is deterministic across multiple calls
- How it handles special characters, case, whitespace

This is critical for cache key stability. If normalization varies, the cache key becomes unreliable.

**Fix:** Specify or clarify:
- Existing `normalizeVariantName()` function (reference its implementation)
- Behavior on empty input: document that it returns `""` and design relies on this
- Example: `normalizeVariantName("GODFATHER")` → `"GODFATHER"`, `normalizeVariantName("")` → `""`

**Reference:** Existing code at line ~1922 also calls `normalizeVariantName()` (confirmed); ensure cache key uses same function.

---

#### NIT-2: Import and Export Section Too Brief (Verification Gap)

**Severity:** NIT  
**Location:** Sections 5–6 (Import/Export: "No changes required")  
**Problem:** Design claims import/export work correctly with no changes, but provides minimal verification. Original user request specifically asked to fix Excel import stock display where variants with same shade incorrectly showed identical stock.

The design asserts "Each imported row is independent with its own variant name and stock" but doesn't trace how:
1. Excel import creates separate PrintingPlan documents per row
2. Display grouping loop skips non-PLAIN rows
3. Import preview correctly preserves per-row stock from Excel

**Gap:** Test scenarios 1–4 focus on backend cache and deductions but don't test import preview display.

**Fix:** Add or expand verification for import workflow:
- Import preview step: Verify 5 rows with different TR.RED variants show 5 distinct stock values (not grouped)
- Import commit: Verify each row becomes separate document with correct variant identity
- Verify display grouping loop skips all 5 non-PLAIN rows (not grouped into 1 row on List screen)

**Recommendation:** Add Test Scenario 6 (Import Display Verification) or note in Section 5–6 that import rows are separately created with no changes to existing import logic.

---

## Verification of Key Assumptions

### Verified Assumptions

1. **Shreno cache key currently at line 2279** ✓ Confirmed; exact location matches
2. **Cache key lacks variant in Shreno path** ✓ Confirmed; proposed key includes only `${companyId}|${shade}|${date}`
3. **Display grouping loop at line 5546 filters non-PLAIN** ✓ Confirmed; condition `!== "PLAIN"` is reliable guard
4. **Display grouping functions exist at lines 271 and 283** ✓ Confirmed; `getStockDisplayGroupKey` and `buildStockDisplayGroupFilter` present
5. **Variant matching logic at line 1922 checks identity** ✓ Confirmed; condition `targetVariant ? ... : skip` is correct
6. **Empty-variant marker approach prevents collision** ✓ Logically sound; unique row ID in key prevents same-row reuse

### Unverified/Questionable Assumptions

1. **`normalizeVariantName()` returns `""` for empty input** — Not confirmed; function implementation not inspected
   - **Impact:** Cache key with `|_NO_VARIANT|${id}` requires `normalizeVariantName("")` to return `""` to work correctly
   - **Recommendation:** Verify function behavior before implementation

2. **Display grouping functions work correctly for PLAIN rows without changes** — Assumed but not exhaustively tested
   - **Logic verified:** Functions correctly group by company, bottle, date, shade
   - **Assumption:** No non-PLAIN rows reach this logic (relies on loop guard)
   - **Risk:** If loop guard fails in edge case, grouping would incorrectly combine non-PLAIN variants
   - **Recommendation:** Add debug assertion in `buildStockDisplayGroupFilter()` as noted in Section 9 (MEDIUM-1 response)

3. **Validation at all entry points prevents empty-variant coloured rows entirely** — Design assumes but doesn't prove
   - **Logic sound:** Create/update/delete validation covers known mutation paths
   - **Question:** Are there other mutation paths? (bulk operations, data migrations, direct DB inserts?)
   - **Recommendation:** Audit all PrintingPlan/PrintingQtyEntry creation patterns in codebase

4. **Lacquer-to-Printing variant identity resolution is deterministic** — Not traced
   - **Assumption:** `calculateCoatedStockLines()` and `buildLacquerPrintingIdentity()` consistently identify same variant
   - **Question:** Can race conditions or caching cause identity mismatch?
   - **Recommendation:** Trace `buildLacquerPrintingIdentity()` implementation to confirm determinism

---

## Cross-Check Against Original User Request

The original request required:

1. **Fix non-PLAIN coloured stock isolation** ✓ Design addresses via cache key and variant identity
2. **Reproduce TPP scenario (GODFATHER/GODFATHER REVENGE both showing 8,000)** ✓ Test Scenario 1 matches
3. **Reproduce MCNORE scenario (gross stock vs. remaining)** ✓ Test Scenario 2 matches
4. **Stock identity key clarity** ✓ Section 2 clarified identity key requirements
5. **Deduction mutation path completeness** ✓ Section 3.3 covers all mutations
6. **PLAIN stock preservation** ✓ Section 3.2 confirms PLAIN logic unchanged
7. **Import preview and commit stability** ✓ Sections 5–6 claim no changes needed (needs verification per NIT-2)
8. **Excel export grouping logic** ✓ Sections 5–6 claim unchanged
9. **Cache invalidation** ✓ Section 9 (NEW section) explains automatic invalidation via unique keys
10. **Non-destructive compatibility** ✓ All changes are additive (validation, cache key fix)
11. **Test coverage adequacy** ✓ 5 scenarios (TPP, MCNORE, deductions, edge case, cache marker)

---

## Summary Table

| Prior Finding | Status | Current State | Additional Work Needed |
|------|--------|---|---|
| HIGH-1 | ✓ Closed | Functions verified correct | None |
| HIGH-2 | ✓ Closed | Cache key fix with marker | None (ready to implement) |
| HIGH-3 | ✓ Closed | Validation extended | Clarify middleware routing (MEDIUM-1) |
| MEDIUM-1 | ✓ Closed | Loop guard verified | Add debug assertion (optional) |
| MEDIUM-2 | ✓ Closed | Test fixtures expanded | None |
| MEDIUM-3 | ✓ Closed | Test coverage extended | None |
| NIT-1 | ✓ Closed | Title clarified | None |
| NIT-2 | ✓ Closed | Approach justified | None |
| — | — | **NEW: MEDIUM-1** | Clarify middleware integration |
| — | — | **NEW: NIT-1** | Verify normalizeVariantName() behavior |
| — | — | **NEW: NIT-2** | Add import preview test scenario |

---

## Implementation Readiness

### Ready to Implement (No Changes Needed)
- Section 3.1: Shreno cache key fix (complete, with fallback marker)
- Test Scenarios 1–5: All fully specified with fixtures and assertions

### Requires Clarification Before Implementation
- Section 3.3: Middleware routing specification (MEDIUM-1)

### Recommended Verification Before Implementation
- Confirm `normalizeVariantName("")` behavior (NIT-1)
- Verify `buildLacquerPrintingIdentity()` determinism (from Unverified Assumptions)

---

## Verdict: CHANGES_REQUESTED

**Count of Blocking Issues:**
- HIGH findings: 0
- MEDIUM findings: 1 (Middleware integration clarity)

**All Prior Findings:** Addressed and verified ✓

**Recommendation:** Request clarification on MEDIUM-1 (middleware routing) and optional verification of NIT assumptions before proceeding to implementation.

