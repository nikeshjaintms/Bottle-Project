const mongoose = require("mongoose");

const companySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    unique: true
  },
  dispatchHeaderName: {
    type: String,
    default: null
  },
  status: {
    type: Boolean,
    default: true
  },
  isStockSupplier: {
    type: Boolean,
    default: false
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  stock_positions: {
    totalDispatch: {
      type: Number,
      default: 0
    },
    coated: {
      type: Number,
      default: 0
    },
    readyToDispatch: {
      type: Number,
      default: 0
    },
    pendingOrders: {
      type: Number,
      default: 0
    },
    shayonaUse: {
      type: Number,
      default: 0
    },
    plainBottleAvailable: {
      type: Number,
      default: 0
    },
    plainRejectionBroken: {
      type: Number,
      default: 0
    },
    processRejectionBroken: {
      type: Number,
      default: 0
    }
  },
  // Bottle-specific stock positions: { bottleId: { totalDispatch, coated, ... } }
  bottle_stock_positions: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  }
}, { timestamps: true });

module.exports = mongoose.model("Company", companySchema);
