const mongoose = require("mongoose");

const openingStockSchema = new mongoose.Schema(
  {
    company: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox",
      required: true,
      index: true
    },
    canonicalPlainBottle: {
      type: String,
      trim: true,
      index: true
    },
    bottleName: {
      type: String,
      trim: true
    },
    qty: {
      type: Number,
      required: true,
      default: 0
    },
    asOfDate: {
      type: Date,
      required: true,
      index: true
    },
    sourceFileName: {
      type: String,
      trim: true
    },
    snapshot: {
      totalDispatch: { type: Number, default: 0 },
      coated: { type: Number, default: 0 },
      readyToDispatch: { type: Number, default: 0 },
      pendingOrders: { type: Number, default: 0 },
      shayonaUse: { type: Number, default: 0 },
      plainBottleAvailable: { type: Number, default: 0 },
      plainRejectionBroken: { type: Number, default: 0 },
      processRejectionBroken: { type: Number, default: 0 },
      totalIncoming: { type: Number, default: 0 },
      sample: { type: Number, default: 0 }
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true
    },
    replacedAt: {
      type: Date,
      default: null
    },
    replacedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    }
  },
  {
    timestamps: true
  }
);

openingStockSchema.index({ company: 1, bottleId: 1, isActive: 1 });
openingStockSchema.index({ company: 1, canonicalPlainBottle: 1, isActive: 1 });

module.exports = mongoose.model("OpeningStock", openingStockSchema);
