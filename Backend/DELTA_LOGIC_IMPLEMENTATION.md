# Delta-Based stockCoatedQty Update Logic Implementation

## Overview
Implemented delta-based stock coated quantity updates for Lacquer plans as per requirements. When a Lacquer plan is saved, `stockCoatedQty` and `stockAllocation` are now updated using a delta (change) mechanism instead of absolute replacement.

## Key Changes

### 1. New Utility Functions (src/utils/lacquerPlanCalculations.js)

#### `computeDeltaStockCoatedQty(existingPlan, submittedCoatingQty)`
- **Purpose**: Calculate the delta-based stockCoatedQty
- **Logic**:
  - If row has existing stockCoatedQty: `newStockCoatedQty = previous + (submitted - rawCoated)`
  - If row is old (no stockCoatedQty): `newStockCoatedQty = submitted` (backward compat)
  - Never allows negative values (clamped to 0)
- **Returns**: `{ newStockCoatedQty, delta }`

#### `applyDeltaToStockAllocation(existingAllocation, existingPlan, delta, previousCoatingCompletedQty)`
- **Purpose**: Apply delta to multi-line stock allocations while maintaining proportions
- **Logic**:
  - If row has stockCoatedQty: apply delta proportionally to each allocation line
  - If row is old (no stockCoatedQty): keep allocation as-is
  - Maintains the ratio of each line relative to total allocation
  - Never allows negative values per line (clamped to 0)
- **Returns**: Updated allocation array

### 2. Modified Lacquer Plan Controller Functions

#### updatePlan (Edit/Save path) - Lines 5000-5130
- Applies delta logic when `hasCoatingQtyInput` is true
- Computes delta and applies to both `stockCoatedQty` and `stockAllocation`
- For multi-line plans, proportional delta is applied to each line

#### addCoatedQty (Coating Completed Qty Popup - Multi-line) - Lines 8030-8050
- Applies delta logic to multi-line coating entries
- Recomputes `stockCoatedQty` using delta
- Applies delta to each line in `stockAllocation`

#### addCoatedQty (Coating Completed Qty Popup - Single-line) - Lines 8313-8325
- Applies delta logic to single-line coating entries
- Same behavior as multi-line path

#### deleteQtyEntry (Delete History Entry) - Lines 8465-8480
- Applies delta logic when recalculating totals after entry deletion
- Ensures stockAllocation stays in sync with stockCoatedQty

#### commitImportExcel (Excel Import with Update) - Lines 7183-7200
- For existing rows being updated during import, applies delta logic
- New rows continue to use submitted value (backward compat)

#### propagateLacquerChainUpdates (Chain Propagation) - Lines 8615-8630
- Applies delta logic when propagating updates to carried copies
- Ensures consistency across the entire plan chain

### 3. Import Behavior

**New Rows (carry-forwards or new imports)**: Continue to set stockCoatedQty from submitted value
**Existing Row Updates**: Apply delta rule

## Test Coverage

All unit tests (T1-T6) PASSED:

- **T1**: Delta logic with DB edit + app addition (1000 added after DB had 2000, stockCoatedQty 1000 → 2000)
- **T2**: Old row without stockCoatedQty (add 1000, uses submitted value)
- **T3**: Reduction (reduce by 500, stockCoatedQty correctly reduces)
- **T4**: No change (save without changes, nothing changes)
- **T5**: Multi-line allocation (delta applied proportionally across lines)
- **T6**: Old row backward compat (behaves exactly as before)

## Allocation Offset Handling (Multi-line Plans)

For plans with multiple bottle lines in allocation:

1. **Identify proportions**: Calculate each line's proportion of total allocation
   - Line 1: 600/1000 = 60%
   - Line 2: 400/1000 = 40%

2. **Apply delta proportionally**:
   - If delta = +500:
     - Line 1: 600 + (60% × 500) = 900
     - Line 2: 400 + (40% × 500) = 600

3. **Verify invariant**: Sum of allocation always equals stockCoatedQty
   - Before: 600 + 400 = 1000
   - After: 900 + 600 = 1500 ✓

## Files Modified

1. **src/utils/lacquerPlanCalculations.js**
   - Added `computeDeltaStockCoatedQty()` function
   - Added `applyDeltaToStockAllocation()` function
   - Updated exports to include new functions

2. **src/controllers/lacquerPlan.controller.js**
   - Imported new delta functions
   - Applied delta logic to 6 key paths:
     - updatePlan (edit/save)
     - addCoatedQty (multi-line and single-line)
     - deleteQtyEntry
     - commitImportExcel (existing rows)
     - propagateLacquerChainUpdates

## Backward Compatibility

- **Old rows** (without stockCoatedQty) continue to work as before
- **New rows** continue to use submitted value
- **Display logic** unchanged - no impact on what users see on Lacquer screen
- **Order qty logic** unchanged - no changes to balanceToMake or status calculations
- **Plain stock deduction** continues to work correctly

## Edge Cases Handled

1. ✓ Never negative: `Math.max(0, ...)` applied throughout
2. ✓ No changes: Delta = 0, nothing modified
3. ✓ Rounding: Proportional allocation uses `Math.round()` to avoid decimals
4. ✓ Empty allocation: Handled gracefully
5. ✓ Single vs multi-line: Both paths apply same logic

## NOT TESTED (Real Backend Testing Required)

- Actual API calls to updatePlan via browser
- Stock deduction propagation through Printing plans
- Live plain stock calculations
- Actual file imports with complex scenarios
- Integration with delivery challan sold quantities
- Edge cases with very large quantities

These require the full browser automation test suite to validate.
