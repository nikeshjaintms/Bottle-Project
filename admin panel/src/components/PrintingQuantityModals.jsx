import { useState, useEffect, useRef, useCallback } from 'react';
import Swal from 'sweetalert2';
import API from '../services/api';
import { hasPositiveLooseQty } from '../utils/planQuantityUtils';

const isPlainPlan = plan => (plan?.coatingShade || '').trim().toUpperCase() === 'PLAIN';

const getIndiaDateInput = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date || new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
};

const getEntryDateTime = date => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return new Date(`${date}T${values.hour}:${values.minute}:${values.second}+05:30`).toISOString();
};

const sourceId = source => (source?.companyId?._id || source?.companyId || source?._id || source)?.toString();

const getReadyBoxFields = row => {
  const bottlePerBox = Number(row.boxQty);
  if (!Number.isFinite(bottlePerBox) || bottlePerBox <= 0) {
    return { readyBoxes: null, looseQty: null, showLooseQty: false };
  }

  const printedQty = Number(row.producedQty ?? row.coatingCompletedQty ?? row.readyQty ?? 0);
  const readyBoxes = Math.floor(printedQty / bottlePerBox);
  const looseQty = printedQty - (readyBoxes * bottlePerBox);

  return {
    readyBoxes,
    looseQty,
    showLooseQty: printedQty !== 0
  };
};

const sourceSplitSuggestion = (quantity, sources, currentAllocation) => {
  let remaining = Math.max(0, Number(quantity) || 0);
  const ownId = sources.find(source => source.isOwnCompany)?.companyId;
  const ordered = [...sources].sort((a, b) => {
    if (a.companyId === ownId) return -1;
    if (b.companyId === ownId) return 1;
    return a.companyName.localeCompare(b.companyName);
  });
  return ordered.map(source => {
    const alreadyAllocated = currentAllocation
      .filter(allocation => sourceId(allocation) === source.companyId)
      .reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
    const remainingAvailable = Math.max(0, (Number(source.available) || 0) - alreadyAllocated);
    const allocated = Math.min(remaining, remainingAvailable);
    remaining -= allocated;
    return { companyId: source.companyId, qty: allocated };
  });
};

function PrintingQuantityModal({ show, plan, subType, onClose, onSave }) {
  const [details, setDetails] = useState(null);
  const [addQty, setAddQty] = useState('');
  const [rejectionQty, setRejectionQty] = useState('');
  const [rejectionBoxes, setRejectionBoxes] = useState('');
  const [entryDate, setEntryDate] = useState('');
  const [sources, setSources] = useState([]);
  const [split, setSplit] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const isReady = subType === 'ready';
  const plainPlan = isPlainPlan(details || plan);
  const boxSize = Number(details?.boxQty) || 0;
  const readyStockAvailable = Number(details?.coatedStockAvailable);
  const rejectedQuantity = (Number(rejectionBoxes) || 0) * boxSize + (Number(rejectionQty) || 0);

  useEffect(() => {
    if (!show || !plan?._id) return undefined;
    let active = true;
    setDetails(null);
    setError('');
    API.get(`/printing-plan/${plan._id}`)
      .then(response => {
        if (!active) return;
        const current = response.data?.data;
        if (!current) throw new Error('Printing Plan details were not returned.');
        setDetails(current);
        setRejectionQty('');
        setRejectionBoxes('');
        setEntryDate(getIndiaDateInput(current.planDate ? new Date(current.planDate) : new Date()));
        const availableSources = current.stockContext?.sources || [];
        const formattedSources = availableSources.map(source => ({
          companyId: sourceId(source),
          companyName: source.companyName || source.companyId?.name || 'Company',
          available: Number(source.available) || 0,
          isOwnCompany: sourceId(source) === sourceId({ companyId: current.companyId })
        }));
        setSources(formattedSources);
        setSplit(sourceSplitSuggestion(current.producedQty, formattedSources, current.stockAllocation || []));
      })
      .catch(fetchError => {
        if (active) setError(fetchError.response?.data?.message || fetchError.message || 'Failed to load Printing Plan details.');
      });
    return () => {
      active = false;
    };
  }, [show, plan]);

  const updateQuantity = value => {
    let nextQty = Number(value) || 0;
    let nextError = '';
    if (isReady && plainPlan && Number.isFinite(readyStockAvailable) && nextQty > 0 && nextQty + rejectedQuantity > readyStockAvailable) {
      nextQty = Math.max(0, readyStockAvailable - rejectedQuantity);
      nextError = `Ready and rejected quantities exceed available plain stock. Maximum additional quantity: ${readyStockAvailable}.`;
    } else if (isReady && !plainPlan && Number.isFinite(readyStockAvailable)) {
      if (nextQty + rejectedQuantity > readyStockAvailable) {
        nextError = `Ready and rejected quantities exceed available coated stock. Available: ${readyStockAvailable}.`;
      }
    }
    setError(nextError);
    setAddQty(value === '' ? '' : String(nextQty));
    if (isReady && plainPlan) {
      setSplit(sourceSplitSuggestion(nextQty, sources, details?.stockAllocation || []));
    }
  };

  const updateRejectedTotal = requestedTotal => {
    let total = Math.max(0, Number(requestedTotal) || 0);
    const maxRejected = !Number.isFinite(readyStockAvailable)
      ? Number.POSITIVE_INFINITY
      : Math.max(0, readyStockAvailable - Math.max(0, Number(addQty) || 0));
    if (total > maxRejected) {
      total = maxRejected;
      setError(`Rejected Qty exceeds available ${plainPlan ? 'plain' : 'coated'} stock. Maximum rejection quantity: ${maxRejected}.`);
    } else {
      setError('');
    }
    setRejectionBoxes(boxSize > 0 ? String(Math.floor(total / boxSize)) : '');
    setRejectionQty(boxSize > 0 ? String(total % boxSize || '') : String(total || ''));
    if (plainPlan) {
      setSplit(sourceSplitSuggestion(Number(addQty) || 0, sources, details?.stockAllocation || []));
    }
  };

  const updateRejectionQuantity = value => {
    const looseQty = Number(value);
    if (boxSize > 0 && value !== '' && Number.isInteger(looseQty) && looseQty >= 0) {
      const totalRejected = (Number(rejectionBoxes) || 0) * boxSize + looseQty;
      updateRejectedTotal(totalRejected);
      return;
    }
    updateRejectedTotal((Number(rejectionBoxes) || 0) * boxSize + (Number(value) || 0));
  };

  const updateRejectionBoxes = value => {
    updateRejectedTotal((Number(value) || 0) * boxSize + (Number(rejectionQty) || 0));
  };

  const updateSplit = (companyId, value) => {
    const qty = value === '' ? 0 : Math.max(0, parseInt(value, 10) || 0);
    const updated = split.map(item => item.companyId === companyId ? { ...item, qty } : item);
    const nextSplit = [...updated];
    let remaining = Math.max(0, quantityToAdd - nextSplit.reduce((sum, item) => sum + item.qty, 0));
    for (const source of sources) {
      if (source.companyId === companyId) continue;
      const currentAllocation = (details?.stockAllocation || [])
        .filter(allocation => sourceId(allocation) === source.companyId)
        .reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
      const maxAvailable = Math.max(0, source.available - currentAllocation);
      const index = nextSplit.findIndex(item => item.companyId === source.companyId);
      if (index < 0 || remaining <= 0) continue;
      const amount = Math.min(remaining, maxAvailable);
      nextSplit[index] = { ...nextSplit[index], qty: amount };
      remaining -= amount;
    }
    setSplit(nextSplit);
  };

  const handleSave = async () => {
    const wholeQuantity = Number(addQty) || 0;
    const rejectedBoxes = Number(rejectionBoxes) || 0;
    const rejectedLooseQty = Number(rejectionQty) || 0;
    const rejectedQuantity = rejectedBoxes * boxSize + rejectedLooseQty;
    const quantity = wholeQuantity;
    if ((!addQty && !rejectionQty && !rejectionBoxes) || !Number.isInteger(wholeQuantity) || !Number.isInteger(rejectedBoxes) || rejectedBoxes < 0 || !Number.isInteger(rejectedLooseQty) || rejectedLooseQty < 0 || (rejectedBoxes > 0 && boxSize <= 0) || (quantity === 0 && (!isReady || rejectedQuantity <= 0))) {
      setError('Enter whole and rejection quantities as whole numbers, with a non-zero total.');
      return;
    }
    if (wholeQuantity < 0 && rejectedQuantity > 0) {
      setError('Rejection Qty cannot be added when subtracting quantity.');
      return;
    }
    if (isReady && !Number.isFinite(readyStockAvailable)) {
      setError('Available stock could not be verified. Reload the plan and try again.');
      return;
    }
    const totalStockUse = isReady ? quantity + rejectedQuantity : quantity;
    if (isReady && totalStockUse > 0 && Number.isFinite(readyStockAvailable) && totalStockUse > readyStockAvailable) {
      setError(`${plainPlan ? 'Ready and rejected quantities exceed available plain stock' : 'Ready and rejected quantities exceed available coated stock'}. Available: ${readyStockAvailable}.`);
      return;
    }
    if (!entryDate) {
      setError('Select an entry date.');
      return;
    }
    if (isReady && plainPlan && quantity > 0) {
      const splitTotal = split.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
      if (splitTotal !== quantity) {
        const availableBySource = sources.map(source => {
          const alreadyAllocated = currentAllocation
            .filter(allocation => sourceId(allocation) === source.companyId)
            .reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
          return `${source.companyName}: ${Math.max(0, source.available - alreadyAllocated)}`;
        }).join(', ');
        setError(`Stock split must add up to ${quantity} (now ${splitTotal}). Available by source: ${availableBySource || 'none'}.`);
        return;
      }
    }

    setLoading(true);
    setError('');
    try {
      const body = {
        qty: quantity,
        rejectionQty: isReady ? rejectedQuantity : 0,
        rejectionBoxes: isReady ? rejectedBoxes : 0,
        rejectionLooseQty: isReady ? rejectedLooseQty : 0,
        date: getEntryDateTime(entryDate)
      };
      if (isReady && plainPlan) {
        body.stockSources = sources.map(source => source.companyId);
        if (quantity > 0) {
          body.stockAllocation = split.map(item => ({ companyId: item.companyId, qty: Number(item.qty) || 0 }));
        }
      }
      const endpoint = isReady ? 'add-ready-qty' : 'add-order-qty';
      const response = await API.post(`/printing-plan/${details._id}/${endpoint}`, body);
      const updated = response.data.data;
      setDetails(updated);
      setAddQty('');
      setRejectionQty('');
      setRejectionBoxes('');
      const availableSources = updated.stockContext?.sources || [];
      const formattedSources = availableSources.map(source => ({
        companyId: sourceId(source),
        companyName: source.companyName || source.companyId?.name || 'Company',
        available: Number(source.available) || 0,
        isOwnCompany: sourceId(source) === sourceId({ companyId: updated.companyId })
      }));
      setSources(formattedSources);
      setSplit(sourceSplitSuggestion(updated.producedQty, formattedSources, updated.stockAllocation || []));
      onSave(updated);
      onClose();
      Swal.fire({
        icon: 'success',
        title: 'Saved',
        text: response.data.message,
        toast: true,
        position: 'top-end',
        timer: 1800,
        showConfirmButton: false
      });
    } catch (saveError) {
      setError(saveError.response?.data?.message || saveError.message || 'Failed to save quantity.');
    } finally {
      setLoading(false);
    }
  };

  if (!show || !plan) return null;

  const currentOrder = Number(details?.orderQty) || 0;
  const currentReady = Number(details?.producedQty) || 0;
  const currentQty = isReady ? currentReady : currentOrder;
  const wholeQuantity = Number(addQty) || 0;
  const quantityToAdd = wholeQuantity;
  const nextQty = currentQty + quantityToAdd;
  const currentAllocation = details?.stockAllocation || [];
  const currentRejectedQty = Number(details?.readyRejectionQty) || 0;
  const stockBeforePlan = plainPlan
    ? readyStockAvailable + currentReady + currentRejectedQty
    : readyStockAvailable;
  const plainStockAfterUpdate = plainPlan
    ? stockBeforePlan - nextQty - currentRejectedQty - rejectedQuantity
    : stockBeforePlan - quantityToAdd - rejectedQuantity;
  const nextBalance = currentOrder - nextQty;

  return (
    <div className="modal show lacquer-quantity-modal" style={{ display: 'block', backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="modal-dialog lacquer-quantity-dialog lacquer-compact-quantity-dialog modal-lg" onClick={event => event.stopPropagation()}>
        <div className="modal-content lacquer-quantity-content">
          <div className="modal-header lacquer-quantity-header">
            <h5 className="modal-title">Add {isReady ? 'Ready (Printed) Qty' : 'Order Qty'}</h5>
            <button type="button" className="btn-close btn-close-white" onClick={onClose} aria-label="Close" />
          </div>
          <div className="modal-body lacquer-quantity-body">
            {!details && !error && <div className="text-center py-3">Loading Printing Plan...</div>}
            {details && (
              <>
                <div className="lacquer-order-plan-summary">
                  <div className="lacquer-order-summary-item">
                    <span className="lacquer-order-summary-label">Plain Bottle</span>
                    <span className="lacquer-order-summary-value">
                      {details.plainBottleName || details.plainBottle || details.bottleName || details.itemId?.bottleName || '-'}
                    </span>
                  </div>
                  <div className="lacquer-order-summary-item">
                    <span className="lacquer-order-summary-label">Variant</span>
                    <span className="lacquer-order-summary-value">
                      {details.printingVariant || details.printingToBeDone || details.itemId?.variantId?.variantName || '-'}
                    </span>
                  </div>
                </div>
                <div className="mb-3">
                  <label className="form-label">Entry Date</label>
                  <input type="date" className="form-control" value={entryDate} onChange={event => setEntryDate(event.target.value)} disabled={loading} />
                </div>
                <div className="mb-3">
                  <label className="form-label">{isReady ? 'Ready (Printed) Qty' : 'Add / Subtract Qty'}</label>
                  <input
                    type="number"
                    className="form-control"
                    value={addQty}
                    onChange={event => updateQuantity(event.target.value)}
                    max={isReady && Number.isFinite(readyStockAvailable)
                      ? readyStockAvailable - rejectedQuantity
                      : undefined}
                    placeholder={isReady ? 'Enter whole printed quantity' : 'Enter a whole quantity'}
                    disabled={loading}
                  />
                  {isReady && (
                    <>
                      <div className="row g-2 mt-2 align-items-end">
                        <div className="col-6">
                          <label className="form-label">Rejection Boxes</label>
                          <input
                            type="number"
                            className={`form-control ${error ? 'is-invalid' : ''}`}
                            min="0"
                            step="1"
                            value={rejectionBoxes}
                            onChange={event => updateRejectionBoxes(event.target.value)}
                            max={boxSize > 0 && Number.isFinite(readyStockAvailable) ? Math.floor(Math.max(0, readyStockAvailable - Math.max(0, wholeQuantity) - (Number(rejectionQty) || 0)) / boxSize) : undefined}
                            placeholder="Boxes"
                            disabled={loading || boxSize <= 0}
                          />
                        </div>
                        <div className="col-6">
                          <label className="form-label">Rejection Qty</label>
                          <input
                            type="number"
                            className={`form-control ${error ? 'is-invalid' : ''}`}
                            min="0"
                            step="1"
                            value={rejectionQty}
                            onChange={event => updateRejectionQuantity(event.target.value)}
                            max={Number.isFinite(readyStockAvailable) ? Math.max(0, readyStockAvailable - Math.max(0, wholeQuantity) - (Number(rejectionBoxes) || 0) * boxSize) : undefined}
                            placeholder="Loose bottles"
                            disabled={loading}
                          />
                        </div>
                      </div>
                      <small className="text-muted d-block mt-1">Bottle per box: {boxSize || '-'}</small>
                      <small className="text-muted d-block">
                        Rejected total = {rejectionBoxes || 0} × {boxSize || 0} + {rejectionQty || 0} = <strong>{rejectedQuantity}</strong>
                      </small>
                    </>
                  )}
                  <small className="text-muted d-block mt-1">
                    New total = {currentQty} + {wholeQuantity} = <strong>{nextQty}</strong>
                  </small>
                  {isReady && (
                    <>
                      <small className="text-muted d-block">
                        Balance to make = {currentOrder} − {nextQty} = <strong>{nextBalance}</strong>
                      </small>
                      {boxSize > 0 && (() => {
                        const readyBoxSummary = getReadyBoxFields({ boxQty: boxSize, producedQty: nextQty });
                        return (
                          <small className="text-muted d-block">
                            Ready Boxes = <strong>{readyBoxSummary.readyBoxes ?? 0}</strong>{hasPositiveLooseQty(readyBoxSummary.looseQty) ? <> · Loose = <strong>{readyBoxSummary.looseQty}</strong></> : null}
                          </small>
                        );
                      })()}
                      {plainPlan && (
                        <small className="text-muted d-block">
                          Plain Stock = {stockBeforePlan} − {nextQty} − {currentRejectedQty + rejectedQuantity} rejected = <strong className={plainStockAfterUpdate < 0 ? 'text-danger' : 'text-success'}>{plainStockAfterUpdate}</strong>
                        </small>
                      )}
                      {!plainPlan && (
                        <small className="text-muted d-block">
                          Coated Stock = {stockBeforePlan} − {quantityToAdd} ready − {rejectedQuantity} rejected = <strong className={plainStockAfterUpdate < 0 ? 'text-danger' : 'text-success'}>{plainStockAfterUpdate}</strong>
                        </small>
                      )}
                    </>
                  )}
                </div>
                {isReady && plainPlan && sources.length > 0 && (
                  <div className="mb-3 p-2 bg-light border rounded">
                    <div className="small fw-bold text-muted mb-2 text-uppercase">Stock from</div>
                    <div className="d-flex flex-wrap gap-3">
                      {sources.map(source => {
                        const splitItem = split.find(item => item.companyId === source.companyId);
                        const alreadyAllocated = currentAllocation
                          .filter(allocation => sourceId(allocation) === source.companyId)
                          .reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
                        const availableForEntry = Math.max(0, source.available - alreadyAllocated);
                        return (
                          <label key={source.companyId} className="d-flex align-items-center gap-2">
                            <span className="badge bg-secondary">{source.companyName}</span>
                            <input
                              type="number"
                              className="form-control form-control-sm text-center"
                              style={{ width: 90 }}
                              min="0"
                              max={availableForEntry}
                              aria-label={`${source.companyName} allocation`}
                              value={splitItem?.qty ?? 0}
                              onChange={event => updateSplit(source.companyId, event.target.value)}
                              disabled={loading || quantityToAdd <= 0}
                            />
                            <small className="text-muted">Available {availableForEntry}</small>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
                {error && <div className="alert alert-danger py-2">{error}</div>}
              </>
            )}
            {error && !details && <div className="alert alert-danger mt-3">{error}</div>}
          </div>
          <div className="modal-footer lacquer-quantity-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={loading}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={handleSave} disabled={loading || !details || (!addQty && !(isReady && (rejectionQty || rejectionBoxes)))}>
              {loading ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function PrintingOrderQtyModal(props) {
  return <PrintingQuantityModal {...props} subType="order" />;
}

/**
 * Plain Bottle Ready Qty Modal - for adding Ready (Printed) Qty on Plain Coating Shade
 * Exact UI and Logics as CoatingQtyModal in LacquerQuantityModals:
 * - Real-time debounced preview via /printing-plan/:id/preview-ready-qty
 * - Multi-line mode for multiple sources / connected bottles (with line checkboxes, stock badges, BPB badges, per-line ready and rejection boxes/loose)
 * - Single-line mode for simple single-source bottles
 * - Summary box with formulas and stock per line
 * - Saves via /printing-plan/:id/add-ready-qty
 */
export function PrintingPlainReadyQtyModal({ show, plan, onClose, onSave }) {
  const [entryDate, setEntryDate] = useState(() => getIndiaDateInput(plan?.planDate ? new Date(plan.planDate) : new Date()));
  const [singleCoatQty, setSingleCoatQty] = useState('');
  const [singleRejectionBoxes, setSingleRejectionBoxes] = useState('');
  const [singleRejectionQty, setSingleRejectionQty] = useState('');

  const hasMultipleSourcesOrConnections = Boolean(
    (plan?.stockAllocation && plan.stockAllocation.length > 1) ||
    (plan?.stockSources && plan.stockSources.length > 1) ||
    (plan?.bottleBreakdown && plan.bottleBreakdown.length > 1) ||
    (plan?.connectedBottles && plan.connectedBottles.length > 0)
  );
  const [lines, setLines] = useState([]);
  const [isMultiLine, setIsMultiLine] = useState(hasMultipleSourcesOrConnections);
  const [serverPreview, setServerPreview] = useState(null);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const requestIdRef = useRef(0);
  const debounceTimerRef = useRef(null);

  // Debounced preview requester
  const requestServerPreview = useCallback((dateVal, linesVal, singleQtyVal, singleRBoxesVal, singleRLooseVal) => {
    if (!plan?._id) return;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    debounceTimerRef.current = setTimeout(async () => {
      const currentReqId = ++requestIdRef.current;
      try {
        const payload = {
          entryDate: dateVal,
          lines: (linesVal || []).map(l => ({
            key: l.key,
            companyId: l.companyId,
            bottleId: l.bottleId,
            bottleName: l.bottleName,
            checked: Boolean(l.checked),
            coatQty: l.coatQty,
            rejectionBoxes: l.rejectionBoxes,
            rejectionLooseQty: l.rejectionLooseQty
          })),
          singleCoatQty: singleQtyVal,
          singleRejectionBoxes: singleRBoxesVal,
          singleRejectionQty: singleRLooseVal,
          requestId: currentReqId
        };

        const res = await API.post(`/printing-plan/${plan._id}/preview-ready-qty`, payload);
        if (res.data?.success && res.data?.requestId === requestIdRef.current) {
          const data = res.data.data;
          setIsMultiLine(Boolean(data.isMultiLine));
          setServerPreview(data);

          setLines(prevLines => {
            if (!prevLines || prevLines.length === 0) {
              return data.lines || [];
            }
            return (data.lines || []).map(serverLine => {
              const existing = prevLines.find(p => p.key === serverLine.key);
              return {
                ...serverLine,
                checked: existing ? existing.checked : serverLine.checked,
                coatQty: existing ? existing.coatQty : serverLine.coatQty,
                rejectionBoxes: existing ? existing.rejectionBoxes : serverLine.rejectionBoxes,
                rejectionLooseQty: existing ? existing.rejectionLooseQty : serverLine.rejectionLooseQty
              };
            });
          });

          setError(data.error || '');
        }
      } catch (err) {
        if (currentReqId === requestIdRef.current) {
          setError(err.response?.data?.message || err.message || 'Failed to calculate preview');
        }
      } finally {
        setLoading(false);
      }
    }, 200);
  }, [plan]);

  // Initial load when modal opens or plan changes
  useEffect(() => {
    if (!show || !plan) return undefined;
    const initialDate = getIndiaDateInput(plan.planDate ? new Date(plan.planDate) : new Date());
    setEntryDate(initialDate);
    setSingleCoatQty('');
    setSingleRejectionBoxes('');
    setSingleRejectionQty('');
    setLines([]);
    setIsMultiLine(hasMultipleSourcesOrConnections);
    setServerPreview(null);
    setError('');
    setLoading(true);

    requestServerPreview(initialDate, [], '', '', '');

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
    };
  }, [show, plan, requestServerPreview]);

  // Handle entry date change
  const handleEntryDateChange = (newDate) => {
    setEntryDate(newDate);
    requestServerPreview(newDate, lines, singleCoatQty, singleRejectionBoxes, singleRejectionQty);
  };

  // Handlers for multi-line mode
  const handleToggleLine = (lineKey, checked) => {
    const updated = (lines || []).map(l => l.key === lineKey ? { ...l, checked } : l);
    setLines(updated);
    requestServerPreview(entryDate, updated, singleCoatQty, singleRejectionBoxes, singleRejectionQty);
  };

  const handleLineQtyChange = (lineKey, val) => {
    const updated = (lines || []).map(l => l.key === lineKey ? { ...l, coatQty: val } : l);
    setLines(updated);
    requestServerPreview(entryDate, updated, singleCoatQty, singleRejectionBoxes, singleRejectionQty);
  };

  const handleLineRejectionBoxesChange = (lineKey, val) => {
    const updated = (lines || []).map(l => l.key === lineKey ? { ...l, rejectionBoxes: val } : l);
    setLines(updated);
    requestServerPreview(entryDate, updated, singleCoatQty, singleRejectionBoxes, singleRejectionQty);
  };

  const handleLineRejectionLooseChange = (lineKey, val) => {
    const updated = (lines || []).map(l => l.key === lineKey ? { ...l, rejectionLooseQty: val } : l);
    setLines(updated);
    requestServerPreview(entryDate, updated, singleCoatQty, singleRejectionBoxes, singleRejectionQty);
  };

  // Handlers for single-line mode
  const handleSingleCoatQtyChange = (val) => {
    setSingleCoatQty(val);
    requestServerPreview(entryDate, lines, val, singleRejectionBoxes, singleRejectionQty);
  };

  const handleSingleRejectionBoxesChange = (val) => {
    setSingleRejectionBoxes(val);
    requestServerPreview(entryDate, lines, singleCoatQty, val, singleRejectionQty);
  };

  const handleSingleRejectionQtyChange = (val) => {
    setSingleRejectionQty(val);
    requestServerPreview(entryDate, lines, singleCoatQty, singleRejectionBoxes, val);
  };

  // Save handler
  const handleSave = async () => {
    if (!serverPreview?.canSave) {
      if (serverPreview?.error) setError(serverPreview.error);
      return;
    }
    if (!entryDate) {
      setError('Please select an entry date.');
      return;
    }

    setSaving(true);
    setError('');

    try {
      let response;
      if (isMultiLine) {
        const activeLinesToSave = (lines || []).filter(l => l.checked && (Number(l.coatQty) !== 0 || Number(l.rejectionBoxes) > 0 || Number(l.rejectionLooseQty) > 0));
        const payload = {
          date: getEntryDateTime(entryDate),
          note: '',
          lines: activeLinesToSave.map(l => ({
            key: l.key,
            companyId: l.companyId,
            companyName: l.companyName,
            bottleId: l.bottleId,
            bottleName: l.bottleName,
            label: l.label,
            qty: Number(l.coatQty) || 0,
            rejectionBoxes: Number(l.rejectionBoxes) || 0,
            rejectionLooseQty: Number(l.rejectionLooseQty) || 0
          }))
        };
        response = await API.post(`/printing-plan/${plan._id}/add-ready-qty`, payload);
      } else {
        const boxSize = serverPreview?.lines?.[0]?.bottlePerBox || Number(plan.boxQty) || 0;
        const rBoxes = Number(singleRejectionBoxes) || 0;
        const rLoose = Number(singleRejectionQty) || 0;
        const rQty = rBoxes * boxSize + rLoose;
        response = await API.post(`/printing-plan/${plan._id}/add-ready-qty`, {
          qty: Number(singleCoatQty) || 0,
          rejectionBoxes: rBoxes,
          rejectionLooseQty: rLoose,
          rejectionQty: rQty,
          date: getEntryDateTime(entryDate),
          note: ''
        });
      }

      if (response?.data?.success) {
        onSave(response.data.data);
        onClose();
        Swal.fire({
          icon: 'success',
          title: 'Added!',
          text: response.data.message,
          toast: true,
          position: 'top-end',
          timer: 2000,
          showConfirmButton: false
        });
        setSingleCoatQty('');
        setSingleRejectionBoxes('');
        setSingleRejectionQty('');
        setLines([]);
        setServerPreview(null);
        requestServerPreview(entryDate, [], '', '', '');
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to add ready qty';
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  if (!show || !plan) return null;

  const boxSize = Number(plan?.boxQty) || serverPreview?.lines?.[0]?.bottlePerBox || '-';
  const availableStockDisplay = serverPreview?.availablePlainStock ?? '-';

  return (
    <div className="modal show lacquer-quantity-modal" style={{ display: 'block', backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div
        className={`modal-dialog lacquer-quantity-dialog ${isMultiLine ? 'lacquer-multiline-quantity-dialog' : 'lacquer-compact-quantity-dialog'}`}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-content lacquer-quantity-content">
          <div className="modal-header lacquer-quantity-header">
            <h5 className="modal-title">Add Ready (Printed) Qty</h5>
            <button type="button" className="btn-close btn-close-white" onClick={onClose}></button>
          </div>
          <div className="modal-body lacquer-quantity-body">
            <div className="lacquer-order-plan-summary mb-3">
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Plain Bottle</span>
                <span className="lacquer-order-summary-value">{plan.plainBottleName || plan.plainBottle || plan.bottleName || '-'}</span>
              </div>
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Variant</span>
                <span className="lacquer-order-summary-value">{plan.printingVariant || plan.printingToBeDone || plan.variantId?.variantName || plan.variantName || '-'}</span>
              </div>
            </div>

            <div className="mb-3">
              <label className="form-label fw-bold small">Entry Date</label>
              <input
                type="date"
                className="form-control"
                value={entryDate}
                onChange={e => handleEntryDateChange(e.target.value)}
                disabled={saving}
              />
            </div>

            {loading && !serverPreview ? (
              <div className="text-center py-4 text-muted small">Loading line stock details...</div>
            ) : isMultiLine ? (
              /* MULTI-LINE MODE */
              <div className="mb-3">
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <span className="small fw-bold text-muted text-uppercase" style={{ fontSize: '11px' }}>
                    Available {isPlainPlan(plan) ? "Plain" : "Coated"} Stock for this entry: <b>{availableStockDisplay}</b>
                  </span>
                </div>

                <div className="d-flex flex-column gap-2 mb-3">
                  {(lines || []).map(line => {
                    const hasMaster = line.hasMaster !== false && Boolean(line.bottlePerBox);
                    const isChecked = Boolean(line.checked);

                    return (
                      <div
                        key={line.key}
                        className={`p-2 border rounded ${isChecked ? 'bg-white shadow-sm' : 'bg-light text-muted'}`}
                        style={{ borderLeft: isChecked ? '4px solid #0d6efd' : '1px solid #dee2e6' }}
                      >
                        <div className="d-flex align-items-center justify-content-between flex-wrap gap-2">
                          <div className="form-check mb-0 d-flex align-items-center gap-2">
                            <input
                              className="form-check-input mt-0"
                              type="checkbox"
                              id={`check_${line.key}`}
                              checked={isChecked}
                              onChange={e => handleToggleLine(line.key, e.target.checked)}
                              disabled={saving}
                            />
                            <label className="form-check-label fw-bold small cursor-pointer" htmlFor={`check_${line.key}`}>
                              {line.label}
                            </label>
                          </div>
                          <div className="d-flex align-items-center gap-2 small">
                            <span className="badge bg-soft-primary text-primary border" title="Available stock after this entry">
                              Stock: <b>{line.afterStock ?? line.available}</b>
                            </span>
                            <span className="badge bg-light text-dark border" title="Bottle Per Box from master">
                              BPB: <b>{line.bottlePerBox || '-'}</b>
                            </span>
                          </div>
                        </div>

                        {line.coatedSoFar > 0 && (
                          <div className="text-muted small mt-1" style={{ fontSize: '11px' }}>
                            This row already printed: <b>{line.coatedSoFar}</b>
                          </div>
                        )}

                        {!hasMaster && (
                          <div className="text-danger small mt-1 fw-semibold" style={{ fontSize: '0.75rem' }}>
                            <i className="bi bi-exclamation-triangle-fill me-1"></i>
                            Missing Bottle Per Box master
                          </div>
                        )}

                        {isChecked && (
                          <div className="mt-2 pt-2 border-top">
                            <div className="row g-2 align-items-end">
                              <div className="col-4">
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Qty Ready</label>
                                <input
                                  type="number"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid' : ''}`}
                                  placeholder="Ready qty"
                                  value={line.coatQty !== undefined ? line.coatQty : ''}
                                  onChange={e => handleLineQtyChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster}
                                />
                              </div>
                              <div className="col-4">
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Rej Boxes</label>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid' : ''}`}
                                  placeholder="Boxes"
                                  value={line.rejectionBoxes !== undefined ? line.rejectionBoxes : ''}
                                  onChange={e => handleLineRejectionBoxesChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster || !line.bottlePerBox}
                                />
                              </div>
                              <div className="col-4">
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Rej Loose</label>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid' : ''}`}
                                  placeholder="Loose"
                                  value={line.rejectionLooseQty !== undefined ? line.rejectionLooseQty : ''}
                                  onChange={e => handleLineRejectionLooseChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster}
                                />
                              </div>
                            </div>
                            {line.lineError && (
                              <div className="text-danger small mt-1 fw-bold" style={{ fontSize: '0.75rem' }}>
                                <i className="bi bi-exclamation-circle-fill me-1"></i>
                                {line.lineError}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Summary Lines */}
                <div className="bg-light p-2 border rounded">
                  <div className="small fw-bold text-dark mb-1">
                    Qty printed now total: <strong>{serverPreview?.totalCoatedNow ?? 0}</strong>
                  </div>
                  <small className="text-muted d-block">{serverPreview?.rejectedSummaryText || 'Rejected total = 0'}</small>
                  <small className="text-muted d-block">{serverPreview?.newTotalText || 'New total = 0'}</small>
                  <small className="text-muted d-block">{serverPreview?.balanceText || 'Balance to make = 0'}</small>
                  <small className="text-muted d-block">
                    {serverPreview?.plainStockSummaryText ? (
                      serverPreview.plainStockSummaryText
                    ) : (
                      `${isPlainPlan(plan) ? 'Plain' : 'Coated'} Stock = 0`
                    )}
                  </small>
                  {serverPreview?.lineStockLines && serverPreview.lineStockLines.length > 0 && (
                    <div className="mt-2 pt-1 border-top">
                      <span className="small fw-bold text-muted d-block mb-1" style={{ fontSize: '10px' }}>STOCK PER LINE AFTER THIS ENTRY:</span>
                      {serverPreview.lineStockLines.map((formula, idx) => (
                        <div key={idx} className="small text-muted font-monospace" style={{ fontSize: '11px' }}>
                          {formula}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* SINGLE LINE MODE */
              <div className="mb-3">
                <label className="form-label">Qty ready now (Add or Subtract)</label>
                <input
                  type="number"
                  className={`form-control ${serverPreview?.error ? 'is-invalid' : ''}`}
                  value={singleCoatQty}
                  onChange={e => handleSingleCoatQtyChange(e.target.value)}
                  placeholder="Enter whole printed quantity"
                  disabled={saving}
                />
                <div className="row g-2 mt-2 align-items-end">
                  <div className="col-6">
                    <label className="form-label">Rejection Boxes</label>
                    <input
                      type="number"
                      className={`form-control ${serverPreview?.error ? 'is-invalid' : ''}`}
                      min="0"
                      step="1"
                      value={singleRejectionBoxes}
                      onChange={e => handleSingleRejectionBoxesChange(e.target.value)}
                      placeholder="Boxes"
                      disabled={saving || !boxSize}
                    />
                  </div>
                  <div className="col-6">
                    <label className="form-label">Rejection Qty</label>
                    <input
                      type="number"
                      className={`form-control ${serverPreview?.error ? 'is-invalid' : ''}`}
                      min="0"
                      step="1"
                      value={singleRejectionQty}
                      onChange={e => handleSingleRejectionQtyChange(e.target.value)}
                      placeholder="Loose bottles"
                      disabled={saving}
                    />
                  </div>
                </div>
                <small className="text-muted d-block mt-1">Bottle per box: {boxSize}</small>
                <small className="text-muted d-block">Available {isPlainPlan(plan) ? "plain" : "coated"} stock for this entry: {availableStockDisplay}</small>

                <small className="text-muted mt-2 d-block">
                  {serverPreview?.rejectedSummaryText || 'Rejected total = 0'}
                </small>
                <small className="text-muted d-block">
                  {serverPreview?.newTotalText || 'New total = 0'}
                </small>
                <small className="text-muted d-block">
                  {serverPreview?.balanceText || 'Balance to make = 0'}
                </small>
                <small className="text-muted d-block">
                  {serverPreview?.plainStockSummaryText || `${isPlainPlan(plan) ? 'Plain' : 'Coated'} Stock = 0`}
                </small>
              </div>
            )}

            {error && <div className="alert alert-danger mb-3 py-1 px-2 small">{error}</div>}
          </div>
          <div className="modal-footer lacquer-quantity-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={saving}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSave}
              disabled={saving || loading || !serverPreview?.canSave}
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function PrintingReadyQtyModal(props) {
  return <PrintingPlainReadyQtyModal {...props} />;
}
