# Test Plan: Bug #1 Fix - Printing Plan List Stock Display

## Overview
Verify that the Printing Plan List now shows correct colored stock values, using the same calculation as the Ready Qty popup.

## Test Environment Setup

### Prerequisites
- Access to the application with proper authentication
- Empty or isolated database (or use test company)
- Test data: Company TPP (or any test company), Bottle 20 ML SAAB, Brand BEARDO

## Test Scenario 1: Single Variant Colored Stock

### Step 1.1: Create Lacquer Plan
1. Go to Lacquer Plan creation
2. Set values:
   - Company: TPP
   - Bottle: 20 ML SAAB
   - Brand: BEARDO
   - Coating Shade: TR RED (or any colored shade, NOT PLAIN)
   - Variant: GODFATHER
   - Coating Completed Qty: 1000
3. Save the Lacquer Plan

### Step 1.2: Create Printing Plan
1. Go to Printing Plan creation
2. Set values:
   - Company: TPP
   - Bottle: 20 ML SAAB
   - Brand: BEARDO
   - Coating Shade: TR RED
   - Variant/Printing To Be Done: GODFATHER
   - Link to the Lacquer Plan created in 1.1
3. Save the Printing Plan

### Step 1.3: Verify List Display
1. Go to Printing Plan List view
2. Find the GODFATHER row
3. **EXPECTED**: Plain/Coloured Bottle Stock Qty shows **1000**
4. **OLD BUG**: Would show **0**

### Step 1.4: Verify Popup Display
1. Click "Add Ready Qty" or "Ready Qty" button for the GODFATHER plan
2. The popup should show available coated stock
3. **EXPECTED**: Popup shows approximately **1000** available
4. **Consistency**: List value (1000) should match popup value (1000)

## Test Scenario 2: Multiple Variants (Independence Test)

### Step 2.1: Create Second Lacquer Plan
1. Create another Lacquer Plan:
   - Company: TPP
   - Bottle: 20 ML SAAB
   - Brand: BEARDO
   - Coating Shade: TR RED (SAME as GODFATHER)
   - Variant: GODFATHER REVENGE (DIFFERENT variant)
   - Coating Completed Qty: 1200
2. Save the Lacquer Plan

### Step 2.2: Create Second Printing Plan
1. Create Printing Plan linked to the new Lacquer Plan
2. Set Variant: GODFATHER REVENGE
3. Save

### Step 2.3: Verify Both Plans Show Independent Stock
1. Go to Printing Plan List
2. **EXPECTED**:
   - GODFATHER row: Plain/Coloured Bottle Stock = **1000**
   - GODFATHER REVENGE row: Plain/Coloured Bottle Stock = **1200**
3. **OLD BUG**: Both would show **0** (combined incorrectly)

### Step 2.4: Verify Popup Shows Correct Variants
1. Open GODFATHER popup: Should show 1000 available
2. Open GODFATHER REVENGE popup: Should show 1200 available
3. **Consistency**: Each variant's list value = popup value

## Test Scenario 3: Ready Qty Deduction

### Step 3.1: Add Ready Qty to First Plan
1. Open GODFATHER Printing Plan
2. Click "Add Ready Qty"
3. Set Print/Ready Qty: 300
4. Save

### Step 3.2: Verify List Updates
1. Refresh or navigate back to Printing Plan List
2. **EXPECTED**: GODFATHER row now shows = **700** (1000 - 300)
3. **GODFATHER REVENGE**: Still shows **1200** (unchanged)

### Step 3.3: Verify Popup Reflects Change
1. Open GODFATHER popup again
2. **EXPECTED**: Available stock shows **700** (1000 - 300)
3. Already printed shows **300**

### Step 3.4: Add Ready Qty to Second Plan
1. Add 500 to GODFATHER REVENGE
2. Refresh List
3. **EXPECTED**: GODFATHER REVENGE now shows **700** (1200 - 500)
4. **GODFATHER**: Still shows **700** (unchanged)

## Test Scenario 4: Lacquer Plan Quantity Updates

### Step 4.1: Update Lacquer Plan Coating Qty
1. Go to Lacquer Plan for GODFATHER
2. Change Coating Completed Qty from 1000 to 1500
3. Save

### Step 4.2: Verify List Updates
1. Go to Printing Plan List
2. **EXPECTED**: GODFATHER printing plan now shows = **1200** (1500 - 300 already printed)
3. This requires Lacquer Plan update to sync to Printing Plan

### Step 4.3: Verify Popup Updates
1. Open GODFATHER popup
2. **EXPECTED**: Available stock shows **1200**
3. **Consistency**: List and popup match

## Test Scenario 5: Variant Isolation in Popup

### Step 5.1: Access Popup for GODFATHER
1. Open GODFATHER Printing Plan Ready Qty popup
2. **EXPECTED**: Only shows options/stock for GODFATHER variant
3. **OLD BUG #2**: Might show combined stock (1000+1200=2200)
4. **NEW**: Shows only 1000 (or 700 after printing)

### Step 5.2: Access Popup for GODFATHER REVENGE
1. Open GODFATHER REVENGE Printing Plan Ready Qty popup
2. **EXPECTED**: Only shows stock for GODFATHER REVENGE variant
3. Shows 700 (after Step 3.4 printing)

## Test Scenario 6: PLAIN Coating (No Change)

### Step 6.1: Create PLAIN Lacquer Plan
1. Create Lacquer Plan with:
   - Coating Shade: PLAIN
   - Any variant or no variant
   - Order Qty: 500
2. Create linked Printing Plan

### Step 6.2: Verify PLAIN Plans Unaffected
1. Go to Printing Plan List
2. **EXPECTED**: PLAIN plans show stock normally
3. No regression in PLAIN stock calculation

## Success Criteria

| Criterion | Expected | Status |
|-----------|----------|--------|
| Single variant colored stock correct | List shows 1000 for GODFATHER | ✓/✗ |
| Multiple variants independent | GODFATHER=1000, REVENGE=1200 | ✓/✗ |
| List matches popup | List value = popup value | ✓/✗ |
| Ready Qty deduction works | 1000 - 300 = 700 | ✓/✗ |
| Lacquer update syncs | Coating qty 1000→1500 reflects in list | ✓/✗ |
| Variant isolation | Each variant shows own stock | ✓/✗ |
| PLAIN unaffected | PLAIN plans still work | ✓/✗ |
| No hardcoded values | Uses actual data, not literals | ✓/✗ |
| New plans work | Fresh plans show correct stock | ✓/✗ |

## Edge Cases to Test

1. **Empty Lacquer Plans**: Lacquer with 0 coating → Printing shows 0
2. **Multiple Coating Entries**: Lacquer with qtyEntries → Stock calculated correctly
3. **Rejection Handling**: Coating with rejections → Deducted from available
4. **Date Changes**: Change plan date → Recalculated correctly
5. **Brand/Company Changes**: Change Printing Plan company → Stock recalculated
6. **Excel Import**: Import printing plans with variants → Stock correct on import
7. **Pagination**: Check multiple pages → Each shows correct independent stock

## Performance Notes

The fix uses the same `calculateCoatedStockLines()` function that the popup uses. Performance should be:
- Acceptable for lists with 10-50 items
- Slight improvement as results are cached across the same request (reqMemo)
- For large lists (100+), pagination ensures reasonable response time

## Rollback Plan

If regression occurs:
1. Revert the getPlansPaginated() changes in printingPlan.controller.js
2. The function will return to using `getDisplayedNonPlainStock()` with denormalized field
3. This is temporary; long-term fix requires syncing the denormalized field on Lacquer Plan updates
