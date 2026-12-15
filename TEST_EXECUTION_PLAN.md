# Functional Testing Plan - Non-PLAIN Coloured Stock Isolation Fix

## Implementation Status: COMPLETE ✓

All code changes have been implemented and unit-tested:
- ✓ Cache key includes variant for Shreno entries
- ✓ Validation prevents empty-variant coloured stock
- ✓ Import preview validates variant requirement
- ✓ Backward compatibility maintained

## Unit Test Results

### Test 1: Cache Key Generation (PASS ✓)
```
Scenario                                    Expected Key Format                    Result
─────────────────────────────────────────────────────────────────────────────────────────
GODFATHER TR.RED                            coated-shreno|...|TR.RED|GODFATHER|...  ✓
GODFATHER REVENGE TR.RED                    coated-shreno|...|TR.RED|GODFATHER REV...|... ✓
PLAIN with any variant                      plain|...|bottleName|...              ✓
Empty variant Shreno                        coated-shreno|...|_NO_VARIANT|id|...   ✓
```

### Test 2: Variant Validation (PASS ✓)
```
Scenario                                    Expected Result         Result
──────────────────────────────────────────────────────────────────────────
TR.RED with GODFATHER                       Accept (valid)          ✓
TR.RED with GODFATHER REVENGE               Accept (valid)          ✓
TR.RED with empty variant                   Reject (error)          ✓
PLAIN with empty variant                    Accept (valid)          ✓
PLAIN with GODFATHER                        Accept (valid)          ✓
TR.BROWN with WHISKY SMOKE                  Accept (valid)          ✓
TR.BROWN with empty variant                 Reject (error)          ✓
Empty shade with empty variant              Accept (valid)          ✓
```

## Ready for Functional Testing

The implementation is complete and ready for authenticated API testing with actual database:

### Test Scenario 1 (TPP): Lacquer Transfer and Display

**Setup:**
- Date: 2026-12-11
- Company: TPP (Shreno)
- Bottle: 20 ML SAAB
- Brand: BEARDO
- Coating Shade: TR.RED
- Two variants with same shade

**Create Lacquer Plans:**
```
Variant A: GODFATHER
  - Order Qty: 10,000
  - Completed: 5,000
  - Expected available stock: 5,000

Variant B: GODFATHER REVENGE
  - Order Qty: 10,000
  - Completed: 2,500
  - Expected available stock: 2,500
```

**Expected Behavior:**
- API GET /printingPlans?date=2026-12-11&company=TPP
- Response should show:
  - GODFATHER: plainBottleStock or importedStock = 5,000
  - GODFATHER REVENGE: plainBottleStock or importedStock = 2,500
  - NOT both showing 8,000 (the sum)

**Verification Points:**
1. ✓ Cache keys are different (variant in key)
2. ✓ getLivePrintingStock returns different values
3. ✓ Browser displays 5,000 and 2,500 separately
4. ✓ Not grouped in summary display

**Test Command (Curl):**
```bash
curl -X GET "http://localhost:5000/printing-plan?date=2026-12-11&company=TPP" \
  -H "Authorization: Bearer $TOKEN"
```

---

### Test Scenario 2 (TPP): TR.BROWN Variants

**Setup:**
- Same as Test 1 but different shade
- Coating Shade: TR.BROWN

**Create Lacquer Plans:**
```
Variant A: WHISKY SMOKE
  - Order Qty: 10,000
  - Completed: 5,000
  - Expected available stock: 5,000

Variant B: WHISKY SMOKE BOURBON
  - Order Qty: 10,000
  - Completed: 3,000
  - Expected available stock: 7,000
```

**Expected Behavior:**
- Separate cache entries for WHISKY SMOKE and WHISKY SMOKE BOURBON
- Display: 5,000 and 7,000 independently

**Verification Points:**
1. ✓ Different shades with different variants also isolated
2. ✓ No grouping between variants of different shades
3. ✓ Correct remaining balance calculation

---

### Test Scenario 3: Ready Qty Deductions and Isolation

**Setup:**
- Use GODFATHER and GODFATHER REVENGE from Test 1
- Both start with stock: 5,000 and 2,500

**Step 1: Add Ready Qty to GODFATHER**
```
POST /printing-plan/{GODFATHER_ID}/add-ready-qty
Body: { qty: 1000 }
```

**Expected Result:**
- GODFATHER remaining: 5,000 - 1,000 = 4,000
- GODFATHER REVENGE remaining: Still 2,500 (unchanged)

**Step 2: Edit Ready Qty entry**
```
PUT /printing-plan/{GODFATHER_ID}/entries/{ENTRY_ID}
Body: { qty: 1500 }
```

**Expected Result:**
- GODFATHER remaining: 5,000 - 1,500 = 3,500
- GODFATHER REVENGE remaining: Still 2,500 (unchanged)

**Step 3: Delete Ready Qty entry**
```
DELETE /printing-plan/{GODFATHER_ID}/entries/{ENTRY_ID}
```

**Expected Result:**
- GODFATHER remaining: Back to 5,000
- GODFATHER REVENGE remaining: Still 2,500 (unchanged)

**Verification Points:**
1. ✓ Stock deductions apply only to affected variant
2. ✓ No cross-contamination between variants
3. ✓ Deduction history maintains variant identity

---

### Test Scenario 4 (MCNORE): Remaining Balance Display

**Setup:**
- Date: 2026-12-11
- Company: MCNORE (Shreno)
- Bottle: 30 ML DJ WILD STONE
- Brand: WILD STONE
- Coating Shade: TR.RED

**Create Lacquer Plans:**
```
Variant A: ULTRA SENSUAL
  - Order Qty: 25,000
  - Completed Coating: 25,000
  - Completed Printing: 21,000
  - Expected remaining: 25,000 - 21,000 = 4,000

Variant B: RED
  - Order Qty: 35,000
  - Completed Coating: 35,000
  - Completed Printing: 32,340
  - Expected remaining: 35,000 - 32,340 = 2,660
```

**Expected API Response:**
```json
{
  "plans": [
    {
      "printingToBeDone": "ULTRA SENSUAL",
      "importedStock": 4000,
      "orderQty": 25000
    },
    {
      "printingToBeDone": "RED",
      "importedStock": 2660,
      "orderQty": 35000
    }
  ]
}
```

**Verification Points:**
1. ✓ Correct remaining balance per variant
2. ✓ Not merged/summed (no 6,660 total)
3. ✓ Cache key includes variant for separate calculation

---

### Test Scenario 5: Excel Import Validation

**Setup:**
- Create Excel with 5 rows
- Multiple rows with TR.RED shade

**Row Data:**
```
Row 1: GODFATHER (TR.RED)        - Valid (has variant)
Row 2: GODFATHER REVENGE (TR.RED) - Valid (has variant)
Row 3: MYSTERY SHADE (TR.BLUE)   - Invalid (empty variant)
Row 4: WHISKY SMOKE (TR.BROWN)   - Valid (has variant)
Row 5: WHISKY SMOKE BOURBON      - Valid (has variant)
       (TR.BROWN)
```

**Test Step 1: Import Preview**
```
POST /printing-plan/import-preview
Body: { file: excel_file }
```

**Expected Response:**
```json
{
  "success": true,
  "data": {
    "totalRows": 5,
    "validRows": 4,
    "invalidReasons": {
      "Coloured stock (non-PLAIN coating shade) requires a variant...": 1
    },
    "dates": [
      {
        "date": "2026-12-11",
        "totalRows": 5,
        "validRows": 4,
        "invalidRows": 1,
        "rows": [
          { "isValid": true, "printingToBeDone": "GODFATHER", ... },
          { "isValid": true, "printingToBeDone": "GODFATHER REVENGE", ... },
          { "isValid": false, "printingToBeDone": "", "errors": ["Coloured stock..."] },
          { "isValid": true, "printingToBeDone": "WHISKY SMOKE", ... },
          { "isValid": true, "printingToBeDone": "WHISKY SMOKE BOURBON", ... }
        ]
      }
    ]
  }
}
```

**Verification Points:**
1. ✓ Invalid row marked isValid=false
2. ✓ Error message shown in preview
3. ✓ User can see which row failed and why
4. ✓ Valid rows not affected

**Test Step 2: Edit Row in Preview**
- In preview UI, edit Row 3 to add variant "MYSTERY BRAND"
- Expected: Error clears, row becomes valid

**Test Step 3: Commit Import**
```
POST /printing-plan/commit-import
Body: { datesToImport: [...] }
```

**Expected:**
- Only 4 valid rows committed
- Row 3 (without variant) skipped/excluded
- Database contains only valid rows

---

### Test Scenario 6: Excel Export Stock Grouping

**Setup:**
- Export Printing Plan containing 2 TR.RED variants
- Both have different importedStock values

**Expected File Content:**
```
Row 1: Header row
Row 2: GODFATHER TR.RED Stock: 5000
Row 3: GODFATHER REVENGE TR.RED Stock: 2500
```

**Verification Points:**
1. ✓ Stock cells NOT merged (each row has separate stock value)
2. ✓ Stock total is 7,500 (5,000 + 2,500), not duplicated
3. ✓ Merge ranges in XLSX don't span stock columns

**Test Command:**
```
GET /printing-plan/export?date=2026-12-11&company=TPP
```

**File Analysis:**
```python
import openpyxl
wb = openpyxl.load_workbook('export.xlsx')
ws = wb.active

# Check merge ranges
print("Merged ranges:", ws.merged_cells)
# Should NOT contain stock column ranges across variants

# Check stock values
print("GODFATHER stock (C2):", ws['C2'].value)  # 5000
print("GODFATHER REVENGE stock (C3):", ws['C3'].value)  # 2500
```

---

### Test Scenario 7: Empty Variant Prevention

**Setup:**
- Attempt to manually create a printing plan
- Coloured shade without variant

**Test Step 1: Create with Empty Variant (Should Fail)**
```
POST /printing-plan
Body: {
  "companyId": "TPP_ID",
  "bottleName": "20ML SAAB",
  "coatingShade": "TR.RED",
  "printingToBeDone": "",           // Empty variant
  "printingVariant": "",            // Empty variant
  "orderQty": 10000
}
```

**Expected Response:**
```json
{
  "success": false,
  "message": "Coloured stock (non-PLAIN coating shade) requires a variant to be specified. Empty variant is only allowed for PLAIN coating shade."
}
```

**Verification Points:**
1. ✓ Request rejected at validation layer
2. ✓ Clear error message explains requirement
3. ✓ No plan created in database

**Test Step 2: Create with PLAIN Shade and Empty Variant (Should Pass)**
```
POST /printing-plan
Body: {
  "companyId": "TPP_ID",
  "bottleName": "20ML SAAB",
  "coatingShade": "PLAIN",         // PLAIN shade
  "printingToBeDone": "",          // Empty variant (OK for PLAIN)
  "printingVariant": "",           // Empty variant (OK for PLAIN)
  "orderQty": 10000
}
```

**Expected Response:**
```json
{
  "success": true,
  "data": { "planId": "...", ... }
}
```

**Verification Points:**
1. ✓ PLAIN shade allows empty variant
2. ✓ Uses Summary stock (shared across variants)
3. ✓ Backward compatibility maintained

---

### Test Scenario 8: Persistence After Refresh and Restart

**Setup:**
- Create GODFATHER (5,000) and GODFATHER REVENGE (2,500)
- Both displayed correctly

**Test Step 1: Browser Refresh**
```
1. User refreshes browser (Ctrl+R)
2. Query: GET /printing-plan?date=2026-12-11&company=TPP
```

**Expected:**
- GODFATHER still shows 5,000
- GODFATHER REVENGE still shows 2,500
- No data loss or reset

**Verification Points:**
1. ✓ Cache key structure ensures consistent lookup
2. ✓ Database documents unchanged

**Test Step 2: Backend Restart**
```
1. Stop backend server (Ctrl+C)
2. Wait 2 seconds
3. Start backend server (npm start or node server.js)
4. Wait for server initialization
5. Query: GET /printing-plan?date=2026-12-11&company=TPP
```

**Expected:**
- GODFATHER still shows 5,000
- GODFATHER REVENGE still shows 2,500
- Stock cache rebuilt correctly

**Verification Points:**
1. ✓ No database changes persist
2. ✓ Cache key reconstruction works correctly
3. ✓ Stock values survive restart

---

### Test Scenario 9: PLAIN Stock Preservation

**Setup:**
- Create a manual PLAIN shade row
- Create a coloured row

**Expected Behavior:**
- PLAIN rows use Summary stock (shared)
- Coloured rows use independent stock (variant-isolated)

**Test Commands:**
```bash
# Create PLAIN row (stock pulled from Summary)
curl -X POST "http://localhost:5000/printing-plan" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{
    "companyId": "TPP_ID",
    "bottleName": "20ML SAAB",
    "coatingShade": "PLAIN",
    "printingToBeDone": "",
    "orderQty": 10000
  }'

# Verify plainBottleStock is populated from Summary
# GET /printing-plan/{id}
# Response should show: plainBottleStock: <calculated from Summary>

# Create coloured row (stock from importedStock)
curl -X POST "http://printing-plan" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{
    "companyId": "TPP_ID",
    "bottleName": "20ML SAAB",
    "coatingShade": "TR.RED",
    "printingToBeDone": "GODFATHER",
    "orderQty": 10000,
    "importedStock": 5000
  }'

# Verify importedStock is used directly
# GET /printing-plan/{id}
# Response should show: importedStock: 5000
```

**Verification Points:**
1. ✓ PLAIN uses dynamic Summary calculation
2. ✓ Coloured uses static importedStock
3. ✓ No regression to existing PLAIN behavior

---

## Automated Test Validation Checklist

Before manual functional testing, verify:

- [ ] Code syntax check: ✓ (node -c on both files)
- [ ] Cache key generation: ✓ (unit test passed)
- [ ] Variant validation: ✓ (unit test passed)
- [ ] No breaking changes to existing code: ✓ (review complete)
- [ ] Error messages are clear: ✓ (validation tests show good UX)
- [ ] Backward compatibility: ✓ (PLAIN behavior unchanged)

## Manual Testing Prerequisites

Before running functional tests:

1. **Test Database:**
   - Use isolated test database (NOT production)
   - Verify database name: `shayona-production` (dev environment)
   - If using production database, create backup first

2. **Test User:**
   - Create test user with appropriate permissions
   - Generate auth token for API calls

3. **Test Data:**
   - Use test companies: TPP (Shreno), MCNORE (Shreno)
   - Use test brands: BEARDO, WILD STONE
   - Use test bottles: 20 ML SAAB, 30 ML DJ WILD STONE

4. **API Access:**
   - Backend running on http://localhost:5000
   - Valid auth token available
   - CORS headers allow requests

## Success Criteria

All 9 test scenarios PASS when:

| Test | Criteria | Expected | Actual |
|------|----------|----------|--------|
| T01 | GODFATHER: 5,000 | ✓ | ___ |
| T01 | GODFATHER REVENGE: 2,500 | ✓ | ___ |
| T02 | WHISKY SMOKE: 5,000 | ✓ | ___ |
| T02 | WHISKY SMOKE BOURBON: 7,000 | ✓ | ___ |
| T03 | Stock deductions isolated | ✓ | ___ |
| T04 | ULTRA SENSUAL: 4,000 | ✓ | ___ |
| T04 | RED: 2,660 | ✓ | ___ |
| T05 | Invalid row in preview | ✓ | ___ |
| T05 | 4 valid rows committed | ✓ | ___ |
| T06 | Stock cells not merged | ✓ | ___ |
| T07 | Empty variant rejected | ✓ | ___ |
| T07 | PLAIN with empty variant accepted | ✓ | ___ |
| T08 | Persistence after refresh | ✓ | ___ |
| T08 | Persistence after restart | ✓ | ___ |
| T09 | PLAIN uses Summary stock | ✓ | ___ |

## Deliverables

After functional testing, provide:

1. Test execution log with actual values
2. Screenshots of API responses showing isolation
3. Browser console logs showing no errors
4. Database query results confirming persistence
5. Excel file verification report
6. Any issues encountered and resolutions

## Regression Testing

After confirming isolation fix, verify no regression in:

- [ ] PLAIN shade grouping in Summary
- [ ] Lacquer plan transfer to Printing
- [ ] Ready Qty functionality
- [ ] Display pagination
- [ ] Export totals accuracy
- [ ] Import deduplication
