import { useState, lazy, Suspense } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useSelector, useDispatch } from 'react-redux';
import { logoutUser } from './redux/slices/loginSlice';
import { AbilityContext } from './context/AbilityContext';
import { defineAbilitiesFor } from './abilities';

import Sidebar from './components/Sidebar';
import Topbar from './components/Topbar';
const Login = lazy(() => import('./pages/system/Login'));
const Dashboard = lazy(() => import('./pages/system/Dashboard'));
const Users = lazy(() => import('./pages/Users/Users'));
const AddUser = lazy(() => import('./pages/Users/AddUser'));
const EditUser = lazy(() => import('./pages/Users/EditUser'));
const UserDetail = lazy(() => import('./pages/Users/UserDetail'));
const Companies = lazy(() => import('./pages/Company/Companies'));
const AddCompany = lazy(() => import('./pages/Company/AddCompany'));
const EditCompany = lazy(() => import('./pages/Company/EditCompany'));
const CompanyAddresses = lazy(() => import('./pages/CompanyAddress/CompanyAddresses'));
const AddCompanyAddress = lazy(() => import('./pages/CompanyAddress/AddCompanyAddress'));
const EditCompanyAddress = lazy(() => import('./pages/CompanyAddress/EditCompanyAddress'));
const Brands = lazy(() => import('./pages/Brands/Brands'));
const AddBrand = lazy(() => import('./pages/Brands/AddBrand'));
const EditBrand = lazy(() => import('./pages/Brands/EditBrand'));
const Operators = lazy(() => import('./pages/Operator/Operators'));
const AddOperator = lazy(() => import('./pages/Operator/AddOperator'));
const EditOperator = lazy(() => import('./pages/Operator/EditOperator'));
const Shifts = lazy(() => import('./pages/Shift/Shifts'));
const AddShift = lazy(() => import('./pages/Shift/AddShift'));
const EditShift = lazy(() => import('./pages/Shift/EditShift'));
const Units = lazy(() => import('./pages/units/Units'));
const AddUnit = lazy(() => import('./pages/units/AddUnit'));
const EditUnit = lazy(() => import('./pages/units/EditUnit'));
const BottleSpecs = lazy(() => import('./pages/BottleSpec/BottleSpecs'));
const AddBottleSpec = lazy(() => import('./pages/BottleSpec/AddBottleSpec'));
const EditBottleSpec = lazy(() => import('./pages/BottleSpec/EditBottleSpec'));
const BottleSpecDetail = lazy(() => import('./pages/BottleSpec/BottleSpecDetail'));
const Variants = lazy(() => import('./pages/variant/Variants'));
const AddVariant = lazy(() => import('./pages/variant/AddVariant'));
const EditVariant = lazy(() => import('./pages/variant/EditVariant'));
const VariantDetail = lazy(() => import('./pages/variant/VariantDetail'));
const Formulas = lazy(() => import('./pages/Formula/Formulas'));
const AddFormula = lazy(() => import('./pages/Formula/AddFormula'));
const EditFormula = lazy(() => import('./pages/Formula/EditFormula'));
const ViewFormula = lazy(() => import('./pages/Formula/ViewFormula'));
const SgLabels = lazy(() => import('./pages/SgLabel/SgLabels'));
const AddSgLabel = lazy(() => import('./pages/SgLabel/AddSgLabel'));
const EditSgLabel = lazy(() => import('./pages/SgLabel/EditSgLabel'));
const SgLabelTwoList = lazy(() => import('./pages/SgLabelTwo/SgLabelTwoList'));
const AddSgLabelTwo = lazy(() => import('./pages/SgLabelTwo/AddSgLabelTwo'));
const EditSgLabelTwo = lazy(() => import('./pages/SgLabelTwo/EditSgLabelTwo'));
const ViewSgLabelTwo = lazy(() => import('./pages/SgLabelTwo/ViewSgLabelTwo'));
const RawMaterials = lazy(() => import('./pages/RawMaterial/RawMaterials'));
const AddRawMaterial = lazy(() => import('./pages/RawMaterial/AddRawMaterial'));
const EditRawMaterial = lazy(() => import('./pages/RawMaterial/EditRawMaterial'));
const ViewRawMaterial = lazy(() => import('./pages/RawMaterial/ViewRawMaterial'));
const StockSummary = lazy(() => import('./pages/StockEntry/StockSummary'));
const StockInvoices = lazy(() => import('./pages/StockEntry/StockInvoices'));
const MaterialHistory = lazy(() => import('./pages/StockEntry/MaterialHistory'));
const AddStockIn = lazy(() => import('./pages/StockEntry/AddStockIn'));
const ViewStockIn = lazy(() => import('./pages/StockEntry/ViewStockIn'));
const EditStockIn = lazy(() => import('./pages/StockEntry/EditStockIn'));
const Connections = lazy(() => import('./pages/Connections/Connections'));
const IncomingCompanies = lazy(() => import('./pages/Incoming/IncomingCompanies'));
const IncomingList = lazy(() => import('./pages/Incoming/IncomingList'));
const AddIncoming = lazy(() => import('./pages/Incoming/AddIncoming'));
const EditIncoming = lazy(() => import('./pages/Incoming/EditIncoming'));
const ViewIncoming = lazy(() => import('./pages/Incoming/ViewIncoming'));
const ShrenoIncomingList = lazy(() => import('./pages/ShrenoIncoming/ShrenoIncomingList'));
const AddShrenoIncoming = lazy(() => import('./pages/ShrenoIncoming/AddShrenoIncoming'));
const EditShrenoIncoming = lazy(() => import('./pages/ShrenoIncoming/EditShrenoIncoming'));
const ViewShrenoIncoming = lazy(() => import('./pages/ShrenoIncoming/ViewShrenoIncoming'));
const ItemTypes = lazy(() => import('./pages/ItemType/ItemTypes'));
const AddItemType = lazy(() => import('./pages/ItemType/AddItemType'));
const EditItemType = lazy(() => import('./pages/ItemType/EditItemType'));
const LacquerPlan = lazy(() => import('./pages/LacquerPlan/LacquerPlan'));
const AddLacquerPlan = lazy(() => import('./pages/LacquerPlan/AddLacquerPlan'));
const EditLacquerPlan = lazy(() => import('./pages/LacquerPlan/EditLacquerPlan'));
const ViewLacquerPlan = lazy(() => import('./pages/LacquerPlan/ViewLacquerPlan'));
const PrintingPlan = lazy(() => import('./pages/PrintingPlan/PrintingPlan'));
const AddPrintingPlan = lazy(() => import('./pages/PrintingPlan/AddPrintingPlan'));
const EditPrintingPlan = lazy(() => import('./pages/PrintingPlan/EditPrintingPlan'));
const ViewPrintingPlan = lazy(() => import('./pages/PrintingPlan/ViewPrintingPlan'));
const DispatchCompanies = lazy(() => import('./pages/Dispatch/DispatchCompanies'));
const DispatchList = lazy(() => import('./pages/Dispatch/DispatchList'));
const AddDispatch = lazy(() => import('./pages/Dispatch/AddDispatch'));
const EditDispatch = lazy(() => import('./pages/Dispatch/EditDispatch'));
const ViewDispatch = lazy(() => import('./pages/Dispatch/ViewDispatch'));
const ReadyToDispatchCompanies = lazy(() => import('./pages/ReadyToDispatch/ReadyToDispatchCompanies'));
const ReadyToDispatchList = lazy(() => import('./pages/ReadyToDispatch/ReadyToDispatchList'));
const AddReadyToDispatch = lazy(() => import('./pages/ReadyToDispatch/AddReadyToDispatch'));
const EditReadyToDispatch = lazy(() => import('./pages/ReadyToDispatch/EditReadyToDispatch'));
const ViewReadyToDispatch = lazy(() => import('./pages/ReadyToDispatch/ViewReadyToDispatch'));
const ShayonaChallanList = lazy(() => import('./pages/DeliveryChallan/Shayona/ShayonaChallanList'));
const AddShayonaChallan = lazy(() => import('./pages/DeliveryChallan/Shayona/AddShayonaChallan'));
const EditShayonaChallan = lazy(() => import('./pages/DeliveryChallan/Shayona/EditShayonaChallan'));
const ViewShayonaChallan = lazy(() => import('./pages/DeliveryChallan/Shayona/ViewShayonaChallan'));
const McnoreChallanList = lazy(() => import('./pages/DeliveryChallan/Mcnore/McnoreChallanList'));
const AddMcnoreChallan = lazy(() => import('./pages/DeliveryChallan/Mcnore/AddMcnoreChallan'));
const EditMcnoreChallan = lazy(() => import('./pages/DeliveryChallan/Mcnore/EditMcnoreChallan'));
const ViewMcnoreChallan = lazy(() => import('./pages/DeliveryChallan/Mcnore/ViewMcnoreChallan'));
const ShernoChallanList = lazy(() => import('./pages/DeliveryChallan/Sherno/ShernoChallanList'));
const AddShernoChallan = lazy(() => import('./pages/DeliveryChallan/Sherno/AddShernoChallan'));
const EditShernoChallan = lazy(() => import('./pages/DeliveryChallan/Sherno/EditShernoChallan'));
const ViewShernoChallan = lazy(() => import('./pages/DeliveryChallan/Sherno/ViewShernoChallan'));
const BottlePerBoxes = lazy(() => import('./pages/BottlePerBox/BottlePerBoxes'));
const AddBottlePerBox = lazy(() => import('./pages/BottlePerBox/AddBottlePerBox'));
const EditBottlePerBox = lazy(() => import('./pages/BottlePerBox/EditBottlePerBox'));
const Productions = lazy(() => import('./pages/Production/Productions'));
const Production = lazy(() => import('./pages/Production/Production'));
const AddProduction = lazy(() => import('./pages/Production/AddProduction'));
const EditProduction = lazy(() => import('./pages/Production/EditProduction'));
const ProductionDetail = lazy(() => import('./pages/Production/ProductionDetail'));
const CoatingProductions = lazy(() => import('./pages/CoatingProduction/CoatingProductions'));
const AddCoatingProduction = lazy(() => import('./pages/CoatingProduction/AddCoatingProduction'));
const EditCoatingProduction = lazy(() => import('./pages/CoatingProduction/EditCoatingProduction'));
const ViewCoatingProduction = lazy(() => import('./pages/CoatingProduction/ViewCoatingProduction'));
const CoatingSpecs = lazy(() => import('./pages/CoatingSpec/CoatingSpecs'));
const AddCoatingSpec = lazy(() => import('./pages/CoatingSpec/AddCoatingSpec'));
const EditCoatingSpec = lazy(() => import('./pages/CoatingSpec/EditCoatingSpec'));
const ViewCoatingSpec = lazy(() => import('./pages/CoatingSpec/ViewCoatingSpec'));
const PrintingTypes = lazy(() => import('./pages/PrintingTypes/PrintingTypes'));
const AddPrintingType = lazy(() => import('./pages/PrintingTypes/AddPrintingType'));
const EditPrintingType = lazy(() => import('./pages/PrintingTypes/EditPrintingType'));
const PrintingColors = lazy(() => import('./pages/PrintingColor/PrintingColors'));
const AddPrintingColor = lazy(() => import('./pages/PrintingColor/AddPrintingColor'));
const EditPrintingColor = lazy(() => import('./pages/PrintingColor/EditPrintingColor'));
const CoatingTypes = lazy(() => import('./pages/CoatingType/CoatingTypes'));
const AddCoatingType = lazy(() => import('./pages/CoatingType/AddCoatingType'));
const EditCoatingType = lazy(() => import('./pages/CoatingType/EditCoatingType'));
const RoleList = lazy(() => import('./pages/Roles&Permission/RoleList'));
const CreateRole = lazy(() => import('./pages/Roles&Permission/CreateRole'));
const PermissionList = lazy(() => import('./pages/Roles&Permission/PermissionList'));
const CreatePermission = lazy(() => import('./pages/Roles&Permission/CreatePermission'));
const Settings = lazy(() => import('./pages/system/Settings'));
const ChangePassword = lazy(() => import('./pages/system/ChangePassword'));
const Placeholder = lazy(() => import('./pages/system/Placeholder'));
const SummaryCompanies = lazy(() => import('./pages/Summary/SummaryCompanies'));
const CompanySummary = lazy(() => import('./pages/Summary/CompanySummary'));

import { FinancialYearProvider } from './context/FinancialYearContext';
import './App.css';

export default function App() {
  const [collapsed, setCollapsed] = useState(false);
  const dispatch = useDispatch();
  const { user } = useSelector((state) => state.auth);

  const ability = defineAbilitiesFor(user);

  if (!user) {
    return (
      <Suspense fallback={<div className="p-4 text-center text-muted">Loading...</div>}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </Suspense>
    );
  }

  return (
    <AbilityContext.Provider value={ability}>
      <FinancialYearProvider>
        <div className="admin-layout">
          <Sidebar collapsed={collapsed} onClose={() => setCollapsed(false)} />
          <div className={`main-content ${collapsed ? 'expanded' : ''}`}>
            <Topbar
              collapsed={collapsed}
              onToggle={() => setCollapsed(!collapsed)}
              onLogout={() => dispatch(logoutUser())}
            />
            <div className="page-wrapper p-4">
              <Suspense fallback={
                <div className="page-content">
                  <div className="page-header d-flex align-items-center justify-content-between mb-3 placeholder-glow">
                    <div>
                      <span className="placeholder col-4 rounded" style={{ width: '180px', height: '28px', display: 'block' }} />
                      <span className="placeholder col-6 rounded mt-2" style={{ width: '240px', height: '14px', display: 'block' }} />
                    </div>
                  </div>
                  <div className="dash-card mb-4">
                    <div className="dash-card-body p-3 border-bottom bg-white placeholder-glow d-flex gap-3">
                      <span className="placeholder col-2 rounded" style={{ height: '38px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '38px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '38px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '38px' }} />
                    </div>
                    <div className="progress" style={{ height: '3px', borderRadius: 0 }}>
                      <div className="progress-bar progress-bar-striped progress-bar-animated bg-primary" style={{ width: '100%' }} />
                    </div>
                    <div className="p-3 placeholder-glow">
                      {[...Array(6)].map((_, i) => (
                        <div key={i} className="d-flex gap-3 py-2 border-bottom">
                          <span className="placeholder col-2 rounded" style={{ height: '18px' }} />
                          <span className="placeholder col-3 rounded" style={{ height: '18px' }} />
                          <span className="placeholder col-2 rounded" style={{ height: '18px' }} />
                          <span className="placeholder col-3 rounded" style={{ height: '18px' }} />
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              }>
                <Routes>
                  <Route path="/" element={<Dashboard />} />
                  <Route path="/users" element={<Users />} />
                  <Route path="/users/add" element={<AddUser />} />
                  <Route path="/users/edit/:id" element={<EditUser />} />
                  <Route path="/users/view/:id" element={<UserDetail />} />
                  <Route path="/companies" element={<Companies />} />
                  <Route path="/companies/add" element={<AddCompany />} />
                  <Route path="/companies/edit/:id" element={<EditCompany />} />
                  <Route path="/company-addresses" element={<CompanyAddresses />} />
                  <Route path="/company-addresses/add" element={<AddCompanyAddress />} />
                  <Route path="/company-addresses/edit/:id" element={<EditCompanyAddress />} />
                  <Route path="/brands" element={<Brands />} />
                  <Route path="/brands/add" element={<AddBrand />} />
                  <Route path="/brands/edit/:id" element={<EditBrand />} />
                  <Route path="/operators" element={<Operators />} />
                  <Route path="/operators/add" element={<AddOperator />} />
                  <Route path="/operators/edit/:id" element={<EditOperator />} />
                  <Route path="/shifts" element={<Shifts />} />
                  <Route path="/shifts/add" element={<AddShift />} />
                  <Route path="/shifts/edit/:id" element={<EditShift />} />
                  <Route path="/units" element={<Units />} />
                  <Route path="/units/add" element={<AddUnit />} />
                  <Route path="/units/edit/:id" element={<EditUnit />} />
                  <Route path="/bottle-specs" element={<BottleSpecs />} />
                  <Route path="/bottle-specs/add" element={<AddBottleSpec />} />
                  <Route path="/bottle-specs/edit/:id" element={<EditBottleSpec />} />
                  <Route path="/bottle-specs/view/:id" element={<BottleSpecDetail />} />
                  <Route path="/variants" element={<Variants />} />
                  <Route path="/variants/add" element={<AddVariant />} />
                  <Route path="/variants/edit/:id" element={<EditVariant />} />
                  <Route path="/variants/view/:id" element={<VariantDetail />} />
                  <Route path="/formulas" element={<Formulas />} />
                  <Route path="/formulas/add" element={<AddFormula />} />
                  <Route path="/formulas/edit/:id" element={<EditFormula />} />
                  <Route path="/formulas/view/:id" element={<ViewFormula />} />
                  <Route path="/sg-labels" element={<SgLabels />} />
                  <Route path="/sg-labels/add" element={<AddSgLabel />} />
                  <Route path="/sg-labels/edit/:id" element={<EditSgLabel />} />
                  <Route path="/sg-labels-2" element={<SgLabelTwoList />} />
                  <Route path="/sg-labels-2/add" element={<AddSgLabelTwo />} />
                  <Route path="/sg-labels-2/edit/:id" element={<EditSgLabelTwo />} />
                  <Route path="/sg-labels-2/view/:id" element={<ViewSgLabelTwo />} />
                  <Route path="/raw-materials" element={<RawMaterials />} />
                  <Route path="/raw-materials/add" element={<AddRawMaterial />} />
                  <Route path="/raw-materials/edit/:id" element={<EditRawMaterial />} />
                  <Route path="/raw-materials/view/:id" element={<ViewRawMaterial />} />
                  <Route path="/stock-summary" element={<StockSummary />} />
                  <Route path="/stock-invoices" element={<StockInvoices />} />
                  <Route path="/stock-history" element={<MaterialHistory />} />
                  <Route path="/stock-entries/add" element={<AddStockIn />} />
                  <Route path="/stock-entries/view/:id" element={<ViewStockIn />} />
                  <Route path="/stock-entries/edit/:id" element={<EditStockIn />} />

                  <Route path="/connections" element={<Connections />} />
                  <Route path="/incoming" element={<IncomingCompanies />} />
                  <Route path="/incoming/company/:companyId" element={<IncomingList />} />
                  <Route path="/incoming/add" element={<AddIncoming />} />
                  <Route path="/incoming/edit/:id" element={<EditIncoming />} />
                  <Route path="/incoming/view/:id" element={<ViewIncoming />} />

                  <Route path="/shreno-incoming" element={<ShrenoIncomingList />} />
                  <Route path="/shreno-incoming/add" element={<AddShrenoIncoming />} />
                  <Route path="/shreno-incoming/edit/:id" element={<EditShrenoIncoming />} />
                  <Route path="/shreno-incoming/view/:id" element={<ViewShrenoIncoming />} />

                  <Route path="/item-types" element={<ItemTypes />} />
                  <Route path="/item-types/add" element={<AddItemType />} />
                  <Route path="/item-types/edit/:id" element={<EditItemType />} />

                  <Route path="/lacquer-plan" element={<LacquerPlan />}>
                    <Route index element={null} />
                    <Route path="add" element={<AddLacquerPlan />} />
                    <Route path="edit/:id" element={<EditLacquerPlan />} />
                    <Route path="view/:id" element={<ViewLacquerPlan />} />
                  </Route>

                  <Route path="/printing-plan" element={<PrintingPlan />}>
                    <Route index element={null} />
                    <Route path="add" element={<AddPrintingPlan />} />
                    <Route path="edit/:id" element={<EditPrintingPlan />} />
                    <Route path="view/:id" element={<ViewPrintingPlan />} />
                  </Route>

                  <Route path="/dispatch" element={<DispatchCompanies />} />
                  <Route path="/dispatch/company/:companyId" element={<DispatchList />} />
                  <Route path="/dispatch/add" element={<AddDispatch />} />
                  <Route path="/dispatch/edit/:id" element={<EditDispatch />} />
                  <Route path="/dispatch/view/:id" element={<ViewDispatch />} />

                  <Route path="/ready-to-dispatch" element={<ReadyToDispatchCompanies />} />
                  <Route path="/ready-to-dispatch/company/:companyId" element={<ReadyToDispatchList />} />
                  <Route path="/ready-to-dispatch/add" element={<AddReadyToDispatch />} />
                  <Route path="/ready-to-dispatch/edit/:id" element={<EditReadyToDispatch />} />
                  <Route path="/ready-to-dispatch/view/:id" element={<ViewReadyToDispatch />} />

                  <Route path="/delivery-challan/shayoona" element={<ShayonaChallanList />} />
                  <Route path="/delivery-challan/shayoona/add" element={<AddShayonaChallan />} />
                  <Route path="/delivery-challan/shayoona/edit/:id" element={<EditShayonaChallan />} />
                  <Route path="/delivery-challan/shayoona/view/:id" element={<ViewShayonaChallan />} />

                  <Route path="/delivery-challan/mcnore" element={<McnoreChallanList />} />
                  <Route path="/delivery-challan/mcnore/add" element={<AddMcnoreChallan />} />
                  <Route path="/delivery-challan/mcnore/edit/:id" element={<EditMcnoreChallan />} />
                  <Route path="/delivery-challan/mcnore/view/:id" element={<ViewMcnoreChallan />} />

                  <Route path="/delivery-challan/sherno" element={<ShernoChallanList />} />
                  <Route path="/delivery-challan/sherno/add" element={<AddShernoChallan />} />
                  <Route path="/delivery-challan/sherno/edit/:id" element={<EditShernoChallan />} />
                  <Route path="/delivery-challan/sherno/view/:id" element={<ViewShernoChallan />} />

                  {/* <Route path="/gst" element={<GstList />} />
              <Route path="/gst/add" element={<AddGst />} />
              <Route path="/gst/edit/:id" element={<EditGst />} /> */}

                  <Route path="/summary" element={ability.can('read', 'summary') ? <SummaryCompanies /> : <Navigate to="/" replace />} />
                  <Route path="/summary/company/:companyId" element={ability.can('read', 'summary') ? <CompanySummary /> : <Navigate to="/" replace />} />

                  <Route path="/bottle-per-box" element={<BottlePerBoxes />} />
                  <Route path="/bottle-per-box/add" element={<AddBottlePerBox />} />
                  <Route path="/bottle-per-box/edit/:id" element={<EditBottlePerBox />} />

                  <Route path="/productions" element={<Productions />} />
                  <Route path="/production" element={<Production />} />
                  <Route path="/productions/add" element={<AddProduction />} />
                  <Route path="/productions/edit/:id" element={<EditProduction />} />
                  <Route path="/productions/view/:id" element={<ProductionDetail />} />
                  <Route path="/coating-productions/unit/:unit" element={<CoatingProductions />} />
                  <Route path="/coating-productions/add/unit/:unit" element={<AddCoatingProduction />} />
                  <Route path="/coating-productions/edit/:id" element={<EditCoatingProduction />} />
                  <Route path="/coating-productions/view/:id" element={<ViewCoatingProduction />} />
                  <Route path="/coating-specs" element={<CoatingSpecs />} />
                  <Route path="/coating-specs/add" element={<AddCoatingSpec />} />
                  <Route path="/coating-specs/edit/:id" element={<EditCoatingSpec />} />
                  <Route path="/coating-specs/view/:id" element={<ViewCoatingSpec />} />
                  <Route path="/printing-types" element={<PrintingTypes />} />
                  <Route path="/printing-types/add" element={<AddPrintingType />} />
                  <Route path="/printing-types/edit/:id" element={<EditPrintingType />} />
                  <Route path="/printing-colors" element={<PrintingColors />} />
                  <Route path="/printing-colors/add" element={<AddPrintingColor />} />
                  <Route path="/printing-colors/edit/:id" element={<EditPrintingColor />} />
                  <Route path="/coating-types" element={<CoatingTypes />} />
                  <Route path="/coating-types/add" element={<AddCoatingType />} />
                  <Route path="/coating-types/edit/:id" element={<EditCoatingType />} />
                  <Route path="/roles" element={<RoleList />} />
                  <Route path="/roles/create" element={<CreateRole />} />
                  <Route path="/roles/edit/:id" element={<CreateRole />} />
                  <Route path="/permissions" element={<PermissionList />} />
                  <Route path="/permissions/create" element={<CreatePermission />} />
                  <Route path="/permissions/edit/:id" element={<CreatePermission />} />
                  <Route path="/settings" element={<Settings />} />
                  <Route path="/change-password" element={<ChangePassword />} />
                  <Route path="/analytics" element={<Placeholder title="Analytics" icon="bi-bar-chart-line-fill" desc="Deep-dive analytics" />} />
                  <Route path="/reports" element={<Placeholder title="Reports" icon="bi-file-earmark-bar-graph-fill" desc="Generate and export reports" />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </div>
          </div>
        </div>
      </FinancialYearProvider>
    </AbilityContext.Provider>
  );
}
