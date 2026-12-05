import React, { useState, useRef } from 'react';
import { useParams } from 'react-router-dom';
import API from '../../services/api';
import Swal from 'sweetalert2';
import { useSelector } from 'react-redux';
import AddBottleModal from '../../components/AddBottleModal';
import { formatBottleNameFromString } from '../../utils/bottleNameFormatter';

export default function IncomingImportModal({ show, onClose, onImportComplete, companyId: propCompanyId }) {
  const { companyId: routeCompanyId } = useParams();
  const effectiveCompanyId = propCompanyId || routeCompanyId || '';
  const { companies } = useSelector((state) => state.companies);
  const [selectedCompanyId, setSelectedCompanyId] = useState('');
  const [file, setFile] = useState(null);
  const [previewData, setPreviewData] = useState(null);
  const [openingStockItems, setOpeningStockItems] = useState([]);
  const [importAsOfDate, setImportAsOfDate] = useState(new Date().toISOString().split('T')[0]);
  const [loading, setLoading] = useState(false);
  const [expandedSheets, setExpandedSheets] = useState({});
  const [filterTab, setFilterTab] = useState('ALL');
  const [search, setSearch] = useState('');
  const [activeSheetTab, setActiveSheetTab] = useState(null);
  const fileInputRef = useRef(null);
  const [showAddBottleModal, setShowAddBottleModal] = useState(false);
  const [selectedBottleForAdd, setSelectedBottleForAdd] = useState(null);
  const [bottleMatchSuggestions, setBottleMatchSuggestions] = useState([]);

  if (!show) return null;

  const handleOpenAddBottle = (bottleName, rowSuggestions = null) => {
    setSelectedBottleForAdd(bottleName);
    
    // Look for bottle match details in preview data (or row-level suggestions) to extract suggestions
    let suggestions = Array.isArray(rowSuggestions) && rowSuggestions.length > 0 ? rowSuggestions : [];
    if (suggestions.length === 0 && previewData && previewData.sheets) {
      for (const sheet of previewData.sheets) {
        if (sheet.bottleMatchDetails && sheet.bottleMatchDetails.suggestedBottles && sheet.bottleMatchDetails.suggestedBottles.length > 0) {
          const normTarget = String(bottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
          const normSheet = String(sheet.sheetName || '').trim().replace(/\s+/g, ' ').toUpperCase();
          if (normTarget === normSheet) {
            suggestions = sheet.bottleMatchDetails.suggestedBottles;
            break;
          }
        }
      }
    }
    
    setBottleMatchSuggestions(suggestions);
    setShowAddBottleModal(true);
  };

  const handleBottleCreated = async () => {
    setShowAddBottleModal(false);
    setSelectedBottleForAdd(null);
    
    if (!file) return;
    
    setLoading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      const activeCompId = effectiveCompanyId || selectedCompanyId;
      if (activeCompId) {
        formData.append('companyId', activeCompId);
      }
      const res = await API.post('/incoming/import/preview', formData);
      if (res.data.success) {
        setPreviewData(res.data.data);
        if (res.data.data.openingStockPreview) {
          setOpeningStockItems(res.data.data.openingStockPreview.items || []);
          if (res.data.data.openingStockPreview.asOfDate) {
            setImportAsOfDate(res.data.data.openingStockPreview.asOfDate);
          }
        }
      }
    } catch (err) {
      Swal.fire('Error', 'Failed to refresh preview after adding bottle', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleFileChange = (e) => {
    if (e.target.files && e.target.files[0]) {
      setFile(e.target.files[0]);
    }
  };

  const handlePreview = async () => {
    if (!file) return;

    const formData = new FormData();
    formData.append('file', file);
    const activeCompId = effectiveCompanyId || selectedCompanyId;
    if (activeCompId) {
      formData.append('companyId', activeCompId);
    }

    setLoading(true);
    try {
      const res = await API.post('/incoming/import/preview', formData);
      if (res.data.success) {
        setPreviewData(res.data.data);
        if (res.data.data.openingStockPreview) {
          setOpeningStockItems(res.data.data.openingStockPreview.items || []);
          if (res.data.data.openingStockPreview.asOfDate) {
            setImportAsOfDate(res.data.data.openingStockPreview.asOfDate);
          }
        }
        setExpandedSheets({});
      }
    } catch (err) {
      Swal.fire('Error', err.response?.data?.message || 'Failed to parse file', 'error');
    } finally {
      setLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!previewData) return;

    const totalValid = previewData.sheets.reduce((acc, s) => acc + s.validRows, 0);
    if (totalValid === 0) {
      Swal.fire('No Data', 'There are no valid rows to import.', 'info');
      return;
    }

    // DEBUG: Log what we're about to send
    console.log('[INCOMING IMPORT FRONTEND] About to commit:');
    console.log('Total sheets:', previewData.sheets.length);
    previewData.sheets.forEach((sheet, idx) => {
      console.log(`  Sheet ${idx} "${sheet.sheetName}": ${sheet.incomingRecords.length} records (${sheet.validRows} valid)`);
    });
    console.log('Total valid rows in payload:', totalValid);

    const result = await Swal.fire({
      title: 'Confirm Import',
      html: `<p>Are you sure you want to import <strong>${totalValid}</strong> incoming records?</p>
             <p><small style="color: #666;">Company: <strong>${previewData.companyName}</strong></small></p>`,
      icon: 'question',
      showCancelButton: true,
      confirmButtonText: 'Yes, Import All',
      cancelButtonText: 'Cancel'
    });

    if (result.isConfirmed) {
      setLoading(true);
      try {
        const res = await API.post('/incoming/import/commit', { 
          sheetsToImport: previewData.sheets,
          companyId: previewData.companyId || effectiveCompanyId || selectedCompanyId,
          fileName: file?.name || previewData.fileName,
          openingStockData: {
            asOfDate: importAsOfDate,
            items: openingStockItems
          }
        });
        if (res.data.success) {
          console.log('[INCOMING IMPORT RESPONSE]', res.data.data);
          const { incomingImported, skipped, validRowsReceived, companyName: committedCompanyName } = res.data.data;
          const lost = validRowsReceived - incomingImported - skipped;
          const targetLabel = committedCompanyName || previewData.companyName;
          let successMsg = `Imported ${incomingImported} of ${validRowsReceived} valid records${targetLabel ? ` into ${targetLabel}` : ''}.`;
          if (skipped > 0) {
            successMsg += ` Skipped ${skipped} duplicates.`;
          }
          if (lost > 0) {
            successMsg += ` ⚠️ ${lost} rows unaccounted for!`;
          }
          Swal.fire('Success', successMsg, 'success');
          onImportComplete();
          handleReset();
          onClose();
        }
      } catch (err) {
        Swal.fire('Error', err.response?.data?.message || 'Failed to import records', 'error');
      } finally {
        setLoading(false);
      }
    }
  };

  
  const handleToggleReplaceOpening = async (itemIndex) => {
    const item = openingStockItems[itemIndex];
    if (!item) return;

    if (!item.replace) {
      // User is checking Replace: ask for SweetAlert confirmation
      const curQty = item.currentActiveOpening ? item.currentActiveOpening.qty : 0;
      const curDate = item.currentActiveOpening?.asOfDate ? new Date(item.currentActiveOpening.asOfDate).toLocaleDateString('en-GB') : 'Unknown';
      const result = await Swal.fire({
        title: 'Replace Opening Stock?',
        html: `<p>A live opening stock record already exists for <strong>${item.bottleName}</strong>.</p>
               <table class="table table-sm table-bordered mt-3 text-start">
                 <tr><th>Bottle</th><td>${item.bottleName}</td></tr>
                 <tr><th>Current Active Stock</th><td><strong>${Number(curQty).toLocaleString()}</strong> (as of ${curDate})</td></tr>
                 <tr><th>New Excel Opening Stock</th><td class="text-primary"><strong>${Number(item.openingQty || 0).toLocaleString()}</strong></td></tr>
               </table>
               <p class="small text-danger mt-2">Replacing will deactivate the old record and set new live opening stock.</p>`,
        icon: 'warning',
        showCancelButton: true,
        confirmButtonText: 'Yes, Replace',
        cancelButtonText: 'Cancel, Keep Existing'
      });

      if (result.isConfirmed) {
        setOpeningStockItems(prev => prev.map((it, idx) => idx === itemIndex ? { ...it, replace: true } : it));
      }
    } else {
      // User is unchecking Replace
      setOpeningStockItems(prev => prev.map((it, idx) => idx === itemIndex ? { ...it, replace: false } : it));
    }
  };

  const handleReset = () => {
    setSelectedCompanyId('');
    setFile(null);
    setPreviewData(null);
    setExpandedSheets({});
    setFilterTab('ALL');
    setSearch('');
    setActiveSheetTab(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const renderDetailsView = () => {
    const activeData = previewData.sheets.find(s => s.sheetName === activeSheetTab);
    if (!activeData) return null;

    const showVehicleCol = Boolean(
      activeData.hasVehicleNoColumn ||
      activeData.incomingRecords?.some(r => r.vehicleNo && String(r.vehicleNo).trim())
    );

    let filteredRows = activeData.incomingRecords;
    if (filterTab === 'VALID') filteredRows = filteredRows.filter(r => r.isValid);
    if (filterTab === 'INVALID') filteredRows = filteredRows.filter(r => !r.isValid);

    if (search) {
      const s = search.toLowerCase();
      filteredRows = filteredRows.filter(r => 
        String(r.bottleNameRaw).toLowerCase().includes(s) ||
        String(r.challanNo).toLowerCase().includes(s) ||
        (showVehicleCol && String(r.vehicleNo || '').toLowerCase().includes(s)) ||
        String(r.excelRowNumber).includes(s)
      );
    }

    return (
      <div className="d-flex flex-column h-100">
        <div className="d-flex justify-content-between align-items-center mb-4 pb-2 border-bottom incoming-import-detail-toolbar">
          <div className="d-flex align-items-center gap-3">
            <button 
              type="button" 
              className="btn btn-accent shadow-sm"
              onClick={() => setActiveSheetTab(null)}
              title="Back to Summary"
              style={{ padding: '0.5rem 1rem', transition: 'all 0.2s ease', borderRadius: '8px' }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'scale(1.08)';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(139, 92, 246, 0.4)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'scale(1)';
                e.currentTarget.style.boxShadow = '0 2px 8px rgba(139, 92, 246, 0.2)';
              }}
            >
              <i className="bi bi-arrow-left me-2" style={{ fontSize: '1.2rem', fontWeight: 'bold' }}></i>
              <span style={{ fontSize: '1rem', fontWeight: 'bold' }}>Back</span>
            </button>
            <div>
              <h4 className="fw-bold mb-1">Incoming Import Details</h4>
              <h6 className="text-muted mb-0">Sheet: {activeSheetTab}</h6>
            </div>
          </div>
        </div>

        <div className="row mb-4">
          <div className="col-md-3">
            <div className="card bg-light p-3 border text-center h-100">
              <h6 className="text-muted fw-bold small text-uppercase mb-1">Total Rows</h6>
              <h4 className="fw-bold mb-0">{activeData.totalRows}</h4>
            </div>
          </div>
          <div className="col-md-3">
            <div className="card bg-success bg-opacity-10 border-success p-3 text-center h-100">
              <h6 className="text-success fw-bold small text-uppercase mb-1">Valid Rows</h6>
              <h4 className="text-success fw-bold mb-0">{activeData.validRows}</h4>
            </div>
          </div>
          <div className="col-md-3">
            <div className="card bg-danger bg-opacity-10 border-danger p-3 h-100">
              <h6 className="text-danger fw-bold small text-uppercase mb-2">Invalid Rows: {activeData.invalidRows}</h6>
              <span className="small text-muted">Review errors below to fix issues</span>
            </div>
          </div>
          <div className="col-md-3">
            <div className="card bg-warning bg-opacity-10 border-warning p-3 text-center h-100">
              <h6 className="text-warning-emphasis fw-bold small text-uppercase mb-1">Existing Records</h6>
              <h4 className="text-warning-emphasis fw-bold mb-0">{activeData.existingRecordsCount || activeData.existingPlansCount || 0}</h4>
            </div>
          </div>
        </div>

        <div className="d-flex justify-content-between align-items-center mb-3 incoming-import-detail-filters">
          <div className="btn-group shadow-sm">
            <button 
              className={`btn btn-sm ${filterTab === 'ALL' ? 'btn-primary' : 'btn-outline-primary'}`}
              onClick={() => setFilterTab('ALL')}
            >ALL</button>
            <button 
              className={`btn btn-sm ${filterTab === 'VALID' ? 'btn-success' : 'btn-outline-success'}`}
              onClick={() => setFilterTab('VALID')}
            >VALID</button>
            <button 
              className={`btn btn-sm ${filterTab === 'INVALID' ? 'btn-danger' : 'btn-outline-danger'}`}
              onClick={() => setFilterTab('INVALID')}
            >INVALID</button>
          </div>
          
          <div className="position-relative" style={{ width: '250px' }}>
            <i className="bi bi-search position-absolute top-50 start-0 translate-middle-y ms-2 text-muted"></i>
            <input 
              type="text" 
              className="form-control form-control-sm ps-4" 
              placeholder="Search rows..." 
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="table-responsive border rounded flex-grow-1 incoming-import-detail-table" style={{ maxHeight: '400px' }}>
          <table className="table table-sm table-hover mb-0 align-middle" style={{ fontSize: '13px' }}>
            <thead className="table-light sticky-top">
              <tr>
                <th className="text-center">#</th>
                <th>Bottle Name</th>
                <th>Challan No</th>
                {showVehicleCol && <th>Vehicle No</th>}
                <th>Date</th>
                {/* PO columns for SHRENO format or PGP PO sheets */}
                {(activeData.detectedFormat === 'SHRENO' || activeData.hasPoColumns || activeData.incomingRecords?.some(r => r.poDate || r.poNo || r.poOrderQty)) && (
                  <>
                    <th>PO Date</th>
                    <th>PO No</th>
                    <th>PO Order Qty</th>
                  </>
                )}
                <th>Box</th>
                <th>Qty</th>
                <th>Total</th>
                <th>Status</th>
                {filterTab !== 'VALID' && <th>Error</th>}
              </tr>
            </thead>
            <tbody>
              {(() => {
                const seenAddButtons = new Set();
                return filteredRows.length > 0 ? filteredRows.map((r, i) => (
                <tr key={i} className={!r.isValid ? 'table-danger' : ''}>
                  <td className="text-center fw-bold">{r.excelRowNumber}</td>
                  <td>
                    <div>{formatBottleNameFromString(r.bottleNameRaw, r.isWashing) || 'N/A'}</div>
                    {r.matchNote && (
                      <div className="text-info small" style={{ fontSize: '11px' }}>{r.matchNote}</div>
                    )}
                  </td>
                  <td className="fw-bold">{r.challanNo || '-'}</td>
                  {showVehicleCol && <td className="fw-bold">{r.vehicleNo || '-'}</td>}
                  <td>{r.incomingDate ? new Date(r.incomingDate).toLocaleDateString() : '-'}</td>
                  {/* PO columns for SHRENO format or PGP PO sheets */}
                  {(activeData.detectedFormat === 'SHRENO' || activeData.hasPoColumns || activeData.incomingRecords?.some(r => r.poDate || r.poNo || r.poOrderQty)) && (
                    <>
                      <td>{r.poDate ? new Date(r.poDate).toLocaleDateString() : '-'}</td>
                      <td className="fw-bold">{r.poNo || '-'}</td>
                      <td className="fw-bold">{r.poOrderQty || '-'}</td>
                    </>
                  )}
                  <td className="fw-bold">{r.noOfBox || '-'}</td>
                  <td className="fw-bold">{r.qty || '-'}</td>
                  <td className="fw-bold">{r.totalQty || '-'}</td>
                  <td>
                    <span className={`badge ${r.isValid ? 'bg-success' : 'bg-danger'}`}>
                      {r.isValid ? 'VALID' : 'INVALID'}
                    </span>
                    {r.isAlreadyImported && (
                      <span className="badge bg-warning text-dark ms-1" title="Challan already imported in Incoming database">
                        Already Imported
                      </span>
                    )}
                  </td>
                  {filterTab !== 'VALID' && (
                    <td>
                      {!r.isValid && (
                        <div className="small text-danger">
                          {r.errors.map((err, eidx) => {
                            const isBottleNotFound = err.includes('not found in master');
                            const normBottleKey = String(r.bottleNameRaw || '').trim().replace(/\s+/g, ' ').toUpperCase();
                            const showAddHere = isBottleNotFound && normBottleKey && !seenAddButtons.has(normBottleKey);
                            if (showAddHere) {
                              seenAddButtons.add(normBottleKey);
                            }
                            return (
                              <div key={eidx} className="mb-2">
                                <div className="d-flex align-items-start gap-2">
                                  <span>❌ {err}</span>
                                  {showAddHere && (
                                    <button
                                      type="button"
                                      className="btn btn-accent btn-sm rounded-pill shadow-sm fw-bold"
                                      onClick={() => handleOpenAddBottle(r.bottleNameRaw, r.suggestedBottles)}
                                      title="Add this bottle to the system"
                                      style={{ padding: '0.4rem 0.8rem', transition: 'all 0.2s ease' }}
                                      onMouseEnter={(e) => {
                                        e.currentTarget.style.transform = 'scale(1.08)';
                                        e.currentTarget.style.boxShadow = '0 4px 12px rgba(139, 92, 246, 0.3)';
                                      }}
                                      onMouseLeave={(e) => {
                                        e.currentTarget.style.transform = 'scale(1)';
                                        e.currentTarget.style.boxShadow = 'none';
                                      }}
                                    >
                                      <i className="bi bi-plus-circle-fill me-1"></i>Add
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              )) : (
                <tr>
                  <td colSpan={(filterTab !== 'VALID' ? (activeData.detectedFormat === 'SHRENO' ? 13 : 10) : (activeData.detectedFormat === 'SHRENO' ? 12 : 9)) + (showVehicleCol ? 1 : 0)} className="text-center py-4 text-muted">No rows match the current filters</td>
                </tr>
              );
              })()}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <>
      <div className="modal show d-block incoming-import-modal" style={{ backgroundColor: 'rgba(0,0,0,0.5)' }}>
        <div className="modal-dialog modal-xl modal-dialog-scrollable incoming-import-dialog">
          <div className="modal-content border-0 shadow">
            <div className="modal-header border-bottom-0" style={{ background: 'linear-gradient(135deg, var(--accent), #8b5cf6)', color: 'white' }}>
              <h5 className="modal-title fw-bold">
                <i className="bi bi-file-earmark-excel me-2"></i> Import Incoming Records from Excel
              </h5>
            </div>

            <div className="modal-body p-4 bg-white incoming-import-modal-body" style={{ minHeight: '500px' }}>
              {!previewData ? (
                <div className="d-flex flex-column justify-content-center align-items-center h-100 w-100" style={{ minHeight: '450px' }}>
                  <div className="text-center px-4 mx-auto w-100" style={{ maxWidth: '600px' }}>
                    <div 
                      className="rounded-4 p-5 mb-3 position-relative import-upload-panel"
                      style={{ border: '2px dashed #cbd5e1', backgroundColor: '#f8fafc', transition: 'all 0.3s ease', cursor: 'pointer' }}
                      onClick={() => fileInputRef.current?.click()}
                      onMouseOver={(e) => e.currentTarget.style.backgroundColor = '#f1f5f9'}
                      onMouseOut={(e) => e.currentTarget.style.backgroundColor = '#f8fafc'}
                    >
                      <div className="d-inline-flex align-items-center justify-content-center rounded-circle mb-4" style={{ width: '80px', height: '80px', background: 'linear-gradient(135deg, rgba(139, 92, 246, 0.1), rgba(14, 165, 233, 0.1))' }}>
                        <i className="bi bi-file-earmark-excel-fill text-success" style={{ fontSize: '3rem' }}></i>
                      </div>
                      <h4 className="fw-bold text-dark mb-2">Upload Excel File</h4>
                      <p className="text-muted mb-4 px-3" style={{ fontSize: '0.95rem' }}>
                        Please select your Incoming summary Excel file (SHRENO trade.xlsx or TPP summary)
                      </p>


                      <div className="d-flex justify-content-center">
                        <input 
                          type="file" 
                          className="d-none" 
                          accept=".xlsx, .xls" 
                          onChange={handleFileChange} 
                          ref={fileInputRef} 
                        />
                        <button type="button" className="btn btn-accent px-4 py-2 rounded-3 shadow-sm fw-bold">
                          <i className="bi bi-cloud-arrow-up me-2"></i> Browse Files
                        </button>
                      </div>
                    </div>
                    {file && (
                      <div className="mt-3 animated fadeIn import-selected-file-wrap">
                        <span className="badge bg-success bg-opacity-10 text-success px-4 py-2 rounded-pill border border-success border-opacity-25 shadow-sm import-selected-file" style={{ fontSize: '0.95rem' }}>
                          <i className="bi bi-check-circle-fill me-2"></i> {file.name}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ) : activeSheetTab ? (
                renderDetailsView()
              ) : (
                <div>
                  <h5 className="fw-bold mb-4 border-bottom pb-2 text-dark" style={{ letterSpacing: '0.5px' }}>Import Summary & Verification</h5>
                  
                  {/* Display target company and detected format */}
                  {(previewData.companyName || (previewData.detectedCompanies && previewData.detectedCompanies.length > 0)) && (
                    <div className="mb-4 p-3 rounded-3" style={{ backgroundColor: '#f0fdf4', border: '2px solid #86efac' }}>
                      <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
                        <div className="d-flex align-items-center gap-2">
                          <i className="bi bi-building-check text-success" style={{ fontSize: '1.2rem' }}></i>
                          <div>
                            <span className="text-muted small fw-bold text-uppercase" style={{ letterSpacing: '0.5px' }}>Target Company:</span>
                            <span className="ms-2 badge bg-success fs-6">
                              {previewData.companyName || 'UNKNOWN'}
                            </span>
                            {previewData.companyResolutionSource === 'filename' && (
                              <span className="ms-2 small text-success fw-semibold">(from file name)</span>
                            )}
                          </div>
                        </div>
                        {previewData.detectedCompanies && previewData.detectedCompanies.length > 0 && (
                          <div>
                            <span className="text-muted small fw-bold text-uppercase" style={{ letterSpacing: '0.5px' }}>Detected Format:</span>
                            <span className="ms-2 fw-bold text-dark">
                              {previewData.detectedCompanies.length === 1 
                                ? previewData.detectedCompanies[0] 
                                : `Mixed (${previewData.detectedCompanies.join(', ')})`}
                            </span>
                          </div>
                        )}
                      </div>
                      {previewData.detectedCompanies && previewData.detectedCompanies.length > 1 && (
                        <div className="small text-muted mt-2 ms-4">
                          ⚠️ This workbook contains multiple formats. Each sheet will be parsed according to its detected format.
                        </div>
                      )}
                    </div>
                  )}
                  
                  <div className="row mb-4">
                    <div className="col-md-4">
                      <div className="card bg-light p-3 border text-center h-100">
                        <h6 className="text-muted fw-bold small text-uppercase mb-1">Total Rows</h6>
                        <h3 className="fw-bold mb-0">{previewData.totalRows}</h3>
                      </div>
                    </div>
                    <div className="col-md-4">
                      <div className="card bg-success bg-opacity-10 border-success p-3 text-center h-100">
                        <h6 className="text-success fw-bold small text-uppercase mb-1">Valid Rows</h6>
                        <h3 className="text-success fw-bold mb-0">{previewData.validRows}</h3>
                      </div>
                    </div>
                    <div className="col-md-4">
                      <div className="card bg-danger bg-opacity-10 border-danger p-3 text-center h-100">
                        <h6 className="text-danger fw-bold small text-uppercase mb-1">Invalid Rows</h6>
                        <h3 className="text-danger fw-bold mb-0">{previewData.invalidRows}</h3>
                      </div>
                    </div>
                  </div>

                  {/* OPENING STOCK (LIVE STOCK) PREVIEW SECTION */}
                  {previewData.openingStockPreview && (
                    <div className="card border-0 shadow-sm rounded-4 mb-4" style={{ backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
                      <div className="card-body p-4">
                        <div className="d-flex flex-wrap justify-content-between align-items-center mb-3 pb-3 border-bottom">
                          <div>
                            <h5 className="fw-bold text-dark mb-1">
                              <i className="bi bi-box-seam me-2 text-primary"></i>
                              Opening Stock (Live Stock) Position
                            </h5>
                            <p className="text-muted small mb-0">
                              Excel stock position values will be saved as live starting stock. Historical imported rows remain display-only.
                            </p>
                          </div>
                          <div className="d-flex align-items-center gap-2 mt-2 mt-md-0">
                            <label className="fw-bold text-dark small mb-0">As-Of Date:</label>
                            <input
                              type="date"
                              className="form-control form-control-sm shadow-sm"
                              style={{ width: '160px', fontWeight: 'bold' }}
                              value={importAsOfDate}
                              onChange={(e) => setImportAsOfDate(e.target.value)}
                            />
                          </div>
                        </div>

                        {openingStockItems.length > 0 ? (
                          <div className="table-responsive bg-white rounded-3 border">
                            <table className="table table-sm table-hover align-middle mb-0">
                              <thead className="table-light">
                                <tr>
                                  <th className="py-2 px-3 small text-muted text-uppercase">Sheet</th>
                                  <th className="py-2 px-3 small text-muted text-uppercase">Matched Master Bottle</th>
                                  <th className="py-2 px-3 small text-muted text-uppercase text-center">Format</th>
                                  <th className="py-2 px-3 small text-muted text-uppercase text-end">Opening Stock</th>
                                  <th className="py-2 px-3 small text-muted text-uppercase text-center">Current DB Status</th>
                                  <th className="py-2 px-3 small text-muted text-uppercase text-center">Action / Replace</th>
                                </tr>
                              </thead>
                              <tbody>
                                {openingStockItems.map((item, idx) => {
                                  const hasActive = item.hasExisting;
                                  return (
                                    <tr key={idx} className={item.replace ? 'table-success bg-opacity-25' : ''}>
                                      <td className="px-3 fw-bold">{item.sheetName}</td>
                                      <td className="px-3">
                                        <span className="fw-semibold text-primary">{item.bottleName}</span>
                                        {item.plainBottleName && item.plainBottleName !== item.bottleName && (
                                          <span className="text-muted small ms-1">({item.plainBottleName})</span>
                                        )}
                                      </td>
                                      <td className="text-center">
                                        <span className={`badge ${item.format === 'SHRENO' ? 'bg-info text-dark' : 'bg-secondary'}`}>
                                          {item.format}
                                        </span>
                                      </td>
                                      <td className="px-3 text-end fw-bold" style={{ fontSize: '1.05rem' }}>
                                        {item.openingQty !== null && item.openingQty !== undefined
                                          ? Number(item.openingQty).toLocaleString()
                                          : <span className="text-muted">—</span>}
                                      </td>
                                      <td className="text-center">
                                        {hasActive ? (
                                          <span className="badge bg-warning text-dark">
                                            Active: {Number(item.currentActiveOpening.qty).toLocaleString()}
                                          </span>
                                        ) : (
                                          <span className="badge bg-light text-muted border">No Prior Opening</span>
                                        )}
                                      </td>
                                      <td className="text-center">
                                        {hasActive ? (
                                          <div className="form-check form-switch d-inline-block">
                                            <input
                                              className="form-check-input"
                                              type="checkbox"
                                              id={`replace-${idx}`}
                                              checked={item.replace === true}
                                              onChange={() => handleToggleReplaceOpening(idx)}
                                              style={{ cursor: 'pointer' }}
                                            />
                                            <label className="form-check-label small ms-1" htmlFor={`replace-${idx}`}>
                                              {item.replace ? <strong className="text-danger">Replace</strong> : 'Skip'}
                                            </label>
                                          </div>
                                        ) : (
                                          <span className="text-success small fw-bold">
                                            <i className="bi bi-check-circle-fill me-1"></i> Will Save
                                          </span>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <div className="text-muted text-center py-3">No matched bottles found for opening stock.</div>
                        )}

                        {previewData.openingStockPreview.unmatchedSheets?.length > 0 && (
                          <div className="alert alert-warning mt-3 mb-0 py-2 px-3 small">
                            <strong>Unmatched Sheets (Skipped):</strong>{' '}
                            {previewData.openingStockPreview.unmatchedSheets.map(s => s.sheetName).join(', ')}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  <h5 className="fw-bold mb-4 border-bottom pb-2 text-dark" style={{ letterSpacing: '0.5px' }}>Sheet Details</h5>

                  <div className="table-responsive mb-4 border-0 shadow-sm rounded-4 incoming-import-preview-table">
                    <table className="table table-hover mb-0 align-middle bg-white">
                      <thead style={{ background: '#f8fafc' }}>
                        <tr>
                          <th className="py-3 border-bottom border-light-subtle text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Sheet Name</th>
                          <th className="py-3 border-bottom border-light-subtle text-center text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Format</th>
                          <th className="py-3 border-bottom border-light-subtle text-center text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Total</th>
                          <th className="py-3 border-bottom border-light-subtle text-center text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Valid</th>
                          <th className="py-3 border-bottom border-light-subtle text-center text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Invalid</th>
                          <th className="py-3 border-bottom border-light-subtle text-center text-uppercase text-muted fw-bold" style={{ fontSize: '0.8rem', letterSpacing: '0.5px' }}>Existing Records</th>
                          <th className="py-3 border-bottom border-light-subtle text-end text-uppercase text-muted fw-bold" style={{ minWidth: '150px', fontSize: '0.8rem', letterSpacing: '0.5px' }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {previewData.sheets.map((sheet, idx) => {
                          const existingCount = sheet.existingRecordsCount !== undefined ? sheet.existingRecordsCount : (sheet.existingPlansCount || 0);
                          return (
                          <tr key={idx}>
                            <td className="fw-bold">{sheet.sheetName}</td>
                            <td className="text-center">
                              <span className={`badge ${sheet.detectedFormat === 'SHRENO' ? 'bg-primary' : 'bg-secondary'}`}>
                                {sheet.detectedFormat || 'TPP'}
                              </span>
                            </td>
                            <td className="text-center">{sheet.totalRows}</td>
                            <td className="text-center text-success fw-bold">{sheet.validRows}</td>
                            <td className="text-center text-danger">{sheet.invalidRows > 0 ? sheet.invalidRows : '-'}</td>
                            <td className="text-center">
                              {existingCount > 0 ? (
                                <span 
                                  className="badge bg-warning text-dark fw-bold"
                                  title="Existing incoming records already in database"
                                >
                                  {existingCount}
                                </span>
                              ) : (
                                <span className="text-muted">-</span>
                              )}
                            </td>
                            <td className="text-end">
                              <button 
                                className="btn btn-sm btn-outline-info shadow-sm fw-bold"
                                onClick={() => {
                                  setActiveSheetTab(sheet.sheetName);
                                  setFilterTab('ALL');
                                  setSearch('');
                                }}
                              >
                                View Details
                              </button>
                            </td>
                          </tr>
                        );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="modal-footer bg-white border-top-0 pt-0 pb-4 px-4 incoming-import-modal-footer">
              <button type="button" className="btn btn-light shadow-sm px-4 py-2 rounded-pill fw-bold text-secondary" style={{ border: '1px solid #e2e8f0' }} onClick={onClose} disabled={loading}>
                Close
              </button>
              {!previewData ? (
                <button type="button" className="btn btn-accent shadow-sm px-5 py-2 rounded-pill fw-bold" onClick={handlePreview} disabled={loading || !file}>
                  {loading ? <><span className="spinner-border spinner-border-sm me-2"></span>Processing...</> : 'Preview Import'}
                </button>
              ) : (
                !activeSheetTab && (
                  <>
                    <button type="button" className="btn btn-outline-secondary shadow-sm px-4 py-2 rounded-pill fw-bold" onClick={handleReset} disabled={loading}>
                      <i className="bi bi-arrow-counterclockwise me-2"></i> Upload Different File
                    </button>
                    <button type="button" className="btn btn-accent shadow-sm px-5 py-2 rounded-pill fw-bold" style={{ background: 'linear-gradient(135deg, var(--accent), #8b5cf6)', border: 'none', color: 'white' }} onClick={handleCommit} disabled={loading || previewData.validRows === 0}>
                      <i className="bi bi-cloud-arrow-up-fill me-2"></i> Import All
                    </button>
                  </>
                )
              )}
            </div>
          </div>
        </div>
      </div>

      <AddBottleModal
        show={showAddBottleModal}
        initialBottleName={selectedBottleForAdd}
        suggestedBottles={bottleMatchSuggestions}
        onClose={() => {
          setShowAddBottleModal(false);
          setSelectedBottleForAdd(null);
          setBottleMatchSuggestions([]);
        }}
        onSuccess={handleBottleCreated}
      />
    </>
  );
}
