import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Can } from '../../context/AbilityContext';
import { formatDateDDMMYY } from '../../utils/dateFormatter';

export default function ShrenoIncomingTable({
  incomings = [],
  oldStockRows = [],
  currentPage = 1,
  getOldStockBoxAndQty,
  handleDelete,
  handleDeleteItem,
  bottleFilter,
  startIndex = 0
}) {
  // Preserve backend chronological / OLD-STOCK-first order; group consecutive rows with the same non-empty PO No.
  // Backend already filters items for bottleFilter (including unmatched_*, BottleSpec IDs, and connected bottles).
  const groupedData = useMemo(() => {
    if (!incomings || !incomings.length) return [];

    const groups = [];
    let currentGroupKey = null;
    let currentGroup = null;
    let rowCounter = startIndex + 1;

    incomings.forEach((inc) => {
      const itemsToRender = Array.isArray(inc.items) ? inc.items : [];
      const trimmedPo = inc.poNo ? String(inc.poNo).trim() : '';
      const isOldStockDoc = Boolean(
        inc.isOpeningBalance ||
        inc.isOldStock ||
        String(inc.deliveryNumber || inc.challanNo || '').trim().toUpperCase() === 'OLD STOCK'
      );

      if (itemsToRender.length === 0) {
        if (bottleFilter) return;
        const groupKey = trimmedPo ? `po-${trimmedPo}` : `no-po-${inc._id}`;
        if (groupKey !== currentGroupKey) {
          currentGroupKey = groupKey;
          currentGroup = {
            poDate: inc.poDate,
            poNo: trimmedPo || null,
            poOrderQty: Number(inc.poOrderQty) || 0,
            challanRows: []
          };
          groups.push(currentGroup);
        }
        currentGroup.challanRows.push({
          id: inc._id,
          inc,
          itemIdx: -1,
          originalItemIdx: -1,
          rowSrNo: rowCounter++,
          isEmptyItems: true,
          isOldStockDoc,
          isImported: Boolean(inc.isImported),
          date: inc.documentDate || inc.date || inc.createdAt,
          deliveryNumber: inc.deliveryNumber || inc.challanNo || '-',
          vehicleNo: inc.vehicleNo || '',
          remark: inc.remark || '',
          bottleName: '-',
          box: 0,
          qtyPerBox: 0,
          totalQty: 0
        });
        return;
      }

      itemsToRender.forEach((item, itemIdx) => {
        const groupKey = (!isOldStockDoc && trimmedPo) ? `po-${trimmedPo}` : `no-po-${inc._id}`;

        if (groupKey !== currentGroupKey) {
          currentGroupKey = groupKey;
          currentGroup = {
            poDate: isOldStockDoc ? null : inc.poDate,
            poNo: isOldStockDoc ? null : (trimmedPo || null),
            poOrderQty: isOldStockDoc ? 0 : (Number(inc.poOrderQty) || 0),
            challanRows: []
          };
          groups.push(currentGroup);
        }

        const originalItemIdx = item._originalItemIndex !== undefined ? item._originalItemIndex : itemIdx;
        const resolvedBottleName =
          item.bottleId?.plainBottleName ||
          item.bottleId?.bottleName ||
          item.bottleName ||
          'Unknown';

        currentGroup.challanRows.push({
          id: inc._id,
          inc,
          itemIdx,
          originalItemIdx,
          rowSrNo: rowCounter++,
          isEmptyItems: false,
          isOldStockDoc,
          isImported: Boolean(inc.isImported),
          date: inc.documentDate || inc.date || inc.createdAt,
          deliveryNumber: inc.deliveryNumber || inc.challanNo || '-',
          vehicleNo: inc.vehicleNo || '',
          remark: inc.remark || '',
          bottleName: resolvedBottleName,
          box: Number(item.box) || 0,
          qtyPerBox: Number(item.qty) || 0,
          totalQty: Number(item.totalQty) || 0
        });
      });
    });

    return groups;
  }, [incomings, bottleFilter, startIndex]);

  const showVehicleCol = useMemo(
    () => groupedData.some(g => g.challanRows.some(r => Boolean(r.vehicleNo && String(r.vehicleNo).trim()))),
    [groupedData]
  );

  // Calculate page totals
  const totals = useMemo(() => {
    let totalPoOrderQty = 0;
    let totalBox = 0;
    let totalIncomingQty = 0;

    groupedData.forEach(group => {
      totalPoOrderQty += Number(group.poOrderQty) || 0; // Summed ONCE per PO group
      group.challanRows.forEach(row => {
        totalBox += Number(row.box) || 0;
        totalIncomingQty += Number(row.totalQty) || 0;
      });
    });

    return { totalPoOrderQty, totalBox, totalIncomingQty };
  }, [groupedData]);

  const hasCalculatedOldStock = currentPage === 1 && Array.isArray(oldStockRows) && oldStockRows.length > 0;

  return (
    <div className="table-responsive companies-list-desktop">
      <table className="data-table">
        <thead>
          <tr>
            <th className="py-3 text-uppercase small fw-bold text-muted ps-4 text-center">Sr No</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">PO Date</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">PO No</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">PO Order Qty</th>
            <th className="py-3 text-uppercase small fw-bold text-muted">Description</th>
            <th className="py-3 text-uppercase small fw-bold text-muted">Date</th>
            <th className="py-3 text-uppercase small fw-bold text-muted">Challan No</th>
            {showVehicleCol && <th className="py-3 text-uppercase small fw-bold text-muted">Vehicle No</th>}
            <th className="py-3 text-uppercase small fw-bold text-muted">Remark</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">No of box</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">Qty</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">Incoming Qty</th>
            <th className="py-3 text-uppercase small fw-bold text-muted text-center">Action</th>
          </tr>
        </thead>
        <tbody className="fw-bold">
          {/* Automatic Calculated OLD STOCK Row (Page 1 only, matching normal IncomingList) */}
          {hasCalculatedOldStock && oldStockRows.map((osRow, osIdx) => {
            const { box, qty } = getOldStockBoxAndQty
              ? getOldStockBoxAndQty(osRow)
              : { box: osRow.box ?? '—', qty: osRow.qty ?? '—' };
            return (
              <tr key={`old-stock-${osIdx}`} className="align-middle border-bottom" style={{ backgroundColor: '#f8fafc' }}>
                <td className="py-3 ps-4 text-center text-muted fw-bold">—</td>
                <td className="py-3 text-center text-muted">—</td>
                <td className="py-3 text-center text-muted">—</td>
                <td className="py-3 text-center text-muted">—</td>
                <td className="py-3">
                  <div className="d-flex align-items-center gap-2">
                    <span className="fw-semibold text-dark">{osRow.bottleName}</span>
                    <span className="badge bg-primary-subtle text-primary border border-primary-subtle px-2 py-0.5" style={{ fontSize: '10px', fontWeight: 600 }}>
                      OLD STOCK
                    </span>
                  </div>
                </td>
                <td className="py-3 fw-500">
                  {formatDateDDMMYY(osRow.documentDate || osRow.date)}
                </td>
                <td className="py-3 fw-bold text-muted">—</td>
                {showVehicleCol && <td className="py-3 text-muted">—</td>}
                <td className="py-3 text-muted">—</td>
                <td className="py-3 text-center">
                  {typeof box === 'number' ? box.toLocaleString() : box}
                </td>
                <td className="py-3 text-center">
                  {typeof qty === 'number' ? qty.toLocaleString() : qty}
                </td>
                <td className={`py-3 text-center fw-bold ${osRow.totalQty < 0 ? 'text-danger' : 'text-success'}`}>
                  {osRow.totalQty?.toLocaleString()}
                </td>
                <td className="py-3 text-center">
                  {/* Calculated display-only row: no action buttons */}
                </td>
              </tr>
            );
          })}

          {groupedData.map((group) => {
            return group.challanRows.map((row, idx) => (
              <tr key={`${row.id}-${row.itemIdx}-${idx}`} className="align-middle border-bottom transition-all hover-bg-light">
                <td className="py-3 ps-4 text-center fw-bold text-muted" style={{ fontSize: 13 }}>
                  {String(row.rowSrNo).padStart(2, '0')}
                </td>
                {idx === 0 && (
                  <>
                    <td className="py-3 text-center" rowSpan={group.challanRows.length}>
                      {group.poDate ? formatDateDDMMYY(group.poDate) : '-'}
                    </td>
                    <td className="py-3 text-center fw-bold text-primary" rowSpan={group.challanRows.length}>
                      {group.poNo || '-'}
                    </td>
                    <td className="py-3 text-center fw-bold" rowSpan={group.challanRows.length}>
                      {group.poOrderQty ? group.poOrderQty.toLocaleString() : '-'}
                    </td>
                  </>
                )}
                {row.isEmptyItems ? (
                  <>
                    <td className="py-3 text-muted small">No items</td>
                    <td className="py-3 text-muted">
                      {row.isOldStockDoc ? '-' : formatDateDDMMYY(row.date)}
                    </td>
                    <td className="py-3">
                      <span className="fw-500">{row.deliveryNumber}</span>
                      {row.isImported && (
                        <span className="badge bg-secondary-subtle text-secondary border ms-1" style={{ fontSize: 10 }}>Imported</span>
                      )}
                    </td>
                    {showVehicleCol && (
                      <td className="py-3">
                        <span className="fw-500">{row.vehicleNo?.trim() ? row.vehicleNo : '-'}</span>
                      </td>
                    )}
                    <td className="py-3 text-truncate" style={{ maxWidth: 180 }} title={row.remark}>{row.remark || '-'}</td>
                    <td className="py-3 text-center fw-500">0</td>
                    <td className="py-3 text-center text-muted">0</td>
                    <td className="py-3 text-center fw-bold text-success">0</td>
                  </>
                ) : (
                  <>
                    <td className="py-3">
                      <div className="d-flex align-items-center gap-2">
                        <span className="fw-500">{row.bottleName}</span>
                        {row.isOldStockDoc && (
                          <span className="badge bg-primary-subtle text-primary border border-primary-subtle px-2 py-0.5" style={{ fontSize: '10px', fontWeight: 600 }}>
                            OLD STOCK
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-3 text-muted">
                      {row.isOldStockDoc
                        ? '-'
                        : formatDateDDMMYY(row.date)}
                    </td>
                    <td className="py-3">
                      <span className="fw-500">{row.deliveryNumber}</span>
                      {row.isImported && (
                        <span className="badge bg-secondary-subtle text-secondary border ms-1" style={{ fontSize: 10 }}>Imported</span>
                      )}
                    </td>
                    {showVehicleCol && (
                      <td className="py-3">
                        <span className="fw-500">{row.vehicleNo?.trim() ? row.vehicleNo : '-'}</span>
                      </td>
                    )}
                    <td className="py-3 text-truncate" style={{ maxWidth: 180 }} title={row.remark}>{row.remark || '-'}</td>
                    <td className="py-3 text-center fw-500">{row.box}</td>
                    <td className="py-3 text-center text-muted">{row.qtyPerBox}</td>
                    <td className="py-3 text-center fw-bold text-success">{row.totalQty.toLocaleString()}</td>
                  </>
                )}
                <td className="py-3 text-center">
                  <div className="d-flex justify-content-center gap-2">
                    <Can I="read" a="incoming">
                      <Link to={`/incoming/view/${row.id}`} className="btn btn-sm btn-outline-info border-0 rounded-3 shadow-none p-2" title="View">
                        <i className="bi bi-eye" style={{ fontSize: '14px' }}></i>
                      </Link>
                    </Can>
                    <Can I="edit" a="incoming">
                      <Link to={`/incoming/edit/${row.id}`} className="btn btn-sm btn-outline-primary border-0 rounded-3 shadow-none p-2" title="Edit">
                        <i className="bi bi-pencil-square" style={{ fontSize: '14px' }}></i>
                      </Link>
                    </Can>
                    <Can I="delete" a="incoming">
                      <button
                        onClick={() => (
                          handleDeleteItem && !row.isEmptyItems
                            ? handleDeleteItem(row.inc, row.originalItemIdx)
                            : handleDelete(row.id, row.deliveryNumber)
                        )}
                        className="btn btn-sm btn-outline-danger border-0 rounded-3 shadow-none p-2"
                        title="Delete"
                      >
                        <i className="bi bi-trash" style={{ fontSize: '14px' }}></i>
                      </button>
                    </Can>
                  </div>
                </td>
              </tr>
            ));
          })}

          {/* Totals Row */}
          {groupedData.length > 0 && (
            <tr className="bg-light fw-bold">
              <td colSpan={3} className="py-3 text-end">TOTAL</td>
              <td className="py-3 text-center text-primary fs-6">{totals.totalPoOrderQty.toLocaleString()}</td>
              <td colSpan={showVehicleCol ? 5 : 4}></td>
              <td className="py-3 text-center fs-6">{totals.totalBox.toLocaleString()}</td>
              <td></td>
              <td className="py-3 text-center text-success fs-6">{totals.totalIncomingQty.toLocaleString()}</td>
              <td></td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
