const mongoose = require("mongoose");

const shayonaUseSchema = new mongoose.Schema(
  {
    sourceCompanyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    targetCompanyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      required: true,
      index: true,
    },
    bottleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "BottlePerBox",
      required: true,
      index: true,
    },
    qty: {
      type: Number,
      required: true,
      min: 1,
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
    incomingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Incoming",
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ["pending", "active", "deleted"],
      default: "pending",
      index: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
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

shayonaUseSchema.index({ sourceCompanyId: 1, bottleId: 1, isDeleted: 1, date: -1, createdAt: -1 });

module.exports = mongoose.model("ShayonaUse", shayonaUseSchema);
