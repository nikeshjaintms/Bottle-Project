const mongoose = require("mongoose");

const printingPlanSchema = new mongoose.Schema({
  lacquerPlanId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "LacquerPlan",
    default: null
  },
  planDate: {
    type: Date,
    required: true
  },
  sourceGroupId: {
    type: String
  },
  groupId: {
    type: String,
    index: true,
    default: null
  },
  rowOrder: {
    type: Number,
    default: 1
  },
    bottleName: {
    // Adding this since it's the standard way we identify bottles in the UI alongside itemId
    type: String
  },
  itemId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BottleSpec"
  },
  plainBottleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BottlePerBox",
    default: null
  },
  bottleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BottlePerBox",
    default: null
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Company"
  },
  canonicalCompanyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Company",
    default: null
  },
  brandId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Brand"
  },
  brandName: {
    type: String
  },
  variantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Variant",
    default: null
  },
  coatingShade: {
    type: String
  },
  printingToBeDone: {
    type: String
  },
  printingVariant: {
    type: String
  },
  textColor: {
    type: String
  },
  plainBottleStock: {
    type: Number
  },
  importedStock: {
    type: Number,
    default: null
  },
  stockAdjustmentQty: {
    type: Number,
    default: null
  },
  orderQty: {
    type: Number
  },
  lacquerCoatingCompletedQty: {
    type: Number,
    default: 0
  },
  balanceToMake: {
    type: Number
  },
  boxQty: {
    type: Number
  },
  noOfBoxes: {
    type: Number
  },
  producedQty: {
    type: Number
  },
  qtyEntries: [{
    type: {
      type: String
    },
    subType: String,
    qty: Number,
    rejectionQty: { type: Number, default: 0 },
    rejectionSeparate: { type: Boolean, default: false },
    rejectionBoxes: { type: Number, default: 0 },
    rejectionLooseQty: { type: Number, default: 0 },
    bottlePerBox: { type: Number, default: null },
    at: { type: Date, default: Date.now },
    by: String,
    note: String,
    runningTotal: Number,
    stockAllocation: [{
      companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Company"
      },
      bottleId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "BottlePerBox"
      },
      qty: {
        type: Number,
        default: 0
      }
    }],
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox"
    },
    bottleName: {
      type: String,
      trim: true
    },
    isDeleted: { type: Boolean, default: false },
    deletedAt: Date,
    deletedBy: String
  }],
  bottleSplits: [{
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox"
    },
    bottleName: {
      type: String,
      trim: true
    },
    qty: {
      type: Number,
      default: 0
    },
    bottlePerBox: {
      type: Number,
      default: null
    },
    readyBoxes: {
      type: Number,
      default: null
    },
    looseQty: {
      type: Number,
      default: null
    }
  }],
  orderQtyInitial: {
    type: Number,
    default: null
  },
  producedQtyInitial: {
    type: Number,
    default: null
  },
  stockAllocationInitial: [{
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company"
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox"
    },
    qty: {
      type: Number,
      default: 0
    }
  }],
  dispatchBalance: {
    type: Number,
    default: 0
  },
  dispatchPendingQty: {
    type: Number,
    default: 0
  },
  soldQty: {
    type: Number,
    default: 0
  },
  manualSoldQty: {
    type: Number
  },
  manualPendingQty: {
    type: Number
  },
  manualBaseReadyQty: {
    type: Number
  },
  manualBaseReadyBreakdown: [{
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox",
      default: null
    },
    bottleName: {
      type: String,
      trim: true
    },
    readyQty: {
      type: Number,
      default: 0
    },
    splitQty: {
      type: Number,
      default: 0
    }
  }],
  soldQtyOverride: {
    type: Number,
    default: null
  },
  readyBoxes: {
    type: Number
  },
  looseQty: {
    type: Number,
    default: 0
  },
  showLooseQty: {
    type: Boolean,
    default: false
  },
  status: {
    type: Boolean,
    default: true
  },
  remarks: {
    type: String
  },
  process: {
    type: String,
    default: null
  },
  components: [{
    itemType: String,
    componentType: String,
    quantity: Number
  }],
  componentHeadersList: [String],
  isDeleted: {
    type: Boolean,
    default: false
  },
  appliedStockDeduction: {
    type: Number,
    default: 0
  },
  isEditedAfterImport: {
    type: Boolean,
    default: false
  },
  lastEditedAt: {
    type: Date,
    default: null
  },
  originalImportedValues: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  importedFromId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'PrintingPlan',
    default: null
  },
  importedFromDate: {
    type: Date,
    default: null
  },
  carriedProducedQty: {
    type: Number,
    default: 0
  },
  carriedFromProducedQty: {
    type: Number,
    default: 0
  },
  carriedStockAllocation: [{
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company"
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox"
    },
    bottleName: {
      type: String,
      trim: true
    },
    bottlePerBox: {
      type: Number,
      default: null
    },
    qty: {
      type: Number,
      default: 0
    }
  }],
  // Mark indicating row has been sent to Ready To Dispatch
  // Contains reference to the dispatch sheet and line, plus timestamp of send action
  readyToDispatch: {
    type: Object,
    default: null,
    properties: {
      sheetId: mongoose.Schema.Types.ObjectId,
      lineId: mongoose.Schema.Types.ObjectId,
      sentAt: Date
    }
  },
  sentToReadyQty: {
    type: Number,
    default: 0,
    min: 0
  },
  stockSources: [{
    type: mongoose.Schema.Types.Mixed
  }],
  stockAllocation: [{
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company"
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox"
    },
    bottleName: {
      type: String,
      trim: true
    },
    qty: {
      type: Number,
      default: 0
    },
    bottlePerBox: {
      type: Number,
      default: null
    }
  }],
  allocationShortfall: {
    type: Boolean,
    default: false
  },
  shortfallQty: {
    type: Number,
    default: 0
  },
  paginationMeta: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  }
}, { timestamps: true });

// Indexes for printingplan queries with common filters
printingPlanSchema.index({ companyId: 1, isDeleted: 1, bottleId: 1 });
printingPlanSchema.index({ companyId: 1, coatingShade: 1, isDeleted: 1 });
printingPlanSchema.index({ companyId: 1, createdAt: -1 });
printingPlanSchema.index({ planDate: 1, isDeleted: 1 });
printingPlanSchema.index({ companyId: 1, planDate: 1, isDeleted: 1 });
printingPlanSchema.index({ coatingShade: 1, companyId: 1, planDate: 1, isDeleted: 1 });

module.exports = mongoose.model("PrintingPlan", printingPlanSchema);
