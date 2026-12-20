const mongoose = require("mongoose");

const CardMatchActionSchema = new mongoose.Schema({
  matchId: { type: mongoose.Schema.Types.ObjectId, ref: "CardMatch", required: true, index: true },
  actionId: { type: String, required: true },
  actorUserId: { type: String, required: true },
  actionType: { type: String, required: true },
  summary: { type: mongoose.Schema.Types.Mixed, default: {} },
  stateVersionBefore: { type: Number, required: true },
  stateVersionAfter: { type: Number, required: true },
  createdAt: { type: Date, default: Date.now },
});

CardMatchActionSchema.index({ matchId: 1, actionId: 1 }, { unique: true });

module.exports = mongoose.model("CardMatchAction", CardMatchActionSchema);
