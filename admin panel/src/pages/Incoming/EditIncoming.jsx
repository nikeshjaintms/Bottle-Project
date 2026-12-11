import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { fetchIncomingById, fetchIncomingPlainBottleOptions, updateIncoming } from '../../redux/slices/incomingSlice';
import { parseChallan } from '../../redux/slices/visionSlice';
import { PO_REQUIRED_COMPANY } from '../../config/incomingConfig';
import Swal from 'sweetalert2';
import Select from 'react-select';
import CreatableSelect from 'react-select/creatable';
import { formatDateDDMMYY } from '../../utils/dateFormatter';

// Simple debounce utility
const debounce = (fn, wait) => {
  let timeout;
  const debounced = (...args) => {
    clearTimeout(timeout);
    timeout = setTimeout(() => fn(...args), wait);
  };
  debounced.cancel = () => clearTimeout(timeout);
  return debounced;
};

const normalizeBottleName = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

const getBottleLabel = (bottleRef, bottlePerBoxes = []) => {
  const bottleId = typeof bottleRef === 'object' ? bottleRef?._id : bottleRef;
  const bottle = bottlePerBoxes.find((entry) => String(entry._id) === String(bottleId));
  if (bottle) return bottle.plainBottleName || bottle.bottleName || '';
  if (typeof bottleRef === 'object') return bottleRef?.plainBottleName || bottleRef?.bottleName || '';
  return typeof bottleRef === 'string' && !/^[a-f\d]{24}$/i.test(bottleRef) ? bottleRef : '';
};

const matchBottleOption = (item, options, bottlePerBoxes = []) => {
  const bottleRef = item?.bottleId;
  const bottleId = typeof bottleRef === 'object' ? bottleRef?._id : bottleRef;
  const byId = options.find((option) => option.value === String(bottleId || ''));
  if (byId) return byId;
  const bottle = bottlePerBoxes.find((entry) => String(entry._id) === String(bottleId || ''));
  const names = [
    bottleRef?.plainBottleName,
    bottleRef?.bottleName,
    bottle?.plainBottleName,
    bottle?.bottleName,
    ...(bottle?.bottleNames || []),
    item?.bottleName,
    item?.suggestedName,
    typeof bottleRef === 'string' && !/^[a-f\d]{24}$/i.test(bottleRef) ? bottleRef : '',
  ].map(normalizeBottleName).filter(Boolean);

  const matchedOpt = options.find((option) => names.includes(normalizeBottleName(option.label)));
  if (matchedOpt) return matchedOpt;

  // Fallback: If not in current options, check if bottle already exists in master bottlePerBoxes
  const matchedMaster = bottle || bottlePerBoxes.find((entry) => {
    const entryNames = [
      entry.plainBottleName,
      entry.bottleName,
      ...(entry.bottleNames || [])
    ].map(normalizeBottleName).filter(Boolean);
    return names.some(n => entryNames.includes(n));
  });

  if (matchedMaster) {
    return {
      value: String(matchedMaster._id),
      label: matchedMaster.plainBottleName || matchedMaster.bottleName,
      plainBottleName: matchedMaster.plainBottleName || matchedMaster.bottleName,
      bottlePerBox: matchedMaster.bottlePerBox,
      isOtherBottle: true,
      bottlePerBoxData: matchedMaster
    };
  }

  return null;
};

const getScannedBottleHint = (item, bottlePerBoxes = []) =>
  getBottleLabel(item?.bottleId, bottlePerBoxes) ||
  item?.bottleName ||
  item?.suggestedName ||
  item?.textLine ||
  '';

export default function EditIncoming() {
  const { id } = useParams();
  const navigate = useNavigate();
  const dispatch = useDispatch();

  const { companies } = useSelector(state => state.companies);
  const { plainBottleOptionsByCompany } = useSelector(state => state.incoming);
  const { items: bottlePerBoxes } = useSelector(state => state.bottlePerBox);
  const { loading: visionLoading } = useSelector(state => state.vision);
  const companyOptions = useMemo(() => (companies || [])
    .filter((company) => company?._id && company?.name)
    .slice()
    .sort((a, b) => a.name.trim().localeCompare(b.name.trim(), undefined, { numeric: true, sensitivity: 'base' }))
    .map((company) => ({ value: company._id, label: company.name })), [companies]);

  const [formData, setFormData] = useState({
    documentDate: new Date().toISOString().split('T')[0],
    deliveryNumber: '',
    vehicleNo: '',
    billToId: '',
    remark: '',
    poDate: '',
    poNo: '',
    poOrderQty: ''
  });

  const [imageFiles, setImageFiles] = useState([]);
  const [scannedImageFiles, setScannedImageFiles] = useState([]);
  const [imageFile, setImageFile] = useState(null);
  const [mode, setMode] = useState('manual');

  const [items, setItems] = useState([{
    bottleId: '',
    box: '',
    qty: '',
    totalQty: 0
  }]);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);
  const [isWashing, setIsWashing] = useState(false);
  const [clearedBottleCount, setClearedBottleCount] = useState(0);
  const [otherBottles, setOtherBottles] = useState([]); // Results from /bottle-per-box/search
  const [searchLoading, setSearchLoading] = useState(false); // Loading indicator for debounced search
  const [creatingBottle, setCreatingBottle] = useState(false); // Pending flag to prevent double-submission
  const [createErrors, setCreateErrors] = useState({}); // Map of index -> error message
  const previousCompanyId = useRef('');
  const companyBottleResult = plainBottleOptionsByCompany[formData.billToId] || {};
  const companyBottleOptions = companyBottleResult.options || [];
  const companyBottleError = companyBottleResult.error || '';
  const loadingCompanyBottles = Boolean(formData.billToId && (companyBottleResult.loading || !companyBottleResult.loaded));

  useEffect(() => {
    dispatch(fetchCompanies({ pagination: "false" }));
    dispatch(fetchBottlePerBoxes({ pagination: "false" }));
    if (id) {
      dispatch(fetchIncomingById(id)).unwrap().then((data) => {
        if (data.incoming) {
          const billToId = data.incoming.billToId?._id || data.incoming.billToId || '';
          previousCompanyId.current = String(billToId);
          setFormData({
            documentDate: data.incoming.documentDate 
              ? data.incoming.documentDate.split('T')[0] 
              : data.incoming.date ? data.incoming.date.split('T')[0] : '',
            deliveryNumber: data.incoming.deliveryNumber || '',
            vehicleNo: data.incoming.vehicleNo || '',
            billToId,
            remark: data.incoming.remark || '',
            poDate: data.incoming.poDate ? data.incoming.poDate.split('T')[0] : '',
            poNo: data.incoming.poNo || '',
            poOrderQty: data.incoming.poOrderQty || '',
            existingImage: data.incoming.image || null,
          });
          if (data.items && data.items.length > 0) {
            const mappedItems = data.items.map(item => ({
              bottleId: item.bottleId?._id || item.bottleId || '',
              bottleLabel: getBottleLabel(item.bottleId, bottlePerBoxes),
              box: item.box || '',
              qty: item.qty || '',
              totalQty: item.totalQty || 0,
              isWashing: item.isWashing || false
            }));
            setItems(mappedItems);
            // Set toggle state: if all items have same washing status, reflect it in toggle
            const allWashing = mappedItems.every(item => item.isWashing);
            if (allWashing && mappedItems.length > 0) {
              setIsWashing(true);
            } else {
              setIsWashing(false);
            }
          }
        }
      });
    }
  }, [dispatch, id]);

  // Cleanup state on company change (prevent stale search results from showing in wrong company)
  useEffect(() => {
    setOtherBottles([]);
    setSearchLoading(false);
    setCreateErrors({});
  }, [formData.billToId]);

  useEffect(() => {
    let active = true;
    const companyId = formData.billToId;
    const companyChanged = Boolean(previousCompanyId.current && previousCompanyId.current !== companyId);

    if (!companyId) {
      return () => { active = false; };
    }

    dispatch(fetchIncomingPlainBottleOptions(companyId)).unwrap()
      .then(({ options }) => {
        if (!active) return;
        previousCompanyId.current = companyId;
        if (companyChanged) {
          const optionsByName = new Map(options.map((option) => [normalizeBottleName(option.label), option]));
          const cleared = itemsRef.current.filter((item) => {
            const bottleId = typeof item.bottleId === 'object' ? item.bottleId?._id : item.bottleId;
            const bottleName = item.bottleLabel || getBottleLabel(item.bottleId);
            return item.bottleId && !options.some((option) => option.value === String(bottleId)) &&
              !optionsByName.has(normalizeBottleName(bottleName));
          }).length;
          setItems((currentItems) => currentItems.map((item) => {
            if (!item.bottleId) return item;
            const bottleId = typeof item.bottleId === 'object' ? item.bottleId?._id : item.bottleId;
            const bottleName = item.bottleLabel || getBottleLabel(item.bottleId);
            if (options.some((option) => option.value === String(bottleId))) return item;
            const matchingOption = optionsByName.get(normalizeBottleName(bottleName));
            if (matchingOption) return { ...item, bottleId: matchingOption.value, bottleLabel: matchingOption.label, bottleHint: '' };
            return { ...item, bottleId: '', bottleLabel: '', bottleHint: '' };
          }));
          setClearedBottleCount(cleared);
        }
      })
      .catch(() => {
        if (!active) return;
        if (companyChanged) {
          setClearedBottleCount(itemsRef.current.filter((item) => item.bottleId).length);
          setItems((currentItems) => currentItems.map((item) => ({ ...item, bottleId: '', bottleLabel: '', bottleHint: '' })));
        }
        previousCompanyId.current = companyId;
      })
    return () => { active = false; };
  }, [dispatch, formData.billToId]);

  const isPoRequired = useMemo(() => {
    if (!formData.billToId || !companies) return false;
    // Primary ID check
    if (formData.billToId === PO_REQUIRED_COMPANY.id) return true;
    
    // Fallback name check
    const selectedCompany = companies.find(c => c._id === formData.billToId);
    if (selectedCompany && selectedCompany.name.trim().toLowerCase() === PO_REQUIRED_COMPANY.name.trim().toLowerCase()) {
      return true;
    }
    return false;
  }, [formData.billToId, companies]);

  const isPgpCompany = useMemo(() => {
    if (!formData.billToId || !companies) return false;
    if (formData.billToId === '6a17daebe933dc474615eb95') return true;
    const selectedCompany = companies.find(c => c._id === formData.billToId);
    const name = String(selectedCompany?.name || '').trim().toUpperCase();
    return name.includes('PGP') || name.includes('PGPL');
  }, [formData.billToId, companies]);

  const showPoFields = isPoRequired || isPgpCompany;

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    if (name === 'billToId') {
      setClearedBottleCount(0);
      if (!value) {
        const cleared = items.filter((item) => item.bottleId).length;
        setItems((currentItems) => currentItems.map((item) => ({ ...item, bottleId: '', bottleLabel: '', bottleHint: '' })));
        setClearedBottleCount(cleared);
        previousCompanyId.current = '';
      }
    }
    if (name === 'vehicleNo') {
      setFormData(prev => ({ ...prev, vehicleNo: String(value || '').toUpperCase() }));
      return;
    }
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleItemChange = (index, field, value) => {
    const newItems = [...items];
    newItems[index][field] = value;

    if (field === 'bottleId') {
      newItems[index].bottleLabel = companyBottleOptions.find((option) => option.value === String(value))?.label || '';
      newItems[index].bottleHint = '';

      // Auto-populate qty when bottleId changes
      if (value) {
        // value could be a plainBottleName (string) or an ObjectId
        let foundBox = bottlePerBoxes?.find(b => b._id === value);
        if (!foundBox && typeof value === 'string') {
          // Try matching by plainBottleName (global search result or newly created)
          foundBox = bottlePerBoxes?.find(b => 
            (b.plainBottleName || b.bottleName || '').toLowerCase() === value.toLowerCase()
          );
        }
        if (foundBox && foundBox.bottlePerBox != null && foundBox.bottlePerBox > 0) {
          // Auto-fill only if Qty/Box is empty
          if (!newItems[index].qty) {
            newItems[index].qty = foundBox.bottlePerBox;
          }
        }
      }
    }

    // Show toast notification when box value is entered (for newly created bottles)
    if (field === 'box' && value && newItems[index].bottleId && newBottlesToCreate[index]) {
      Swal.fire({
        position: 'top-right',
        icon: 'info',
        title: 'BottlePerBox Entry',
        text: 'Bottle per box recorded',
        timer: 1500,
        timerProgressBar: true,
        showConfirmButton: false,
        toast: true
      });
    }

    if (field === 'box' || field === 'qty' || field === 'bottleId') {
      const boxes = newItems[index].box === '' ? 0 : Number(newItems[index].box);
      const qty = newItems[index].qty === '' ? 0 : Number(newItems[index].qty);
      if (boxes > 0 && qty > 0) {
        newItems[index].totalQty = parseFloat((boxes * qty).toFixed(2));
      } else {
        newItems[index].totalQty = '';
      }
    } else if (field === 'totalQty') {
      const total = Number(value) || 0;
      const qty = Number(newItems[index].qty) || 0;
      if (qty > 0 && total > 0) {
        newItems[index].box = parseFloat((total / qty).toFixed(2));
      } else if (total === 0) {
        newItems[index].box = '';
      }
    }

    setItems(newItems);
  };

  const handleWashingToggle = (newValue) => {
    setIsWashing(newValue);
    setItems((currentItems) => currentItems.map((item) => ({
      ...item,
      isWashing: newValue
    })));
  };

  // Debounced global bottle search (called by CreatableSelect onInputChange)
  const debouncedSearch = useMemo(() => {
    const fn = async (inputValue) => {
      if (!inputValue || inputValue.trim().length < 2) {
        setOtherBottles([]);
        return;
      }
      setSearchLoading(true);
      try {
        const url = `/api/bottle-per-box/search?q=${encodeURIComponent(inputValue)}&limit=10`;
        const res = await fetch(url);
        
        if (!res.ok) {
          setOtherBottles([]);
          return;
        }
        
        const data = await res.json();
        
        // Handle actual API response format: { success, data: [...] }
        const items = data.data || data.items || (Array.isArray(data) ? data : []);
        if (!Array.isArray(items)) {
          setOtherBottles([]);
          return;
        }
        
        // Filter out company bottles to show only "Other Bottles"
        const companyBottleValues = new Set(companyBottleOptions.map(b => (b.plainBottleName || b.value || '').toLowerCase()));
        const otherBottlesList = (items || []).filter(item => {
          const itemName = (item.plainBottleName || item.bottleName || item.name || '').toLowerCase();
          return !companyBottleValues.has(itemName);
        }).map(item => ({
          value: item.plainBottleName || item.bottleName || item.name,
          label: item.plainBottleName || item.bottleName || item.name,
          plainBottleName: item.plainBottleName || item.bottleName || item.name,
          bottlePerBox: item.bottlePerBox || 0,
          isOtherBottle: true,
          bottlePerBoxData: item
        }));
        
        setOtherBottles(otherBottlesList);
      } catch (err) {
        setOtherBottles([]);
      } finally {
        setSearchLoading(false);
      }
    };
    const debounced = debounce(fn, 300);
    return debounced;
  }, [companyBottleOptions]);

  const handleInputChangeBottle = (inputValue) => {
    // If input becomes too short, immediately clear results
    if (!inputValue || inputValue.trim().length < 2) {
      setOtherBottles([]);
      if (debouncedSearch.cancel) {
        debouncedSearch.cancel(); // Cancel pending debounce if supported
      }
    } else {
      // Check if there are matches in company bottles first
      const companyMatches = companyBottleOptions.filter(opt => 
        (opt.label || '').toLowerCase().includes(inputValue.toLowerCase())
      );
      
      // If company matches exist, don't search globally
      if (companyMatches.length > 0) {
        setOtherBottles([]);
        if (debouncedSearch.cancel) {
          debouncedSearch.cancel();
        }
      } else {
        // No company matches, search globally
        debouncedSearch(inputValue);
      }
    }
  };

  // Memoize combined + deduplicated bottle options
  const optionsList = useMemo(() => {
    const combined = [...companyBottleOptions, ...otherBottles];
    const seen = new Set();
    return combined
      .filter(opt => {
        if (seen.has(opt.value)) return false;
        seen.add(opt.value);
        return true;
      })
      .sort((a, b) => {
        // Company bottles first, then other bottles
        if (a.isOtherBottle !== b.isOtherBottle) {
          return a.isOtherBottle ? 1 : -1;
        }
        return (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' });
      });
  }, [companyBottleOptions, otherBottles]);

  // Store newly created bottle names to create when saving
  const [newBottlesToCreate, setNewBottlesToCreate] = useState({});

  // Handle CreatableSelect "Create" option - store bottle name, don't create yet
  const handleCreateBottle = (inputValue, index) => {
    const bottleName = inputValue.trim();
    if (!bottleName || bottleName.length < 2) {
      setCreateErrors(prev => ({
        ...prev,
        [index]: 'Bottle name must be at least 2 characters'
      }));
      return;
    }

    // Show toast notification for bottle creation
    Swal.fire({
      position: 'top-right',
      icon: 'info',
      title: 'Plain Bottle Created',
      text: `"${bottleName}" created successfully`,
      timer: 2000,
      timerProgressBar: true,
      showConfirmButton: false,
      toast: true
    });

    // Store the bottle name to create later on submit
    setNewBottlesToCreate(prev => ({
      ...prev,
      [index]: bottleName
    }));

    // Set bottleId to the bottle name (temporary, will be replaced with ID after creation)
    handleItemChange(index, 'bottleId', bottleName);
    
    // Clear any previous error for this item
    setCreateErrors(prev => {
      const updated = { ...prev };
      delete updated[index];
      return updated;
    });
  };

  const addItemRow = () => {
    setItems([...items, { bottleId: '', box: '', qty: '', totalQty: 0, isWashing: isWashing }]);
  };

  const removeItemRow = (index) => {
    if (items.length > 1) {
      setItems(items.filter((_, i) => i !== index));
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!formData.deliveryNumber || !formData.billToId || !formData.documentDate) {
      return Swal.fire('Error', 'Please fill required fields (Date, Challan / Delivery No, Bill To)', 'error');
    }

    if (isPoRequired) {
      if (!formData.poDate || !formData.poNo) {
        return Swal.fire('Error', 'PO Date and PO No are mandatory for the selected company.', 'error');
      }
    }
    
    const validItems = items
      .filter(i => i.bottleId && i.qty > 0)
      .map((item) => {
        const savedItem = { ...item };
        delete savedItem.bottleLabel;
        delete savedItem.bottleHint;
        return savedItem;
      });
    if (validItems.length === 0) {
      return Swal.fire('Error', 'Please add at least one valid item with quantity > 0', 'error');
    }
    
    const bottleNames = validItems.map(i => i.bottleId).filter(Boolean);
    const uniqueBottles = new Set(bottleNames);
    if (uniqueBottles.size !== bottleNames.length) {
      return Swal.fire('Error', 'Duplicate bottles found! You cannot add the same bottle multiple times in a single challan.', 'error');
    }

    // Note: validItems now contains either:
    // - ObjectIds (if selected from company/global bottles)
    // - String names (if created new via CreatableSelect)
    // The backend will auto-create bottles from string names

    const payload = new FormData();
    payload.append('date', formData.documentDate);
    payload.append('deliveryNumber', formData.deliveryNumber);
    payload.append('vehicleNo', String(formData.vehicleNo || '').trim().toUpperCase());
    payload.append('billToId', formData.billToId);
    payload.append('remark', formData.remark || '');
    
    // Conditionally append PO fields when shown (allow clearing in Edit)
    if (showPoFields) {
      payload.append('poDate', formData.poDate || '');
      payload.append('poNo', formData.poNo || '');
      payload.append('poOrderQty', formData.poOrderQty || '');
    }

    payload.append('items', JSON.stringify(validItems));
    
    if (imageFiles && imageFiles.length > 0) {
      imageFiles.forEach(file => payload.append('images', file));
    }
    if (imageFile) {
      payload.append('images', imageFile);
    }

    dispatch(updateIncoming({ id, data: payload })).then(res => {
      if (!res.error) {
        const notice = res.payload?.notice || res.data?.notice;
        if (notice) {
          Swal.fire({
            position: 'center',
            icon: 'info',
            title: 'Notice',
            text: notice,
            confirmButtonText: 'OK'
          }).then(() => {
            navigate(-1);
          });
        } else {
          // Show success SweetAlert modal (centered, not toast)
          Swal.fire({
            position: 'center',
            icon: 'success',
            title: 'Success!',
            text: 'Incoming recorded and stock updated successfully',
            confirmButtonText: 'OK'
          }).then(() => {
            navigate(-1);
          });
        }
      } else {
        Swal.fire('Error', res.payload || 'Failed to save', 'error');
      }
    });
  };

  const handleUploadMoreParse = async (files) => {
    if (!files || files.length === 0) return;
    setImageFiles(prev => [...prev, ...files]);
    Swal.fire({
      title: 'Parsing document...',
      text: 'Extracting invoice data...',
      allowOutsideClick: false,
      didOpen: () => { Swal.showLoading(); }
    });
    try {
      const res = await dispatch(parseChallan(files)).unwrap();
      const itemsToSet = (res.items || []).map(item => {
        const option = matchBottleOption(item, companyBottleOptions, bottlePerBoxes);
        let defaultBox = item.box || '';
        let defaultTotalQty = item.totalQty || '';
        let defaultQty = item.qty || '';

        if (!defaultQty && defaultBox && defaultTotalQty) {
          defaultQty = parseFloat((Number(defaultTotalQty) / Number(defaultBox)).toFixed(2));
        } else if (!defaultQty) {
          const foundBox = option && bottlePerBoxes?.find(b => String(b._id) === option.value);
          if (foundBox && foundBox.bottlePerBox != null && foundBox.bottlePerBox > 0) {
            defaultQty = foundBox.bottlePerBox;
          } else {
            defaultQty = 1;
          }
        }

        const matchIsShreno = formData.billToId === PO_REQUIRED_COMPANY.id || companies?.find(c => c._id === formData.billToId)?.name?.toLowerCase().includes('shreno');

        if (matchIsShreno) {
          defaultBox = item.totalQty || item.box || '';
          if (defaultBox && defaultQty > 0) {
            defaultTotalQty = parseFloat((Number(defaultBox) * Number(defaultQty)).toFixed(2));
          }
        } else {
          if (defaultTotalQty && defaultQty > 0 && !defaultBox) {
            defaultBox = parseFloat((Number(defaultTotalQty) / Number(defaultQty)).toFixed(2));
          } else if (defaultBox && defaultQty > 0 && !defaultTotalQty) {
            defaultTotalQty = parseFloat((Number(defaultBox) * Number(defaultQty)).toFixed(2));
          }
        }

        return {
          bottleId: option?.value || '',
          bottleLabel: option?.label || '',
          bottleHint: option ? '' : getScannedBottleHint(item, bottlePerBoxes),
          box: defaultBox,
          qty: defaultQty,
          totalQty: defaultTotalQty,
        };
      });
      if (res.unmatchedItems && res.unmatchedItems.length > 0) {
        const matchIsShreno = formData.billToId === PO_REQUIRED_COMPANY.id || companies?.find(c => c._id === formData.billToId)?.name?.toLowerCase().includes('shreno');
        res.unmatchedItems.forEach(uItem => {
          let uBox = matchIsShreno ? (uItem.totalQty || uItem.box || 1) : (uItem.box || 1);
          let uQty = uItem.qty || 1;
          let uTotalQty = matchIsShreno ? '' : (uItem.totalQty || '');
          
          if (!matchIsShreno && !uTotalQty && uBox) {
            uTotalQty = parseFloat((Number(uBox) * Number(uQty)).toFixed(2));
          } else if (matchIsShreno && !uTotalQty && uBox) {
            uTotalQty = parseFloat((Number(uBox) * Number(uQty)).toFixed(2));
          }

          itemsToSet.push({
            bottleId: '',
            bottleHint: getScannedBottleHint(uItem, bottlePerBoxes),
            box: uBox,
            qty: uQty,
            totalQty: uTotalQty,
          });
        });
      }
      const dedupedItems = [];
      for (const item of itemsToSet) {
        const itemTotal = Number(item.totalQty) || 0;
        const itemBox = Number(item.box) || 0;
        const itemQty = Number(item.qty) || 0;
        const itemHint = (item.bottleLabel || item.bottleHint || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();

        const existingIdx = dedupedItems.findIndex(existing => {
          const exTotal = Number(existing.totalQty) || 0;
          const sameTotal = itemTotal > 0 && exTotal > 0 && itemTotal === exTotal;
          const sameId = item.bottleId && existing.bottleId && item.bottleId === existing.bottleId;
          const exHint = (existing.bottleLabel || existing.bottleHint || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
          const sameName = itemHint && exHint && (
            itemHint === exHint ||
            itemHint.replace(/\s*-\s*$/, '') === exHint.replace(/\s*-\s*$/, '')
          );
          return (sameTotal && sameName) || (sameTotal && (item.bottleId || existing.bottleId)) || (sameId && sameTotal) || (sameId && !sameTotal && !exTotal);
        });

        if (existingIdx !== -1) {
          const existing = dedupedItems[existingIdx];
          const exBox = Number(existing.box) || 0;
          const exBoxInvalid = !exBox || exBox >= 50000;
          const itemBoxValid = itemBox > 0 && itemBox < 50000;

          if (!existing.bottleId && item.bottleId) {
            existing.bottleId = item.bottleId;
            existing.bottleLabel = item.bottleLabel;
          }

          if (itemBoxValid && (exBoxInvalid || Math.abs(itemBox * itemQty - itemTotal) <= 2)) {
            existing.box = item.box;
            existing.qty = item.qty;
            if (itemTotal > 0) existing.totalQty = item.totalQty;
          }
        } else {
          dedupedItems.push(item);
        }
      }

      setItems(prevItems => {
        const newItems = [...prevItems];
        if (newItems.length === 1 && !newItems[0].bottleId && !newItems[0].qty) {
          return dedupedItems.length > 0 ? dedupedItems : newItems;
        }
        return [...newItems, ...dedupedItems];
      });
      Swal.fire({ icon: 'success', title: 'Invoice Parsed', text: 'Appended ' + dedupedItems.length + ' items from new document.' });
    } catch (err) {
      Swal.fire('Error', 'Failed to parse invoice: ' + err, 'error');
    }
  };

  const handleMatch = async () => {
    if (!scannedImageFiles || scannedImageFiles.length === 0) {
      Swal.fire('Error', 'Please upload a delivery note/invoice first.', 'error');
      return;
    }
    setImageFiles(scannedImageFiles);
    try {
      const res = await dispatch(parseChallan(scannedImageFiles)).unwrap();
      const scannedCompanyId = res.billToId || formData.billToId;
      const scannedBottleOptions = scannedCompanyId === formData.billToId
        ? companyBottleOptions
        : (await dispatch(fetchIncomingPlainBottleOptions(scannedCompanyId)).unwrap()).options;
      if (scannedCompanyId !== formData.billToId) {
        previousCompanyId.current = String(scannedCompanyId || '');
      }
      if (res.deliveryNumber) setFormData(prev => ({ ...prev, deliveryNumber: res.deliveryNumber }));
      if (res.vehicleNo) setFormData(prev => ({ ...prev, vehicleNo: res.vehicleNo }));
      if (res.documentDate) setFormData(prev => ({ ...prev, documentDate: res.documentDate }));
      if (res.billToId) setFormData(prev => ({ ...prev, billToId: res.billToId }));

      const matchIsShreno = res.billToId === PO_REQUIRED_COMPANY.id || companies?.find(c => c._id === res.billToId)?.name?.toLowerCase().includes('shreno');

      const itemsToSet = (res.items || []).map(item => {
        const option = matchBottleOption(item, scannedBottleOptions, bottlePerBoxes);
        let defaultBox = item.box || '';
        let defaultTotalQty = item.totalQty || '';
        let defaultQty = item.qty || '';

        if (!defaultQty && defaultBox && defaultTotalQty) {
          defaultQty = parseFloat((Number(defaultTotalQty) / Number(defaultBox)).toFixed(2));
        } else if (!defaultQty) {
          const foundBox = option && bottlePerBoxes?.find(b => String(b._id) === option.value);
          if (foundBox && foundBox.bottlePerBox != null && foundBox.bottlePerBox > 0) {
            defaultQty = foundBox.bottlePerBox;
          } else {
            defaultQty = 1;
          }
        }

        if (matchIsShreno) {
          defaultBox = item.totalQty || item.box || '';
          if (defaultBox && defaultQty > 0) {
            defaultTotalQty = parseFloat((Number(defaultBox) * Number(defaultQty)).toFixed(2));
          }
        } else {
          if (defaultTotalQty && defaultQty > 0 && !defaultBox) {
            defaultBox = parseFloat((Number(defaultTotalQty) / Number(defaultQty)).toFixed(2));
          } else if (defaultBox && defaultQty > 0 && !defaultTotalQty) {
            defaultTotalQty = parseFloat((Number(defaultBox) * Number(defaultQty)).toFixed(2));
          }
        }

        return {
          bottleId: option?.value || '',
          bottleLabel: option?.label || '',
          bottleHint: option ? '' : getScannedBottleHint(item, bottlePerBoxes),
          box: defaultBox,
          qty: defaultQty,
          totalQty: defaultTotalQty
        };
      });

      let warningText = '';
      if (res.unmatchedItems && res.unmatchedItems.length > 0) {
        const unmatchedNames = res.unmatchedItems.map(i => i.suggestedName).join(', ');
        warningText = `<br/><br/><b style='color:#e63946;'>Warning:</b> Found ${res.unmatchedItems.length} item(s) on the invoice that do not match any bottle in the database: ${unmatchedNames}.`;
        
        res.unmatchedItems.forEach(uItem => {
          let uBox = matchIsShreno ? (uItem.totalQty || uItem.box || 1) : (uItem.box || 1);
          let uQty = uItem.qty || '';
          let uTotalQty = matchIsShreno ? '' : (uItem.totalQty || '');
          
          if (!uQty && uBox && uTotalQty) {
            uQty = parseFloat((Number(uTotalQty) / Number(uBox)).toFixed(2));
          } else if (!uQty) {
            uQty = 1;
          }

          if (!matchIsShreno && !uTotalQty && uBox) {
            uTotalQty = parseFloat((Number(uBox) * Number(uQty)).toFixed(2));
          } else if (matchIsShreno && !uTotalQty && uBox) {
            uTotalQty = parseFloat((Number(uBox) * Number(uQty)).toFixed(2));
          }

          itemsToSet.push({
            bottleId: '',
            bottleHint: getScannedBottleHint(uItem, bottlePerBoxes),
            box: uBox,
            qty: uQty,
            totalQty: uTotalQty,
          });
        });
      }

      const dedupedItems = [];
      for (const item of itemsToSet) {
        const itemTotal = Number(item.totalQty) || 0;
        const itemBox = Number(item.box) || 0;
        const itemQty = Number(item.qty) || 0;
        const itemHint = (item.bottleLabel || item.bottleHint || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();

        const existingIdx = dedupedItems.findIndex(existing => {
          const exTotal = Number(existing.totalQty) || 0;
          const sameTotal = itemTotal > 0 && exTotal > 0 && itemTotal === exTotal;
          const sameId = item.bottleId && existing.bottleId && item.bottleId === existing.bottleId;
          const exHint = (existing.bottleLabel || existing.bottleHint || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
          const sameName = itemHint && exHint && (
            itemHint === exHint ||
            itemHint.replace(/\s*-\s*$/, '') === exHint.replace(/\s*-\s*$/, '')
          );
          return (sameTotal && sameName) || (sameTotal && (item.bottleId || existing.bottleId)) || (sameId && sameTotal) || (sameId && !sameTotal && !exTotal);
        });

        if (existingIdx !== -1) {
          const existing = dedupedItems[existingIdx];
          const exBox = Number(existing.box) || 0;
          const exBoxInvalid = !exBox || exBox >= 50000;
          const itemBoxValid = itemBox > 0 && itemBox < 50000;

          if (!existing.bottleId && item.bottleId) {
            existing.bottleId = item.bottleId;
            existing.bottleLabel = item.bottleLabel;
          }

          if (itemBoxValid && (exBoxInvalid || Math.abs(itemBox * itemQty - itemTotal) <= 2)) {
            existing.box = item.box;
            existing.qty = item.qty;
            if (itemTotal > 0) existing.totalQty = item.totalQty;
          }
        } else {
          dedupedItems.push(item);
        }
      }

      if (dedupedItems.length > 0) {
        setItems(dedupedItems);
        Swal.fire({
          icon: (res.unmatchedItems && res.unmatchedItems.length > 0) ? 'warning' : 'success',
          title: 'Invoice Parsed',
          html: `Found Delivery No: <b>${res.deliveryNumber || 'N/A'}</b>${res.vehicleNo ? `, Vehicle No: <b>${res.vehicleNo}</b>` : ''}, Bill To: <b>${res.billToName || 'N/A'}</b>.<br/>Matched ${res.items?.length || 0} items! ${warningText}`,
          showConfirmButton: true
        });
        setMode('manual');
      } else {
        Swal.fire('Warning', 'No items could be automatically detected from this invoice. Please enter them manually.', 'warning').then(() => setMode('manual'));
      }
    } catch (error) {
      Swal.fire('Error', error || 'Failed to parse invoice', 'error');
    }
  };

  const grandTotal = items.reduce((acc, curr) => acc + (Number(curr.totalQty) || 0), 0);

  return (
    <div className="page-content incoming-module-page incoming-module-form">
      <div className="d-flex justify-content-between align-items-end mb-4">
        <div className="d-flex align-items-center gap-3">
          <button onClick={() => navigate(-1)} className="btn-ghost border-0 shadow-sm" style={{ width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <i className="bi bi-arrow-left fs-5" />
          </button>
          <div>
            <h1 className="page-title mb-0">Edit Incoming Entry</h1>
            <p className="page-subtitle mb-0">Update bottles received against delivery note</p>
          </div>
        </div>
        <div className="mode-toggle-container p-1 bg-light rounded-4 d-flex" style={{ border: '1px solid #eee' }}>
          <button
            className={`btn btn-sm py-2 px-4 rounded-3 border-0 transition-all ${mode === 'camera' ? 'btn-accent shadow-sm text-white' : 'btn-ghost'}`}
            onClick={() => setMode('camera')}
          >
            <i className="bi bi-cloud-arrow-up-fill me-2" /> Upload File
          </button>
          <button
            className={`btn btn-sm py-2 px-4 rounded-3 border-0 transition-all ${mode === 'manual' ? 'btn-accent shadow-sm text-white' : 'btn-ghost'}`}
            onClick={() => setMode('manual')}
          >
            <i className="bi bi-pencil-square me-2" /> Manual Mode
          </button>
        </div>
      </div>

      <div className="row justify-content-center">
        <div className="col-xl-12 col-lg-12">
          {mode === 'camera' ? (
            <div className="dash-card mb-4 overflow-hidden border-0 shadow-sm" style={{ borderRadius: 24 }}>
              <div className="dash-card-body p-3 p-md-5 text-center">
                <div className="mb-4">
                  <div className="position-relative bg-light rounded-4 border-2 border-dashed border-light-subtle p-4 d-flex flex-column align-items-center justify-content-center" style={{ minHeight: 350 }}>
                    <input type="file" accept="image/*,application/pdf" multiple onChange={(e) => {
                      if (e.target.files && e.target.files.length > 0) {
                        setScannedImageFiles(Array.from(e.target.files));
                      }
                    }} className="position-absolute top-0 start-0 w-100 h-100 opacity-0 cursor-pointer" />
                    {scannedImageFiles && scannedImageFiles.length > 0 ? (
                      <div className="w-100">
                        <div className="d-flex flex-wrap gap-2 justify-content-center mb-3">
                          {scannedImageFiles.map((file, i) => (
                            <div key={i} className="position-relative" style={{ width: 80, height: 80 }}>
                              {file.type === 'application/pdf' ? (
                                <div className="bg-white rounded-3 shadow-sm d-flex flex-column align-items-center justify-content-center w-100 h-100 border">
                                  <i className="bi bi-file-pdf-fill text-danger fs-3"></i>
                                  <span className="small text-muted" style={{fontSize: '10px'}}>{file.name.substring(0,8)}</span>
                                </div>
                              ) : (
                                <img src={URL.createObjectURL(file)} alt="doc" className="rounded-3 shadow-sm object-fit-cover w-100 h-100 border" />
                              )}
                            </div>
                          ))}
                        </div>
                        <div className="text-center mt-3">
                          <span className="badge bg-primary px-3 py-2 rounded-pill shadow-sm">
                            <i className="bi bi-check-circle me-1"></i> {scannedImageFiles.length} file(s) selected
                          </span>
                          <div className="small text-muted mt-2">Click to change files</div>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="bg-white p-3 rounded-circle shadow-sm mb-3">
                          <i className="bi bi-cloud-arrow-up text-primary fs-1" />
                        </div>
                        <h5 className="fw-bold text-dark mb-1">Upload Invoice</h5>
                        <p className="text-muted small mb-0">Drag & drop or click to select image/pdf (Max 5)</p>
                      </>
                    )}
                  </div>
                </div>
                {scannedImageFiles && scannedImageFiles.length > 0 && (
                  <div className="d-flex justify-content-center mt-4 gap-3">
                    <button className="btn-accent px-5 py-3 rounded-4 shadow-sm d-flex align-items-center gap-2" onClick={handleMatch} disabled={visionLoading}>
                      {visionLoading ? (
                        <><span className="spinner-border spinner-border-sm" /> Parsing...</>
                      ) : (
                        <><i className="bi bi-magic" /> Scan Invoice</>
                      )}
                    </button>
                    <button className="btn-ghost px-4 py-3 rounded-4 d-flex align-items-center gap-2" onClick={() => setMode('manual')}>
                      Skip to Details
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="dash-card border-0 shadow-sm p-4">
        <form onSubmit={handleSubmit} className="incoming-entry-form">
          {/* Header Details */}

          {showPoFields && (
            <div className="row g-4 mb-4 pb-4 border-bottom border-warning border-opacity-50" style={{ backgroundColor: '#fffdf5', padding: '15px', borderRadius: '10px' }}>
              <div className="col-12 mb-2">
                <h6 className="fw-bold text-warning mb-0"><i className="bi bi-file-earmark-text me-2"></i>{isPoRequired ? 'Purchase Order Details (Required for Shreno)' : 'Purchase Order Details'}</h6>
              </div>
              <div className="col-md-4">
                <label className="form-label fw-bold small text-muted">PO Date {isPoRequired && <span className="text-danger">*</span>}</label>
                <input type="date" className="form-control shadow-none" name="poDate" value={formData.poDate} onChange={handleInputChange} style={{ borderRadius: 10 }} />
              </div>
              <div className="col-md-4">
                <label className="form-label fw-bold small text-muted">PO No {isPoRequired && <span className="text-danger">*</span>}</label>
                <input type="text" className="form-control shadow-none" name="poNo" value={formData.poNo} onChange={handleInputChange} placeholder="Enter PO Number" style={{ borderRadius: 10 }} />
              </div>
              <div className="col-md-4">
                <label className="form-label fw-bold small text-muted">PO Order Qty</label>
                <input type="number" className="form-control shadow-none" name="poOrderQty" value={formData.poOrderQty} onChange={handleInputChange} placeholder="Enter Total Qty" style={{ borderRadius: 10 }} />
              </div>
            </div>
          )}

          <div className="row g-3 g-md-4 mb-4">
            <div className="col-12 col-md-4 col-lg-2">
              <label className="form-label fw-bold small">Date *</label>
              <input type="date" className="form-control shadow-none" name="documentDate" value={formData.documentDate} onChange={handleInputChange} style={{ borderRadius: 10 }} />
            </div>
            <div className="col-12 col-md-4 col-lg-2">
              <label className="form-label fw-bold small">Challan / Delivery No *</label>
              <input type="text" className="form-control shadow-none" name="deliveryNumber" value={formData.deliveryNumber} onChange={handleInputChange} placeholder="Enter delivery no." style={{ borderRadius: 10 }} />
            </div>
            <div className="col-12 col-md-4 col-lg-2">
              <label className="form-label fw-bold small">Vehicle No</label>
              <input
                type="text"
                className="form-control shadow-none"
                name="vehicleNo"
                value={formData.vehicleNo}
                onChange={handleInputChange}
                onBlur={(e) => setFormData(prev => ({ ...prev, vehicleNo: String(e.target.value || '').trim().toUpperCase() }))}
                placeholder="e.g. GJ 01 AB 1234"
                style={{ borderRadius: 10 }}
              />
            </div>
            <div className="col-12 col-md-6 col-lg-3">
              <label className="form-label fw-bold small">Bill To *</label>
              <Select 
                options={companyOptions}
                value={companyOptions.find(opt => opt.value === formData.billToId) || null}
                onChange={(selected) => handleInputChange({ target: { name: 'billToId', value: selected?.value || '' } })}
                placeholder="Select Company"
                isClearable
                styles={{
                  control: (base) => ({ ...base, borderRadius: '8px', minHeight: '38px', borderColor: 'var(--bs-border-color)' })
                }}
              />
              {clearedBottleCount > 0 && (
                <small className="text-muted d-block mt-1">
                  {clearedBottleCount} bottle selection(s) cleared because they are not available for this company.
                </small>
              )}
              {companyBottleError && <small className="text-danger d-block mt-1">{companyBottleError}</small>}
            </div>
            <div className="col-12 col-md-6 col-lg-3">
              <label className="form-label fw-bold small">Upload Image</label>
              <div className="d-flex align-items-end gap-2">
                {imageFile && (
                  <div className="position-relative shadow-sm rounded-3 overflow-hidden border border-light-subtle" style={{ width: '60px', height: '60px', flexShrink: 0 }}>
                    {imageFile.type?.startsWith('image/') ? (
                      <img src={URL.createObjectURL(imageFile)} alt="Preview" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : (
                      <div className="d-flex flex-column align-items-center justify-content-center h-100 bg-light">
                        <i className="bi bi-file-earmark-pdf text-danger" style={{ fontSize: 24 }}></i>
                      </div>
                    )}
                    <button 
                      type="button" 
                      className="btn btn-sm btn-danger rounded-circle position-absolute p-0 d-flex align-items-center justify-content-center shadow" 
                      style={{ width: 18, height: 18, top: 4, right: 4 }}
                      onClick={() => {
                        setImageFile(null);
                        document.getElementById('manualImageInput').value = '';
                      }}
                    >
                      <i className="bi bi-x" style={{ fontSize: 14 }} />
                    </button>
                  </div>
                )}
                <div className="flex-grow-1">
                  <input 
                    id="manualImageInput"
                    type="file" 
                    className="form-control shadow-none" 
                    accept="image/*,application/pdf" 
                    onChange={(e) => setImageFile(e.target.files[0])} 
                    style={{ borderRadius: 10, padding: '0.375rem 0.75rem' }} 
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="col-md-6 mb-4">
            <label className="form-label fw-bold small">Remark <span className="text-muted fw-normal">(Optional)</span></label>
            <textarea
              className="form-control form-control-sm shadow-none"
              name="remark"
              value={formData.remark}
              onChange={handleInputChange}
              rows={2}
              placeholder="Enter remark"
              style={{ borderRadius: 10 }}
            />
          </div>

          <div className="d-flex align-items-center justify-content-between mb-3 border-bottom pb-2 mt-4">
            <div className="d-flex align-items-center gap-3">
              <h6 className="fw-bold text-primary mb-0">BOTTLE ENTRIES</h6>
              <div className="d-flex align-items-center gap-2">
                <label className="form-check-label small fw-bold text-muted mb-0" htmlFor="washingToggle">
                  Washing
                </label>
                <div className="form-check form-switch mb-0">
                  <input 
                    className="form-check-input" 
                    type="checkbox" 
                    id="washingToggle"
                    checked={isWashing}
                    onChange={(e) => handleWashingToggle(e.target.checked)}
                    style={{cursor: 'pointer'}}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="table-responsive mb-3 incoming-entry-table">
            <table className="table table-bordered align-middle">
              <thead className="table-light">
                <tr>
                  <th className="small text-muted text-center" style={{width: '5%', minWidth: '50px'}}>Sr.</th>
                  <th className="small text-muted" style={{ width: '40%' }}>Bottle Name <span className="text-danger">*</span></th>
                  <th className="small text-muted text-center" style={{ width: '15%' }}>No of boxes</th>
                  <th className="small text-muted text-center" style={{ width: '15%' }}>Qty/Box <span className="text-danger">*</span></th>
                  <th className="small text-muted text-end" style={{ width: '15%' }}>Total Qty</th>
                  <th className="small text-muted text-center" style={{ width: '10%' }}>Action</th>
                </tr>
              </thead>
              <tbody className="border-top-0">
                {items.map((item, index) => (
                  <tr key={index}>
                    <td className="text-center text-muted">{index + 1}</td>
                    <td>
                      <div className="d-flex gap-2 align-items-stretch">
                        <div style={{flex: 1}}>
                          <CreatableSelect 
                            options={optionsList}
                            value={(() => {
                              const currentVal = item.bottleId;
                              if (!currentVal) return null;
                              // Try to find by ID first (company bottle)
                              const byId = companyBottleOptions.find(o => o.value === String(currentVal));
                              if (byId) return byId;
                              // Try by name (global bottle or manually entered string)
                              const byName = [...companyBottleOptions, ...otherBottles].find(o =>
                                o.value === currentVal || o.label === currentVal
                              );
                              return byName || (currentVal ? { value: currentVal, label: currentVal } : null);
                            })()}
                            onChange={(selected) => handleItemChange(index, 'bottleId', selected?.value || '')}
                            onCreateOption={(inputValue) => handleCreateBottle(inputValue, index)}
                            onInputChange={handleInputChangeBottle}
                            isDisabled={!formData.billToId || creatingBottle} // Disable during bottle creation
                            placeholder={formData.billToId ? "Select or type new bottle..." : "Select company first..."}
                            isClearable
                            isSearchable
                            closeMenuOnScroll={true}
                            menuPosition="fixed"
                            menuPlacement="auto"
                            menuPortalTarget={document.body}
                            formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                            styles={{
                              menuPortal: base => ({ ...base, zIndex: 9999 }),
                              control: base => ({
                                ...base,
                                borderColor: 'var(--bs-border-color-subtle, #dee2e6)',
                                borderRadius: '0.375rem',
                                minHeight: '31px',
                                fontSize: '0.875rem'
                              })
                            }}
                            classNamePrefix="bottle-select"
                          />
                          {createErrors[index] && (
                            <small className="d-block text-danger mt-1">{createErrors[index]}</small>
                          )}
                          {item.bottleHint && (
                            <small className="text-warning-emphasis d-block mt-1">
                              Scanned bottle: {item.bottleHint}. Choose a plain bottle for the selected company.
                            </small>
                          )}
                          {item.isWashing && (
                            <small className="badge bg-info text-dark mt-1 d-inline-block">
                              <i className="bi bi-droplet me-1"></i>Washing
                            </small>
                          )}
                        </div>
                      </div>
                    </td>
                    <td>
                      <input type="number" className="form-control form-control-sm shadow-none text-center" placeholder="1" value={item.box} onChange={(e) => handleItemChange(index, 'box', e.target.value)} min="1" />
                    </td>
                    <td>
                      <input type="number" className="form-control form-control-sm shadow-none text-center" placeholder="0" value={item.qty} onChange={(e) => handleItemChange(index, 'qty', e.target.value)} min="0" />
                    </td>
                    <td>
                      <input
                        type="number"
                        className="form-control text-end shadow-none"
                        value={item.totalQty === 0 ? '' : item.totalQty}
                        onChange={(e) => handleItemChange(index, 'totalQty', e.target.value)}
                        style={{ borderRadius: 8 }}
                      />
                    </td>
                    <td className="text-center">
                      <button
                        type="button"
                        className="btn btn-sm btn-light text-danger rounded-circle shadow-sm"
                        onClick={() => removeItemRow(index)}
                        disabled={items.length === 1}
                        style={{ width: 32, height: 32 }}
                      >
                        <i className="bi bi-trash"></i>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          
          <div className="d-flex justify-content-between mb-4">
            <div className="d-flex gap-3">
              <button type="button" className="btn btn-sm btn-outline-primary fw-600 rounded-pill px-3 mb-0" onClick={addItemRow}>
                <i className="bi bi-plus-lg me-1"></i> Add Row
              </button>
              <button type="button" className="btn btn-sm btn-outline-secondary fw-600 rounded-pill px-3 mb-0" onClick={() => document.getElementById('manual-upload-more').click()}>
                <i className="bi bi-magic me-1"></i> Scan Another Document
              </button>
              <input 
                type="file" 
                id="manual-upload-more"
                accept="image/*,application/pdf" 
                multiple 
                className="d-none" 
                onChange={(e) => {
                  if (e.target.files && e.target.files.length > 0) {
                    handleUploadMoreParse(Array.from(e.target.files));
                  }
                }} 
              />
            </div>
          </div>
            
          <div className="card bg-light border-0 mb-4">
            <div className="card-body px-4 py-3">
              <div className="d-flex flex-column flex-sm-row justify-content-between align-items-start align-items-sm-center gap-1 pt-1">
                <span className="fw-bold fs-5 mb-1 mb-sm-0">Total Incoming Quantity:</span>
                <span className="fw-bold fs-4 text-primary">{grandTotal.toLocaleString()}</span>
              </div>
            </div>
          </div>

            <div className="d-flex gap-2 mt-4 user-form-actions border-top pt-4">
              <button type="submit" className="btn-accent px-5 py-3 flex-grow-1">
                <i className="bi bi-check2-circle me-2" /> Update Stock
              </button>
              <button type="button" onClick={() => navigate('/incoming')} className="btn-ghost px-5 py-3 text-decoration-none text-center">
                Cancel
              </button>
            </div>
        </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
