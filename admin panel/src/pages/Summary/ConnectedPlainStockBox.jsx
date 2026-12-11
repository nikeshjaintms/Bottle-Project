import React, { useState, useEffect, useCallback, useRef } from 'react';
import Swal from 'sweetalert2';
import api from '../../services/api';
import { getDefaultDateForFinancialYear } from '../../utils/financialYearDate';

export default function ConnectedPlainStockBox({ companyId, bottleId, companyName, financialYear, onChanged }) {
  const userPermissions = (() => {
    try {
      const u = JSON.parse(localStorage.getItem('user') || '{}');
      return Array.isArray(u?.permissions) ? u.permissions : [];
    } catch {
      return [];
    }
  })();
  const isHidden = userPermissions.includes('hide-summary-stock-entry');
  const canRead = userPermissions.length === 0 || userPermissions.includes('read-summary-stock-entry');
  const canCreate = userPermissions.length === 0 || userPermissions.includes('create-summary-stock-entry');
  const canDelete = userPermissions.length === 0 || userPermissions.includes('delete-summary-stock-entry');

  const [group, setGroup] = useState(null);
  const [loadError, setLoadError] = useState(false);
  const [dateState, setDateState] = useState(() => ({
    financialYear,
    value: getDefaultDateForFinancialYear(financialYear),
  }));
  const date = dateState.financialYear === financialYear
    ? dateState.value
    : getDefaultDateForFinancialYear(financialYear);
  const setDate = (value) => setDateState({ financialYear, value });
  const [remark, setRemark] = useState('');
  const [splits, setSplits] = useState({});
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const fetchRequestRef = useRef(0);

  const fetchGroupInfo = useCallback(async () => {
    if (!companyId || !bottleId || bottleId === 'all' || isHidden || !canRead) {
      return;
    }
    const requestId = ++fetchRequestRef.current;
    try {
      const res = await api.get('/summary-stock-entry/connected-group-info', {
        params: { companyId, bottleId, toDate: date, financialYear: financialYear || undefined },
      });
      if (requestId !== fetchRequestRef.current) return;
      const nextGroup = res.data?.data || null;
      setGroup(nextGroup);
      setSplits(nextGroup
        ? Object.fromEntries(nextGroup.bottles.map((bottle) => [
          bottle._id,
          String(Math.max(0, Number(bottle.plainStock) || 0)),
        ]))
        : {});
      setLoadError(false);
    } catch (err) {
      if (requestId !== fetchRequestRef.current) return;
      console.error('Failed to load connected group info:', err);
      setGroup(null);
      setSplits({});
      setLoadError(true);
    }
  }, [companyId, bottleId, date, financialYear, isHidden, canRead]);

  useEffect(() => {
    if (!companyId || !bottleId || bottleId === 'all' || isHidden || !canRead) return undefined;
    let active = true;
    const requestId = ++fetchRequestRef.current;
    api.get('/summary-stock-entry/connected-group-info', {
      params: { companyId, bottleId, toDate: date, financialYear: financialYear || undefined },
    })
      .then((res) => {
        if (!active || requestId !== fetchRequestRef.current) return;
        const nextGroup = res.data?.data || null;
        setGroup(nextGroup);
        setSplits(nextGroup
          ? Object.fromEntries(nextGroup.bottles.map((bottle) => [
            bottle._id,
            String(Math.max(0, Number(bottle.plainStock) || 0)),
          ]))
          : {});
        setLoadError(false);
      })
      .catch((err) => {
        if (!active || requestId !== fetchRequestRef.current) return;
        console.error('Failed to load connected group info:', err);
        setGroup(null);
        setSplits({});
        setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [companyId, bottleId, date, financialYear, isHidden, canRead]);

  if (!companyId || !bottleId || bottleId === 'all' || isHidden || !canRead) {
    return null;
  }

  if (loadError) {
    return (
      <div className="card border-0 shadow-sm mt-3" data-testid="connected-plain-stock-card">
        <div className="card-body text-danger small fw-semibold">
          Connected group could not be loaded
        </div>
      </div>
    );
  }

  if (!group) {
    return null;
  }

  const handleBottleChange = (targetId, val) => {
    setSplits((current) => ({ ...current, [targetId]: val }));
  };

  const totalNum = Number(group.totalPlainStock) || 0;
  const splitSum = group.bottles.reduce((acc, b) => acc + (Number(splits[b._id]) || 0), 0);
  const areSplitsValid = group.bottles.every((bottle) => {
    const value = splits[bottle._id];
    return value !== undefined && value !== '' && Number.isInteger(Number(value)) && Number(value) >= 0;
  });
  const isSplitMismatch = areSplitsValid && splitSum !== totalNum;
  const canSubmit = areSplitsValid && splitSum === totalNum && !saving;

  const handleSave = async (e) => {
    e.preventDefault();
    if (submittingRef.current || !canSubmit) return;

    const payloadSplits = group.bottles.map((b) => ({
      bottleId: b._id,
      qty: Math.max(0, Math.floor(Number(splits[b._id]) || 0)),
    }));

    submittingRef.current = true;
    setSaving(true);
    try {
      const response = await api.post('/summary-stock-entry/connected-plain-stock', {
        companyId,
        connectionId: group._id,
        qty: totalNum,
        date,
        remark,
        splits: payloadSplits,
      });
      const savedData = response.data?.data || {};
      const savedBottles = Array.isArray(savedData.bottles) ? savedData.bottles : [];
      const savedQtyByBottle = new Map(
        savedBottles.map((bottle) => [String(bottle._id), Number(bottle.plainStock) || 0])
      );
      setGroup((current) => {
        if (!current) return current;
        const nextBottles = current.bottles.map((bottle) => ({
          ...bottle,
          plainStock: savedQtyByBottle.has(String(bottle._id))
            ? savedQtyByBottle.get(String(bottle._id))
            : bottle.plainStock,
        }));
        const savedEntry = {
          _id: savedData.groupEntryId,
          date,
          remark,
          totalQty: totalNum,
          bottles: payloadSplits,
        };
        return {
          ...current,
          bottles: nextBottles,
          totalPlainStock: savedBottles.length > 0
            ? nextBottles.reduce((sum, bottle) => sum + (Number(bottle.plainStock) || 0), 0)
            : current.totalPlainStock,
          entries: [savedEntry, ...(current.entries || [])],
        };
      });
      setRemark('');
      await fetchGroupInfo();
      if (onChanged) await onChanged();
      window.dispatchEvent(new Event('financialYearsRefresh'));
      Swal.fire('Saved', 'Connected plain stock saved.', 'success');
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to save connected plain stock';
      Swal.fire('Cannot Save', msg, 'error');
    } finally {
      setSaving(false);
      submittingRef.current = false;
    }
  };

  const handleDelete = async (groupEntryId) => {
    const confirm = await Swal.fire({
      title: 'Delete allocation?',
      text: 'This will remove this saved allocation and recalculate bottle stock.',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Delete',
      confirmButtonColor: '#d33',
    });
    if (!confirm.isConfirmed) return;

    try {
      await api.delete(`/summary-stock-entry/connected-group/${encodeURIComponent(groupEntryId)}`);
      await fetchGroupInfo();
      if (onChanged) await onChanged();
      window.dispatchEvent(new Event('financialYearsRefresh'));
      Swal.fire('Deleted', 'Connected bottle allocation deleted.', 'success');
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to delete allocation';
      Swal.fire('Cannot Delete', msg, 'error');
    }
  };

  return (
    <div className="card border-0 shadow-sm mt-3" data-testid="connected-plain-stock-card">
      <div className="card-header bg-white border-bottom d-flex align-items-center justify-content-between py-2">
        <span className="fw-semibold">
          <i className="bi bi-diagram-3 me-2 text-primary" />
          Plain Stock (Connected Bottles) — {group.name}
        </span>
        <div className="d-flex align-items-center gap-2">
          <small className="text-muted" data-testid="connected-current-equation">
            Current: {group.totalPlainStock} = {group.bottles.map((b) => b.plainStock).join(' + ')}
          </small>
          {companyName && <span className="badge bg-light text-dark">{companyName}</span>}
        </div>
      </div>
      <div className="card-body">
        {canCreate && (
          <form onSubmit={handleSave}>
            <div className="d-flex flex-wrap align-items-start gap-2 mb-3">
              <div className="d-flex flex-column align-items-center">
                <label className="small fw-semibold mb-1">Total Plain Stock</label>
                <input
                  type="number"
                  className="form-control form-control-sm"
                  style={{ width: '110px' }}
                  value={totalNum}
                  readOnly
                  aria-label="Total current plain stock"
                  data-testid="connected-total-input"
                />
              </div>
              <span className="fw-bold mt-1">=</span>
              {group.bottles.map((bottle, idx) => (
                <React.Fragment key={bottle._id}>
                  {idx > 0 && <span className="fw-bold mt-1">+</span>}
                  <div className="d-flex flex-column align-items-center">
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className={`form-control form-control-sm ${isSplitMismatch ? 'is-invalid' : ''}`}
                      style={{ width: '110px' }}
                      value={splits[bottle._id] ?? ''}
                      onChange={(e) => handleBottleChange(bottle._id, e.target.value)}
                      data-testid={`connected-bottle-input-${idx}`}
                      required
                    />
                    <span className="small mt-1 text-center">
                      {bottle.plainBottleName || bottle.bottleName}
                    </span>
                  </div>
                </React.Fragment>
              ))}
            </div>

            {isSplitMismatch && (
              <div className="text-danger small fw-semibold mb-2" data-testid="connected-overflow-error">
                Bottle quantities ({splitSum}) must equal total plain stock ({totalNum}).
              </div>
            )}

            <div className="row g-2 align-items-end">
              <div className="col-md-3">
                <label className="form-label small mb-1">Date</label>
                <input
                  type="date"
                  className="form-control form-control-sm"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  required
                />
              </div>
              <div className="col-md-6">
                <label className="form-label small mb-1">Remark</label>
                <input
                  type="text"
                  className="form-control form-control-sm"
                  value={remark}
                  onChange={(e) => setRemark(e.target.value)}
                  placeholder="Remark"
                />
              </div>
              <div className="col-md-3">
                <button
                  type="submit"
                  className="btn-accent btn-sm w-100 fw-semibold d-flex align-items-center justify-content-center gap-1 py-1"
                  disabled={!canSubmit}
                  data-testid="connected-save-btn"
                >
                  {saving ? 'Saving...' : 'Save Allocation'}
                </button>
              </div>
            </div>
          </form>
        )}
        {group.entries?.length > 0 && (
          <div className="mt-4">
            <div className="d-flex align-items-center justify-content-between mb-2">
              <h6 className="mb-0 fw-bold text-dark">Saved Allocations</h6>
              <span className="badge bg-light text-dark">{group.entries.length}</span>
            </div>
            <div className="table-responsive border rounded-2" style={{ maxHeight: '280px' }}>
              <table className="table table-sm table-hover align-middle mb-0">
                <thead className="table-light sticky-top">
                  <tr>
                    <th>Date</th>
                    <th>Total</th>
                    {group.bottles.map((bottle) => (
                      <th key={bottle._id}>{bottle.plainBottleName || bottle.bottleName}</th>
                    ))}
                    <th>Remark</th>
                    {canDelete && <th className="text-end">Action</th>}
                  </tr>
                </thead>
                <tbody>
                  {group.entries.map((entry) => {
                    const allocationByBottle = new Map(
                      (entry.bottles || []).map((item) => [String(item.bottleId), Number(item.qty) || 0])
                    );
                    return (
                      <tr key={entry._id}>
                        <td>{entry.date ? new Date(entry.date).toISOString().split('T')[0] : ''}</td>
                        <td className="fw-semibold">{Number(entry.totalQty) || 0}</td>
                        {group.bottles.map((bottle) => (
                          <td key={bottle._id}>{allocationByBottle.get(String(bottle._id)) || 0}</td>
                        ))}
                        <td>{entry.remark || '—'}</td>
                        {canDelete && (
                          <td className="text-end">
                            <button
                              type="button"
                              className="btn btn-link p-0 text-danger"
                              onClick={() => handleDelete(entry._id)}
                              title="Delete allocation"
                              aria-label="Delete allocation"
                            >
                              <i className="bi bi-trash" />
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
