const renderUsedFrom = (allocation) => {
  if (!Array.isArray(allocation) || allocation.length === 0) return null;
  const parts = allocation
    .filter(a => Number(a.qty) !== 0)
    .map(a => {
      const cName = a.companyName || a.companyId?.name || (typeof a.companyId === 'string' ? a.companyId : 'Company');
      const bName = a.bottleName || '';
      const name = bName ? `${cName} · ${bName}` : cName;
      const q = a.qty > 0 ? `+${a.qty}` : `${a.qty}`;
      return `${name} ${q}`;
    });
  if (parts.length === 0) return null;
  return (
    <div className="small text-muted mt-1 text-center font-monospace" style={{ fontSize: '11px', whiteSpace: 'nowrap' }}>
      Used from: {parts.join(', ')}
    </div>
  );
};

import { useEffect } from 'react';
import { hasPositiveLooseQty, formatLooseText } from '../../utils/planQuantityUtils';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate, useParams } from 'react-router-dom';
import { fetchPrintingPlanById, clearCurrentPlan } from '../../redux/slices/printingPlanSlice';
import { usePrintingPlanLanguage } from '../../hooks/usePrintingPlanLanguage';

function formatHistoryDateTime(dateValue) {
  if (!dateValue) return '-';
  const date = new Date(dateValue);
  if (Number.isNaN(date.getTime())) return '-';
  const formattedDate = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(date);
  if (date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0) {
    return `${formattedDate} (time not recorded)`;
  }
  const formattedTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).format(date);
  return `${formattedDate} ${formattedTime} IST`;
}

export default function ViewPrintingPlan() {
  const { id } = useParams();
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { currentPlan, loading, error } = useSelector((state) => state.printingPlans);
  const { labels, language, toggleLanguage } = usePrintingPlanLanguage();

  useEffect(() => {
    dispatch(fetchPrintingPlanById(id));
    return () => dispatch(clearCurrentPlan());
  }, [dispatch, id]);

  const [openRows, setOpenRows] = useState({ 0: true });
  const [showAllOrderEntries, setShowAllOrderEntries] = useState({});
  const [showAllReadyEntries, setShowAllReadyEntries] = useState({});

  const toggleRowAccordion = (idx) => {
    setOpenRows(prev => ({ ...prev, [idx]: !prev[idx] }));
  };

  const renderBottleQtyCell = (breakdown, totalPieces) => {
    if (totalPieces === null || totalPieces === undefined) {
      return '-';
    }
    if (!breakdown || breakdown.length === 0) {
      return totalPieces === 0 ? 0 : totalPieces;
    }
    if (totalPieces === 0 && breakdown.length <= 1) {
      return 0;
    }
    const showBottleDetails = breakdown.length > 1;
    return (
      <>
        {breakdown.map((item, idx) => (
          <div key={idx} className="mb-1 text-center">
            <div className="small fw-semibold">{item.boxes}</div>
            {hasPositiveLooseQty(item.loose) && (
              <div className="small text-muted text-nowrap">{formatLooseText(item.loose)}</div>
            )}
            {showBottleDetails && item.bottleName && (
              <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>
                ({item.bottleName})
              </div>
            )}
            {showBottleDetails && (
              <div className="small text-muted" style={{ fontSize: '0.65rem' }}>{item.pieces} pcs</div>
            )}
          </div>
        ))}
      </>
    );
  };

  if (loading || !currentPlan) {
    return <div className="text-center py-5">Loading...</div>;
  }

  return (
    <div className="page-content printing-plan-page printing-plan-view-page">
      <div className="d-flex justify-content-between align-items-end mb-4 printing-plan-view-header">
        <div className="d-flex align-items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} className="btn-ghost border-0 shadow-sm" style={{ width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <i className="bi bi-arrow-left fs-5" />
          </button>
          <div>
            <h1 className="page-title mb-0">{labels.view}</h1>
            <p className="page-subtitle mb-0">Details of the selected printing plan</p>
          </div>
        </div>
        <div>
          <button type="button" onClick={toggleLanguage} className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold">
            {language === 'en' ? 'ગુજરાતી' : 'English'}
          </button>
        </div>
      </div>

      <div className="row justify-content-center">
        <div className="col-xl-12 col-lg-12">
          <div className="dash-card border-0 shadow-sm p-4 printing-plan-view-card">
            {error && <div className="alert alert-danger">{error}</div>}
            
            <div className="mb-4 pb-4 border-bottom">
              <label className="form-label fw-bold small">Common Plan Date</label>
              <input type="date" className="form-control shadow-none w-auto bg-light" disabled
                value={currentPlan.planDate ? new Date(currentPlan.planDate).toISOString().split('T')[0] : ''} />
            </div>

            <div className="bg-white border border-light-subtle rounded-3 p-4 mb-4 shadow-sm position-relative printing-plan-section">
              <div className="row g-4 mb-4 bg-light p-3 rounded mx-0 align-items-center">
                <div className="col-md-4">
                  <label className="form-label fw-bold small text-primary">{labels.company}</label>
                  <input type="text" className="form-control shadow-none bg-white" disabled value={currentPlan.companyName || currentPlan.companyId?.name || '-'} />
                </div>
                <div className="col-md-4">
                  <label className="form-label fw-bold small text-primary">{labels.brand}</label>
                  <input type="text" className="form-control shadow-none bg-white" disabled value={currentPlan.brandName || currentPlan.brandId?.name || '-'} />
                </div>
                <div className="col-md-4">
                  <label className="form-label fw-bold small text-primary">Sent to Ready To Dispatch</label>
                  <input type="text" className="form-control shadow-none bg-white fw-bold" disabled value={currentPlan.sentToReadyQty || 0} />
                </div>
              </div>

              <div className="d-flex align-items-center justify-content-between mb-3 mt-2">
                <h6 className="fw-bold text-muted mb-0">PLAN ENTRIES FOR <span className="text-primary">{currentPlan.plainBottleName || currentPlan.plainBottle || currentPlan.bottleName || 'BOTTLE'}</span></h6>
                <div className="badge bg-info bg-opacity-10 text-info border border-info border-opacity-25 px-3 py-2 fs-6">
                  Sent to Ready To Dispatch: {currentPlan.sentToReadyQty || 0}
                </div>
              </div>

              <div className="table-responsive mb-4 printing-plan-view-table">
              <table className="table table-bordered align-middle table-sm" style={{ minWidth: '2600px' }}>
                <thead className="table-light">
                  <tr>
                    <th className="small text-muted text-center align-middle" style={{ width: '3%' }}>{labels.sr}</th>
                    <th className="small text-muted text-center align-middle" style={{ width: '15%', minWidth: '220px' }}>Plain Bottle</th>
                    <th className="small text-muted text-center align-middle" style={{width: '12%', minWidth: '200px'}}>{labels.printingToBeDone}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '12%', minWidth: '200px'}}>{labels.coatingShade}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '10%', minWidth: '150px'}}>{labels.textColor}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '8%', minWidth: '150px'}}>{labels.plainColouredBottleStock}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '7%'}}>{labels.orderQty}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '9%'}}>{labels.readyPrintedQty}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '9%'}}>{labels.balanceToMake}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '6%'}}>{labels.bottlePerBox}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '6%'}}>{labels.noOfOrderBoxes}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '6%'}}>{labels.readyBoxes}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '9%'}}>{labels.balanceToBeDispatched}</th>
                    <th className="small text-muted text-center align-middle" style={{width: '5%'}}>{labels.soldQty}</th>
                    {(currentPlan.componentHeadersList || []).map((headerName, hIdx) => (
                      <th key={`comp_th_${hIdx}`} className="small text-primary text-center align-middle bg-primary-subtle" style={{ width: '6%', minWidth: '95px' }}>
                        {headerName}
                      </th>
                    ))}
                    <th className="small text-muted text-center align-middle" style={{width: '15%', minWidth: '250px'}}>{labels.remarks}</th>
                  </tr>
                </thead>
                <tbody className="border-top-0">
                  <tr>
                    <td className="text-center">1</td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.plainBottleName || currentPlan.plainBottle || currentPlan.bottleName || '-'} />
                    </td>
                    <td>
                      <input
                        type="text"
                        className="form-control form-control-sm shadow-none bg-light text-center"
                        disabled
                        title={(currentPlan.variantMatchedBy === 'fuzzy' || currentPlan.variantMatchedByShade)
                          ? `Matched to ${currentPlan.matchedVariantName || currentPlan.resolvedVariantName} (typed: ${currentPlan.printingToBeDone || ''})`
                          : undefined}
                        value={currentPlan.resolvedVariantName || currentPlan.printingToBeDone || '-'}
                      />
                      {(currentPlan.variantNotInMaster || currentPlan.variantLinkedToDifferentBottle || currentPlan.variantWrongCompanyOrBrand || currentPlan.variantAmbiguous) && (
                        <span className="text-danger fw-bold" title={currentPlan.variantWrongCompanyOrBrand ? 'Variant belongs to another company or brand' : currentPlan.variantReason || (currentPlan.variantLinkedToDifferentBottle ? 'Variant is not linked to this bottle' : currentPlan.variantAmbiguous ? 'Variant name matches multiple master variants' : 'Not in master')}>*</span>
                      )}
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.coatingShade || '-'} />
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.textColor || '-'} />
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.plainBottleStock || '0'} />
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center fw-bold" disabled value={currentPlan.orderQty || '0'} />
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.producedQty || '0'} />
                      {Number(currentPlan.readyRejectionQty) > 0 && (
                        <div className="small text-danger mt-1">Rejected: {currentPlan.readyRejectionQty}</div>
                      )}
                      {(currentPlan.coatingShade || '').trim().toUpperCase() === 'PLAIN' && renderUsedFrom(currentPlan.stockAllocation)}
                    </td>
                    <td>
                      <input type="text" className={`form-control form-control-sm shadow-none bg-light text-center fw-bold ${Number(currentPlan.balanceToMake) > 0 ? 'text-danger' : 'text-success'}`} disabled value={-Number(currentPlan.balanceToMake ?? 0)} />
                    </td>
                    <td>
                      {currentPlan.bottlePerBoxLines
                        && (currentPlan.bottlePerBoxLines.length > 1 || currentPlan.bottleBreakdown?.some(line => !line.bottlePerBox)) ? (
                        currentPlan.bottleBreakdown?.length > 0
                          ? currentPlan.bottleBreakdown.map((line, idx) => (
                            <div key={idx} className="mb-1 text-center">
                              {line.bottlePerBox
                                ? <>
                                  <div className="small fw-semibold">{line.bottlePerBox}</div>
                                  <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                                </>
                                : <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>}
                            </div>
                          ))
                          : currentPlan.bottlePerBoxLines.map((line, idx) => (
                            <div key={idx} className="small text-nowrap fw-semibold text-center">{line}</div>
                          ))
                      ) : (
                        <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.boxQty || '0'} />
                      )}
                    </td>
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.noOfBoxes || '0'} />
                    </td>
                    <td>
                      {currentPlan.bottleBreakdown
                        && (currentPlan.bottleBreakdown.length > 1 || currentPlan.bottleBreakdown.some(line => !line.bottlePerBox)) ? (
                        <>
                          {currentPlan.bottleBreakdown.map((line, idx) => (
                            <div key={idx} className="mb-1">
                              {line.readyBoxes === null
                                ? <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>
                                : <>
                                  <div className="small fw-semibold text-center">{line.readyBoxes}</div>
                                  {hasPositiveLooseQty(line.looseQty) && (
                                    <div className="small text-muted text-center">{formatLooseText(line.looseQty)}</div>
                                  )}
                                  <div className="small text-muted text-nowrap text-center" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                                </>}
                            </div>
                          ))}
                        </>
                      ) : (
                        <div className="d-flex flex-column align-items-center">
                          <input type="text" className="form-control form-control-sm shadow-none bg-light text-center" disabled value={currentPlan.readyBoxes ?? '0'} />
                          {currentPlan.showLooseQty && hasPositiveLooseQty(currentPlan.looseQty) && (
                            <div className="small text-muted text-center mt-1">{formatLooseText(currentPlan.looseQty)}</div>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="text-center">{renderBottleQtyCell(currentPlan.pendingBreakdown, currentPlan.dispatchPendingQty !== undefined ? currentPlan.dispatchPendingQty : currentPlan.dispatchBalance)}</div>
                                    </td>
                                    <td>
                                        <div className="text-center">{renderBottleQtyCell(currentPlan.soldBreakdown, currentPlan.soldQty)}</div>
                    </td>
                    {Array.from(new Set([
                      ...(Array.isArray(currentPlan.componentHeadersList) ? currentPlan.componentHeadersList : []),
                      ...(Array.isArray(currentPlan.components) ? currentPlan.components.map(component => component.itemType || component.componentType) : [])
                    ].filter(Boolean))).map((headerName, hIdx) => {
                      const compData = currentPlan.components?.find(c => c.itemType === headerName || c.componentType === headerName);
                      return (
                        <td key={`comp_td_${hIdx}`} className="text-center align-middle">
                          <input type="text" className="form-control form-control-sm shadow-none bg-light text-center fw-bold" disabled value={compData?.quantity !== undefined && compData?.quantity !== null ? compData.quantity : '-'} />
                        </td>
                      );
                    })}
                    <td>
                      <input type="text" className="form-control form-control-sm shadow-none bg-light" disabled value={currentPlan.remarks || '-'} />
                    </td>
                  </tr>
                </tbody>
                <tfoot className="table-light fw-bold">
                  <tr>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td className="text-center">{currentPlan.plainBottleStock || 0}</td>
                    <td className="text-center">{currentPlan.orderQty || 0}</td>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td className="text-center">{currentPlan.noOfBoxes || 0}</td>
                    <td></td>
                    <td></td>
                    <td></td>
                    <td></td>
                    {(currentPlan.componentHeadersList || []).map((_, hIdx) => (
                      <td key={`comp_foot_${hIdx}`}></td>
                    ))}
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
            </div>

            {/* History Section */}
            <div className="mt-5 pt-3 border-top">
              <div className="d-flex align-items-center justify-content-between mb-4">
                <h5 className="fw-bold text-dark mb-0">
                  <i className="bi bi-clock-history me-2 text-primary"></i>
                  History
                </h5>
              </div>

              <div className="d-flex flex-column gap-4">
                {[currentPlan].map((row, rIdx) => {
                  const isAccordionOpen = !!openRows[rIdx];
                  const history = row.history || {};
                  const orderRows = history.orderHistory || [];
                  const readyRows = history.readyHistory || [];
                  const orderSummary = history.orderSummary || { opening: row.orderQty || 0, totalAdded: 0, current: row.orderQty || 0 };
                  const readySummary = history.readySummary || { opening: row.producedQty || 0, totalAdded: 0, current: row.producedQty || 0, rejectionQty: row.readyRejectionQty || 0, totalUsedFromText: '-' };

                  const showAllOrder = !!showAllOrderEntries[rIdx];
                  const displayedOrderRows = (orderRows.length > 50 && !showAllOrder)
                    ? orderRows.slice(-50)
                    : orderRows;

                  const showAllReady = !!showAllReadyEntries[rIdx];
                  const displayedReadyRows = (readyRows.length > 50 && !showAllReady)
                    ? readyRows.slice(-50)
                    : readyRows;

                  const bottleLabel = row.bottleName || '-';
                  const variantLabel = row.variant || '-';
                  const shadeLabel = row.colour || '-';

                  return (
                    <div key={row._id || rIdx} className="card border shadow-sm rounded-3 overflow-hidden">
                      {/* Collapsible Header */}
                      <div
                        className="card-header bg-white py-3 px-4 d-flex align-items-center justify-content-between"
                        style={{ cursor: 'pointer', userSelect: 'none' }}
                        onClick={() => toggleRowAccordion(rIdx)}
                      >
                        <div className="d-flex align-items-center gap-3 flex-wrap">
                          <span className="badge bg-primary px-2 py-1 fs-6">
                            #{String(rIdx + 1).padStart(2, '0')}
                          </span>
                          <span className="fw-bold text-dark fs-6">{bottleLabel}</span>
                          <span className="badge bg-soft-primary text-primary px-2 py-1">{variantLabel}</span>
                          <span className="badge bg-soft-warning text-warning-accent px-2 py-1">{shadeLabel}</span>
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm btn-light border-0 shadow-none rounded-circle"
                          style={{ width: 32, height: 32 }}
                          onClick={(e) => { e.stopPropagation(); toggleRowAccordion(rIdx); }}
                        >
                          <i className={`bi bi-chevron-${isAccordionOpen ? 'up' : 'down'}`}></i>
                        </button>
                      </div>

                      {/* Collapsible Content */}
                      {isAccordionOpen && (
                        <div className="card-body p-4 bg-white">
                          {/* Summary Section */}
                          <div className="row g-3 mb-4 p-3 bg-light rounded-3 border">
                            <div className="col-md-6 border-end-md">
                              <div className="fw-bold small text-muted text-uppercase mb-2">
                                <i className="bi bi-cart-check me-1 text-primary"></i>
                                Order Qty History
                              </div>
                              <div className="d-flex gap-4 small flex-wrap">
                                <div>Opening: <strong className="fs-6">{orderSummary.opening ?? 0}</strong></div>
                                <div>Total Added: <strong className="fs-6 text-primary">{orderSummary.totalAdded >= 0 ? `+${orderSummary.totalAdded}` : orderSummary.totalAdded}</strong></div>
                                <div>Current: <strong className="fs-6 text-success">{orderSummary.current ?? 0}</strong></div>
                              </div>
                            </div>
                            <div className="col-md-6">
                              <div className="fw-bold small text-muted text-uppercase mb-2">
                                <i className="bi bi-printer me-1 text-warning"></i>
                                Ready (Printed) Qty History
                              </div>
                              <div className="d-flex gap-4 small flex-wrap">
                                <div>Opening: <strong className="fs-6">{readySummary.opening ?? 0}</strong></div>
                                <div>Total Added: <strong className="fs-6 text-primary">{readySummary.totalAdded >= 0 ? `+${readySummary.totalAdded}` : readySummary.totalAdded}</strong></div>
                                <div>Current: <strong className="fs-6 text-success">{readySummary.current ?? 0}</strong></div>
                                <div>Rejected: <strong className="fs-6 text-danger">{readySummary.rejectionQty ?? 0}</strong></div>
                              </div>
                            </div>
                          </div>

                          <div className="row g-4">
                            {/* Order Qty History Table */}
                            <div className="col-xl-6 col-lg-12">
                              <div className="d-flex align-items-center justify-content-between mb-2">
                                <h6 className="fw-bold text-dark mb-0">
                                  Order Qty History ({orderRows.length})
                                </h6>
                                {orderRows.length > 50 && !showAllOrder && (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-outline-primary py-0 px-2"
                                    onClick={() => setShowAllOrderEntries(p => ({ ...p, [rIdx]: true }))}
                                  >
                                    Load older entries ({orderRows.length - 50} remaining)
                                  </button>
                                )}
                              </div>
                              <div className="table-responsive border rounded-2">
                                <table className="table table-sm table-bordered table-hover align-middle mb-0 text-center" style={{ minWidth: 500 }}>
                                  <thead className="table-light">
                                    <tr>
                                      <th style={{ width: '8%' }}>Sr.</th>
                                      <th style={{ width: '28%' }}>Date & Time</th>
                                      <th style={{ width: '24%' }}>Type</th>
                                      <th style={{ width: '20%' }}>Order Qty</th>
                                      <th style={{ width: '20%' }}>Balance to Make</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {displayedOrderRows.map((entry, eIdx) => {
                                      const isDel = !!entry.isDeleted;
                                      return (
                                        <tr key={entry._id || eIdx} className={isDel ? 'table-danger text-muted' : ''}>
                                          <td>{entry.sr || (eIdx + 1)}</td>
                                          <td className="small">{formatHistoryDateTime(entry.at)}</td>
                                          <td>
                                            {isDel ? (
                                              <span className="badge bg-danger">Removed</span>
                                            ) : (
                                              <span className={`badge ${entry.rawType === 'opening' ? 'bg-secondary' : entry.rawType === 'edit-adjustment' ? 'bg-warning text-dark' : 'bg-primary'}`}>
                                                {entry.type}
                                              </span>
                                            )}
                                          </td>
                                          <td className={`fw-bold ${isDel ? 'text-decoration-line-through text-muted' : entry.displayQty?.startsWith('-') ? 'text-danger' : 'text-primary'}`}>
                                            {entry.displayQty}
                                          </td>
                                          <td className={`fw-bold ${isDel ? 'text-decoration-line-through text-muted' : (entry.balance <= 0 ? 'text-success' : 'text-danger')}`}>
                                            {entry.balance}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                    {/* Current Total Row */}
                                    <tr className="table-light fw-bold border-top border-2">
                                      <td colSpan={3} className="text-end pe-3 text-uppercase">
                                        Current Total:
                                      </td>
                                      <td className="text-primary">{row.orderQty ?? orderSummary.current ?? 0}</td>
                                      <td className={(row.balanceToMake ?? 0) <= 0 ? 'text-success' : 'text-danger'}>
                                        {row.balanceToMake ?? 0}
                                      </td>
                                    </tr>
                                  </tbody>
                                </table>
                              </div>
                            </div>

                            {/* Ready (Printed) Qty History Table */}
                            <div className="col-xl-6 col-lg-12">
                              <div className="d-flex align-items-center justify-content-between mb-2">
                                <h6 className="fw-bold text-dark mb-0">
                                  Ready (Printed) Qty History ({readyRows.length})
                                </h6>
                                {readyRows.length > 50 && !showAllReady && (
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-outline-primary py-0 px-2"
                                    onClick={() => setShowAllReadyEntries(p => ({ ...p, [rIdx]: true }))}
                                  >
                                    Load older entries ({readyRows.length - 50} remaining)
                                  </button>
                                )}
                              </div>
                              <div className="table-responsive border rounded-2">
                                <table className="table table-sm table-bordered table-hover align-middle mb-0 text-center" style={{ minWidth: 500 }}>
                                  <thead className="table-light">
                                    <tr>
                                      <th style={{ width: '8%' }}>Sr.</th>
                                      <th style={{ width: '22%' }}>Date & Time</th>
                                      <th style={{ width: '18%' }}>Type</th>
                                      <th style={{ width: '18%' }}>Ready (Printed) Qty</th>
                                      <th style={{ width: '12%' }}>Rejected Qty</th>
                                      <th style={{ width: '18%' }}>Used from</th>
                                      <th style={{ width: '16%' }}>Balance to Make</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {displayedReadyRows.map((entry, eIdx) => {
                                      const isDel = !!entry.isDeleted;
                                      return (
                                        <tr key={entry._id || eIdx} className={isDel ? 'table-danger text-muted' : ''}>
                                          <td>{entry.sr || (eIdx + 1)}</td>
                                          <td className="small">{formatHistoryDateTime(entry.at)}</td>
                                          <td>
                                            {isDel ? (
                                              <span className="badge bg-danger">Removed</span>
                                            ) : (
                                              <span className={`badge ${entry.rawType === 'opening' ? 'bg-secondary' : entry.rawType === 'edit-adjustment' ? 'bg-warning text-dark' : 'bg-success'}`}>
                                                {entry.type}
                                              </span>
                                            )}
                                          </td>
                                          <td className={`fw-bold ${isDel ? 'text-decoration-line-through text-muted' : entry.displayQty?.startsWith('-') ? 'text-danger' : 'text-success'}`}>
                                            {entry.displayQty}
                                          </td>
                                          <td className={isDel ? 'text-decoration-line-through text-muted' : 'text-danger'}>
                                            {entry.rejectionBoxes || 0} boxes + {entry.rejectionLooseQty ?? entry.rejectionQty ?? 0}
                                          </td>
                                          <td className={`small ${isDel ? 'text-decoration-line-through text-muted' : ''}`}>
                                            {entry.usedFromText || '-'}
                                          </td>
                                          <td className={`fw-bold ${isDel ? 'text-decoration-line-through text-muted' : (entry.balance <= 0 ? 'text-success' : 'text-danger')}`}>
                                            {entry.balance}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                    {/* Current Total Row */}
                                    <tr className="table-light fw-bold border-top border-2">
                                      <td colSpan={3} className="text-end pe-3 text-uppercase">
                                        Current Total:
                                      </td>
                                      <td className="text-success">{row.producedQty ?? readySummary.current ?? 0}</td>
                                      <td className="text-danger">{row.readyRejectionQty ?? readySummary.rejectionQty ?? 0}</td>
                                      <td className="small text-muted">{readySummary.totalUsedFromText || '-'}</td>
                                      <td className={(row.balanceToMake ?? 0) <= 0 ? 'text-success' : 'text-danger'}>
                                        {row.balanceToMake ?? 0}
                                      </td>
                                    </tr>
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="d-flex gap-2 mt-4 user-form-actions border-top pt-4">
              <button type="button" onClick={() => navigate('/printing-plan')} className="btn-ghost px-5 py-3 text-decoration-none text-center">
                Back to List
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
