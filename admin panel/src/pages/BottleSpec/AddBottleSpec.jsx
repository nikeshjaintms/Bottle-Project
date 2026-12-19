import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { createBottleSpec, fetchBottleSpecs } from '../../redux/slices/bottleSpecSlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { fetchCoatingSpecs } from '../../redux/slices/coatingSpecSlice';
import { fetchBrands } from '../../redux/slices/brandSlice';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchPrintingTypes } from '../../redux/slices/printingTypeSlice';
import { fetchPrintingColors } from '../../redux/slices/printingColorSlice';
import Swal from 'sweetalert2';
import SearchableSelect from '../../components/SearchableSelect';
import CreatableSelect from 'react-select/creatable';

export default function AddBottleSpec() {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { brands } = useSelector((state) => state.brands);
  const { companies } = useSelector((state) => state.companies);
  const { items: printingTypes } = useSelector((state) => state.printingType);
  const { items: printingColors } = useSelector((state) => state.printingColor);
  const { bottleSpecs, loading } = useSelector((state) => state.bottleSpecs);
  const { coatingSpecs } = useSelector((state) => state.coatingSpecs);
  const { items: bottlePerBoxes } = useSelector((state) => state.bottlePerBox);

  const [formData, setFormData] = useState({
    companyId: '',
    brandId: '',
    bottleName: '',
    code: '',
    printingTypeId: '',
    printingColorId: '',
    status: 'active',
    isPrinting: true
  });

  const [errors, setErrors] = useState({
    companyId: '',
    brandId: '',
    bottleName: '',
    printingTypeId: ''
  });

  const [filteredColors, setFilteredColors] = useState([]);

  useEffect(() => {
    dispatch(fetchCompanies({ pagination: 'false' }));
    dispatch(fetchBrands({ pagination: 'false' }));
    dispatch(fetchPrintingTypes({ pagination: 'false' }));
    dispatch(fetchPrintingColors({ pagination: 'false' }));
    dispatch(fetchBottleSpecs({ pagination: 'false' }));
    dispatch(fetchCoatingSpecs({ pagination: 'false', type: 'all' }));
    dispatch(fetchBottlePerBoxes({ pagination: 'false' }));
  }, [dispatch]);

  const [bottleDropdownOpen, setBottleDropdownOpen] = useState(false);
  const bottleDropdownRef = useRef(null);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (bottleDropdownRef.current && !bottleDropdownRef.current.contains(e.target)) {
        setBottleDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Combine specs to extract unique names and codes
  const allSpecs = useMemo(() => [...(bottleSpecs || []), ...(coatingSpecs || [])], [bottleSpecs, coatingSpecs]);

  const filteredSpecs = useMemo(() => {
    return formData.brandId
      ? allSpecs.filter(s => (s.brandId?._id || s.brandId) === formData.brandId)
      : allSpecs;
  }, [allSpecs, formData.brandId]);

  const uniqueBottleNames = useMemo(() => {
    const names = new Set();

    // 1. All existing bottle names from specs
    (allSpecs || []).forEach(s => {
      if (s.bottleName && s.bottleName.trim()) {
        names.add(s.bottleName.trim());
      }
    });

    // 2. All bottle names from BottlePerBox master (every individual name in bottleNames)
    (bottlePerBoxes || []).forEach(b => {
      if (Array.isArray(b.bottleNames) && b.bottleNames.length > 0) {
        b.bottleNames.forEach(n => {
          if (n && n.trim()) names.add(n.trim());
        });
      } else if (b.bottleName && b.bottleName.trim()) {
        names.add(b.bottleName.trim());
      }
    });

    return Array.from(names)
      .sort((a, b) => a.localeCompare(b))
      .map(name => ({ value: name, label: name }));
  }, [allSpecs, bottlePerBoxes]);

  const uniqueBottleCodes = useMemo(() => {
    return Array.from(new Set(
      filteredSpecs
        .map(s => s.code)
        .filter(code => code && code.trim() !== '')
    )).map(code => ({ value: code, label: code }));
  }, [filteredSpecs]);

  useEffect(() => {
    if (formData.printingTypeId) {
      const filtered = printingColors.filter(c => c.printingTypeId?._id === formData.printingTypeId || c.printingTypeId === formData.printingTypeId);
      setFilteredColors(filtered);
      if (!filtered.some(c => c._id === formData.printingColorId)) {
        setFormData(prev => ({ ...prev, printingColorId: '' }));
      }
    } else {
      setFilteredColors([]);
      setFormData(prev => ({ ...prev, printingColorId: '' }));
    }
  }, [formData.printingTypeId, printingColors]);

  const validateField = (name, value) => {
    let msg = '';
    const fieldNames = {
      companyId: 'Company',
      brandId: 'Brand',
      bottleName: 'Bottle Name',
      printingTypeId: 'Printing Type'
    };
    if (!value) msg = `${fieldNames[name] || name} is mandatory`;
    setErrors(prev => ({ ...prev, [name]: msg }));
    return msg;
  };

  const handleBlur = (e) => {
    const { name, value } = e.target;
    const msg = validateField(name, value);
    if (msg) {
      Swal.fire({ icon: 'warning', title: 'Validation Warning', text: msg, toast: true, position: 'top-end', showConfirmButton: false, timer: 3000 });
    }
  };

  const handleSelectChange = (field, value) => {
    if (field === 'companyId') {
      setFormData(prev => ({ ...prev, companyId: value, brandId: '' }));
    } else {
      setFormData(prev => ({ ...prev, [field]: value }));
    }
    if (errors[field]) setErrors(prev => ({ ...prev, [field]: '' }));
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
    if (errors[name]) setErrors(prev => ({ ...prev, [name]: '' }));
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    const companyError = validateField('companyId', formData.companyId);
    const brandError = validateField('brandId', formData.brandId);
    const nameError = validateField('bottleName', formData.bottleName);
    const typeError = validateField('printingTypeId', formData.printingTypeId);

    if (companyError || brandError || nameError || typeError) {
      return Swal.fire('Validation Error', 'Please fix the errors before submitting.', 'error');
    }

    // Duplicate check: same brand + bottleName + printingType + printingColor
    const isDuplicate = bottleSpecs?.some(spec => {
      const matchBrand = (spec.brandId?._id || spec.brandId) === formData.brandId;
      const matchName = spec.bottleName?.trim().toLowerCase() === formData.bottleName?.trim().toLowerCase();
      const matchType = (spec.printingTypeId?._id || spec.printingTypeId) === formData.printingTypeId;
      const matchColor = (spec.printingColorId?._id || spec.printingColorId || '') === (formData.printingColorId || '');
      return matchBrand && matchName && matchType && matchColor;
    });

    if (isDuplicate) {
      const brandName = brands.find(b => b._id === formData.brandId)?.name || '';
      const typeName = printingTypes.find(t => t._id === formData.printingTypeId)?.name || '';
      const colorName = filteredColors.find(c => c._id === formData.printingColorId)?.name || '';
      return Swal.fire({
        icon: 'error',
        title: 'Duplicate Entry',
        html: `Bottle Spec <b>"${formData.bottleName}"</b><br/>
               with Printing Type <b>"${typeName}"</b>${colorName ? ` and Color <b>"${colorName}"</b>` : ''}<br/>
               already exists for brand <b>"${brandName}"</b>.<br/>
               <span class="text-muted small">Change the Printing Type or Printing Color.</span>`,
        confirmButtonColor: '#e91e63'
      });
    }

    dispatch(createBottleSpec(formData)).then((res) => {
      if (!res.error) {
        Swal.fire('Success!', `Specification "${formData.bottleName}" added!`, 'success');
        navigate('/bottle-specs');
      } else {
        const msg = res.payload || 'Failed to add spec.';
        const isDupErr = msg.toLowerCase().includes('already exists');
        Swal.fire({
          icon: 'error',
          title: isDupErr ? 'Duplicate Entry' : 'Error',
          html: isDupErr
            ? `Bottle Spec <b>"${formData.bottleName}"</b> with the same<br/>Printing Type and Color already exists<br/>for this brand.<br/><span class="text-muted small">Change the Printing Type or Printing Color.</span>`
            : msg,
          confirmButtonColor: '#e91e63'
        });
      }
    });
  };

  return (
    <div className="page-content">
      <div className="page-header d-flex align-items-center gap-3 user-form-page-header">
        <Link to="/bottle-specs" className="btn-ghost" style={{ width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <i className="bi bi-arrow-left" style={{ fontSize: 20 }} />
        </Link>
        <div>
          <h1 className="page-title">Add Bottle Specification</h1>
          <p className="page-subtitle">Configure printing technical details</p>
        </div>
      </div>

      <div className="row justify-content-center">
        <div className="col-lg-8">
          <div className="dash-card">
            <div className="dash-card-body p-4">
              <form onSubmit={handleSubmit}>
                <div className="row g-4">
                  <div className="col-md-6">
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Select Company <span className="text-danger">*</span>
                    </label>
                    <SearchableSelect
                      options={companies.filter(c => c.status).map(c => ({ value: c._id, label: c.name }))}
                      value={formData.companyId}
                      onChange={(val) => handleSelectChange('companyId', val)}
                      placeholder="-- Choose Company --"
                      isInvalid={!!errors.companyId}
                    />
                    {errors.companyId && <div className="text-danger" style={{ fontSize: '0.875em', marginTop: 4 }}>{errors.companyId}</div>}
                  </div>

                  <div className="col-md-6">
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Select Brand <span className="text-danger">*</span>
                    </label>
                    <SearchableSelect
                      options={brands.filter(b => b.status && (b.companyId?._id === formData.companyId || b.companyId === formData.companyId)).map(b => ({ value: b._id, label: b.name }))}
                      value={formData.brandId}
                      onChange={(val) => handleSelectChange('brandId', val)}
                      placeholder="-- Choose Brand --"
                      disabled={!formData.companyId}
                      isInvalid={!!errors.brandId}
                    />
                    {errors.brandId && <div className="text-danger" style={{ fontSize: '0.875em', marginTop: 4 }}>{errors.brandId}</div>}
                  </div>

                  <div className="col-md-6" ref={bottleDropdownRef}>
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Bottle Name <span className="text-danger">*</span>
                    </label>
                    <div className="position-relative">
                      <input
                        type="text"
                        name="bottleName"
                        className={`form-control pe-5${errors.bottleName ? ' is-invalid' : ''}`}
                        style={{ borderRadius: '12px', paddingRight: '2.5rem' }}
                        value={formData.bottleName}
                        onChange={(e) => {
                          handleSelectChange('bottleName', e.target.value);
                          setBottleDropdownOpen(true);
                        }}
                        onFocus={() => setBottleDropdownOpen(true)}
                        onBlur={() => handleBlur({ target: { name: 'bottleName', value: formData.bottleName } })}
                        placeholder="Select or type bottle name..."
                        autoComplete="off"
                      />
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={() => setBottleDropdownOpen(prev => !prev)}
                        className="btn border-0 position-absolute top-50 end-0 translate-middle-y me-2 p-1 d-flex align-items-center justify-content-center text-muted"
                        style={{ background: 'transparent', boxShadow: 'none' }}
                        aria-label="Toggle bottle name options"
                      >
                        <span style={{ fontSize: '0.65rem', lineHeight: 1 }}>▼</span>
                      </button>

                      {bottleDropdownOpen && (
                        <div
                          className="position-absolute w-100 bg-white border shadow-sm mt-1 py-1"
                          style={{ zIndex: 1050, maxHeight: '220px', overflowY: 'auto', borderRadius: '12px' }}
                        >
                          {(() => {
                            const query = (formData.bottleName || '').trim().toLowerCase();
                            const filtered = uniqueBottleNames.filter(opt =>
                              !query || opt.label.toLowerCase().includes(query)
                            );
                            const exactMatch = uniqueBottleNames.some(
                              opt => opt.label.toLowerCase() === query
                            );
                            return (
                              <>
                                {filtered.map((opt) => (
                                  <button
                                    key={opt.value}
                                    type="button"
                                    className={`dropdown-item text-start px-3 py-2 small ${opt.value === formData.bottleName ? 'active fw-semibold' : ''}`}
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      handleSelectChange('bottleName', opt.value);
                                      setBottleDropdownOpen(false);
                                    }}
                                  >
                                    {opt.label}
                                  </button>
                                ))}
                                {query && !exactMatch && (
                                  <button
                                    type="button"
                                    className="dropdown-item text-start px-3 py-2 small text-primary fw-semibold"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      handleSelectChange('bottleName', formData.bottleName.trim());
                                      setBottleDropdownOpen(false);
                                    }}
                                  >
                                    Create &quot;{formData.bottleName.trim()}&quot;
                                  </button>
                                )}
                                {filtered.length === 0 && !query && (
                                  <div className="px-3 py-2 small text-muted">No bottle names found</div>
                                )}
                              </>
                            );
                          })()}
                        </div>
                      )}
                    </div>
                    {errors.bottleName && <div className="text-danger" style={{ fontSize: '0.875em', marginTop: 4 }}>{errors.bottleName}</div>}
                  </div>

                  <div className="col-md-6">
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Bottle Code
                    </label>
                    <input
                      type="text"
                      className="form-control custom-input-field"
                      name="code"
                      value={formData.code || ''}
                      onChange={handleChange}
                      placeholder="Enter bottle code..."
                      style={{ borderRadius: 12, padding: '8px 12px' }}
                    />
                  </div>

                  <div className="col-md-6">
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Printing Type <span className="text-danger">*</span>
                    </label>
                    <select
                      className={`form-select custom-input-field ${errors.printingTypeId ? 'is-invalid' : ''}`}
                      name="printingTypeId"
                      required
                      value={formData.printingTypeId}
                      onChange={handleChange}
                      onBlur={handleBlur}
                      style={{ borderRadius: 12 }}
                    >
                      <option value="">Select Printing Type</option>
                      {printingTypes.filter(t => t.status).map(t => (
                        <option key={t._id} value={t._id}>{t.name}</option>
                      ))}
                    </select>
                    {errors.printingTypeId && <div className="invalid-feedback">{errors.printingTypeId}</div>}
                  </div>

                  <div className="col-md-6">
                    <label className="form-label fw-600 small text-uppercase text-muted">
                      Printing Color
                    </label>
                    <select
                      className="form-select custom-input-field"
                      name="printingColorId"
                      disabled={!formData.printingTypeId}
                      value={formData.printingColorId}
                      onChange={handleChange}
                      style={{ borderRadius: 12 }}
                    >
                      <option value="">Select Color</option>
                      {filteredColors.filter(c => c.status).map(c => (
                        <option key={c._id} value={c._id}>{c.name}</option>
                      ))}
                    </select>
                  </div>

                  <div className="col-md-12">
                    <label className="form-label fw-600 small text-uppercase text-muted">Status</label>
                    <select
                      className="form-select custom-input-field"
                      value={formData.status}
                      onChange={(e) => setFormData({ ...formData, status: e.target.value })}
                      style={{ borderRadius: 12 }}
                    >
                      <option value="active">Active</option>
                      <option value="inactive">Inactive</option>
                    </select>
                  </div>
                </div>

                <div className="d-flex flex-column flex-md-row gap-2 mt-5 user-form-actions">
                  <button type="submit" className="btn-accent px-5 py-3 flex-grow-1" disabled={loading}>
                    {loading ? (
                      <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>Saving...</>
                    ) : (
                      <><i className="bi bi-check2-circle me-2" /> Save Specification</>
                    )}
                  </button>
                  <button type="button" onClick={() => navigate('/bottle-specs')} className="btn-ghost px-5 py-3">
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
