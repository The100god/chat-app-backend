const mongoose = require("mongoose");

const CardGameConfigVersionSchema = new mongoose.Schema({
  gameKey: { type: String, required: true, index: true },
  version: { type: Number, required: true },
  status: { type: String, enum: ["published", "archived"], default: "published" },
  snapshot: { type: mongoose.Schema.Types.Mixed, required: true },
  changelog: { type: String, default: "" },
  publishedBy: { type: String, default: "system" },
  publishedAt: { type: Date, default: Date.now },
});

CardGameConfigVersionSchema.index({ gameKey: 1, version: 1 }, { unique: true });

module.exports = mongoose.model("CardGameConfigVersion", CardGameConfigVersionSchema);
