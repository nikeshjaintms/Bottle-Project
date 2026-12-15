# Manual Browser Testing Guide: Stock Fix Verification

## Objective
Manually verify that the fix works correctly in the actual browser interface.

---

## Prerequisites

✅ Backend is running  
✅ Fresh test plans are created in the database (created by verification script)  
✅ Application is accessible at http://localhost:3000 (or your configured URL)

---

## Test Scenario Setup

### Test Data
```
Company: TPP
Bottle: 20 ML SAAB
Brand: BEARDO
Coating Shade: TR RED

Lacquer Plan A:
  Variant: GODFATHER
  Coating Completed Qty: 1000

Lacquer Plan B:
  Variant: GODFATHER REVENGE
  Coating Completed Qty: 1200

Printing Plan A:
  Variant: GODFATHER
  Linked to Lacquer A
  Order Qty: 1000
  Ready Qty: 0

Printing Plan B:
  Variant: GODFATHER REVENGE
  Linked to Lacquer B
  Order Qty: 1200
  Ready Qty: 0
```

---

## TEST 1: Printing Plan List - Verify Stock Display

### Steps

1. **Login to Application**
   - Navigate to http://localhost:3000
   - Login with your credentials
   - Expected: Dashboard loads successfully

2. **Open Printing Plan List**
   - Click on "Printing Plan" menu
   - Click on "List" or "View Plans"
   - Wait for list to load
   - Expected: Table shows all printing plans

3. **Search for Test Plans**
   - Filter by Company: TPP
   - Filter by Bottle: 20 ML SAAB
   - Filter by Brand: BEARDO
   - Expected: At least 2 plans should appear

4. **Verify Stock Display - Plan A (GODFATHER)**
   - Look for plan with:
     - Variant: GODFATHER
     - Coating Shade: TR RED
   - Check "Plain/Coloured Bottle Stock Qty" column
   - **Expected Value: 1000** (not 0)
   - ✅ **PASS**: If you see 1000
   - ❌ **FAIL**: If you see 0 or any other value

5. **Verify Stock Display - Plan B (GODFATHER REVENGE)**
   - Look for plan with:
     - Variant: GODFATHER REVENGE
     - Coating Shade: TR RED
   - Check "Plain/Coloured Bottle Stock Qty" column
   - **Expected Value: 1200** (not 0)
   - ✅ **PASS**: If you see 1200
   - ❌ **FAIL**: If you see 0 or any other value

### Expected Result
```
Plan A (GODFATHER):           Stock = 1000 ✅
Plan B (GODFATHER REVENGE):   Stock = 1200 ✅
```

### Screenshot to Capture
- Take screenshot showing both plans with correct stock values
- Highlight the Stock column showing 1000 and 1200

---

## TEST 2: Edit Plan - Verify Stock Calculation in Edit View

### Steps

1. **Open Plan A (GODFATHER) in Edit Mode**
   - Find Plan A in the list
   - Click "Edit" or similar button
   - Expected: Edit page loads with plan details

2. **Check Stock Display in Edit Page**
   - Look for "Available Stock" or "Coloured Stock" field
   - **Expected Value: 1000** (represents available coating from Lacquer)
   - ✅ **PASS**: If you see 1000
   - ❌ **FAIL**: If you see 0

3. **Close Without Saving**
   - Click "Back" or "Cancel"
   - Expected: Returns to list view

### Screenshot to Capture
- Screenshot of Edit page showing stock value

---

## TEST 3: Ready Qty Popup - Verify Independent Stock

### Steps

1. **Open Plan A (GODFATHER) - Ready Qty Popup**
   - Find Plan A in the list
   - Click on "Ready" qty field or "Edit Ready" button
   - A popup should appear
   - Expected: Popup shows available stock calculation

2. **Check Available Coated Stock**
   - Look for field: "Available Coated Stock" or similar
   - **Expected Value: 1000** (only GODFATHER, not combined with REVENGE)
   - ✅ **PASS**: If you see 1000
   - ❌ **FAIL**: If you see 2200 (combined) or 0

3. **Enter Ready Qty: 300**
   - In the popup, enter 300 in "Ready Qty" or "Produced Qty" field
   - Expected: Calculator updates showing remaining stock

4. **Check Remaining Stock**
   - Look for field: "Remaining Stock" or "Balance" after entering 300
   - **Expected Value: 700** (1000 - 300)
   - ✅ **PASS**: If you see 700
   - ❌ **FAIL**: If you see 0, 1200, or 1900

5. **Save the Changes**
   - Click "Save" or "Update"
   - Expected: Popup closes, list updates

### Expected Result
```
Available Stock: 1000 ✅
After Ready 300: 700 ✅
```

### Screenshot to Capture
- Screenshot of popup showing:
  - Available Coated Stock: 1000
  - Ready Qty entered: 300
  - Remaining Stock: 700

---

## TEST 4: List - Verify Stock Updated After Edit

### Steps

1. **Look at List After Edit**
   - After saving Plan A with Ready Qty 300, observe the list
   - Find Plan A (GODFATHER)
   - Check "Ready Qty" column: should show **300**
   - Check "Plain/Coloured Stock Qty" column: should show **700** (1000 - 300)
   - ✅ **PASS**: If List shows Stock = 700
   - ❌ **FAIL**: If List shows Stock = 0, 1000, or 1200

2. **Verify Plan B Unchanged**
   - Find Plan B (GODFATHER REVENGE)
   - Check "Ready Qty" column: should show **0** (unchanged)
   - Check "Plain/Coloured Stock Qty" column: should show **1200** (unchanged)
   - ✅ **PASS**: If Plan B still shows Stock = 1200
   - ❌ **FAIL**: If Plan B shows Stock = 700 or 0

### Expected Result
```
Plan A (GODFATHER):           Stock = 700, Ready Qty = 300 ✅
Plan B (GODFATHER REVENGE):   Stock = 1200, Ready Qty = 0 ✅ (independent)
```

### Screenshot to Capture
- Screenshot showing both plans after update:
  - Plan A with updated stock and ready qty
  - Plan B unchanged (proving mutation isolation)

---

## TEST 5: Ready Qty Popup - Verify Plan B Unaffected

### Steps

1. **Open Plan B (GODFATHER REVENGE) - Ready Qty Popup**
   - Find Plan B in the list
   - Click on "Ready" qty field or "Edit Ready" button
   - Expected: Popup appears

2. **Check Available Coated Stock**
   - Look for field: "Available Coated Stock"
   - **Expected Value: 1200** (should NOT be 700, NOT be 2000, NOT be 1900)
   - ✅ **PASS**: If you see 1200
   - ❌ **FAIL**: If you see any other value

3. **Close Popup Without Saving**
   - Click "Cancel" or close popup
   - Expected: Returns to list

### Expected Result
```
Plan B Available Stock: 1200 ✅ (unaffected by Plan A update)
```

### Screenshot to Capture
- Screenshot of Plan B popup showing:
  - Available Coated Stock: 1200
  - Ready Qty: 0

---

## TEST 6: Lacquer Plan - Verify Variant Names

### Steps (Optional, for advanced verification)

1. **Open Lacquer Plan List**
   - Navigate to Lacquer Plan section
   - Expected: Lacquer plan list appears

2. **Filter by Test Data**
   - Filter by Company: TPP
   - Filter by Bottle: 20 ML SAAB
   - Filter by Coating Shade: TR RED
   - Expected: Should see at least 2 Lacquer plans

3. **Verify Variant Names**
   - Look for Lacquer Plan with Variant: GODFATHER
     - Coating Completed Qty: should show **1000**
   - Look for Lacquer Plan with Variant: GODFATHER REVENGE
     - Coating Completed Qty: should show **1200**
   - ✅ **PASS**: If both have correct variant names and quantities
   - ❌ **FAIL**: If variant names are missing, blank, or incorrect

### Screenshot to Capture
- Screenshot of Lacquer Plan list showing:
  - Two plans with different variants
  - Correct variant names
  - Correct coating quantities

---

## Regression Tests

### TEST 7: PLAIN Coating Shade (If Available)

1. **Find an Existing PLAIN Coating Plan**
   - Filter by Coating Shade: PLAIN
   - Expected: At least one plan appears

2. **Verify Stock Display**
   - Check "Stock" column
   - Expected: Should show a number (not 0, not error)
   - ✅ **PASS**: If PLAIN plans still display correctly
   - ⚠️ **WARNING**: If PLAIN plans behave differently than before

### TEST 8: MCNORE Plans (If Available)

1. **Find an Existing MCNORE Plan**
   - Filter by Plan Type: MCNORE (if available)
   - Expected: At least one plan appears

2. **Verify Stock Display**
   - Check "Stock" column
   - Expected: Should show a number (consistent with before)
   - ✅ **PASS**: If MCNORE plans work normally
   - ⚠️ **WARNING**: If behavior differs from before

---

## Summary Checklist

Use this checklist to verify all tests:

```
[ ] TEST 1: Plan A (GODFATHER) stock shows 1000 (not 0)
[ ] TEST 1: Plan B (GODFATHER REVENGE) stock shows 1200 (not 0)

[ ] TEST 2: Edit view shows available stock correctly

[ ] TEST 3: Popup shows Plan A available stock = 1000 (not 2200)
[ ] TEST 3: After entering 300, remaining = 700

[ ] TEST 4: After saving, list shows Plan A stock = 700
[ ] TEST 4: Plan B stock remains 1200 (independent)

[ ] TEST 5: Plan B popup still shows available stock = 1200

[ ] TEST 6: (Optional) Lacquer plans show correct variant names

[ ] TEST 7: (Optional) PLAIN plans still work correctly

[ ] TEST 8: (Optional) MCNORE plans still work correctly
```

---

## Expected Outcome

### ✅ ALL TESTS PASS
If all 8 tests pass:
- Bug #1 is fixed (List shows correct stock)
- Bug #2 is fixed (Popup shows independent stock)
- No regressions (PLAIN, MCNORE unchanged)
- **Status**: READY FOR PRODUCTION

### ❌ SOME TESTS FAIL
If any tests fail:
1. Take screenshots
2. Note which tests failed
3. Check the error messages in browser console (F12 → Console)
4. Report the findings

---

## Common Issues and Troubleshooting

### Issue: Stock shows 0 in List
- **Cause**: Fix not applied correctly or backend not restarted
- **Solution**: Restart backend service, verify code changes in printingPlan.controller.js

### Issue: Popup shows 2200 instead of 1000
- **Cause**: Variant matching not enforced
- **Solution**: Check calculateCoatedStockLines() function in controller

### Issue: Plan B stock changes when Plan A updates
- **Cause**: Variants not isolated
- **Solution**: Verify variantName field is populated and used in matching

### Issue: PLAIN or MCNORE plans stopped working
- **Cause**: Code change broke existing logic
- **Solution**: Verify conditional logic in getPlansPaginated() - should only affect non-PLAIN plans

---

## Browser Console Tips

To debug, open Developer Tools (F12) and check:

1. **Network Tab**
   - Find API call: `/api/printing-plan/paginated`
   - Check Response tab
   - Verify `plainStock` values in response

2. **Console Tab**
   - Look for any errors (red messages)
   - Expected: Should be clean (no errors)

3. **Application/Storage Tab**
   - Check Redux store (if applicable)
   - Verify `printingPlans` state has correct stock values

---

## Success Criteria

✅ **Test 1 & 2**: Both plans show independent stock in List (1000, 1200)
✅ **Test 3**: Popup shows independent stock before edit (1000)
✅ **Test 4**: After edit, List correctly updates (700, 1200)
✅ **Test 5**: Other variant unaffected by mutation
✅ **Tests 7 & 8**: No regressions

---

## Document Submission

After completing all tests:

1. **Collect Screenshots**
   - Screenshot from TEST 1 (List view with 1000 and 1200)
   - Screenshot from TEST 3 (Popup with 1000)
   - Screenshot from TEST 4 (Updated list with 700 and 1200)

2. **Create Test Report**
   - Document which tests passed/failed
   - Include timestamps
   - Attach screenshots

3. **Report Status**
   - If ALL PASS: Bug is fixed ✅
   - If ANY FAIL: Issue needs investigation

---

**Guide Created**: December 14, 2026  
**Status**: Ready for user browser-based testing  
**Confidence**: HIGH (database-level verification already passed)
