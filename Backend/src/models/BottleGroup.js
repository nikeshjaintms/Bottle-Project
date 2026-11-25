const mongoose = require("mongoose");

const bottleGroupSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      trim: true,
      default: ""
    },
    bottleIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "BottlePerBox",
        required: true
      }
    ],
    bottleNames: [
      {
        type: String,
        trim: true
      }
    ],
    isDeleted: {
      type: Boolean,
      default: false,
      index: true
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

bottleGroupSchema.index({ bottleIds: 1, isDeleted: 1 });

module.exports = mongoose.model("BottleGroup", bottleGroupSchema);
