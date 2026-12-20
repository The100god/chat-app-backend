const mongoose = require("mongoose");

/**
 * Append-only reward ledger. NO TTL — historical rows are never silently rewritten or deleted.
 * Corrections must be added as compensating `admin_adjustment` rows.
 */
const GameRewardLedgerSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  pairId: { type: String, required: true, index: true },
  gameKey: { type: String, required: true, index: true },
  matchId: { type: String, required: true, index: true },
  rewardType: {
    type: String,
    enum: ["participation", "win", "loss", "streak_bonus", "daily_bonus", "admin_adjustment"],
    required: true,
  },
  points: { type: Number, required: true },
  configVersion: { type: Number, default: 1 },
  idempotencyKey: { type: String, required: true, unique: true },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  createdAt: { type: Date, default: Date.now },
});

GameRewardLedgerSchema.index({ pairId: 1, createdAt: -1 });
GameRewardLedgerSchema.index({ userId: 1, createdAt: -1 });

module.exports = mongoose.model("GameRewardLedger", GameRewardLedgerSchema);
