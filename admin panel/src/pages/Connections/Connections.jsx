import { useState, useEffect, useMemo, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import Swal from 'sweetalert2';
import API from '../../services/api';
import { Can } from '../../context/AbilityContext';

export default function Connections() {
  const [connections, setConnections] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [itemsPerPage, setItemsPerPage] = useState(10);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [searchParams, setSearchParams] = useSearchParams();
  const currentPage = Math.max(1, Number(searchParams.get('page')) || 1);

  // Modal state
  const [showModal, setShowModal] = useState(false);
  const [modalMode, setModalMode] = useState('create'); // 'create' or 'edit'
  const [editingId, setEditingId] = useState(null);
  const [formData, setFormData] = useState({
    name: '',
    bottles: [] // Array of bottle IDs
  });
  const [plainBottles, setPlainBottles] = useState([]);
  const [loadingBottles, setLoadingBottles] = useState(false);
  const [bottleSearch, setBottleSearch] = useState('');
  const [saving, setSaving] = useState(false);

  const fetchConnections = useCallback(async () => {
    try {
      const res = await API.get('/bottle-connections', {
        params: {
          page: currentPage,
          limit: itemsPerPage,
          search: searchTerm
        }
      });
      if (res.data?.success) {
        setConnections(res.data.data || []);
        setTotal(res.data.total || 0);
        setTotalPages(res.data.totalPages || 0);
      }
    } catch (err) {
      console.error('Failed to fetch connections:', err);
    } finally {
      setLoading(false);
    }
  }, [currentPage, itemsPerPage, searchTerm]);

  useEffect(() => {
    // The request updates the list state when its response arrives.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchConnections();
  }, [fetchConnections]);

  // 2. Load plain bottles when modal opens
  const loadPlainBottles = async () => {
    setLoadingBottles(true);
    try {
      const res = await API.get('/bottle-connections/plain-bottles');
      if (res.data?.success) {
        setPlainBottles(res.data.data || []);
      }
    } catch (err) {
      console.error('Failed to load plain bottles:', err);
    } finally {
      setLoadingBottles(false);
    }
  };

  const handleOpenCreateModal = () => {
    setModalMode('create');
    setEditingId(null);
    setFormData({
      name: '',
      bottles: []
    });
    setBottleSearch('');
    loadPlainBottles();
    setShowModal(true);
  };

  const handleOpenEditModal = (conn) => {
    setModalMode('edit');
    setEditingId(conn._id);
    const bottleIds = (conn.bottles || []).map(b => (b._id || b).toString());
    setFormData({
      name: conn.name || '',
      bottles: bottleIds
    });
    setBottleSearch('');
    loadPlainBottles();
    setShowModal(true);
  };

  const handleToggleBottle = (bottleId) => {
    setFormData(prev => {
      const exists = prev.bottles.includes(bottleId);
      if (exists) {
        return { ...prev, bottles: prev.bottles.filter(id => id !== bottleId) };
      } else {
        return { ...prev, bottles: [...prev.bottles, bottleId] };
      }
    });
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!formData.bottles || formData.bottles.length < 2) {
      Swal.fire('Validation Error', 'A connection must link at least 2 distinct plain bottles.', 'warning');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        name: connectionName.trim(),
        bottles: formData.bottles
      };

      let res;
      if (modalMode === 'create') {
        res = await API.post('/bottle-connections', payload);
      } else {
        res = await API.put(`/bottle-connections/${editingId}`, payload);
      }

      if (res.data?.success) {
        Swal.fire({
          icon: 'success',
          title: modalMode === 'create' ? 'Connection Created' : 'Connection Updated',
          text: res.data.message || 'Operation successful',
          timer: 2000,
          showConfirmButton: false,
          toast: true,
          position: 'top-end'
        });
        setShowModal(false);
        setLoading(true);
        fetchConnections();
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Failed to save bottle connection';
      Swal.fire('Error', msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = (conn) => {
    Swal.fire({
      title: 'Delete Connection?',
      text: `Are you sure you want to delete connection "${conn.name || 'Unnamed'}"? This will not affect existing saved plan rows.`,
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#e91e63',
      confirmButtonText: 'Yes, delete it!'
    }).then(async (result) => {
      if (result.isConfirmed) {
        try {
          const res = await API.delete(`/bottle-connections/${conn._id}`);
          if (res.data?.success) {
            Swal.fire({
              icon: 'success',
              title: 'Deleted',
              text: 'Connection removed successfully',
              timer: 2000,
              showConfirmButton: false,
              toast: true,
              position: 'top-end'
            });
            setLoading(true);
            fetchConnections();
          }
        } catch (err) {
          const msg = err.response?.data?.message || 'Failed to delete connection';
          Swal.fire('Error', msg, 'error');
        }
      }
    });
  };

  // Filtered plain bottles in modal
  const filteredModalBottles = useMemo(() => {
    const term = bottleSearch.toLowerCase();
    return [...plainBottles]
      .filter(b => (b.plainBottleName || b.bottleName || '').toLowerCase().includes(term))
      .sort((a, b) => {
        const aSelected = formData.bottles.includes(String(a._id));
        const bSelected = formData.bottles.includes(String(b._id));
        if (aSelected !== bSelected) return aSelected ? -1 : 1;
        return (a.plainBottleName || a.bottleName || '').localeCompare(
          b.plainBottleName || b.bottleName || '',
          undefined,
          { numeric: true, sensitivity: 'base' }
        );
      });
  }, [plainBottles, bottleSearch, formData.bottles]);

  const selectedBottleOptions = useMemo(() =>
    plainBottles
      .filter(bottle => formData.bottles.includes(String(bottle._id)))
      .sort((a, b) =>
        (a.plainBottleName || a.bottleName || '').localeCompare(
          b.plainBottleName || b.bottleName || '',
          undefined,
          { numeric: true, sensitivity: 'base' }
        )
      ),
  [plainBottles, formData.bottles]);
  const selectedBottleNames = selectedBottleOptions.map(bottle => bottle.plainBottleName || bottle.bottleName);
  const connectionName = selectedBottleNames.includes(formData.name)
    ? formData.name
    : selectedBottleNames[0] || '';

  return (
    <div className="page-content">
      <div className="page-header d-flex align-items-center justify-content-between mb-4 companies-page-header">
        <div>
          <h1 className="page-title mb-1">Connections</h1>
          <p className="page-subtitle mb-0">Link interchangeable plain bottles to share plain stock and production allocations</p>
        </div>
        <Can I="create" a="bottle-connection">
          <button
            onClick={handleOpenCreateModal}
            className="btn-accent shadow-sm px-4 py-2 rounded-3 companies-header-action"
          >
            <i className="bi bi-link-45deg me-2" /> New Connection
          </button>
        </Can>
      </div>

      <div className="dash-card">
        <div className="dash-card-header d-flex align-items-center justify-content-between p-3 border-bottom bg-white companies-dash-toolbar">
          <div className="d-flex align-items-center gap-2 text-muted small fw-500">
            <span>Show</span>
            <select
              className="form-select form-select-sm shadow-none border-light-subtle bg-light"
              style={{ width: 70, borderRadius: 8, cursor: 'pointer' }}
              value={itemsPerPage}
              onChange={(e) => {
                        setLoading(true);
                setItemsPerPage(Number(e.target.value));
                setSearchParams({ page: 1 });
              }}
              aria-label="Connections per page"
            >
              <option value="10">10</option>
              <option value="25">25</option>
              <option value="50">50</option>
            </select>
            <span>entries</span>
          </div>

          <div className="search-input-wrapper position-relative companies-search-wrap" style={{ minWidth: 280 }}>
            <i className="bi bi-search text-muted position-absolute top-50 start-0 translate-middle-y ms-3" style={{ pointerEvents: 'none' }} />
            <input
              type="text"
              className="form-control form-control-sm border-light-subtle bg-light ps-5 py-2 shadow-none"
              placeholder="Search connections or bottles..."
              value={searchTerm}
              onChange={(e) => {
                setLoading(true);
                setSearchTerm(e.target.value);
                setSearchParams({ page: 1 });
              }}
              style={{ borderRadius: 10, fontSize: 13 }}
            />
          </div>
        </div>

        <div className="companies-list-desktop" style={{ overflowX: 'auto' }}>
          <table className="data-table mb-0">
            <thead className="bg-light">
              <tr>
                <th className="py-3 text-uppercase small fw-bold text-muted ps-4 text-start" style={{ width: 90 }}>Sr No</th>
                <th className="py-3 text-uppercase small fw-bold text-muted">Connection Name</th>
                <th className="py-3 text-uppercase small fw-bold text-muted text-center">Linked Interchangeable Bottles</th>
                <th className="py-3 text-uppercase small fw-bold text-muted text-center" style={{ width: 140 }}>Bottle Count</th>
                <th className="py-3 text-uppercase small fw-bold text-muted text-end pe-4" style={{ width: 120 }}>Action</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={5} className="text-center py-5">
                    <div className="spinner-border text-primary" role="status">
                      <span className="visually-hidden">Loading...</span>
                    </div>
                  </td>
                </tr>
              ) : connections.length === 0 ? (
                <tr>
                  <td colSpan={5} className="text-center py-5 text-muted">
                    <i className="bi bi-link-45deg fs-2 d-block mb-2 text-secondary" />
                    No bottle connections found. Click &quot;New Connection&quot; to link plain bottles.
                  </td>
                </tr>
              ) : (
                connections.map((conn, idx) => (
                  <tr key={conn._id} className="align-middle">
                    <td className="ps-4 fw-semibold text-muted text-start">{(currentPage - 1) * itemsPerPage + idx + 1}</td>
                    <td>
                      <span className="fw-bold text-dark">
                        {conn.name || conn.bottles?.[0]?.plainBottleName || conn.bottles?.[0]?.bottleName || 'Unnamed Connection'}
                      </span>
                    </td>
                    <td className="text-center">
                      <div className="d-flex flex-column align-items-center gap-2">
                        {(conn.bottles || []).map(b => (
                          <span
                            key={b._id}
                            className="badge bg-light text-dark border px-2 py-1 small fw-semibold"
                            style={{ borderRadius: 6 }}
                          >
                            <i className="bi bi-box-seam me-1 text-primary" />
                            {b.plainBottleName || b.bottleName}
                            {b.bottlePerBox ? (
                              <span className="text-muted ms-1 font-monospace" style={{ fontSize: '0.85em' }}>
                                ({b.bottlePerBox}/box)
                              </span>
                            ) : null}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="text-center">
                      <span className="badge bg-primary-subtle text-primary border border-primary-subtle px-2 py-1 rounded-pill">
                        {(conn.bottles || []).length} bottles
                      </span>
                    </td>
                    <td className="text-end pe-4">
                      <div className="d-flex align-items-center justify-content-end gap-2">
                        <Can I="edit" a="bottle-connection">
                          <button
                            className="btn btn-sm btn-outline-primary border-0 rounded-3 shadow-none p-2"
                            title="Edit Connection"
                            onClick={() => handleOpenEditModal(conn)}
                          >
                            <i className="bi bi-pencil-square fs-6" />
                          </button>
                        </Can>
                        <Can I="delete" a="bottle-connection">
                          <button
                            className="btn btn-sm btn-outline-danger border-0 rounded-3 shadow-none p-2"
                            title="Delete Connection"
                            onClick={() => handleDelete(conn)}
                          >
                            <i className="bi bi-trash fs-6" />
                          </button>
                        </Can>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="dash-card-footer d-flex align-items-center justify-content-between p-3 border-top bg-white companies-dash-footer">
          <div className="text-muted small fw-500">
            Showing <b>{total === 0 ? 0 : (currentPage - 1) * itemsPerPage + 1}</b> to <b>{Math.min(currentPage * itemsPerPage, total)}</b> of <b>{total}</b> entries
          </div>

          <div className="d-flex align-items-center gap-2 flex-wrap justify-content-center">
            <button
              className="btn btn-sm btn-light"
              disabled={currentPage === 1}
              onClick={() => {
                setLoading(true);
                setSearchParams({ page: currentPage - 1 });
              }}
            >
              Previous
            </button>

            {totalPages > 0 && (() => {
              const pages = [];
              const delta = 2;
              const left = currentPage - delta;
              const right = currentPage + delta;
              pages.push(1);
              if (left > 2) pages.push('...');
              for (let i = Math.max(2, left); i <= Math.min(totalPages - 1, right); i++) pages.push(i);
              if (right < totalPages - 1) pages.push('...');
              if (totalPages > 1) pages.push(totalPages);
              return pages.map((page, idx) =>
                page === '...'
                  ? <span key={`ellipsis-${idx}`} className="px-1 text-muted" style={{ fontSize: 13 }}>…</span>
                  : <button
                      key={page}
                      className={`btn btn-sm ${currentPage === page ? 'btn-primary' : 'btn-light'}`}
                      onClick={() => {
                        setLoading(true);
                        setSearchParams({ page });
                      }}
                    >
                      {page}
                    </button>
              );
            })()}

            <button
              className="btn btn-sm btn-light"
              disabled={currentPage === totalPages || totalPages === 0}
              onClick={() => {
                setLoading(true);
                setSearchParams({ page: currentPage + 1 });
              }}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {/* Add / Edit Connection Modal */}
      {showModal && (
        <div
          className="modal fade show d-block"
          tabIndex="-1"
          style={{ backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1055 }}
        >
          <div className="modal-dialog modal-dialog-centered modal-lg">
            <div className="modal-content shadow-lg border-0 rounded-4 overflow-hidden">
              <div className="modal-header bg-light border-bottom px-4 py-3">
                <h5 className="modal-title fw-bold">
                  <i className="bi bi-link-45deg me-2 text-primary" />
                  {modalMode === 'create' ? 'New Bottle Connection' : 'Edit Bottle Connection'}
                </h5>
                <button
                  type="button"
                  className="btn-close shadow-none"
                  onClick={() => setShowModal(false)}
                />
              </div>

              <form onSubmit={handleSave}>
                <div className="modal-body p-4">
                  {/* Connection Name */}
                  <div className="mb-4">
                    <label className="form-label fw-semibold small text-muted">
                      Connection Name
                    </label>
                    <select
                      className="form-select rounded-3"
                      value={connectionName}
                      onChange={(e) => setFormData(prev => ({ ...prev, name: e.target.value }))}
                      disabled={loadingBottles || selectedBottleOptions.length === 0}
                    >
                      <option value="">
                        {loadingBottles ? 'Loading bottles...' : 'Select a bottle'}
                      </option>
                      {selectedBottleOptions.map(bottle => {
                        const bottleName = bottle.plainBottleName || bottle.bottleName;
                        return <option key={bottle._id} value={bottleName}>{bottleName}</option>;
                      })}
                    </select>
                    <div className="form-text">Defaults to the first selected bottle. Choose which selected bottle appears as the connection name.</div>
                  </div>

                  {/* Bottle Selection List */}
                  <div>
                    <div className="d-flex align-items-center justify-content-between mb-2">
                      <label className="form-label fw-semibold small text-muted mb-0">
                        Select Interchangeable Plain Bottles * (Minimum 2)
                      </label>
                      <span className="badge bg-primary-subtle text-primary border small">
                        {formData.bottles.length} selected
                      </span>
                    </div>

                    {/* Bottle Search */}
                    <div className="position-relative mb-2">
                      <i className="bi bi-search text-muted position-absolute top-50 start-0 translate-middle-y ms-3" />
                      <input
                        type="text"
                        className="form-control form-control-sm ps-5 py-2 rounded-3 bg-light"
                        placeholder="Filter plain bottles..."
                        value={bottleSearch}
                        onChange={(e) => setBottleSearch(e.target.value)}
                      />
                    </div>

                    <div
                      className="border rounded-3 p-2 bg-white"
                      style={{ maxHeight: '280px', overflowY: 'auto' }}
                    >
                      {loadingBottles ? (
                        <div className="text-center py-4 text-muted small">
                          <div className="spinner-border spinner-border-sm me-2 text-primary" role="status" />
                          Loading plain bottles...
                        </div>
                      ) : filteredModalBottles.length === 0 ? (
                        <div className="text-center py-4 text-muted small">
                          No plain bottles found.
                        </div>
                      ) : (
                        filteredModalBottles.map(bottle => {
                          const bId = bottle._id.toString();
                          const isSelected = formData.bottles.includes(bId);
                          // Disabled if linked in another connection (and not currently being edited)
                          const isLinkedElsewhere = bottle.isLinked && !(modalMode === 'edit' && formData.bottles.includes(bId));

                          return (
                            <div
                              key={bId}
                              className={`form-check d-flex align-items-center justify-content-between p-2 rounded-2 mb-1 ${
                                isSelected ? 'bg-primary-subtle' : 'hover-bg-light'
                              }`}
                              style={{ cursor: isLinkedElsewhere ? 'not-allowed' : 'pointer' }}
                              onClick={() => {
                                if (!isLinkedElsewhere) handleToggleBottle(bId);
                              }}
                            >
                              <div className="d-flex align-items-center gap-2">
                                <input
                                  className="form-check-input mt-0 ms-1"
                                  type="checkbox"
                                  id={`chk_${bId}`}
                                  checked={isSelected}
                                  disabled={isLinkedElsewhere}
                                  onChange={() => {}} // handled by row click
                                />
                                <label
                                  className={`form-check-label mb-0 small ${isLinkedElsewhere ? 'text-muted' : 'text-dark'}`}
                                  htmlFor={`chk_${bId}`}
                                  style={{ cursor: isLinkedElsewhere ? 'not-allowed' : 'pointer', fontWeight: isSelected ? 600 : 400 }}
                                >
                                  {bottle.plainBottleName || bottle.bottleName}
                                </label>
                              </div>

                              <div className="d-flex align-items-center gap-2">
                                {isLinkedElsewhere && (
                                  <span className="badge bg-secondary-subtle text-secondary border small">
                                    Linked in &quot;{bottle.connectionName || 'Connection'}&quot;
                                  </span>
                                )}
                                <span className="badge bg-light text-muted border small">
                                  {bottle.bottlePerBox ? `${bottle.bottlePerBox} /box` : 'No Box Qty'}
                                </span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                <div className="modal-footer bg-light border-top px-4 py-3 d-flex justify-content-between">
                  <button
                    type="button"
                    className="btn btn-outline-secondary px-4 rounded-3"
                    onClick={() => setShowModal(false)}
                    disabled={saving}
                  >
                    Cancel
                  </button>

                  <button
                    type="submit"
                    className="btn btn-primary px-4 rounded-3"
                    disabled={saving || formData.bottles.length < 2}
                  >
                    {saving ? (
                      <>
                        <span className="spinner-border spinner-border-sm me-2" role="status" />
                        Saving...
                      </>
                    ) : (
                      modalMode === 'create' ? 'Create Connection' : 'Update Connection'
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
