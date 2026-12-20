const mongoose = require("mongoose");

const CardGameDefinitionSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, trim: true, lowercase: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    icon: { type: String, default: "🃏" },
    category: { type: String, default: "cards" },
    enabled: { type: Boolean, default: true },
    lobbyVisible: { type: Boolean, default: true },
    sortOrder: { type: Number, default: 1 },
    rulesSchemaVersion: { type: Number, default: 1 },
    rules: { type: mongoose.Schema.Types.Mixed, required: true },
    rewardsConfig: { type: mongoose.Schema.Types.Mixed, required: true },
    unlockRules: { type: mongoose.Schema.Types.Mixed, required: true },
    levelThresholds: { type: [Number], default: [0, 100, 250, 450, 700, 1000] },
    draft: { type: mongoose.Schema.Types.Mixed, default: null },
    configVersion: { type: Number, default: 1 },
    publishedAt: { type: Date, default: Date.now },
    updatedBy: { type: String, default: "system" },
  },
  { timestamps: true }
);

module.exports = mongoose.model("CardGameDefinition", CardGameDefinitionSchema);
