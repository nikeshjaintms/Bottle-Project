import React from 'react';

export default function BottleSubRowsEditor({ bottleLines = [], onChange }) {
  if (!Array.isArray(bottleLines) || bottleLines.length <= 1) return null;

  return (
    <div className="d-flex flex-column gap-2">
      {bottleLines.map((bl, subIdx) => (
        <div key={bl.bottleId || `${bl.bottleName}_${subIdx}`} className="border rounded-2 p-2 bg-light-subtle">
          <div className="d-flex justify-content-between align-items-center mb-1">
            <span className="fw-bold text-primary" style={{ fontSize: 12 }}>{bl.bottleName}</span>
            <span className="badge bg-secondary-subtle text-dark" style={{ fontSize: 10 }}>
              BPB: {bl.bottlePerBox} | Qty: {bl.qty || 0}
            </span>
          </div>
          <div className="d-flex gap-1 align-items-center">
            <input
              type="number"
              className="form-control text-center"
              placeholder="Full"
              value={bl.fullBox}
              min="0"
              onChange={(e) => onChange(subIdx, 'fullBox', e.target.value)}
              title={`Full Boxes for ${bl.bottleName}`}
              style={{ width: '50%', height: 34, fontSize: 13, borderRadius: 6 }}
            />
            <span className="small text-muted fw-bold">+</span>
            <input
              type="number"
              className="form-control text-center"
              placeholder="Loose"
              value={bl.looseQty}
              min="0"
              onChange={(e) => onChange(subIdx, 'looseQty', e.target.value)}
              title={`Loose Pieces for ${bl.bottleName}`}
              style={{ width: '50%', height: 34, fontSize: 13, borderRadius: 6 }}
            />
          </div>
          <div className="small text-muted text-center mt-1" style={{ fontSize: 11 }}>
            Available: {bl.availableBoxes} boxes + {bl.availableLoose} loose ({Number(bl.availablePieces || 0).toLocaleString()} pcs)
          </div>
          {bl.cappedMessage && (
            <div className="badge bg-danger-subtle text-danger border border-danger text-wrap text-start mt-1 p-1 d-block" style={{ fontSize: 11, whiteSpace: 'normal' }}>
              <i className="bi bi-exclamation-triangle-fill me-1" />
              {bl.cappedMessage}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
