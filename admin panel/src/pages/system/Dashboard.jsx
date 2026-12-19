import { useState, useEffect, useMemo, useRef } from 'react';
import { useSelector } from 'react-redux';
import API from '../../services/api';

const ACCENT = '#00aeef';

// Lightweight client-side cache (15s TTL) to avoid re-fetching on quick navigation
let cachedSummary = null;
let cachedSummaryKey = '';
let cachedSummaryAt = 0;
const CLIENT_CACHE_TTL_MS = 15000;

if (typeof window !== 'undefined') {
  window.__invalidateDashboardCache = () => {
    cachedSummary = null;
    cachedSummaryKey = '';
    cachedSummaryAt = 0;
  };
}

const toIsoDate = (date) => {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
};

export default function Dashboard() {
  const { user } = useSelector((state) => state.auth);
  const displayName = user?.name || 'Admin';

  // Coating filter states
  const [coatingFilterType, setCoatingFilterType] = useState('date');
  const [coatingFilterDate, setCoatingFilterDate] = useState(toIsoDate(new Date()));
  const [coatingFilterMonth, setCoatingFilterMonth] = useState(
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  );
  const [coatingFilterYear, setCoatingFilterYear] = useState(String(new Date().getFullYear()));

  // Printing filter states
  const [printingFilterType, setPrintingFilterType] = useState('date');
  const [printingFilterDate, setPrintingFilterDate] = useState(toIsoDate(new Date()));
  const [printingFilterMonth, setPrintingFilterMonth] = useState(
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  );
  const [printingFilterYear, setPrintingFilterYear] = useState(String(new Date().getFullYear()));

  // Stock Entry filter states
  const [stockFilterType, setStockFilterType] = useState('date');
  const [stockFilterDate, setStockFilterDate] = useState(toIsoDate(new Date()));
  const [stockFilterMonth, setStockFilterMonth] = useState(
    `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
  );
  const [stockFilterYear, setStockFilterYear] = useState(String(new Date().getFullYear()));

  const [summary, setSummary] = useState(() => cachedSummary);
  const [loading, setLoading] = useState(() => !cachedSummary);
  const [error, setError] = useState(null);
  const abortRef = useRef(null);

  const todayIso = useMemo(() => toIsoDate(new Date()), []);

  const printingFilterValue =
    printingFilterType === 'date' ? printingFilterDate : printingFilterType === 'month' ? printingFilterMonth : printingFilterYear;
  const coatingFilterValue =
    coatingFilterType === 'date' ? coatingFilterDate : coatingFilterType === 'month' ? coatingFilterMonth : coatingFilterYear;
  const stockFilterValue =
    stockFilterType === 'date' ? stockFilterDate : stockFilterType === 'month' ? stockFilterMonth : stockFilterYear;

  const userId = user?._id || 'anon';
  const requestKey = `${userId}|${todayIso}|${printingFilterType}:${printingFilterValue}|${coatingFilterType}:${coatingFilterValue}|${stockFilterType}:${stockFilterValue}`;

  useEffect(() => {
    const now = Date.now();
    if (cachedSummary && cachedSummaryKey === requestKey && now - cachedSummaryAt < CLIENT_CACHE_TTL_MS) {
      setSummary(cachedSummary);
      setLoading(false);
      return;
    }

    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (!summary) setLoading(true);
    setError(null);

    API.get('/dashboard/summary', {
      params: {
        today: todayIso,
        printingFilterType,
        printingFilterValue,
        coatingFilterType,
        coatingFilterValue,
        stockFilterType,
        stockFilterValue,
      },
      signal: controller.signal,
    })
      .then((res) => {
        const data = res.data?.data || null;
        cachedSummary = data;
        cachedSummaryKey = requestKey;
        cachedSummaryAt = Date.now();
        setSummary(data);
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return;
        setError(err.response?.data?.message || 'Failed to load dashboard summary');
        setLoading(false);
      });

    return () => controller.abort();
  }, [requestKey]);

  const metrics = summary?.metrics || {
    todayPrinted: 0,
    todayEntries: 0,
    todayBoxes: 0,
    todayExtra: 0,
    totalPrinted: 0,
    totalEntries: 0,
    activeVariants: 0,
    totalVariants: 0,
    companiesCount: 0,
    brandsCount: 0,
    specsCount: 0,
  };

  const coatingTotals = summary?.coatingTotals || {
    totalCoated: 0,
    totalActual: 0,
    totalRejection: 0,
    totalBoxes: 0,
    totalRejectionPercentage: '0.00',
    totalEntries: 0,
    coatingSpecsCount: 0,
  };

  const formulaMetrics = summary?.formulaMetrics || { total: 0, active: 0, inactive: 0 };

  const stockMetrics = useMemo(() => {
    const materialsCount = summary?.stockMetrics?.materialsCount || 0;
    const inByUnit = summary?.stockMetrics?.inByUnit || {};
    const outByUnit = summary?.stockMetrics?.outByUnit || {};
    const formatUnits = (unitMap) => {
      const entries = Object.entries(unitMap);
      if (entries.length === 0) return '0';
      return entries.map(([u, val]) => `${Number(val).toLocaleString()} ${u}`).join(' + ');
    };
    let label = '';
    if (stockFilterType === 'date') label = new Date(stockFilterDate).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    else if (stockFilterType === 'month') label = new Date(stockFilterMonth + '-01').toLocaleString('default', { month: 'long', year: 'numeric' });
    else label = `Year ${stockFilterYear}`;
    return {
      materialsCount,
      totalInStr: formatUnits(inByUnit),
      totalOutStr: formatUnits(outByUnit),
      label,
    };
  }, [summary?.stockMetrics, stockFilterType, stockFilterDate, stockFilterMonth, stockFilterYear]);

  const sgLabelMetrics = summary?.sgLabelMetrics || { total: 0, customCount: 0, autoCount: 0 };
  const sgLabelTwoMetrics = summary?.sgLabelTwoMetrics || { total: 0, active: 0, inactive: 0 };

  const coatingFiltered = useMemo(() => {
    let label = '';
    if (coatingFilterType === 'date') {
      const d = new Date(coatingFilterDate);
      label = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    } else if (coatingFilterType === 'month') {
      const [y, m] = coatingFilterMonth.split('-');
      const d = new Date(Number(y), Number(m) - 1);
      label = d.toLocaleString('default', { month: 'long', year: 'numeric' });
    } else {
      label = `Year ${coatingFilterYear}`;
    }
    return {
      coated: summary?.coatingFiltered?.coated || 0,
      actual: summary?.coatingFiltered?.actual || 0,
      rejection: summary?.coatingFiltered?.rejection || 0,
      boxes: summary?.coatingFiltered?.boxes || 0,
      entries: summary?.coatingFiltered?.entries || 0,
      rejectionPercentage: summary?.coatingFiltered?.rejectionPercentage || '0.00',
      label,
    };
  }, [summary?.coatingFiltered, coatingFilterType, coatingFilterDate, coatingFilterMonth, coatingFilterYear]);

  const printingFiltered = useMemo(() => {
    let label = '';
    if (printingFilterType === 'date') {
      const d = new Date(printingFilterDate);
      label = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    } else if (printingFilterType === 'month') {
      const [y, m] = printingFilterMonth.split('-');
      const d = new Date(Number(y), Number(m) - 1);
      label = d.toLocaleString('default', { month: 'long', year: 'numeric' });
    } else {
      label = `Year ${printingFilterYear}`;
    }
    return {
      printed: summary?.printingFiltered?.printed || 0,
      variantsCount: summary?.printingFiltered?.variantsCount || 0,
      specsCount: summary?.printingFiltered?.specsCount || 0,
      entries: summary?.printingFiltered?.entries || 0,
      label,
    };
  }, [summary?.printingFiltered, printingFilterType, printingFilterDate, printingFilterMonth, printingFilterYear]);

  const stats = [
    {
      label: "Today's Printed",
      value: metrics.todayPrinted.toLocaleString(),
      sub: `${metrics.todayEntries} log${metrics.todayEntries !== 1 ? 's' : ''} today`,
      icon: 'bi-printer-fill',
      color: 'teal',
    },
    {
      label: 'Total Printed',
      value: metrics.totalPrinted.toLocaleString(),
      sub: `${metrics.totalEntries} production entries`,
      icon: 'bi-box-seam-fill',
      color: 'purple',
    },
    {
      label: 'Active Variants',
      value: metrics.activeVariants.toLocaleString(),
      sub: `${metrics.totalVariants} variants in catalog`,
      icon: 'bi-layers-fill',
      color: 'green',
    },
    {
      label: 'Bottle Specs',
      value: metrics.specsCount.toLocaleString(),
      sub: `${metrics.brandsCount} brands · ${metrics.companiesCount} companies`,
      icon: 'bi-droplet-fill',
      color: 'orange',
    },
  ];

  return (
    <div className="page-content">
      <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="page-subtitle">Welcome back, {displayName}.</p>
        </div>
      </div>

      {error && (
        <div className="alert alert-danger d-flex align-items-center justify-content-between mb-3" role="alert">
          <span>{error}</span>
        </div>
      )}

      {loading && !summary ? (
        <div className="dash-card p-5 text-center text-muted">
          <div className="spinner-border text-primary mb-3" role="status" />
          <div>Loading dashboard data...</div>
        </div>
      ) : (
        <>
          {/* ── Printing Production Overview ── */}
          <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3 mb-3 mt-2">
            <div>
              <h2 className="page-title" style={{ fontSize: 22 }}>
                <i className="bi bi-printer me-2" style={{ color: ACCENT }} />
                Printing Production Overview
              </h2>
              <p className="page-subtitle mb-0">Printing production summary across all units.</p>
            </div>
          </div>

          <div className="row g-3 mb-4">
            {stats.map((s, i) => (
              <div className="col-12 col-sm-6 col-xl-3 fade-in-up" key={s.label} style={{ animationDelay: `${i * 0.05}s` }}>
                <div className={`stat-card ${s.color}`}>
                  <div className={`stat-icon ${s.color}`}>
                    <i className={`bi ${s.icon}`} />
                  </div>
                  <div className="stat-value">{s.value}</div>
                  <div className="stat-label">{s.label}</div>
                  <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                    {s.sub}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Row 2 — Filter by Date / Month / Year */}
          <div className="dash-card mb-4">
            <div className="dash-card-header d-flex align-items-center justify-content-between flex-wrap gap-2">
              <span className="dash-card-title">Printing Summary — {printingFiltered.label}</span>
              <div className="d-flex align-items-center gap-2 flex-wrap">
                {[
                  { key: 'date', label: 'Date', icon: 'bi-calendar-day' },
                  { key: 'month', label: 'Month', icon: 'bi-calendar-month' },
                  { key: 'year', label: 'Year', icon: 'bi-calendar-range' },
                ].map(f => (
                  <button
                    key={f.key}
                    onClick={() => setPrintingFilterType(f.key)}
                    className={`btn btn-sm ${printingFilterType === f.key ? 'btn-primary' : 'btn-light border'}`}
                    style={{ borderRadius: 8, fontSize: 12, fontWeight: 600, padding: '5px 14px' }}
                  >
                    <i className={`bi ${f.icon} me-1`} />{f.label}
                  </button>
                ))}

                {printingFilterType === 'date' && (
                  <input
                    type="date"
                    value={printingFilterDate}
                    onChange={e => setPrintingFilterDate(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {printingFilterType === 'month' && (
                  <input
                    type="month"
                    value={printingFilterMonth}
                    onChange={e => setPrintingFilterMonth(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {printingFilterType === 'year' && (
                  <select
                    value={printingFilterYear}
                    onChange={e => setPrintingFilterYear(e.target.value)}
                    className="form-select form-select-sm"
                    style={{ width: 110, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  >
                    {Array.from({ length: 10 }, (_, i) => new Date().getFullYear() - i).map(y => (
                      <option key={y} value={String(y)}>{y}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <div className="dash-card-body">
              <div className="row g-3">
                {[
                  { label: 'Printed', value: printingFiltered.printed.toLocaleString(), sub: `${printingFiltered.entries} entries`, icon: 'bi-printer-fill', color: 'teal' },
                  { label: 'Variants', value: printingFiltered.variantsCount.toLocaleString(), sub: printingFiltered.label, icon: 'bi-layers-fill', color: 'green' },
                  { label: 'Bottle Specs', value: printingFiltered.specsCount.toLocaleString(), sub: printingFiltered.label, icon: 'bi-droplet-fill', color: 'orange' },
                ].map((s, i) => (
                  <div className="col-12 col-sm-6 col-xl-4 fade-in-up" key={s.label} style={{ animationDelay: `${i * 0.05}s` }}>
                    <div className={`stat-card ${s.color}`}>
                      <div className={`stat-icon ${s.color}`}>
                        <i className={`bi ${s.icon}`} />
                      </div>
                      <div className="stat-value">{s.value}</div>
                      <div className="stat-label">{s.label}</div>
                      <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                        {s.sub}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          

         

          {/* ── Coating Production Overview ── */}
          <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3 mt-5 mb-3">
            <div>
              <h2 className="page-title" style={{ fontSize: 22 }}>
                <i className="bi bi-paint-bucket me-2" style={{ color: '#e91e63' }} />
                Coating Production Overview
              </h2>
              <p className="page-subtitle mb-0">Coating production summary across all units.</p>
            </div>
          </div>

          {/* Row 1 — Total Coating Stats */}
          <div className="row g-3 mb-3">
            {[
              { label: 'Total Coating', value: coatingTotals.totalCoated.toLocaleString(), sub: `${coatingTotals.totalEntries} total entries`, icon: 'bi-paint-bucket', color: 'teal' },
              { label: 'Total Actual', value: coatingTotals.totalActual.toLocaleString(), sub: 'All-time actual quantity', icon: 'bi-check-circle-fill', color: 'green' },
              { label: 'Total Rejection', value: coatingTotals.totalRejection.toLocaleString(), sub: 'All-time rejected', icon: 'bi-x-circle-fill', color: 'orange' },
              { label: 'Total Boxes', value: coatingTotals.totalBoxes.toLocaleString(), sub: 'All-time boxes packed', icon: 'bi-box-seam-fill', color: 'purple' },
              { label: 'Coating Specs', value: coatingTotals.coatingSpecsCount.toLocaleString(), sub: 'Active specifications', icon: 'bi-droplet-half', color: 'green' },
            ].map((s, i) => (
              <div className="col-12 col-sm-6 col-xl fade-in-up" key={s.label} style={{ animationDelay: `${i * 0.05}s` }}>
                <div className={`stat-card ${s.color}`}>
                  <div className={`stat-icon ${s.color}`}>
                    <i className={`bi ${s.icon}`} />
                  </div>
                  <div className="stat-value">{s.value}</div>
                  <div className="stat-label">{s.label}</div>
                  <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                    {s.sub}
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Row 2 — Filter by Date / Month / Year */}
          <div className="dash-card mb-4">
            <div className="dash-card-header d-flex align-items-center justify-content-between flex-wrap gap-2">
              <span className="dash-card-title">Coating Summary — {coatingFiltered.label}</span>
              <div className="d-flex align-items-center gap-2 flex-wrap">
                {/* Filter type tabs */}
                {[
                  { key: 'date', label: 'Date', icon: 'bi-calendar-day' },
                  { key: 'month', label: 'Month', icon: 'bi-calendar-month' },
                  { key: 'year', label: 'Year', icon: 'bi-calendar-range' },
                ].map(f => (
                  <button
                    key={f.key}
                    onClick={() => setCoatingFilterType(f.key)}
                    className={`btn btn-sm ${coatingFilterType === f.key ? 'btn-primary' : 'btn-light border'}`}
                    style={{ borderRadius: 8, fontSize: 12, fontWeight: 600, padding: '5px 14px' }}
                  >
                    <i className={`bi ${f.icon} me-1`} />{f.label}
                  </button>
                ))}

                {/* Date/Month/Year input */}
                {coatingFilterType === 'date' && (
                  <input
                    type="date"
                    value={coatingFilterDate}
                    onChange={e => setCoatingFilterDate(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {coatingFilterType === 'month' && (
                  <input
                    type="month"
                    value={coatingFilterMonth}
                    onChange={e => setCoatingFilterMonth(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {coatingFilterType === 'year' && (
                  <select
                    value={coatingFilterYear}
                    onChange={e => setCoatingFilterYear(e.target.value)}
                    className="form-select form-select-sm"
                    style={{ width: 110, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  >
                    {Array.from({ length: 10 }, (_, i) => new Date().getFullYear() - i).map(y => (
                      <option key={y} value={String(y)}>{y}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            <div className="dash-card-body">
              <div className="row g-3">
                {[
                  { label: 'Coating', value: coatingFiltered.coated.toLocaleString(), sub: `${coatingFiltered.entries} entries`, icon: 'bi-paint-bucket', color: 'teal' },
                  { label: 'Actual', value: coatingFiltered.actual.toLocaleString(), sub: coatingFiltered.label, icon: 'bi-check-circle-fill', color: 'green' },
                  { label: 'Rejection', value: coatingFiltered.rejection.toLocaleString(), sub: coatingFiltered.label, icon: 'bi-x-circle-fill', color: 'orange' },
                  { label: 'Boxes', value: coatingFiltered.boxes.toLocaleString(), sub: coatingFiltered.label, icon: 'bi-box-seam-fill', color: 'purple' },
                ].map((s, i) => (
                  <div className="col-12 col-sm-6 col-xl-3 fade-in-up" key={s.label} style={{ animationDelay: `${i * 0.05}s` }}>
                    <div className={`stat-card ${s.color}`}>
                      <div className={`stat-icon ${s.color}`}>
                        <i className={`bi ${s.icon}`} />
                      </div>
                      <div className="stat-value">{s.value}</div>
                      <div className="stat-label">{s.label}</div>
                      <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                        {s.sub}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Row 3 — Rejection Percentage */}
          <div className="row g-3 mb-4">
            <div className="col-12 col-md-6">
              <div className="dash-card h-100 p-3 d-flex align-items-center gap-3">
                <div className="stat-icon orange mb-0">
                  <i className="bi bi-percent" />
                </div>
                <div>
                  <div className="text-muted small fw-bold text-uppercase">Total Rejection %</div>
                  <div className="h4 mb-0 fw-bold">{coatingTotals.totalRejectionPercentage}%</div>
                </div>
              </div>
            </div>
            <div className="col-12 col-md-6">
              <div className="dash-card h-100 p-3 d-flex align-items-center gap-3">
                <div className="stat-icon orange mb-0">
                  <i className="bi bi-percent" />
                </div>
                <div>
                  <div className="text-muted small fw-bold text-uppercase">
                    {coatingFilterType === 'date'
                      ? `${new Date(coatingFilterDate).toLocaleDateString()} Rejection %`
                      : coatingFilterType === 'month'
                        ? `${new Date(coatingFilterMonth + '-01').toLocaleString('default', { month: 'long', year: 'numeric' })} Rejection %`
                        : `Year ${coatingFilterYear} Rejection %`}
                  </div>
                  <div className="h4 mb-0 fw-bold">{coatingFiltered.rejectionPercentage}%</div>
                </div>
              </div>
            </div>
          </div>
          {/* ── Formula Overview ── */}
          <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3 mt-5 mb-3">
            <div>
              <h2 className="page-title" style={{ fontSize: 22 }}>
                <i className="bi bi-diagram-3-fill me-2" style={{ color: '#00aeef' }} />
                Formula Overview
              </h2>
              <p className="page-subtitle mb-0">Total and active formula specifications.</p>
            </div>
          </div>

          <div className="row g-3 mb-4">
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0s' }}>
              <div className="stat-card blue">
                <div className="stat-icon blue">
                  <i className="bi bi-list-ol" />
                </div>
                <div className="stat-value">{formulaMetrics.total.toLocaleString()}</div>
                <div className="stat-label">Total Formulas</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  All-time formulas
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.05s' }}>
              <div className="stat-card green">
                <div className="stat-icon green">
                  <i className="bi bi-check-circle-fill" />
                </div>
                <div className="stat-value">{formulaMetrics.active.toLocaleString()}</div>
                <div className="stat-label">Active Formulas</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  Currently active
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.1s' }}>
              <div className="stat-card orange">
                <div className="stat-icon orange">
                  <i className="bi bi-x-circle-fill" />
                </div>
                <div className="stat-value">{formulaMetrics.inactive.toLocaleString()}</div>
                <div className="stat-label">Inactive Formulas</div>
                <div className="stat-change down" style={{ color: 'var(--text-muted)' }}>
                  Currently disabled
                </div>
              </div>
            </div>
          </div>

          {/* ── Stock Entry Overview ── */}
          <div className="dash-card mb-4 mt-5">
            <div className="dash-card-header d-flex align-items-center justify-content-between flex-wrap gap-2">
              <span className="dash-card-title">
                <i className="bi bi-box-seam me-2" style={{ color: '#8e44ad' }} />
                Stock Entry Overview — {stockMetrics.label}
              </span>
              <div className="d-flex align-items-center gap-2 flex-wrap">
                {/* Filter type tabs */}
                {[
                  { key: 'date', label: 'Date', icon: 'bi-calendar-day' },
                  { key: 'month', label: 'Month', icon: 'bi-calendar-month' },
                  { key: 'year', label: 'Year', icon: 'bi-calendar-range' },
                ].map(f => (
                  <button
                    key={f.key}
                    onClick={() => setStockFilterType(f.key)}
                    className={`btn btn-sm ${stockFilterType === f.key ? 'btn-primary' : 'btn-light border'}`}
                    style={{ borderRadius: 8, fontSize: 12, fontWeight: 600, padding: '5px 14px' }}
                  >
                    <i className={`bi ${f.icon} me-1`} />{f.label}
                  </button>
                ))}

                {/* Date/Month/Year input */}
                {stockFilterType === 'date' && (
                  <input
                    type="date"
                    value={stockFilterDate}
                    onChange={e => setStockFilterDate(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {stockFilterType === 'month' && (
                  <input
                    type="month"
                    value={stockFilterMonth}
                    onChange={e => setStockFilterMonth(e.target.value)}
                    className="form-control form-control-sm"
                    style={{ width: 160, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  />
                )}
                {stockFilterType === 'year' && (
                  <select
                    value={stockFilterYear}
                    onChange={e => setStockFilterYear(e.target.value)}
                    className="form-select form-select-sm"
                    style={{ width: 110, borderRadius: 8, fontSize: 12, fontWeight: 600 }}
                  >
                    {Array.from({ length: 10 }, (_, i) => new Date().getFullYear() - i).map(y => (
                      <option key={y} value={String(y)}>{y}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>
            
            <div className="dash-card-body">
              <div className="row g-3">
                <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0s' }}>
                  <div className="stat-card purple">
                    <div className="stat-icon purple">
                      <i className="bi bi-layers-fill" />
                    </div>
                    <div className="stat-value">{stockMetrics.materialsCount.toLocaleString()}</div>
                    <div className="stat-label">Raw Materials</div>
                    <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                      Total tracked materials
                    </div>
                  </div>
                </div>
                <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.05s' }}>
                  <div className="stat-card green">
                    <div className="stat-icon green">
                      <i className="bi bi-box-arrow-in-down" />
                    </div>
                    <div className="stat-value" style={{ fontSize: '1.25rem' }}>{stockMetrics.totalInStr}</div>
                    <div className="stat-label">Stock IN</div>
                    <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                      {stockMetrics.label}
                    </div>
                  </div>
                </div>
                <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.1s' }}>
                  <div className="stat-card orange">
                    <div className="stat-icon orange">
                      <i className="bi bi-box-arrow-up" />
                    </div>
                    <div className="stat-value" style={{ fontSize: '1.25rem' }}>{stockMetrics.totalOutStr}</div>
                    <div className="stat-label">Stock OUT</div>
                    <div className="stat-change down" style={{ color: 'var(--text-muted)' }}>
                      {stockMetrics.label}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* ── SG Label Overview ── */}
          <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3 mt-5 mb-3">
            <div>
              <h2 className="page-title" style={{ fontSize: 22 }}>
                <i className="bi bi-tag-fill me-2" style={{ color: '#2ecc71' }} />
                SG Label Overview
              </h2>
              <p className="page-subtitle mb-0">Summary of all SG labels.</p>
            </div>
          </div>

          <div className="row g-3 mb-4">
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0s' }}>
              <div className="stat-card green">
                <div className="stat-icon green">
                  <i className="bi bi-tags-fill" />
                </div>
                <div className="stat-value">{sgLabelMetrics.total.toLocaleString()}</div>
                <div className="stat-label">Total SG Labels</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  All-time entries
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.05s' }}>
              <div className="stat-card blue">
                <div className="stat-icon blue">
                  <i className="bi bi-pencil-fill" />
                </div>
                <div className="stat-value">{sgLabelMetrics.customCount.toLocaleString()}</div>
                <div className="stat-label">Custom Labels</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  Manually added
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.1s' }}>
              <div className="stat-card purple">
                <div className="stat-icon purple">
                  <i className="bi bi-arrow-repeat" />
                </div>
                <div className="stat-value">{sgLabelMetrics.autoCount.toLocaleString()}</div>
                <div className="stat-label">Variant Imports</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  Auto-synced
                </div>
              </div>
            </div>
          </div>

          {/* ── SG Label 2 Overview ── */}
          <div className="page-header d-flex align-items-center justify-content-between flex-wrap gap-3 mt-5 mb-3">
            <div>
              <h2 className="page-title" style={{ fontSize: 22 }}>
                <i className="bi bi-tags me-2" style={{ color: '#f39c12' }} />
                SG Label 2 Overview
              </h2>
              <p className="page-subtitle mb-0">Summary of SG label 2 templates.</p>
            </div>
          </div>

          <div className="row g-3 mb-4">
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0s' }}>
              <div className="stat-card orange">
                <div className="stat-icon orange">
                  <i className="bi bi-collection-fill" />
                </div>
                <div className="stat-value">{sgLabelTwoMetrics.total.toLocaleString()}</div>
                <div className="stat-label">Total Templates</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  All templates
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.05s' }}>
              <div className="stat-card green">
                <div className="stat-icon green">
                  <i className="bi bi-check-circle-fill" />
                </div>
                <div className="stat-value">{sgLabelTwoMetrics.active.toLocaleString()}</div>
                <div className="stat-label">Active Templates</div>
                <div className="stat-change up" style={{ color: 'var(--text-muted)' }}>
                  Currently active
                </div>
              </div>
            </div>
            <div className="col-12 col-sm-4 fade-in-up" style={{ animationDelay: '0.1s' }}>
              <div className="stat-card red">
                <div className="stat-icon red">
                  <i className="bi bi-x-circle-fill" />
                </div>
                <div className="stat-value">{sgLabelTwoMetrics.inactive.toLocaleString()}</div>
                <div className="stat-label">Inactive Templates</div>
                <div className="stat-change down" style={{ color: 'var(--text-muted)' }}>
                  Currently disabled
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
