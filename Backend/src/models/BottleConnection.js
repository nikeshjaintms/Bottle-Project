const mongoose = require("mongoose");

const bottleConnectionSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      default: ""
    },
    companyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Company",
      default: null,
      index: true
    },
    company: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    bottles: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "BottlePerBox",
        required: true
      }
    ],
    isDeleted: {
      type: Boolean,
      default: false,
      index: true
    },
    deletedAt: {
      type: Date,
      default: null
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User"
    }
  },
  {
    timestamps: true
  }
);

bottleConnectionSchema.index({ bottles: 1, isDeleted: 1 });

module.exports = mongoose.model("BottleConnection", bottleConnectionSchema);
