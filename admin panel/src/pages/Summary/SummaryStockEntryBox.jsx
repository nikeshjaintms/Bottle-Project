import React, { useState, useEffect, useCallback, useRef } from 'react';
import Swal from 'sweetalert2';
import api from '../../services/api';
import { getDefaultDateForFinancialYear } from '../../utils/financialYearDate';

const TYPE_META = {
  plain_stock: {
    title: 'Plain Bottle Stock',
    qtyLabel: 'Quantity',
    icon: 'bi-box-seam',
  },
  plain_rejection: {
    title: 'Plain Rejection / Broken',
    qtyLabel: 'Quantity',
    icon: 'bi-exclamation-triangle',
  },
  process_rejection: {
    title: 'Process Rejection / Broken',
    qtyLabel: 'Quantity',
    icon: 'bi-tools',
  },
};

export default function SummaryStockEntryBox({ type, companyId, bottleId, financialYear, onChanged }) {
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
  const canEdit = userPermissions.length === 0 || userPermissions.includes('edit-summary-stock-entry');
  const canDelete = userPermissions.length === 0 || userPermissions.includes('delete-summary-stock-entry');

  const meta = TYPE_META[type] || { title: type, qtyLabel: 'Quantity', icon: 'bi-journal-plus' };
  const [qty, setQty] = useState('');
  const [dateState, setDateState] = useState(() => ({
    financialYear,
    value: getDefaultDateForFinancialYear(financialYear),
  }));
  const date = dateState.financialYear === financialYear
    ? dateState.value
    : getDefaultDateForFinancialYear(financialYear);
  const setDate = (value) => setDateState({ financialYear, value });
  const [remark, setRemark] = useState('');
  const [saving, setSaving] = useState(false);
  const [groupBottles, setGroupBottles] = useState([]);
  const [selectedTargetBottleId, setSelectedTargetBottleId] = useState('');

  useEffect(() => {
    if (!companyId || !bottleId || !String(bottleId).startsWith('conn_')) {
      setGroupBottles([]);
      setSelectedTargetBottleId('');
      return;
    }
    api.get('/summary-stock-entry/connected-group-info', { params: { companyId, bottleId } })
      .then((res) => {
        const bottles = res.data?.data?.bottles || [];
        setGroupBottles(bottles);
        if (bottles.length > 0) setSelectedTargetBottleId(bottles[0]._id);
      })
      .catch(() => {
        setGroupBottles([]);
        setSelectedTargetBottleId('');
      });
  }, [companyId, bottleId]);

  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editQty, setEditQty] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editRemark, setEditRemark] = useState('');
  const submittingRef = useRef(false);
  const isConnectedBottle = String(bottleId || '').startsWith('conn_');
  const effectiveBottleId = isConnectedBottle ? selectedTargetBottleId : bottleId;

  const fetchList = useCallback(async (pageNum = 1, append = false) => {
    if (!companyId || !effectiveBottleId || effectiveBottleId === 'all') return;
    setLoadingList(true);
    try {
      const res = await api.get('/summary-stock-entry', {
        params: { type, companyId, bottleId: effectiveBottleId, financialYear: financialYear || undefined, page: pageNum, limit: 10 },
      });
      const data = res.data?.data || {};
      const newItems = Array.isArray(data.items) ? data.items : [];
      setItems((prev) => (append ? [...prev, ...newItems] : newItems));
      setHasMore(Boolean(data.hasMore));
      setPage(pageNum);
    } catch (err) {
      console.error(`Failed to load ${type} entries:`, err);
    } finally {
      setLoadingList(false);
    }
  }, [type, companyId, effectiveBottleId, financialYear]);

  useEffect(() => {
    setItems([]);
    setPage(1);
    setHasMore(false);
    fetchList(1, false);
  }, [fetchList]);

  if (!companyId || !bottleId || bottleId === 'all' || isHidden || !canRead) {
    return null;
  }

  const handleSave = async (e) => {
    e.preventDefault();
    if (submittingRef.current || saving || !effectiveBottleId) return;

    const numQty = Number(qty);
    if (!Number.isInteger(numQty) || numQty < 0) {
      Swal.fire('Invalid Quantity', 'Quantity must be a non-negative whole number.', 'warning');
      return;
    }

    submittingRef.current = true;
    setSaving(true);
    try {
      await api.post('/summary-stock-entry', {
        type,
        companyId,
        bottleId: effectiveBottleId,
        qty: numQty,
        date,
        remark,
      });
      setQty('');
      setRemark('');
      setDate(getDefaultDateForFinancialYear(financialYear));
      await fetchList(1, false);
      if (onChanged) await onChanged();
      window.dispatchEvent(new Event('financialYearsRefresh'));
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to save entry';
      Swal.fire('Cannot Save', msg, 'error');
    } finally {
      setSaving(false);
      submittingRef.current = false;
    }
  };

  const startEdit = (item) => {
    setEditingId(item._id);
    setEditQty(String(item.qty));
    setEditDate(item.date ? new Date(item.date).toISOString().split('T')[0] : todayStr());
    setEditRemark(item.remark || '');
  };

  const handleUpdate = async (id) => {
    const numQty = Number(editQty);
    if (!Number.isInteger(numQty) || numQty < 0) {
      Swal.fire('Invalid Quantity', 'Quantity must be a non-negative whole number.', 'warning');
      return;
    }
    try {
      await api.put(`/summary-stock-entry/${id}`, {
        qty: numQty,
        date: editDate,
        remark: editRemark,
      });
      setEditingId(null);
      await fetchList(1, false);
      if (onChanged) await onChanged();
      window.dispatchEvent(new Event('financialYearsRefresh'));
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to update';
      Swal.fire('Cannot Update', msg, 'error');
    }
  };

  const handleDelete = async (id) => {
    const confirm = await Swal.fire({
      title: 'Delete Entry?',
      text: 'This will remove the entry and revert the stock calculation.',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonText: 'Delete',
      confirmButtonColor: '#d33',
    });
    if (!confirm.isConfirmed) return;

    try {
      await api.delete(`/summary-stock-entry/${id}`);
      await fetchList(1, false);
      if (onChanged) await onChanged();
      window.dispatchEvent(new Event('financialYearsRefresh'));
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to delete';
      Swal.fire('Cannot Delete', msg, 'error');
    }
  };

  const handleScroll = (e) => {
    const { scrollTop, scrollHeight, clientHeight } = e.currentTarget;
    if (hasMore && !loadingList && scrollHeight - scrollTop - clientHeight < 40) {
      fetchList(page + 1, true);
    }
  };

  return (
    <div className="mt-3">
      <div className="bg-white border rounded-3 shadow-sm overflow-hidden">
        <div
          className="d-flex align-items-center justify-content-between px-3 py-2 border-bottom"
          style={{ background: 'linear-gradient(90deg, #f8fafc 0%, #eef2ff 100%)' }}
        >
          <div className="d-flex align-items-center gap-2">
            <span
              className="d-inline-flex align-items-center justify-content-center rounded-2 bg-primary bg-opacity-10 text-primary"
              style={{ width: '28px', height: '28px' }}
            >
              <i className={`bi ${meta.icon}`} />
            </span>
            <h6 className="mb-0 fw-bold text-dark">{meta.title}</h6>
          </div>
          {items.length > 0 && (
            <span className="badge rounded-pill bg-primary bg-opacity-10 text-primary border border-primary-subtle px-2 py-1">
              {items.length}{hasMore ? '+' : ''} {items.length === 1 ? 'entry' : 'entries'}
            </span>
          )}
        </div>

        <div className="p-3">
          {canCreate && (
            <form
              onSubmit={handleSave}
              className="row g-2 align-items-end p-2 rounded-2 border"
              style={{ backgroundColor: '#f8fafc' }}
            >
              <div className="col-md-3">
                <label className="form-label form-label-sm fw-semibold text-secondary mb-1">
                  {meta.qtyLabel}
                </label>
                <input
                  type="number"
                  min="0"
                  step="1"
                  className="form-control form-control-sm"
                  placeholder="Enter qty"
                  value={qty}
                  onChange={(e) => setQty(e.target.value)}
                  disabled={saving}
                  required
                />
              </div>
              <div className="col-md-3">
                <label className="form-label form-label-sm fw-semibold text-secondary mb-1">
                  Date
                </label>
                <input
                  type="date"
                  className="form-control form-control-sm"
                  value={date}
                  onChange={(e) => setDate(e.target.value)}
                  disabled={saving}
                  required
                />
              </div>
              <div className="col-md-4">
                <label className="form-label form-label-sm fw-semibold text-secondary mb-1">
                  Remark (optional)
                </label>
                <input
                  type="text"
                  className="form-control form-control-sm"
                  placeholder="Optional remark"
                  value={remark}
                  onChange={(e) => setRemark(e.target.value)}
                  disabled={saving}
                />
              </div>
              <div className="col-md-2">
                <button
                  type="submit"
                  className="btn-accent btn-sm w-100 fw-semibold d-flex align-items-center justify-content-center gap-1 py-1"
                  disabled={saving}
                >
                  {saving ? (
                    <>
                      <span className="spinner-border spinner-border-sm" role="status" aria-hidden="true" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <>
                      <i className="bi bi-check2-circle" />
                      <span>Save</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}

          {items.length > 0 && (
            <div
              className="mt-3 border rounded-2 overflow-auto"
              style={{ maxHeight: '240px' }}
              onScroll={handleScroll}
            >
              <table className="table table-sm table-hover align-middle mb-0">
                <thead className="table-light sticky-top">
                  <tr>
                    <th className="small text-secondary fw-semibold">Date</th>
                    <th className="small text-secondary fw-semibold">Qty</th>
                    <th className="small text-secondary fw-semibold">Remark</th>
                    <th className="small text-secondary fw-semibold text-end" style={{ width: '100px' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const isEditing = editingId === item._id;
                    return (
                      <tr key={item._id}>
                        <td>
                          {isEditing ? (
                            <input
                              type="date"
                              className="form-control form-control-sm"
                              value={editDate}
                              onChange={(e) => setEditDate(e.target.value)}
                            />
                          ) : (
                            <span className="small fw-medium">
                              {item.date ? new Date(item.date).toISOString().split('T')[0] : ''}
                            </span>
                          )}
                        </td>
                        <td>
                          {isEditing ? (
                            <input
                              type="number"
                              min="0"
                              step="1"
                              className="form-control form-control-sm"
                              value={editQty}
                              onChange={(e) => setEditQty(e.target.value)}
                            />
                          ) : (
                            <span className="small fw-semibold text-dark">{item.qty}</span>
                          )}
                        </td>
                        <td>
                          {isEditing ? (
                            <input
                              type="text"
                              className="form-control form-control-sm"
                              value={editRemark}
                              onChange={(e) => setEditRemark(e.target.value)}
                            />
                          ) : (
                            <span className="small text-muted">{item.remark || '-'}</span>
                          )}
                        </td>
                        <td className="text-end">
                          {isEditing ? (
                            <div className="d-inline-flex gap-1">
                              <button
                                type="button"
                                className="btn btn-sm btn-success py-0 px-2"
                                onClick={() => handleUpdate(item._id)}
                                title="Save"
                              >
                                <i className="bi bi-check-lg" />
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline-secondary py-0 px-2"
                                onClick={() => setEditingId(null)}
                                title="Cancel"
                              >
                                <i className="bi bi-x-lg" />
                              </button>
                            </div>
                          ) : (
                            <div className="d-inline-flex gap-1">
                              {canEdit && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-link text-info p-1"
                                  onClick={() => startEdit(item)}
                                  title="Edit"
                                >
                                  <i className="bi bi-pencil-square" />
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-link text-danger p-1"
                                  onClick={() => handleDelete(item._id)}
                                  title="Delete"
                                >
                                  <i className="bi bi-trash" />
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
