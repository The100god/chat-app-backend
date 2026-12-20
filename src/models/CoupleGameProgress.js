const mongoose = require("mongoose");

const CoupleGameProgressSchema = new mongoose.Schema(
  {
    pairId: { type: String, required: true, index: true },
    gameKey: { type: String, required: true, index: true },
    combinedEligiblePoints: { type: Number, default: 0 },
    combinedWins: { type: Number, default: 0 },
    matchesPlayed: { type: Number, default: 0 },
    currentStreak: { type: Number, default: 0 },
    unlocked: { type: Boolean, default: true },
    level: { type: Number, default: 1 },
  },
  { timestamps: true }
);

CoupleGameProgressSchema.index({ pairId: 1, gameKey: 1 }, { unique: true });

module.exports = mongoose.model("CoupleGameProgress", CoupleGameProgressSchema);
