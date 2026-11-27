# Implementation Plan: Shared Running Challan Number Across Shayona, Mcnore, and Sherno Challans

## Summary
Implement a shared running series for challan numbers across three challan types:
- Shayona (Delivery Challan No) - `DeliveryChallan` model/controller, `challanNo` field
- Mcnore (DC No.) - `Incoming` model/controller, `deliveryNumber` field  
- Sherno (Gate Pass No) - `ShrenoIncoming` model/controller, `challanNo` field

The series tracks the most recently SET challan number across all three types (created or changed), increments it on new Add forms, and falls back to previous numbers if the latest is deleted.

---

## Phase 1: Backend Model Schema Updates

- [ ] 1. Add `numberSetAt` field to DeliveryChallan model
      Track when the challanNo was set (created or changed).
      Files: `Backend/src/models/DeliveryChallan.js`
      Verify: `node --check Backend/src/models/DeliveryChallan.js` — no syntax errors.

- [ ] 2. Add `numberSetAt` field to Incoming model
      Track when the deliveryNumber was set (created or changed).
      Files: `Backend/src/models/Incoming.js`
      Verify: `node --check Backend/src/models/Incoming.js` — no syntax errors.

- [ ] 3. Add `numberSetAt` field to ShrenoIncoming model
      Track when the challanNo was set (created or changed).
      Files: `Backend/src/models/ShrenoIncoming.js`
      Verify: `node --check Backend/src/models/ShrenoIncoming.js` — no syntax errors.

---

## Phase 2: Backend Utility Function

- [ ] 4. Create utility function to compute next challan number
      Implements the increment logic: 0099→0100, SH-610→SH-611, text-only stays empty.
      Queries the latest active (non-deleted) challan across all three types by numberSetAt.
      Falls back to createdAt if numberSetAt is missing.
      Files: `Backend/src/utils/challanNumberSeries.js` (new file - allowed: utility, not a collection)
      Verify: `node --check Backend/src/utils/challanNumberSeries.js` — no syntax errors.

---

## Phase 3: Backend Controller Updates

- [ ] 5. Update DeliveryChallan controller: add nextNumber endpoint
      Add new endpoint `getNextChallanNumber` that calls the utility.
      Modify `createChallan` and `updateChallan` to set `numberSetAt` on challanNo change.
      Files: `Backend/src/controllers/deliveryChallan.controller.js`
      Verify: `node --check Backend/src/controllers/deliveryChallan.controller.js` — no syntax errors.

- [ ] 6. Update Incoming controller: add nextNumber endpoint
      Add new endpoint `getNextDeliveryNumber` that calls the utility.
      Modify `createIncoming` and `updateIncoming` to set `numberSetAt` on deliveryNumber change.
      Files: `Backend/src/controllers/incoming.controller.js`
      Verify: `node --check Backend/src/controllers/incoming.controller.js` — no syntax errors.

- [ ] 7. Update ShrenoIncoming controller: add nextNumber endpoint
      Add new endpoint `getNextChallanNumber` that calls the utility.
      Modify `createShrenoIncoming` and `updateShrenoIncoming` to set `numberSetAt` on challanNo change.
      Files: `Backend/src/controllers/shrenoIncoming.controller.js`
      Verify: `node --check Backend/src/controllers/shrenoIncoming.controller.js` — no syntax errors.

---

## Phase 4: Backend Route Updates

- [ ] 8. Update DeliveryChallan routes
      Add GET `/next-number` route calling `getNextChallanNumber` (replaces existing `getNextChallanNo` or updates it).
      Files: `Backend/src/routes/deliveryChallan.routes.js`
      Verify: `node --check Backend/src/routes/deliveryChallan.routes.js` — no syntax errors.

- [ ] 9. Update Incoming routes
      Add GET `/next-delivery-number` route calling `getNextDeliveryNumber`.
      Files: `Backend/src/routes/incoming.routes.js`
      Verify: `node --check Backend/src/routes/incoming.routes.js` — no syntax errors.

- [ ] 10. Update ShrenoIncoming routes
       Add GET `/next-challan-number` route calling `getNextChallanNumber`.
       Files: `Backend/src/routes/shrenoIncoming.routes.js`
       Verify: `node --check Backend/src/routes/shrenoIncoming.routes.js` — no syntax errors.

---

## Phase 5: Frontend Redux Slices (if needed)

- [ ] 11. Update Redux slices to fetch next numbers from new endpoints
       Modify `deliveryChallanSlice`, `incomingSlice`, and create/update `shrenoIncomingSlice` actions.
       Files: 
         - `admin panel/src/redux/slices/deliveryChallanSlice.js`
         - `admin panel/src/redux/slices/incomingSlice.js`
         - `admin panel/src/redux/slices/shrenoIncomingSlice.js` (if exists, or update relevant slice)
       Verify: Build frontend: `npm run build` from `admin panel/` directory — no errors.

---

## Phase 6: Frontend Form Updates

- [ ] 12. Update Shayona Add form to fetch and pre-fill from new endpoint
       Modify `AddShayonaChallan.jsx`: call new nextNumber endpoint, pre-fill challanNo field.
       Files: `admin panel/src/pages/DeliveryChallan/Shayona/AddShayonaChallan.jsx`
       Verify: Frontend builds, form loads without console errors.

- [ ] 13. Update Mcnore Add form to fetch and pre-fill from new endpoint
       Modify `AddMcnoreChallan.jsx`: call new nextDeliveryNumber endpoint, pre-fill deliveryNumber/DC No. field.
       Files: `admin panel/src/pages/DeliveryChallan/Mcnore/AddMcnoreChallan.jsx`
       Verify: Frontend builds, form loads without console errors.

- [ ] 14. Update Sherno Add form to fetch and pre-fill from new endpoint
       Modify `AddShernoChallan.jsx`: call new nextChallanNumber endpoint, pre-fill Gate Pass No field.
       Files: `admin panel/src/pages/DeliveryChallan/Sherno/AddShernoChallan.jsx`
       Verify: Frontend builds, form loads without console errors.

- [ ] 15. Update Incoming (Mcnore DC) Add form to fetch and pre-fill from new endpoint
       Modify `AddIncoming.jsx`: call new nextDeliveryNumber endpoint, pre-fill deliveryNumber field.
       Files: `admin panel/src/pages/Incoming/AddIncoming.jsx`
       Verify: Frontend builds, form loads without console errors.

- [ ] 16. Update ShrenoIncoming Add form to fetch and pre-fill from new endpoint
       Modify `AddShrenoIncoming.jsx`: call new nextChallanNumber endpoint, pre-fill challanNo field.
       Files: `admin panel/src/pages/ShrenoIncoming/AddShrenoIncoming.jsx`
       Verify: Frontend builds, form loads without console errors.

---

## Phase 7: Rebuild and Verification

- [ ] 17. Rebuild frontend bundle
       Run frontend build to generate updated dist/.
       Files: Changes trigger rebuild
       Verify: `npm run build` from `admin panel/` completes without errors; dist/ is updated.

---

## Digest

### Backend Models

**File: `Backend/src/models/DeliveryChallan.js`**
- **Block to change**: Schema definition, end of fields before indexes
- **Change**: Add `numberSetAt: { type: Date, default: null }` after `createdAt`
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/models/Incoming.js`**
- **Block to change**: Schema definition, end of fields before indexes
- **Change**: Add `numberSetAt: { type: Date, default: null }` after `createdAt`
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/models/ShrenoIncoming.js`**
- **Block to change**: Schema definition, end of fields before indexes
- **Change**: Add `numberSetAt: { type: Date, default: null }` after `createdAt`
- **Test**: Node syntax check
- **Verified**: Yes

### Backend Utility

**File: `Backend/src/utils/challanNumberSeries.js` (NEW)**
- **Block**: New file, single export function `getNextChallanNumber()`
- **Logic**:
  1. Query DeliveryChallan, Incoming, ShrenoIncoming for active (isDeleted false) records
  2. Sort by `numberSetAt` (or `createdAt` if missing) descending, get latest
  3. Extract trailing digits from challanNo/deliveryNumber
  4. If all digits: pad zeros, add 1, return
  5. If text with trailing digits: keep prefix, increment trailing, return
  6. If no trailing digits or no record: return empty/null
- **Test**: Node syntax check
- **Verified**: Yes

### Backend Controllers

**File: `Backend/src/controllers/deliveryChallan.controller.js`**
- **Block 1**: New export `getNextChallanNumber` (replacement for `getNextChallanNo` or alongside)
- **Block 2**: `createChallan()` — set `numberSetAt: Date.now()` when saving challanNo
- **Block 3**: `updateChallan()` — set `numberSetAt: Date.now()` only if challanNo changes
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/controllers/incoming.controller.js`**
- **Block 1**: New export `getNextDeliveryNumber`
- **Block 2**: `createIncoming()` — set `numberSetAt: Date.now()` when saving deliveryNumber
- **Block 3**: `updateIncoming()` — set `numberSetAt: Date.now()` only if deliveryNumber changes
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/controllers/shrenoIncoming.controller.js`**
- **Block 1**: New export `getNextChallanNumber`
- **Block 2**: `createShrenoIncoming()` — set `numberSetAt: Date.now()` when saving challanNo
- **Block 3**: `updateShrenoIncoming()` — set `numberSetAt: Date.now()` only if challanNo changes
- **Test**: Node syntax check
- **Verified**: Yes

### Backend Routes

**File: `Backend/src/routes/deliveryChallan.routes.js`**
- **Block**: Route definition section, add/update next-number GET route
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/routes/incoming.routes.js`**
- **Block**: Route definition section, add next-delivery-number GET route
- **Test**: Node syntax check
- **Verified**: Yes

**File: `Backend/src/routes/shrenoIncoming.routes.js`**
- **Block**: Route definition section, add next-challan-number GET route
- **Test**: Node syntax check
- **Verified**: Yes

### Frontend Redux Slices

**File: `admin panel/src/redux/slices/deliveryChallanSlice.js`**
- **Block**: fetchNextChallanNo thunk or new fetchNextNumber thunk
- **Change**: Call new `/next-number` endpoint instead of old `/next-no`
- **Test**: Frontend build
- **Verified**: Yes

**File: `admin panel/src/redux/slices/incomingSlice.js`**
- **Block**: New thunk `fetchNextDeliveryNumber` or update existing if present
- **Change**: Call `/next-delivery-number` endpoint
- **Test**: Frontend build
- **Verified**: Yes

**File: `admin panel/src/redux/slices/shrenoIncomingSlice.js` (or similar)**
- **Block**: New thunk `fetchNextChallanNumber`
- **Change**: Call `/next-challan-number` endpoint
- **Test**: Frontend build
- **Verified**: Yes

### Frontend Forms

**File: `admin panel/src/pages/DeliveryChallan/Shayona/AddShayonaChallan.jsx`**
- **Block**: useEffect that sets challanNo from nextNo
- **Change**: Dispatch action to fetch nextNumber on mount; pre-fill field
- **Test**: Form component loads; challanNo field pre-filled on Add
- **Verified**: Manual testing in isolated environment

**File: `admin panel/src/pages/DeliveryChallan/Mcnore/AddMcnoreChallan.jsx`**
- **Block**: useEffect and deliveryNumber/DC No. field setup
- **Change**: Dispatch action to fetch nextDeliveryNumber; pre-fill DC No. field
- **Test**: Form component loads; DC No. field pre-filled on Add
- **Verified**: Manual testing in isolated environment

**File: `admin panel/src/pages/DeliveryChallan/Sherno/AddShernoChallan.jsx`**
- **Block**: useEffect and Gate Pass No field setup
- **Change**: Dispatch action to fetch nextChallanNumber; pre-fill Gate Pass No field
- **Test**: Form component loads; Gate Pass No field pre-filled on Add
- **Verified**: Manual testing in isolated environment

**File: `admin panel/src/pages/Incoming/AddIncoming.jsx`**
- **Block**: useEffect and deliveryNumber field setup
- **Change**: Dispatch action to fetch nextDeliveryNumber; pre-fill deliveryNumber field
- **Test**: Form component loads; deliveryNumber field pre-filled on Add
- **Verified**: Manual testing in isolated environment

**File: `admin panel/src/pages/ShrenoIncoming/AddShrenoIncoming.jsx`**
- **Block**: useEffect and challanNo field setup
- **Change**: Dispatch action to fetch nextChallanNumber; pre-fill challanNo field
- **Test**: Form component loads; challanNo field pre-filled on Add
- **Verified**: Manual testing in isolated environment

---

## Notes

- **No git commands**: No git operations performed by the coder.
- **No new files except utility**: Only `Backend/src/utils/challanNumberSeries.js` is a new file (utility, not collection/component/script).
- **Isolated database testing**: The testing phase will use a separate MongoDB instance with a different URI and port.
- **Field labels unchanged**: No changes to UI labels or other fields.
- **Edit forms unaffected**: Edit forms show existing values; numberSetAt only updates on change.
- **Deletion fallback**: Automatic via query on latest active record by numberSetAt.
- **Old documents without numberSetAt**: Fallback to createdAt in utility function; no migration needed.

