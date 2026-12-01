import { useState, useEffect } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { useDispatch, useSelector } from 'react-redux';
import {
  fetchDeliveryChallanById,
  updateDeliveryChallan,
} from '../../../redux/slices/deliveryChallanSlice';
import { fetchCompanies } from '../../../redux/slices/companySlice';
import API from '../../../services/api';
import Swal from 'sweetalert2';
import ChallanProductSelector from '../ChallanProductSelector';
import {
  setChallanVariantLine,
  withTrailingEmptyVariantLine,
  getEffectiveLineAvailability,
  capChallanLineQuantity,
  buildBottleLinesFromAvailability,
  updateBottleSubRow,
  serializeBottleLinesForPayload,
  getChallanAvailabilityError,
} from '../challanVariantLines';
import BottleSubRowsEditor from '../BottleSubRowsEditor';

async function submitChallanWithMaterialCodeConfirmation({ payload, submit, onReject }) {
  let response = await submit(payload);

  while (response.error && response.payload?.code === 'VARIANT_MATERIAL_CODE_CONFLICT') {
    const { conflict } = response.payload;
    const confirmation = await Swal.fire({
      icon: 'warning',
      title: `Variant ${conflict.variantName} already has Material Code ${conflict.oldMaterialCode}. Update it to ${conflict.newMaterialCode}?`,
      showCancelButton: true,
      confirmButtonText: 'Yes',
      cancelButtonText: 'No',
    });

    if (!confirmation.isConfirmed) {
      onReject(conflict);
      return null;
    }

    const item = payload.items[conflict.itemIndex];
    if (!item) return response;
    item.confirmVariantCodeUpdate = true;
    response = await submit(payload);
  }

  if (!response.error) ChallanProductSelector.clearOptionCache();
  return response;
}

export default function EditShayonaChallan() {
  const { id } = useParams();
  const navigate = useNavigate();
  const dispatch = useDispatch();

  const { companies = [] } = useSelector((state) => state.companies);
  const { currentChallan, loading } = useSelector((state) => state.deliveryChallans);

  const [initialLoading, setInitialLoading] = useState(true);

  // Form states
  const [challanNo, setChallanNo] = useState('');
  const [challanDate, setChallanDate] = useState('');
  const [challanTime, setChallanTime] = useState('');
  const [buyersOrderNo, setBuyersOrderNo] = useState('');
  const [poDate, setPoDate] = useState('');
  const [dispatchThrough, setDispatchThrough] = useState('');
  const [lrNo, setLrNo] = useState('');
  const [vehicleNo, setVehicleNo] = useState('');

  // Company and Addresses
  const [companyId, setCompanyId] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [companyAddresses, setCompanyAddresses] = useState([]);

  // Billed To Address
  const [billedToAddressId, setBilledToAddressId] = useState('');
  const [billedTo, setBilledTo] = useState({
    name: '',
    addressTitle: '',
    addressLine1: '',
    addressLine2: '',
    city: '',
    state: 'GUJARAT',
    stateCode: '24',
    pincode: '',
    gstNo: '',
  });

  // Shipped To Address
  const [sameAsBilledTo, setSameAsBilledTo] = useState(false);
  const [shippedToAddressId, setShippedToAddressId] = useState('');
  const [shippedTo, setShippedTo] = useState({
    name: '',
    addressTitle: '',
    addressLine1: '',
    addressLine2: '',
    city: '',
    state: 'GUJARAT',
    stateCode: '24',
    pincode: '',
    gstNo: '',
  });

  // Bottle Specs for the selected company
  const [companyBottleSpecs, setCompanyBottleSpecs] = useState([]);
  const [loadingSpecs, setLoadingSpecs] = useState(false);

  // Bottle Per Box master
  const [bottlePerBoxes, setBottlePerBoxes] = useState([]);
  const [readyPlanOptions, setReadyPlanOptions] = useState([]);
  const [selectedPlanIndex, setSelectedPlanIndex] = useState('');
  const [selectedBottleIndex, setSelectedBottleIndex] = useState(0);


  // Items grouped by Bottle Specification (supporting multi-variants per spec)
  const [specGroups, setSpecGroups] = useState([
    {
      id: 'grp_1',
      bottleSpecId: '',
      title: '',
      variantLines: [
        {
          id: 'line_1',
          variantId: '',
          description: '',
          box: '',
          fullBox: '',
          looseBox: '1',
          looseQty: '',
          unit: '',
          total: '',
          boxCount: 0,
          remarks: '',
        },
      ],
    },
  ]);

  // Checked and remarks
  const [checkedBy, setCheckedBy] = useState('');
  const [remarks, setRemarks] = useState('');

  useEffect(() => {
    dispatch(fetchCompanies({ pagination: 'false' }));
    dispatch(fetchDeliveryChallanById(id));

    // Fetch BottlePerBox master for automatic Unit (Pcs per Box) mapping
    API.get('/bottle-per-box', { params: { pagination: 'false' } })
      .then((res) => {
        if (res.data?.data) {
          setBottlePerBoxes(res.data.data);
        }
      })
      .catch((err) => console.error('Failed to load BottlePerBox master:', err));
  }, [dispatch, id]);

  // Helper to find unit (bottlePerBox) for a bottleName
  const findUnitPerBox = (bottleName) => {
    if (!bottleName || !bottlePerBoxes || !bottlePerBoxes.length) return '';
    const cleanName = bottleName.trim().toLowerCase().replace(/\s+/g, ' ');

    // 1. Exact match on plainBottleName or bottleName
    const exact = bottlePerBoxes.find((b) => {
      const p = (b.plainBottleName || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const n = (b.bottleName || '').trim().toLowerCase().replace(/\s+/g, ' ');
      return p === cleanName || n === cleanName;
    });
    if (exact && exact.bottlePerBox) return exact.bottlePerBox;

    // 2. Match in bottleNames alias array
    const inArray = bottlePerBoxes.find((b) => {
      if (Array.isArray(b.bottleNames)) {
        return b.bottleNames.some(
          (alias) => alias.trim().toLowerCase().replace(/\s+/g, ' ') === cleanName
        );
      }
      return false;
    });
    if (inArray && inArray.bottlePerBox) return inArray.bottlePerBox;

    // 3. Partial match
    const partial = bottlePerBoxes.find((b) => {
      const p = (b.plainBottleName || b.bottleName || '').trim().toLowerCase();
      return p && (cleanName.includes(p) || p.includes(cleanName));
    });
    if (partial && partial.bottlePerBox) return partial.bottlePerBox;

    return '';
  };

  // Load existing challan data
  useEffect(() => {
    if (currentChallan && currentChallan._id === id) {
      setChallanNo(currentChallan.challanNo || '');
      setChallanDate(
        currentChallan.challanDate
          ? new Date(currentChallan.challanDate).toISOString().split('T')[0]
          : ''
      );
      setChallanTime(currentChallan.challanTime || '');
      setBuyersOrderNo(currentChallan.buyersOrderNo || '');
      setPoDate(
        currentChallan.poDate
          ? new Date(currentChallan.poDate).toISOString().split('T')[0]
          : ''
      );
      setDispatchThrough(currentChallan.dispatchThrough || '');
      setLrNo(currentChallan.lrNo || '');
      setVehicleNo(currentChallan.vehicleNo || '');

      const cId = currentChallan.companyId?._id || currentChallan.companyId || '';
      setCompanyId(cId);
      setCompanyName(currentChallan.companyName || currentChallan.companyId?.name || '');

      setBilledToAddressId(currentChallan.billedToAddressId?._id || currentChallan.billedToAddressId || '');
      setBilledTo(currentChallan.billedTo || {});

      setShippedToAddressId(currentChallan.shippedToAddressId?._id || currentChallan.shippedToAddressId || '');
      setShippedTo(currentChallan.shippedTo || {});

      // Parse loaded items into specGroups
      const loadedGroups = [];
      let lastGroup = null;

      (currentChallan.items || []).forEach((it) => {
        let fBox = '';
        let lQty = '';
        const match = String(it.box).match(/^(\d+)\s*\+\s*\((\d+)\s*\*\s*(\d+)\)$/);
        if (match) {
          fBox = match[1];
          lQty = match[3];
        } else if (!isNaN(Number(it.box))) {
          fBox = it.box;
        }

        const vLine = {
          id: 'line_' + Math.random().toString(36).substr(2, 9),
          isPersisted: true,
          variantId: it.variantId?._id || it.variantId || '',
          materialCode: it.materialCode || '',
          materialCodeDirty: false,
          description: it.description || '',
          box: it.box || '',
          fullBox: fBox,
          looseBox: '1',
          looseQty: lQty,
          unit: it.unit || '',
          total: it.total || '',
          remarks: it.remarks || '',
          boxCount: it.boxCount || 0,
          bottleLines: Array.isArray(it.bottleLines) && it.bottleLines.length > 0
            ? it.bottleLines.map((bl) => ({
                ...bl,
                fullBox: bl.boxes !== undefined && bl.boxes !== null ? String(bl.boxes) : '',
                looseQty: bl.loose !== undefined && bl.loose !== null ? String(bl.loose) : '',
              }))
            : undefined,
        };

        const titleKey = (it.title || '').trim();
        if (lastGroup && (lastGroup.plainBottle === titleKey || lastGroup.title === titleKey)) {
          lastGroup.variantLines.push(vLine);
        } else {
          lastGroup = {
            id: 'grp_' + Math.random().toString(36).substr(2, 9),
            plainBottle: titleKey,
            plainBottleId: it.plainBottleId?._id || it.plainBottleId || '',
            bottleSpecId: it.bottleSpecId || '',
            title: titleKey,
            variantLines: [vLine],
          };
          loadedGroups.push(lastGroup);
        }
      });

      const groupsWithEmptyVariantLine = loadedGroups.length > 0
        ? loadedGroups
        : [
              {
                id: 'grp_1',
                plainBottle: '',
                bottleSpecId: '',
                title: '',
                variantLines: [
                  {
                    id: 'line_1',
                    variantId: '',
                    description: '',
                    box: '',
                    fullBox: '',
                    looseBox: '1',
                    looseQty: '',
                    unit: '',
                    total: '',
                    boxCount: 0,
                    remarks: '',
                  },
                ],
              },
            ];
      setSpecGroups(groupsWithEmptyVariantLine.map((group) => ({
        ...group,
        variantLines: withTrailingEmptyVariantLine(group.variantLines),
      })));

      setCheckedBy(currentChallan.checkedBy || '');
      setRemarks(currentChallan.remarks || '');

      // Load company addresses & bottle specs
      if (cId) {
        API.get('/company-address', { params: { companyId: cId, pagination: 'false' } })
          .then((res) => {
            setCompanyAddresses(res.data?.data || []);
          })
          .catch(() => {});

        API.get('/bottle-spec', { params: { companyId: cId, pagination: 'false' } })
          .then((res) => {
            const specs = res.data?.data || [];
            setCompanyBottleSpecs(specs);

            // Match loaded spec groups to their Bottle Spec records.
            setSpecGroups((prevGroups) => {
              const updatedGroups = [...prevGroups];
              updatedGroups.forEach((grp) => {
                const matchedSpec = specs.find(
                  (s) =>
                    s._id === grp.bottleSpecId ||
                    (s.bottleName || s.name || '').trim().toLowerCase() ===
                      (grp.title || '').trim().toLowerCase()
                );
                if (matchedSpec) {
                  grp.bottleSpecId = matchedSpec._id;
                }
              });
              return updatedGroups;
            });
          })
          .catch(() => {});
      }

      // Auto-fetch availability for loaded lines
      setTimeout(() => {
        setSpecGroups((prev) => {
          prev.forEach((grp, gIdx) => {
            (grp.variantLines || []).forEach((vl, lIdx) => {
              if (vl.variantId || vl.description) {
                fetchLineAvailability(gIdx, lIdx, grp.plainBottleId, grp.plainBottle || grp.title, vl.variantId, vl.description);
              }
            });
          });
          return prev;
        });
      }, 100);

      setInitialLoading(false);
    }
  }, [currentChallan, id]);

  const mapAddressToState = (compName, addr) => {
    const gst = addr.gstNo || '';
    const stCode = gst.length >= 2 ? gst.substring(0, 2) : '24';
    return {
      name: compName,
      addressTitle: addr.addressTitle || '',
      addressLine1: addr.addressLine1 || '',
      addressLine2: addr.addressLine2 || '',
      city: addr.city || '',
      state: addr.state || 'GUJARAT',
      stateCode: stCode,
      pincode: addr.pincode || '',
      gstNo: gst,
    };
  };

  const handleCompanyChange = async (selectedId) => {
    if (String(selectedId || '') !== String(companyId || '')) {
      setSpecGroups((groups) => ChallanProductSelector.clearSelections(groups));
    }
    setCompanyId(selectedId);
    const selectedComp = companies.find((c) => c._id === selectedId);
    const compName = selectedComp ? selectedComp.name : '';
    setCompanyName(compName);

    if (!selectedId) {
      setCompanyAddresses([]);
      setCompanyBottleSpecs([]);
      return;
    }

    // 1. Fetch addresses
    try {
      const res = await API.get('/company-address', {
        params: { companyId: selectedId, pagination: 'false' },
      });
      const addrs = res.data?.data || [];
      setCompanyAddresses(addrs);

      if (addrs.length > 0) {
        const defaultAddr = addrs.find((a) => a.isDefault) || addrs[0];
        setBilledToAddressId(defaultAddr._id);
        const mapped = mapAddressToState(compName, defaultAddr);
        setBilledTo(mapped);

        if (sameAsBilledTo) {
          setShippedToAddressId(defaultAddr._id);
          setShippedTo(mapped);
        }
      }
    } catch (err) {
      console.error('Failed to load company addresses:', err);
    }

    // 2. Fetch Bottle Specs for this company
    try {
      setLoadingSpecs(true);
      const resSpecs = await API.get('/bottle-spec', {
        params: { companyId: selectedId, pagination: 'false' },
      });
      setCompanyBottleSpecs(resSpecs.data?.data || []);
    } catch (err) {
      console.error('Failed to load company bottle specs:', err);
    } finally {
      setLoadingSpecs(false);
    }
  };

  const handleBilledToChange = (addrId) => {
    setBilledToAddressId(addrId);
    const addr = companyAddresses.find((a) => a._id === addrId);
    if (addr) {
      const mapped = mapAddressToState(companyName, addr);
      setBilledTo(mapped);
      if (sameAsBilledTo) {
        setShippedToAddressId(addrId);
        setShippedTo(mapped);
      }
    }
  };

  const handleShippedToChange = (addrId) => {
    setShippedToAddressId(addrId);
    const addr = companyAddresses.find((a) => a._id === addrId);
    if (addr) {
      setShippedTo(mapAddressToState(companyName, addr));
    }
  };

  const calculateItemTotal = (item) => {
    const unit = Number(item.unit) || 0;
    const fullBox = Number(item.fullBox) || 0;
    const looseQty = Number(item.looseQty) || 0;

    if (item.fullBox !== '' && item.looseQty !== '') {
      const total = fullBox * unit + looseQty;
      const looseBoxCount = Number(item.looseBox) || 1;
      const boxExp = `${fullBox}+(${looseBoxCount}*${looseQty})`;
      const totalBoxes = fullBox + (looseQty > 0 ? looseBoxCount : 0);
      return { total, box: boxExp, boxCount: totalBoxes };
    } else if (item.fullBox !== '') {
      const total = fullBox * unit;
      return { total, box: String(fullBox), boxCount: fullBox };
    } else if (item.box) {
      const match = String(item.box).match(/^(\d+)\s*\+\s*\((\d+)\s*\*\s*(\d+)\)$/);
      if (match) {
        const fBox = parseInt(match[1]);
        const lBox = parseInt(match[2]);
        const lQty = parseInt(match[3]);
        return { total: fBox * unit + lQty, box: item.box, boxCount: fBox + lBox };
      }
      const bNum = parseFloat(item.box) || 0;
      return { total: Math.round(bNum * unit), box: item.box, boxCount: bNum };
    }
    return { total: 0, box: item.box || '', boxCount: 0 };
  };

  // When a Plain Bottle is selected for a group
    const fetchLineAvailability = async (gIdx, lIdx, plainBottleId, bottleName, variantId, description) => {
    if (!companyId) return;
    if (!plainBottleId && !bottleName) return;
    if (!variantId && !description) return;
    try {
      const q = new URLSearchParams({
        companyId,
        plainBottleId: plainBottleId || '',
        bottleName: bottleName || '',
        variantId: variantId || '',
        description: description || '',
        excludeChallanId: id || '',
        challanDate: challanDate || ''
      });
      const res = await API.get(`/delivery-challan/line-available-qty?${q.toString()}`);
      if (res.data?.success && res.data?.data) {
        const d = res.data.data;
        setSpecGroups((prev) => {
          const next = [...prev];
          if (!next[gIdx]?.variantLines?.[lIdx]) return prev;
          const nextLines = [...next[gIdx].variantLines];
          const targetLine = { ...nextLines[lIdx] };
          targetLine.availablePieces = d.availablePieces;
          targetLine.availableBoxes = d.availableBoxes;
          targetLine.availableLoose = d.availableLoose;
          targetLine.bottleName = d.bottleName || bottleName;
          targetLine.bottleLines = buildBottleLinesFromAvailability(d.bottleLines, targetLine.bottleLines) || undefined;
          const currentUnit = Number(targetLine.unit) || 0;
          const masterUnit = Number(findUnitPerBox(bottleName)) || 0;
          if (d.bottlePerBox && !targetLine.isPersisted && (!currentUnit || currentUnit === 1 || currentUnit === masterUnit)) {
            targetLine.unit = d.bottlePerBox;
          }
          nextLines[lIdx] = targetLine;
          next[gIdx] = { ...next[gIdx], variantLines: nextLines };
          return next;
        });
      }
    } catch (e) {
      // ignore
    }
  };

  const specGroupsInitKey = specGroups.map(g => (g.variantLines || []).map(l => `${l.variantId}-${l.description}`).join(',')).join(';');

  useEffect(() => {
    if (!companyId) return;
    specGroups.forEach((grp, gIdx) => {
      const pBottleId = grp.plainBottleId;
      const bName = grp.plainBottle || grp.title;
      (grp.variantLines || []).forEach((vl, lIdx) => {
        if ((pBottleId || bName) && (vl.variantId || vl.description)) {
          fetchLineAvailability(gIdx, lIdx, pBottleId, bName, vl.variantId, vl.description);
        }
      });
    });
  }, [companyId, challanDate, specGroupsInitKey]);

  const handleBottleSelect = (gIdx, selectedBottle) => {
    const updated = [...specGroups];
    const cleanName = selectedBottle?.name || '';

    if (cleanName) {
      updated[gIdx].plainBottle = cleanName;
      updated[gIdx].plainBottleId = selectedBottle.id || selectedBottle.value;
      updated[gIdx].title = cleanName;

      // Match an underlying spec ID if one exists for this bottle
      const spec = companyBottleSpecs.find(
        (s) => (s.bottleName || s.name || '').trim().toLowerCase() === cleanName.toLowerCase()
      );
      updated[gIdx].bottleSpecId = spec ? spec._id : '';

      // Auto-fetch Unit from BottlePerBox master
      const autoUnit = findUnitPerBox(cleanName);
      if (autoUnit) {
        updated[gIdx].variantLines = updated[gIdx].variantLines.map((vl) => {
          const newLine = { ...vl, variantId: '', materialCode: '', materialCodeDirty: true, description: '', unit: vl.unit || autoUnit };
          const { total, box, boxCount } = calculateItemTotal(newLine);
          return { ...newLine, total, box, boxCount };
        });
      }

    } else {
      updated[gIdx].plainBottle = '';
      updated[gIdx].plainBottleId = '';
      updated[gIdx].title = '';
      updated[gIdx].bottleSpecId = '';
      updated[gIdx].variantLines = updated[gIdx].variantLines.map((line) => ({
        ...line,
        variantId: '',
        materialCode: '',
        materialCodeDirty: true,
        description: '',
      }));
    }

    setSpecGroups(updated);
  };

  // Keep the selected variants as separate item rows within the bottle group.
  const handleVariantSelect = (gIdx, lineIdx, selectedVariant) => {
    const updated = [...specGroups];
    const group = updated[gIdx];
    group.variantLines = setChallanVariantLine(group.variantLines, lineIdx, selectedVariant, (line, variant) => {
      if (!variant) {
        return { ...line, variantId: '', materialCode: '', description: '' };
      }
      const shade = (variant.coatingShade || '').trim();
      const name = (variant.variantName || variant.name || '').trim();
      const detectedTextColor = variant.textColor || variant.detectedTextColor;
      const color = detectedTextColor &&
        !['Not Detected', 'Analysis Failed', 'Detection Failed'].includes(detectedTextColor)
        ? detectedTextColor.trim()
        : '';
      return {
        ...line,
        variantId: variant.variantId,
        materialCode: variant.materialCode || '',
        materialCodeDirty: true,
        description: [shade, name, color].filter(Boolean).join('-'),
      };
    });
    setSpecGroups(updated);
    if (selectedVariant?.variantId || group.plainBottleId) {
      const shade = (selectedVariant?.coatingShade || '').trim();
      const name = (selectedVariant?.variantName || '').trim();
      const dtColor = selectedVariant?.textColor || selectedVariant?.detectedTextColor;
      const col = dtColor && !['Not Detected', 'Analysis Failed', 'Detection Failed'].includes(dtColor) ? dtColor.trim() : '';
      const vDesc = [shade, name, col].filter(Boolean).join('-');
      fetchLineAvailability(gIdx, lineIdx, group.plainBottleId, group.plainBottle || group.title, selectedVariant?.variantId, vDesc);
    }
  };

  const handleGroupUnitChange = (gIdx, unit) => {
    const updated = [...specGroups];
    updated[gIdx].variantLines = updated[gIdx].variantLines.map((line) => {
      const nextLine = { ...line, unit };
      return { ...nextLine, ...calculateItemTotal(nextLine) };
    });
    setSpecGroups(updated);
  };

  // Change individual field in a variant line
  const handleVariantLineChange = (gIdx, lineIdx, field, value) => {
    const updated = [...specGroups];
    const group = updated[gIdx];
    const line = group.variantLines[lineIdx];

    if (field === 'fullBox' || field === 'looseQty') {
      const effAvail = getEffectiveLineAvailability(updated, gIdx, lineIdx);
      const { value: cappedValue, capped, message } = capChallanLineQuantity(field, value, effAvail);
      line[field] = cappedValue;
      line.cappedMessage = capped ? message : null;
      const { total, box, boxCount } = calculateItemTotal(line);
      line.total = total;
      line.box = box;
      line.boxCount = boxCount;
    } else {
      line[field] = value;
      if (field === 'materialCode') line.materialCodeDirty = true;

      if (field === 'looseBox' || field === 'unit') {
        const { total, box, boxCount } = calculateItemTotal(line);
        line.total = total;
        line.box = box;
        line.boxCount = boxCount;
      } else if (field === 'box') {
        const { total, boxCount } = calculateItemTotal(line);
        line.total = total;
        line.boxCount = boxCount;
      }
    }

    setSpecGroups(updated);
  };

  // Remove a variant line
  const removeVariantLine = (gIdx, lineIdx) => {
    const updated = [...specGroups];
    const group = updated[gIdx];
    const removedLine = group.variantLines[lineIdx];

    if (group.variantLines.length === 1 && specGroups.length === 1) {
      group.variantLines[0] = {
        id: 'line_' + Math.random().toString(36).substr(2, 9),
        variantId: '',
        materialCode: '',
        description: '',
        box: '',
        fullBox: '',
        looseBox: '1',
        looseQty: '',
        unit: findUnitPerBox(group.title) || '',
        total: '',
        boxCount: 0,
        remarks: '',
      };
      setSpecGroups(updated);
      return;
    }

    group.variantLines = group.variantLines.filter((_, idx) => idx !== lineIdx);

    if (group.variantLines.length === 0) {
      group.variantLines.push({
        id: 'line_' + Math.random().toString(36).substr(2, 9),
        variantId: '',
        materialCode: '',
        description: '',
        box: '',
        fullBox: '',
        looseBox: '1',
        looseQty: '',
        unit: findUnitPerBox(group.title) || '',
        total: '',
        boxCount: 0,
        remarks: '',
      });
    }

    setSpecGroups(updated);
  };

  // Add a new Bottle Spec group
  const addPlanGroup = (selectedPlan, selectedBottle) => {
    if (!selectedPlan || !selectedBottle) return;
    const bpb = Number(selectedBottle.bottlePerBox) || 1;
    const titleKey = selectedBottle.bottleName || selectedPlan.productDescription || '';
    const desc = `${selectedBottle.bottleName || ''} - ${selectedPlan.coatingShade || ''} ${selectedPlan.variantName || selectedPlan.printingToBeDone || ''}`.replace(/^[\s-]+|[\s-]+$/g, '');
    const readyBottles = (selectedPlan.bottles || []).filter(
      (b) => (Number(b.availBoxes) || 0) > 0 || (Number(b.availLoose) || 0) > 0 || (Number(b.availablePieces) || 0) > 0
    );
    const initialBottleLines = readyBottles.length > 1
      ? readyBottles.map((b) => ({
          bottleId: b.bottleId || null,
          bottleName: b.bottleName || '',
          availableBoxes: Number(b.availBoxes) || 0,
          availableLoose: Number(b.availLoose) || 0,
          availablePieces: Number(b.availablePieces) || 0,
          bottlePerBox: Number(b.bottlePerBox) || 1,
          fullBox: '',
          looseQty: '',
          qty: 0,
          box: '',
        }))
      : undefined;
    
    setSpecGroups((prev) => [
      ...prev.filter(g => g.variantLines.some(vl => vl.description || vl.planId)),
      {
        id: 'grp_' + Math.random().toString(36).substr(2, 9),
        bottleSpecId: '',
        plainBottle: titleKey,
        plainBottleId: selectedBottle.bottleId || null,
        title: titleKey,
        variantLines: [
          {
            id: 'line_' + Math.random().toString(36).substr(2, 9),
            variantId: '',
            materialCode: '',
            description: desc,
            box: '',
            fullBox: '',
            looseBox: '1',
            looseQty: '',
            unit: bpb,
            total: '',
            boxCount: 0,
            remarks: '',
            planId: selectedPlan.planId,
            planType: selectedPlan.planType,
            bottleId: selectedBottle.bottleId || null,
            bottleName: selectedBottle.bottleName,
            availablePieces: selectedBottle.availablePieces,
            availableBoxes: selectedBottle.availBoxes,
            availableLoose: selectedBottle.availLoose,
            bottleLines: initialBottleLines,
          },
        ],
      },
    ]);
  };

  const addSpecGroup = () => {
    setSpecGroups((prev) => [
      ...prev,
      {
        id: 'grp_' + Math.random().toString(36).substr(2, 9),
        bottleSpecId: '',
        title: '',
        variantLines: [
          {
            id: 'line_' + Math.random().toString(36).substr(2, 9),
            variantId: '',
            materialCode: '',
            description: '',
            box: '',
            fullBox: '',
            looseBox: '1',
            looseQty: '',
            unit: '',
            total: '',
            boxCount: 0,
            remarks: '',
          },
        ],
      },
    ]);
  };

  // Remove an entire Bottle Spec group
  const removeSpecGroup = (gIdx) => {
    if (specGroups.length === 1) {
      Swal.fire('Notice', 'At least one item line is required.', 'info');
      return;
    }
    setSpecGroups((prev) => prev.filter((_, idx) => idx !== gIdx));
  };

  // Summary Totals
  const allLines = specGroups.flatMap((g) => g.variantLines);
  const totalBoxes = allLines.reduce((acc, it) => acc + (Number(it.boxCount) || 0), 0);
  const totalQuantity = allLines.reduce((acc, it) => acc + (Number(it.total) || 0), 0);

  const handleSubmit = async (e) => {
    e.preventDefault();

    if (!challanNo.trim()) {
      return Swal.fire('Error', 'Delivery Challan No is required', 'warning');
    }
    if (!companyId) {
      return Swal.fire('Error', 'Please select a Company', 'warning');
    }

    const payloadItems = [];
    const lineRefs = [];
    specGroups.forEach((g) => {
      g.variantLines.forEach((vl) => {
        if (vl.description && vl.description.trim()) {
          lineRefs.push({ groupIndex: specGroups.indexOf(g), lineIndex: g.variantLines.indexOf(vl) });
          payloadItems.push({
            bottleSpecId: g.bottleSpecId || undefined,
            plainBottleId: g.plainBottleId || undefined,
            variantId: vl.variantId || undefined,
            title: g.title,
            materialCode: String(vl.materialCode || '').trim(),
            description: vl.description,
            box: vl.box || (vl.fullBox ? String(vl.fullBox) : '0'),
            boxes: Number(vl.fullBox) || 0,
            loose: Number(vl.looseQty) || 0,
            boxCount: Number(vl.boxCount) || 0,
            unit: Number(vl.unit) || 1,
            total: Number(vl.total) || 0,
            remarks: vl.remarks || '',
            ...(serializeBottleLinesForPayload(vl) ? { bottleLines: serializeBottleLinesForPayload(vl) } : {}),
          });
        }
      });
    });

    if (payloadItems.length === 0) {
      return Swal.fire('Error', 'Please add at least one item description', 'warning');
    }

    const availErr = getChallanAvailabilityError(specGroups);
    if (availErr) {
      return Swal.fire('Stock Limit Exceeded', availErr, 'warning');
    }

    const payload = {
      challanNo: challanNo.trim(),
      challanDate,
      challanTime,
      buyersOrderNo,
      poNo: buyersOrderNo,
      poDate: poDate || undefined,
      dispatchThrough,
      lrNo,
      vehicleNo,
      companyId,
      companyName,
      billedToAddressId,
      billedTo,
      shippedToAddressId,
      shippedTo,
      items: payloadItems,
      totalBoxes,
      totalQuantity,
      checkedBy,
      remarks,
    };

    const res = await submitChallanWithMaterialCodeConfirmation({
      payload,
      submit: (requestPayload) => dispatch(updateDeliveryChallan({ id, formData: requestPayload })),
      onReject: ({ itemIndex, oldMaterialCode }) => {
        const lineRef = lineRefs[itemIndex];
        if (!lineRef) return;
        setSpecGroups((groups) => {
          const next = [...groups];
          next[lineRef.groupIndex] = { ...next[lineRef.groupIndex], variantLines: [...next[lineRef.groupIndex].variantLines] };
          next[lineRef.groupIndex].variantLines[lineRef.lineIndex] = {
            ...next[lineRef.groupIndex].variantLines[lineRef.lineIndex],
            materialCode: oldMaterialCode,
            materialCodeDirty: false,
          };
          return next;
        });
      },
    });
    if (!res) return;
    {
      if (!res.error) {
        Swal.fire({
          icon: 'success',
          title: 'Updated!',
          text: `Delivery Challan #${challanNo} updated successfully!`,
          showCancelButton: true,
          confirmButtonText: 'Print / View Challan',
          cancelButtonText: 'Back to List',
        }).then((result) => {
          if (result.isConfirmed) {
            navigate(`/delivery-challan/shayoona/view/${id}`);
          } else {
            navigate('/delivery-challan/shayoona');
          }
        });
      } else {
        Swal.fire('Error!', res.payload?.message || res.payload || 'Failed to update Delivery Challan.', 'error');
      }
    }
  };

  if (initialLoading) {
    const hasLineAvailabilityError = specGroups.some((g) =>
    (g.variantLines || []).some((line) => {
      if (line.availableBoxes === undefined || line.availableBoxes === null) return false;
      const reqBoxes = Number(line.fullBox || 0);
      const reqLoose = Number(line.looseQty || 0);
      return reqBoxes > Number(line.availableBoxes) || reqLoose > Number(line.availableLoose);
    })
  );

  return (
      <div className="page-content text-center py-5">
        <div className="spinner-border text-primary" role="status" />
      </div>
    );
  }

  return (
    <div className="page-content delivery-challan-form-page">
      {/* Header */}
      <div className="page-header d-flex align-items-center gap-3 user-form-page-header">
        <Link
          to="/delivery-challan/shayoona"
          className="btn-ghost"
          style={{
            width: 40,
            height: 40,
            borderRadius: 10,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <i className="bi bi-arrow-left" style={{ fontSize: 20 }} />
        </Link>
        <div>
          <h1 className="page-title">Edit Shayona Delivery Challan</h1>
          <p className="page-subtitle">Update Challan #{challanNo} details, addresses, and line items</p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="shayona-challan-form">
        <style>{`
          .shayona-challan-form .form-control,
          .shayona-challan-form .form-select {
            min-height: 38px;
            padding: 0.375rem 0.75rem;
            border: 1px solid #dee2e6 !important;
            border-radius: 0.375rem !important;
            background-color: #fff;
            box-shadow: none !important;
            font-size: 1rem;
          }
          .shayona-challan-form .form-control:focus,
          .shayona-challan-form .form-select:focus {
            border-color: #86b7fe !important;
            box-shadow: 0 0 0 0.2rem rgba(13, 110, 253, 0.15) !important;
          }
        `}</style>
        {/* Section 1: Challan & Company Details */}
        <div className="card border border-light-subtle shadow-sm rounded-3 mb-4 bg-white">
          <div className="card-header bg-white p-3 border-bottom d-flex align-items-center gap-2">
            <i className="bi bi-receipt text-primary fs-5" />
            <h6 className="mb-0 fw-bold">1. Challan &amp; Company Details</h6>
          </div>
          <div className="card-body p-4">
            <div className="row g-3">
              <div className="col-md-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Company</label>
                <ChallanProductSelector
                  level="company"
                  companies={companies}
                  value={companyId}
                  companyId={companyId}
                  onChange={handleCompanyChange}
                  placeholder="-- Select Company --"
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Challan No</label>
                <input
                  type="text"
                  className="form-control custom-input-field font-monospace fw-bold"
                  value={challanNo}
                  onChange={(e) => setChallanNo(e.target.value)}
                  required
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Date</label>
                <input
                  type="date"
                  className="form-control custom-input-field"
                  value={challanDate}
                  onChange={(e) => setChallanDate(e.target.value)}
                  style={{ borderRadius: 12 }}
                  required
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Time</label>
                <input
                  type="text"
                  className="form-control custom-input-field"
                  value={challanTime}
                  onChange={(e) => setChallanTime(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Buyer's Order / P.O. No</label>
                <input
                  type="text"
                  className="form-control custom-input-field"
                  value={buyersOrderNo}
                  onChange={(e) => setBuyersOrderNo(e.target.value)}
                  placeholder="e.g. 7300302293"
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">P.O. Date</label>
                <input
                  type="date"
                  className="form-control custom-input-field"
                  value={poDate}
                  onChange={(e) => setPoDate(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Vehicle No</label>
                <input
                  type="text"
                  className="form-control custom-input-field font-monospace text-uppercase"
                  value={vehicleNo}
                  onChange={(e) => setVehicleNo(e.target.value.toUpperCase())}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-3 col-sm-6">
                <label className="form-label fw-600 small text-uppercase text-muted">LR No</label>
                <input
                  type="text"
                  className="form-control custom-input-field font-monospace"
                  value={lrNo}
                  onChange={(e) => setLrNo(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-6">
                <label className="form-label fw-600 small text-uppercase text-muted">Dispatch Through</label>
                <input
                  type="text"
                  className="form-control custom-input-field"
                  value={dispatchThrough}
                  onChange={(e) => setDispatchThrough(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Section 2: Address Details */}
        <div className="card border border-light-subtle shadow-sm rounded-3 mb-4 bg-white">
          <div className="card-header bg-white p-3 border-bottom d-flex align-items-center justify-content-between">
            <div className="d-flex align-items-center gap-2">
              <i className="bi bi-geo-alt text-primary fs-5" />
              <h6 className="mb-0 fw-bold">2. Address Details (Billed To &amp; Shipped To)</h6>
            </div>
          </div>
          <div className="card-body p-4">
            <div className="row g-4">
              {/* BILLED TO */}
              <div className="col-md-6 border-end">
                <div className="p-3 bg-white border border-light-subtle rounded-3">
                  <div className="d-flex align-items-center justify-content-between mb-3">
                    <h6 className="fw-bold text-primary mb-0">BILLED TO</h6>
                    <span className="badge bg-primary text-white">Billing</span>
                  </div>

                  <div className="mb-3">
                    <label className="form-label small fw-600 text-muted">Choose Company Address</label>
                    <select
                      className="form-select custom-input-field"
                      value={billedToAddressId}
                      onChange={(e) => handleBilledToChange(e.target.value)}
                      style={{ borderRadius: 10 }}
                    >
                      <option value="">-- Custom / Select Registered Address --</option>
                      {companyAddresses.map((addr) => (
                        <option key={addr._id} value={addr._id}>
                          {addr.addressType} - {addr.addressTitle || addr.addressLine1} ({addr.city})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="small">
                    <div className="mb-2">
                      <label className="text-muted fw-600">Company Name</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={billedTo.name || ''}
                        onChange={(e) => setBilledTo({ ...billedTo, name: e.target.value })}
                      />
                    </div>
                    <div className="mb-2">
                      <label className="text-muted fw-600">Address Line 1</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={billedTo.addressLine1 || ''}
                        onChange={(e) => setBilledTo({ ...billedTo, addressLine1: e.target.value })}
                      />
                    </div>
                    <div className="mb-2">
                      <label className="text-muted fw-600">Address Line 2</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={billedTo.addressLine2 || ''}
                        onChange={(e) => setBilledTo({ ...billedTo, addressLine2: e.target.value })}
                      />
                    </div>
                    <div className="row g-2 mb-2">
                      <div className="col-7">
                        <label className="text-muted fw-600">Taluka / City / Dist</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={billedTo.city || ''}
                          onChange={(e) => setBilledTo({ ...billedTo, city: e.target.value })}
                        />
                      </div>
                      <div className="col-5">
                        <label className="text-muted fw-600">Pincode</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={billedTo.pincode || ''}
                          onChange={(e) => setBilledTo({ ...billedTo, pincode: e.target.value })}
                        />
                      </div>
                    </div>
                    <div className="row g-2">
                      <div className="col-7">
                        <label className="text-muted fw-600">GSTIN NO</label>
                        <input
                          type="text"
                          className="form-control form-control-sm font-monospace text-uppercase"
                          value={billedTo.gstNo || ''}
                          onChange={(e) => setBilledTo({ ...billedTo, gstNo: e.target.value.toUpperCase() })}
                        />
                      </div>
                      <div className="col-5">
                        <label className="text-muted fw-600">State</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={billedTo.state || 'GUJARAT'}
                          onChange={(e) => setBilledTo({ ...billedTo, state: e.target.value })}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* SHIPPED TO */}
              <div className="col-md-6">
                <div className="p-3 bg-white border border-light-subtle rounded-3">
                  <div className="d-flex align-items-center justify-content-between mb-3">
                    <h6 className="fw-bold text-info mb-0">SHIPPED TO</h6>
                    <button
                      type="button"
                      className="btn btn-xs btn-outline-secondary py-0"
                      onClick={() => {
                        setShippedToAddressId(billedToAddressId);
                        setShippedTo({ ...billedTo });
                      }}
                    >
                      Copy from Billed To
                    </button>
                  </div>

                  <div className="mb-3">
                    <label className="form-label small fw-600 text-muted">Choose Shipping Address</label>
                    <select
                      className="form-select custom-input-field"
                      value={shippedToAddressId}
                      onChange={(e) => handleShippedToChange(e.target.value)}
                      style={{ borderRadius: 10 }}
                    >
                      <option value="">-- Custom / Select Registered Address --</option>
                      {companyAddresses.map((addr) => (
                        <option key={addr._id} value={addr._id}>
                          {addr.addressType} - {addr.addressTitle || addr.addressLine1} ({addr.city})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="small">
                    <div className="mb-2">
                      <label className="text-muted fw-600">Company Name</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={shippedTo.name || ''}
                        onChange={(e) => setShippedTo({ ...shippedTo, name: e.target.value })}
                      />
                    </div>
                    <div className="mb-2">
                      <label className="text-muted fw-600">Address Line 1</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={shippedTo.addressLine1 || ''}
                        onChange={(e) => setShippedTo({ ...shippedTo, addressLine1: e.target.value })}
                      />
                    </div>
                    <div className="mb-2">
                      <label className="text-muted fw-600">Address Line 2</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={shippedTo.addressLine2 || ''}
                        onChange={(e) => setShippedTo({ ...shippedTo, addressLine2: e.target.value })}
                      />
                    </div>
                    <div className="row g-2 mb-2">
                      <div className="col-7">
                        <label className="text-muted fw-600">Taluka / City / Dist</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={shippedTo.city || ''}
                          onChange={(e) => setShippedTo({ ...shippedTo, city: e.target.value })}
                        />
                      </div>
                      <div className="col-5">
                        <label className="text-muted fw-600">Pincode</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={shippedTo.pincode || ''}
                          onChange={(e) => setShippedTo({ ...shippedTo, pincode: e.target.value })}
                        />
                      </div>
                    </div>
                    <div className="row g-2">
                      <div className="col-7">
                        <label className="text-muted fw-600">GSTIN NO</label>
                        <input
                          type="text"
                          className="form-control form-control-sm font-monospace text-uppercase"
                          value={shippedTo.gstNo || ''}
                          onChange={(e) => setShippedTo({ ...shippedTo, gstNo: e.target.value.toUpperCase() })}
                        />
                      </div>
                      <div className="col-5">
                        <label className="text-muted fw-600">State</label>
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          value={shippedTo.state || 'GUJARAT'}
                          onChange={(e) => setShippedTo({ ...shippedTo, state: e.target.value })}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Section 3: Challan Items */}
        <div className="card border border-light-subtle shadow-sm rounded-3 mb-4 bg-white">
          <div className="card-header bg-white p-3 border-bottom d-flex align-items-center justify-content-between">
            <div>
              <div className="d-flex align-items-center gap-2">
                <i className="bi bi-box-seam text-primary fs-5" />
                <h6 className="mb-0 fw-bold">3. Challan Items</h6>
              </div>
              <small className="text-muted">
                Select a Plain Bottle, then choose a variant for each item line.
              </small>
            </div>
            <button
              type="button"
              className="btn btn-accent px-4 py-2"
              onClick={addSpecGroup}
            >
              <i className="bi bi-plus-circle me-1" /> Add Plain Bottle
            </button>
          </div>

          <div className="card-body p-4">
                        {/* Ready Production Plans picker */}
            {readyPlanOptions.length > 0 && (
              <div className="alert alert-light border border-primary-subtle rounded-3 p-3 mb-3">
                <div className="d-flex align-items-center justify-content-between mb-2">
                  <div className="d-flex align-items-center gap-2">
                    <span className="badge bg-primary">Ready Plans</span>
                    <span className="fw-semibold small text-dark">
                      Dispatch Finished Goods from Production Plan ({readyPlanOptions.length} available)
                    </span>
                  </div>
                </div>
                <div className="row g-2 align-items-center">
                  <div className="col-md-5">
                    <select
                      className="form-select form-select-sm"
                      value={selectedPlanIndex}
                      onChange={(e) => {
                        setSelectedPlanIndex(e.target.value);
                        setSelectedBottleIndex(0);
                      }}
                    >
                      <option value="">-- Select Ready Plan Row --</option>
                      {readyPlanOptions.map((opt, idx) => (
                        <option key={opt.planId} value={idx}>
                          [{opt.planType === 'LacquerPlan' ? `Lacquer Process ${opt.process}` : 'Printing'}] {opt.productDescription} ({opt.pendingQty} pcs pending)
                        </option>
                      ))}
                    </select>
                  </div>
                  {selectedPlanIndex !== '' && readyPlanOptions[selectedPlanIndex] && (
                    <div className="col-md-4">
                      <select
                        className="form-select form-select-sm"
                        value={selectedBottleIndex}
                        onChange={(e) => setSelectedBottleIndex(e.target.value)}
                      >
                        {readyPlanOptions[selectedPlanIndex].bottles.map((b, bIdx) => (
                          <option key={b.bottleId || bIdx} value={bIdx}>
                            {b.bottleName} (Ready: {b.availBoxes} bxs + {b.availLoose} | BPB: {b.bottlePerBox})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {selectedPlanIndex !== '' && readyPlanOptions[selectedPlanIndex] && (
                    <div className="col-md-3">
                      <button
                        type="button"
                        className="btn btn-sm btn-outline-primary w-100"
                        onClick={() => {
                          const plan = readyPlanOptions[selectedPlanIndex];
                          const btl = plan.bottles[selectedBottleIndex] || plan.bottles[0];
                          addPlanGroup(plan, btl);
                        }}
                      >
                        <i className="bi bi-plus-lg me-1" /> Add Plan Line
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
            <div className="table-responsive shayona-challan-items-responsive" style={{ overflowX: 'auto', overflowY: 'visible' }}>
              <table className="table table-bordered align-middle mb-0 shayona-challan-items-table">
                <thead className="table-light text-center small text-uppercase">
                  <tr>
                    <th style={{ width: 45 }}>#</th>
                    <th style={{ width: 300 }}>Plain Bottle</th>
                    <th style={{ width: 135 }}>Material Code</th>
                    <th style={{ width: 230 }}>Variant / Shade</th>
                    <th style={{ minWidth: 260 }}>Description (Coating-Variant-Color)</th>
                    <th style={{ width: 190 }}>Box Details</th>
                    <th style={{ width: 90 }}>BottlePerBox</th>
                    <th style={{ width: 110 }}>Total Qty</th>
                    <th style={{ width: 55 }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {specGroups.map((group, gIdx) => {
                    const variantLines = withTrailingEmptyVariantLine(group.variantLines);
                    const numLines = variantLines.length;

                    return variantLines.map((line, lIdx) => (
                      <tr key={line.id || `${gIdx}-${lIdx}`}>
                        {/* Sr No (Spanning all variant lines of this spec) */}
                        {lIdx === 0 && (
                          <td
                            rowSpan={numLines}
                            className="text-center fw-bold text-muted align-top pt-3"
                            style={{ background: '#fdfdfe' }}
                          >
                            {gIdx + 1}
                          </td>
                        )}

                        {/* Plain Bottle Selection (Spanning all variant lines) */}
                        {lIdx === 0 && (
                          <td
                            rowSpan={numLines}
                            className="align-top"
                            style={{ background: '#fdfdfe' }}
                          >
                            <ChallanProductSelector
                              level="plainBottle"
                              companyId={companyId}
                              value={group.plainBottleId || ''}
                              legacyLabel={group.plainBottle || group.title}
                              onChange={(selected) => handleBottleSelect(gIdx, selected)}
                              placeholder="-- Select Plain Bottle --"
                            />
                            {specGroups.length > 1 && (
                              <button
                                type="button"
                                className="btn btn-xs btn-outline-danger mt-2 w-100 py-1"
                                style={{ fontSize: 11, borderRadius: 6 }}
                                onClick={() => removeSpecGroup(gIdx)}
                                title="Delete this entire Plain Bottle block"
                              >
                                <i className="bi bi-trash me-1" /> Remove Bottle
                              </button>
                            )}
                          </td>
                        )}

                        {/* Material Code */}
                        <td>
                          <input
                            type="text"
                            className="form-control font-monospace fw-bold"
                            placeholder="e.g. 82003708"
                            value={line.materialCode || ''}
                            onChange={(e) =>
                              handleVariantLineChange(gIdx, lIdx, 'materialCode', e.target.value)
                            }
                            title="Material Code (e.g. 82003708 for Shreno)"
                            style={{ height: 38, fontSize: 13, borderRadius: 8 }}
                          />
                        </td>

                        <td>
                          <ChallanProductSelector
                            level="variant"
                            companyId={companyId}
                            plainBottleId={group.plainBottleId}
                            value={line.variantId}
                            legacyLabel={line.description}
                            onChange={(selected) => handleVariantSelect(gIdx, lIdx, selected)}
                          />
                        </td>

                        {/* Description (Coating shade-Variant name-Text color) */}
                        <td>
                          <input
                            type="text"
                            className="form-control text-uppercase fw-semibold"
                            placeholder="e.g. PLAIN-DRAMA QUEEN-ROSE GOLD FOIL"
                            value={line.description}
                            onChange={(e) =>
                              handleVariantLineChange(gIdx, lIdx, 'description', e.target.value)
                            }
                            required={Boolean(line.variantId)}
                            style={{ height: 38, fontSize: 13, borderRadius: 8 }}
                          />
                        </td>

                        {/* Box Details (Multiple based on variant) */}
                        <td>
                          <div className="d-flex flex-column gap-1">
                            {Array.isArray(line.bottleLines) && line.bottleLines.length > 1 ? (
                              <BottleSubRowsEditor
                                bottleLines={line.bottleLines}
                                onChange={(subIdx, field, val) =>
                                  setSpecGroups((prev) => updateBottleSubRow(prev, gIdx, lIdx, subIdx, field, val))
                                }
                              />
                            ) : (
                              <>
                            <div className="d-flex gap-1 align-items-center">
                              <input
                                type="number"
                                className="form-control text-center"
                                placeholder="Full"
                                value={line.fullBox}
                                onChange={(e) =>
                                  handleVariantLineChange(gIdx, lIdx, 'fullBox', e.target.value)
                                }
                                title="Full Boxes (e.g. 60)"
                                style={{ width: '50%', height: 38, fontSize: 13, borderRadius: 8 }}
                              />
                              <span className="small text-muted fw-bold">+</span>
                              <input
                                type="number"
                                className="form-control text-center"
                                placeholder="Loose"
                                value={line.looseQty}
                                onChange={(e) =>
                                  handleVariantLineChange(gIdx, lIdx, 'looseQty', e.target.value)
                                }
                                title="Loose Pieces (e.g. 28)"
                                style={{ width: '50%', height: 38, fontSize: 13, borderRadius: 8 }}
                              />
                            </div>
                            {(() => {
                              const effAvail = getEffectiveLineAvailability(specGroups, gIdx, lIdx);
                              const showCappedMessage = line.cappedMessage || (effAvail && (Number(line.fullBox || 0) > effAvail.availableBoxes || Number(line.looseQty || 0) > effAvail.availableLoose) ? `Only ${effAvail.availableBoxes} boxes + ${effAvail.availableLoose} available for ${effAvail.bottleName}` : null);

                              return (
                                <>
                                  {effAvail && (
                                    <div className="small text-muted text-center" style={{ fontSize: 11 }}>
                                      Available: {effAvail.availableBoxes} boxes + {effAvail.availableLoose} loose ({Number(effAvail.availablePieces).toLocaleString()} pcs)
                                    </div>
                                  )}
                                  {showCappedMessage && (
                                    <div className="badge bg-danger-subtle text-danger border border-danger text-wrap text-start mt-1 p-1 d-block" style={{ fontSize: 11, whiteSpace: 'normal' }}>
                                      <i className="bi bi-exclamation-triangle-fill me-1" />
                                      {showCappedMessage}
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                              </>
                            )}
                            {line.box && (
                              <div
                                className="font-monospace text-primary fw-bold text-center"
                                style={{ fontSize: 12, marginTop: 2 }}
                              >
                                {line.box}
                              </div>
                            )}
                          </div>
                        </td>

                        {lIdx === 0 && (
                          <td rowSpan={numLines}>
                            {Array.isArray(line.bottleLines) && line.bottleLines.length > 1 ? (
                              <div className="d-flex flex-column gap-1 align-items-center">
                                {line.bottleLines.map((sr, srIdx) => (
                                  <input
                                    key={srIdx}
                                    type="number"
                                    className="form-control text-center font-monospace bg-light"
                                    value={sr.bottlePerBox || ''}
                                    readOnly
                                    title={`${sr.bottleName || 'Bottle'} BPB`}
                                    style={{ height: 34, fontSize: 13, borderRadius: 8 }}
                                  />
                                ))}
                              </div>
                            ) : (
                              <input
                                type="number"
                                className="form-control text-center font-monospace"
                                placeholder="42"
                                value={line.unit}
                                onChange={(e) => handleGroupUnitChange(gIdx, e.target.value)}
                                title="BottlePerBox for this plain bottle group"
                                required={Boolean(group.plainBottle || line.description)}
                                style={{ height: 38, fontSize: 13, borderRadius: 8 }}
                              />
                            )}
                          </td>
                        )}

                        {/* Total Quantity (Per variant line) */}
                        <td>
                          <input
                            type="number"
                            className="form-control text-center font-monospace fw-bold bg-light"
                            value={line.total}
                            readOnly
                            title="Auto calculated: (Full Box * Unit) + Loose"
                            style={{ height: 38, fontSize: 14, borderRadius: 8 }}
                          />
                        </td>

                        {/* Action (Delete variant line) */}
                        <td className="text-center">
                          <button
                            type="button"
                            className="btn btn-sm btn-outline-danger border-0 rounded-3 shadow-none p-2"
                            onClick={() => removeVariantLine(gIdx, lIdx)}
                            disabled={!line.variantId && !line.description}
                            title="Remove this line"
                          >
                            <i className="bi bi-trash fs-6" />
                          </button>
                        </td>
                      </tr>
                    ));
                  })}
                </tbody>
                <tfoot className="table-light fw-bold">
                  <tr>
                    <td colSpan={5} className="text-end pe-3 text-uppercase">
                      TOTAL
                    </td>
                    <td className="text-center font-monospace fs-6 text-primary">{totalBoxes}</td>
                    <td className="text-center text-muted">-</td>
                    <td className="text-center font-monospace fs-6 text-success">
                      {totalQuantity.toLocaleString()}
                    </td>
                    <td></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        </div>

        {/* Section 4: Checks & Submission */}
        <div className="card border border-light-subtle shadow-sm rounded-3 mb-4 bg-white">
          <div className="card-header bg-white p-3 border-bottom">
            <h6 className="fw-bold text-dark mb-0">4. Checks &amp; Submission</h6>
          </div>
          <div className="card-body p-4">
            <div className="row g-3 align-items-center">
              <div className="col-md-6">
                <label className="form-label small fw-600 text-muted">Checked By</label>
                <input
                  type="text"
                  className="form-control custom-input-field"
                  value={checkedBy}
                  onChange={(e) => setCheckedBy(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>

              <div className="col-md-6">
                <label className="form-label small fw-600 text-muted">Remarks</label>
                <input
                  type="text"
                  className="form-control custom-input-field"
                  value={remarks}
                  onChange={(e) => setRemarks(e.target.value)}
                  style={{ borderRadius: 12 }}
                />
              </div>
            </div>

            <div className="d-flex gap-2 mt-4 user-form-actions border-top pt-4">
              <button
                type="submit"
                className="btn-accent px-5 py-3 flex-grow-1"
                disabled={loading}
              >
                {loading ? 'Saving...' : 'Update Delivery Challan'}
              </button>
              <button
                type="button"
                onClick={() => navigate('/delivery-challan/shayoona')}
                className="btn-ghost px-5 py-3 text-decoration-none text-center"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
