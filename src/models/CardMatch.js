const mongoose = require("mongoose");

const CardMatchSchema = new mongoose.Schema(
  {
    gameKey: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ["waiting", "setup", "playing", "finished", "expired", "invalidated"],
      default: "waiting",
      index: true,
    },
    phase: { type: String, default: "waiting" },
    participantUserIds: {
      type: [String],
      required: true,
      validate: [(arr) => Array.isArray(arr) && arr.length >= 1 && arr.length <= 2, "Must have 1-2 participants"],
    },
    pairId: { type: String, required: true, index: true },
    hostUserId: { type: String, required: true },
    acceptedUserIds: { type: [String], default: [] },
    readyUserIds: { type: [String], default: [] },
    firstPlayerSelection: {
      type: String,
      enum: ["host", "guest", "random"],
      default: "host",
    },
    currentTurnUserId: { type: String, default: null },
    turnNumber: { type: Number, default: 0 },
    stateVersion: { type: Number, default: 0 },
    publicState: { type: mongoose.Schema.Types.Mixed, default: {} },
    // NEVER serialized wholesale; only explicitly selected server-side.
    privateStateByUserId: { type: mongoose.Schema.Types.Mixed, default: {}, select: false },
    engineState: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    configSnapshot: { type: mongoose.Schema.Types.Mixed, required: true },
    configVersion: { type: Number, default: 1 },
    winnerUserId: { type: String, default: null },
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    rewardsProcessed: { type: Boolean, default: false },
    rewardSummary: { type: mongoose.Schema.Types.Mixed, default: null },
    invalidatedReason: { type: String, default: null },
    invalidatedBy: { type: String, default: null },
    turnDeadlineAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    endedAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true }
);

CardMatchSchema.index({ pairId: 1, createdAt: -1 });
CardMatchSchema.index({ participantUserIds: 1, status: 1 });

module.exports = mongoose.model("CardMatch", CardMatchSchema);
