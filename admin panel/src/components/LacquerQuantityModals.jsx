import { useState, useEffect, useRef, useCallback } from 'react';
import Swal from 'sweetalert2';
import API from '../services/api';
import { getBalanceToMake, getCoatedQty } from '../utils/lacquerPlanUtils';

const getIndiaDateInput = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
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

/**
 * Order Qty Modal - for adding to existing order quantity
 */
export function OrderQtyModal({ show, plan, onClose, onSave }) {
  const [addQty, setAddQty] = useState('');
  const [entryDate, setEntryDate] = useState(() => {
    return getIndiaDateInput();
  });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (show && plan) {
      setAddQty('');
      // Set default date to plan date if available
      if (plan.planDate) {
        setEntryDate(getIndiaDateInput(new Date(plan.planDate)));
      } else {
        setEntryDate(getIndiaDateInput());
      }
    }
  }, [show, plan]);

  const handleSave = async () => {
    const quantity = Number(addQty);
    if (!addQty || !Number.isInteger(quantity) || quantity === 0) {
      Swal.fire('Error', 'Please enter a non-zero quantity', 'error');
      return;
    }

    const calculatedNewOrder = (plan.orderQty || 0) + quantity;
    if (calculatedNewOrder < 0) {
      Swal.fire('Error', 'Order quantity cannot reduce the total below zero', 'error');
      return;
    }

    if (!entryDate) {
      Swal.fire('Error', 'Please select a date', 'error');
      return;
    }

    setLoading(true);
    try {
      const response = await API.post(`/lacquer-plan/${plan._id}/add-order-qty`, {
        qty: Number(addQty),
        date: getEntryDateTime(entryDate),
        note: ''
      });

      if (response.data.success) {
        onSave(response.data.data);
        Swal.fire({
          icon: 'success',
          title: 'Added!',
          text: response.data.message,
          toast: true,
          position: 'top-end',
          timer: 2000,
          showConfirmButton: false
        });
        onClose();
      }
    } catch (error) {
      Swal.fire('Error', error.response?.data?.message || 'Failed to add order qty', 'error');
    } finally {
      setLoading(false);
    }
  };

  if (!show || !plan) return null;

  const newOrderQty = (plan.orderQty || 0) + (Number(addQty) || 0);

  return (
    <div className="modal show lacquer-quantity-modal" style={{ display: 'block', backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div className="modal-dialog lacquer-quantity-dialog lacquer-compact-quantity-dialog" onClick={e => e.stopPropagation()}>
        <div className="modal-content lacquer-quantity-content">
          <div className="modal-header lacquer-quantity-header">
            <h5 className="modal-title">Add Order Qty</h5>
            <button type="button" className="btn-close btn-close-white" onClick={onClose}></button>
          </div>
          <div className="modal-body lacquer-quantity-body">
            <div className="lacquer-order-plan-summary">
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Plain Bottle</span>
                <span className="lacquer-order-summary-value">{plan.bottleName || '-'}</span>
              </div>
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Variant</span>
                <span className="lacquer-order-summary-value">{plan.variantId?.variantName || plan.variantName || '-'}</span>
              </div>
            </div>
            <div className="mb-3">
              <label className="form-label">Entry Date</label>
              <input
                type="date"
                className="form-control"
                value={entryDate}
                onChange={e => setEntryDate(e.target.value)}
                disabled={loading}
              />
            </div>
            <div className="mb-3">
              <label className="form-label">Add / Subtract Qty</label>
              <input
                type="number"
                className="form-control"
                value={addQty}
                onChange={e => setAddQty(e.target.value)}
                placeholder="Enter quantity to add or subtract (e.g. +500 or -200)"
                disabled={loading}
              />
              <small className="text-muted mt-2 d-block">
                New order qty = {plan.orderQty || 0} + {Number(addQty) || 0} = <strong>{newOrderQty}</strong>
              </small>
            </div>
          </div>
          <div className="modal-footer lacquer-quantity-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={loading}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleSave} disabled={loading || !addQty}>
              {loading ? 'Saving...' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Coating Completed Qty Modal - for adding to coating completed quantity (Prompt BT)
 * Supports per-source and per-bottle lines (Shayona and connected bottles),
 * and single-line mode for bottles without connections or Shayona stock.
 */
export function CoatingQtyModal({ show, plan, onClose, onSave }) {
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
    const currentReqId = ++requestIdRef.current;
    setLoading(true);
    setError('');
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    debounceTimerRef.current = setTimeout(async () => {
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

        const res = await API.post(`/lacquer-plan/${plan._id}/preview-coated-qty`, payload);
        if (res.data?.success && res.data?.requestId === requestIdRef.current) {
          const data = res.data.data;
          setIsMultiLine(Boolean(data.isMultiLine));
          setServerPreview(data);

          setLines(prevLines => {
            if (!prevLines || prevLines.length === 0) {
              return data.lines || [];
            }
            // Update line metadata from server while preserving user inputs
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
        if (currentReqId === requestIdRef.current) {
          setLoading(false);
        }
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
        response = await API.post(`/lacquer-plan/${plan._id}/add-coated-qty`, payload);
      } else {
        const boxSize = serverPreview?.lines?.[0]?.bottlePerBox || Number(plan.boxQty) || 0;
        const rBoxes = Number(singleRejectionBoxes) || 0;
        const rLoose = Number(singleRejectionQty) || 0;
        const rQty = rBoxes * boxSize + rLoose;
        response = await API.post(`/lacquer-plan/${plan._id}/add-coated-qty`, {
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
        Swal.fire({
          icon: 'success',
          title: 'Added!',
          text: response.data.message,
          toast: true,
          position: 'top-end',
          timer: 2000,
          showConfirmButton: false
        });
        onClose();
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to add coated qty';
      setError(msg);
    } finally {
      setSaving(false);
    }
  };

  if (!show || !plan) return null;

  const boxSize = Number(plan?.boxQty) || serverPreview?.lines?.[0]?.bottlePerBox || '-';
  const availableStockDisplay = serverPreview?.availablePlainStock ?? '-';
  const singleLineError = serverPreview?.lines?.[0]?.lineError;

  return (
    <div className="modal show lacquer-quantity-modal" style={{ display: 'block', backgroundColor: 'rgba(0,0,0,0.5)' }} onClick={onClose}>
      <div
        className={`modal-dialog lacquer-quantity-dialog ${isMultiLine ? 'lacquer-multiline-quantity-dialog' : 'lacquer-compact-quantity-dialog'}`}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-content lacquer-quantity-content">
          <div className="modal-header lacquer-quantity-header">
            <h5 className="modal-title">Add Coating Completed Qty</h5>
            <button type="button" className="btn-close btn-close-white" onClick={onClose}></button>
          </div>
          <div className="modal-body lacquer-quantity-body">
            <div className="lacquer-order-plan-summary mb-3">
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Plain Bottle</span>
                <span className="lacquer-order-summary-value">{plan.bottleName || '-'}</span>
              </div>
              <div className="lacquer-order-summary-item">
                <span className="lacquer-order-summary-label">Variant</span>
                <span className="lacquer-order-summary-value">{plan.variantId?.variantName || plan.variantName || '-'}</span>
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
              /* MULTI-LINE MODE (Prompt BT) */
              <div className="mb-3">
                <div className="d-flex justify-content-between align-items-center mb-2">
                  <span className="small fw-bold text-muted text-uppercase" style={{ fontSize: '11px' }}>
                    Available Plain Stock for this entry: <b>{availableStockDisplay}</b>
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
                            This row already coated: <b>{line.coatedSoFar}</b>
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
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Qty Coated</label>
                                <input
                                  type="number"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid border-danger' : ''}`}
                                  placeholder="Coated qty"
                                  value={line.coatQty !== undefined ? line.coatQty : ''}
                                  onChange={e => handleLineQtyChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster}
                                  aria-invalid={Boolean(line.lineError)}
                                />
                              </div>
                              <div className="col-4">
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Rej Boxes</label>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid border-danger' : ''}`}
                                  placeholder="Boxes"
                                  value={line.rejectionBoxes !== undefined ? line.rejectionBoxes : ''}
                                  onChange={e => handleLineRejectionBoxesChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster || !line.bottlePerBox}
                                  aria-invalid={Boolean(line.lineError)}
                                />
                              </div>
                              <div className="col-4">
                                <label className="form-label small text-muted mb-1" style={{ fontSize: '11px' }}>Rej Loose</label>
                                <input
                                  type="number"
                                  min="0"
                                  step="1"
                                  className={`form-control form-control-sm text-center ${line.lineError ? 'is-invalid border-danger' : ''}`}
                                  placeholder="Loose"
                                  value={line.rejectionLooseQty !== undefined ? line.rejectionLooseQty : ''}
                                  onChange={e => handleLineRejectionLooseChange(line.key, e.target.value)}
                                  disabled={saving || !hasMaster}
                                  aria-invalid={Boolean(line.lineError)}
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
                    Qty coated now total: <strong>{serverPreview?.totalCoatedNow ?? 0}</strong>
                  </div>
                  <small className="text-muted d-block">{serverPreview?.rejectedSummaryText || 'Rejected total = 0'}</small>
                  <small className="text-muted d-block">{serverPreview?.newTotalText || 'New total = 0'}</small>
                  <small className="text-muted d-block">{serverPreview?.balanceText || 'Balance to make = 0'}</small>
                  <small className="text-muted d-block">
                    {serverPreview?.plainStockSummaryText ? (
                      serverPreview.plainStockSummaryText
                    ) : (
                      'Plain Stock = 0'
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
              /* SINGLE LINE MODE (exact behavior as before) */
              <div className="mb-3">
                <label className="form-label">Qty coated now (Add or Subtract)</label>
                <input
                  type="number"
                  className={`form-control ${singleLineError ? 'is-invalid border-danger' : ''}`}
                  value={singleCoatQty}
                  onChange={e => handleSingleCoatQtyChange(e.target.value)}
                  placeholder="Enter whole quantity coated"
                  disabled={saving}
                  aria-invalid={Boolean(singleLineError)}
                />
                <div className="row g-2 mt-2 align-items-end">
                  <div className="col-6">
                    <label className="form-label">Rejection Boxes</label>
                    <input
                      type="number"
                      className={`form-control ${singleLineError ? 'is-invalid border-danger' : ''}`}
                      min="0"
                      step="1"
                      value={singleRejectionBoxes}
                      onChange={e => handleSingleRejectionBoxesChange(e.target.value)}
                      placeholder="Boxes"
                      disabled={saving || !boxSize}
                      aria-invalid={Boolean(singleLineError)}
                    />
                  </div>
                  <div className="col-6">
                    <label className="form-label">Rejection Qty</label>
                    <input
                      type="number"
                      className={`form-control ${singleLineError ? 'is-invalid border-danger' : ''}`}
                      min="0"
                      step="1"
                      value={singleRejectionQty}
                      onChange={e => handleSingleRejectionQtyChange(e.target.value)}
                      placeholder="Loose bottles"
                      disabled={saving}
                      aria-invalid={Boolean(singleLineError)}
                    />
                  </div>
                </div>
                <small className="text-muted d-block mt-1">Bottle per box: {boxSize}</small>
                <small className="text-muted d-block">Available plain stock for this entry: {availableStockDisplay}</small>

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
                  {serverPreview?.plainStockSummaryText || 'Plain Stock = 0'}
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
