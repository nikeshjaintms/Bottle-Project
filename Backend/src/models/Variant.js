const mongoose = require("mongoose");

const variantSchema = new mongoose.Schema({
  bottleSpecId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "BottleSpec",
    required: true
  },

  variantName: {
    type: String
  },


  variantSize: {
    type: String
  },

  materialCode: {
    type: String,
    trim: true,
    default: ''
  },

  coatingShade: {
    type: String,
    trim: true
  },

  image: {
    type: String
  },

  status: {
    type: Boolean,
    default: true
  },

  detectedTextColor: {
    type: String,
    default: "Not Detected"
  },
  isDeleted: {
    type: Boolean,
    default: false
  },
  isHiddenInSgLabel: {
    type: Boolean,
    default: false
  }

}, { timestamps: true });

variantSchema.index({ isDeleted: 1, createdAt: -1, _id: -1 });
variantSchema.index({ isDeleted: 1, status: 1, createdAt: -1, _id: -1 });
variantSchema.index({ isDeleted: 1, bottleSpecId: 1, createdAt: -1, _id: -1 });
variantSchema.index({ isDeleted: 1, variantName: 1 });

module.exports = mongoose.model("Variant", variantSchema);