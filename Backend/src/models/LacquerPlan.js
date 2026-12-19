const mongoose = require("mongoose");

const lacquerPlanSchema = new mongoose.Schema({
  planDate: {
    type: Date,
    required: true
  },
  bottleName: {
    type: String,
    required: true
  },
  // Reference to BottlePerBox for plain bottle
  plainBottleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BottlePerBox",
    default: null
  },
  // Printing fields - fetched from BottleSpec based on plain bottle selection
  printingTypeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "PrintingType",
    default: null
  },
  printingColorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "PrintingColor",
    default: null
  },
  variantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Variant"
  },
  coatingShade: {
    type: String
  },
  // Deprecated: use coatingShade instead
  colour: {
    type: String
  },
  brandId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Brand"
  },
  brandName: {
    type: String
  },
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Company"
  },
  companyName: {
    type: String
  },
  variantName: {
    type: String
  },
  process: {
    type: String
  },
  orderQty: {
    type: Number
  },
  orderHistory: [{
    date: { type: Date, default: Date.now },
    originalOrder: Number,
    updatedOrder: Number,
    totalOrder: Number,
    notes: String,
    reason: String
  }],
  dispatchPendingQty: {
    type: Number,
    default: 0
  },
  // Deprecated: use dispatchPendingQty instead
  dispatchBalance: {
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
  boxQty: {
    type: Number
  },
  noOfBoxes: {
    type: Number
  },
  coatingCompletedQty: {
    type: Number,
    default: 0
  },
  stockCoatedQty: {
    type: Number
  },
  // Deprecated: use coatingCompletedQty instead
  coatedQty: {
    type: Number,
    default: 0
  },
  balanceToMake: {
    type: Number,
    default: 0
  },
  status: {
    type: Boolean,
    default: true
  },
  remarks: {
    type: String
  },
  plainStock: {
    type: Number
  },
  appliedStockDeduction: {
    type: Number,
    default: 0
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  groupKey: {
    type: String,
    index: true,
    default: null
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
  importGroupId: {
    type: String,
    default: null
  },
  importGroupIndex: {
    type: Number,
    default: null
  },
  importGroupSize: {
    type: Number,
    default: null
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
    ref: 'LacquerPlan',
    default: null
  },
  importedFromDate: {
    type: Date,
    default: null
  },
  stockWarningAcknowledged: {
    type: Boolean,
    default: false
  },
  acknowledgedAt: {
    type: Date,
    default: null
  },
  stockWarningDetails: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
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
  // Quantity entries history for Order Qty and Coating Completed Qty additions
  qtyEntries: [{
    type: {
      type: String
    },
    subType: String,
    qty: Number,
    rejectionQty: { type: Number, default: 0 },
    rejectionBoxes: { type: Number, default: 0 },
    rejectionLooseQty: { type: Number, default: 0 },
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
  readyBoxes: {
    type: Number,
    default: 0
  },
  looseQty: {
    type: Number,
    default: 0
  },
  orderQtyInitial: {
    type: Number,
    default: null
  },
  coatedQtyInitial: {
    type: Number,
    default: null
  },
  carriedFromCoatedQty: {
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
  // Production closure and status
  productionStatus: {
    type: String,
    enum: ['ACTIVE', 'CLOSED', 'COMPLETED'],
    default: 'ACTIVE'
  },
  isClosed: {
    type: Boolean,
    default: false
  },
  closedAt: {
    type: Date,
    default: null
  },
  closedBy: {
    type: String,
    default: null
  },
  cancelledQty: {
    type: Number,
    default: 0
  },
  // Soft removal flag: removed from active list, totals, paging
  isSoftRemoved: {
    type: Boolean,
    default: false
  },
  softRemovedAt: {
    type: Date,
    default: null
  },
  softRemovedBy: {
    type: String,
    default: null
  },
  // Split order archival flag: true for completed/dispatched portion of a split order
  isArchived: {
    type: Boolean,
    default: false
  },
  isSibling: {
    type: Boolean,
    default: false
  },
  siblingOf: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'LacquerPlan',
    default: null
  },
  // Production audit history for closure and split operations
  productionAudit: [{
    action: {
      type: String,
      enum: ['CLOSE_ENTIRE_ORDER', 'SPLIT_REMAINING_ORDER']
    },
    originalOrderQty: Number,
    quantityCoated: Number,
    quantitySentToReady: Number,
    quantityCancelledOrClosed: Number,
    quantityRemainingAfterSplit: Number,
    sourcePlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LacquerPlan'
    },
    dispatchedPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'LacquerPlan'
    },
    sheetId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ReadyToDispatch'
    },
    lineId: mongoose.Schema.Types.ObjectId,
    performedAt: {
      type: Date,
      default: Date.now
    },
    performedBy: String,
    performedByUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    notes: String
  }],
  shortfallQty: {
    type: Number,
    default: 0
  },
  paginationMeta: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  }
}, { timestamps: true });

// Indexes for lacquerplan queries with common filters
lacquerPlanSchema.index({ companyId: 1, isDeleted: 1, bottleName: 1 });
lacquerPlanSchema.index({ companyId: 1, planDate: -1, isDeleted: 1 });
lacquerPlanSchema.index({ coatingShade: 1, isDeleted: 1 });
lacquerPlanSchema.index({ planDate: 1, isDeleted: 1, isArchived: 1, isSoftRemoved: 1 });
lacquerPlanSchema.index({ coatingShade: 1, companyId: 1, planDate: 1, isDeleted: 1 });


module.exports = mongoose.model("LacquerPlan", lacquerPlanSchema);
