const mongoose = require("mongoose");

const summaryStockEntrySchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ["plain_stock", "plain_rejection", "process_rejection", "colored_stock"],
      required: true,
      index: true,
    },
    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Variant",
      default: null,
      index: true,
    },
    coatingShade: {
      type: String,
      default: "",
      trim: true,
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox",
      required: false,
      default: null,
      index: true,
    },
    qty: {
      type: Number,
      required: true,
      min: 0,
    },
    allocatedQty: {
      type: Number,
      min: 0,
      default: null,
    },
    date: {
      type: Date,
      required: true,
      index: true,
    },
    remark: {
      type: String,
      default: "",
      trim: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    groupEntryId: {
      type: String,
      default: null,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
  },
  { timestamps: true }
);

summaryStockEntrySchema.index({ type: 1, companyId: 1, bottleId: 1, isDeleted: 1, date: -1, createdAt: -1 });

module.exports = mongoose.model("SummaryStockEntry", summaryStockEntrySchema);
