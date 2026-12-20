const express = require("express");
const router = express.Router();
const { adminProtect, requirePermission } = require("../middleware/adminAuth");
const CardGameDefinition = require("../models/CardGameDefinition");
const CardGameConfigVersion = require("../models/CardGameConfigVersion");
const CardMatch = require("../models/CardMatch");
const CardMatchAction = require("../models/CardMatchAction");
const CoupleGameProgress = require("../models/CoupleGameProgress");
const GameRewardLedger = require("../models/GameRewardLedger");
const AdminAuditLog = require("../models/AdminAuditLog");
const User = require("../models/User");
const { getCardEngine } = require("../games/cards/cardEngineRegistry");
const {
  ensureDefaultCardGamesSeeded,
  previewMatchPayout,
  createManualPointAdjustment,
} = require("../services/cardRewardService");

function validateDraftPayload(gameKey, draft) {
  const engine = getCardEngine(gameKey);
  if (!engine) {
    return { valid: false, errors: [`No engine registered for gameKey '${gameKey}'`] };
  }
  const errors = [];
  const rulesCheck = engine.validateRules(draft.rules || {});
  const rewardsCheck = engine.validateRewards(draft.rewardsConfig || {});
  const unlockCheck = engine.validateUnlockRules(draft.unlockRules || {});
  errors.push(...rulesCheck.errors, ...rewardsCheck.errors, ...unlockCheck.errors);

  if (draft.title !== undefined && String(draft.title).trim().length < 2) {
    errors.push("title must be at least 2 characters.");
  }
  if (draft.levelThresholds !== undefined) {
    if (!Array.isArray(draft.levelThresholds) || draft.levelThresholds.length < 2) {
      errors.push("levelThresholds must be an array with at least 2 values.");
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      ...draft,
      rules: rulesCheck.normalized,
      rewardsConfig: rewardsCheck.normalized,
      unlockRules: unlockCheck.normalized,
    },
  };
}

// GET /api/admin/card-games
router.get("/", adminProtect, async (req, res) => {
  try {
    await ensureDefaultCardGamesSeeded();
    const games = await CardGameDefinition.find().sort({ sortOrder: 1 }).lean();
    return res.json({ success: true, games });
  } catch (err) {
    console.error("GET /api/admin/card-games error:", err);
    return res.status(500).json({ success: false, message: "Failed to load card games" });
  }
});

// PUT /api/admin/card-games/:gameKey/draft
router.put("/:gameKey/draft", adminProtect, requirePermission("config.update"), async (req, res) => {
  try {
    const { gameKey } = req.params;
    const game = await CardGameDefinition.findOne({ key: gameKey });
    if (!game) return res.status(404).json({ success: false, message: "Card game not found" });

    const validation = validateDraftPayload(gameKey, req.body || {});
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    game.draft = {
      title: req.body.title ?? game.title,
      description: req.body.description ?? game.description,
      icon: req.body.icon ?? game.icon,
      category: req.body.category ?? game.category,
      enabled: typeof req.body.enabled === "boolean" ? req.body.enabled : game.enabled,
      lobbyVisible: typeof req.body.lobbyVisible === "boolean" ? req.body.lobbyVisible : game.lobbyVisible,
      sortOrder: Number.isInteger(req.body.sortOrder) ? req.body.sortOrder : game.sortOrder,
      rules: validation.normalized.rules,
      rewardsConfig: validation.normalized.rewardsConfig,
      unlockRules: validation.normalized.unlockRules,
      levelThresholds: Array.isArray(req.body.levelThresholds)
        ? req.body.levelThresholds.map(Number)
        : game.levelThresholds,
    };
    game.updatedBy = req.admin?.email || "admin";
    await game.save();

    return res.json({ success: true, message: "Draft saved", game });
  } catch (err) {
    console.error("PUT draft error:", err);
    return res.status(500).json({ success: false, message: "Failed to save draft" });
  }
});

// POST /api/admin/card-games/:gameKey/validate
router.post("/:gameKey/validate", adminProtect, async (req, res) => {
  try {
    const { gameKey } = req.params;
    const game = await CardGameDefinition.findOne({ key: gameKey }).lean();
    if (!game) return res.status(404).json({ success: false, message: "Card game not found" });

    const candidate = req.body && Object.keys(req.body).length > 0 ? req.body : game.draft || game;
    const validation = validateDraftPayload(gameKey, candidate);
    const publishedPreview = {
      win: previewMatchPayout(game.rewardsConfig, { outcome: "win", currentStreak: 0 }),
      streakWin: previewMatchPayout(game.rewardsConfig, { outcome: "win", currentStreak: 3 }),
      loss: previewMatchPayout(game.rewardsConfig, { outcome: "loss", currentStreak: 0 }),
    };
    const draftPreview = {
      win: previewMatchPayout(validation.normalized?.rewardsConfig || game.rewardsConfig, { outcome: "win", currentStreak: 0 }),
      streakWin: previewMatchPayout(validation.normalized?.rewardsConfig || game.rewardsConfig, { outcome: "win", currentStreak: 3 }),
      loss: previewMatchPayout(validation.normalized?.rewardsConfig || game.rewardsConfig, { outcome: "loss", currentStreak: 0 }),
    };

    return res.json({
      success: true,
      valid: validation.valid,
      errors: validation.errors,
      preview: { published: publishedPreview, draft: draftPreview },
    });
  } catch (err) {
    console.error("POST validate error:", err);
    return res.status(500).json({ success: false, message: "Validation failed" });
  }
});

// POST /api/admin/card-games/:gameKey/publish
router.post("/:gameKey/publish", adminProtect, requirePermission("config.update"), async (req, res) => {
  try {
    const { gameKey } = req.params;
    const { changelog = "Published card game configuration" } = req.body || {};
    const game = await CardGameDefinition.findOne({ key: gameKey });
    if (!game) return res.status(404).json({ success: false, message: "Card game not found" });

    const source = game.draft || req.body?.config || game;
    const validation = validateDraftPayload(gameKey, source);
    if (!validation.valid) {
      return res.status(400).json({ success: false, errors: validation.errors });
    }

    const oldSnapshot = {
      title: game.title,
      description: game.description,
      enabled: game.enabled,
      lobbyVisible: game.lobbyVisible,
      sortOrder: game.sortOrder,
      rules: game.rules,
      rewardsConfig: game.rewardsConfig,
      unlockRules: game.unlockRules,
      levelThresholds: game.levelThresholds,
    };

    const nextVersion = (game.configVersion || 0) + 1;
    game.title = source.title ?? game.title;
    game.description = source.description ?? game.description;
    game.icon = source.icon ?? game.icon;
    game.category = source.category ?? game.category;
    if (typeof source.enabled === "boolean") game.enabled = source.enabled;
    if (typeof source.lobbyVisible === "boolean") game.lobbyVisible = source.lobbyVisible;
    if (Number.isInteger(source.sortOrder)) game.sortOrder = source.sortOrder;
    game.rules = validation.normalized.rules;
    game.rewardsConfig = validation.normalized.rewardsConfig;
    game.unlockRules = validation.normalized.unlockRules;
    if (Array.isArray(source.levelThresholds)) game.levelThresholds = source.levelThresholds.map(Number);
    game.draft = null;
    game.configVersion = nextVersion;
    game.publishedAt = new Date();
    game.updatedBy = req.admin?.email || "admin";
    await game.save();

    await CardGameConfigVersion.updateMany({ gameKey }, { $set: { status: "archived" } });
    const newSnapshot = {
      title: game.title,
      description: game.description,
      enabled: game.enabled,
      lobbyVisible: game.lobbyVisible,
      sortOrder: game.sortOrder,
      rules: game.rules,
      rewardsConfig: game.rewardsConfig,
      unlockRules: game.unlockRules,
      levelThresholds: game.levelThresholds,
    };
    await CardGameConfigVersion.create({
      gameKey,
      version: nextVersion,
      status: "published",
      snapshot: newSnapshot,
      changelog,
      publishedBy: req.admin?.email || "admin",
      publishedAt: game.publishedAt,
    });

    await AdminAuditLog.create({
      adminId: req.admin?._id || null,
      adminEmail: req.admin?.email || "admin",
      action: "CARD_GAME_CONFIG_PUBLISHED",
      category: "card_games",
      details: { gameKey, version: nextVersion, changelog, oldSnapshot, newSnapshot },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    if (req.io) {
      req.io.emit("card:config_updated", { gameKey, version: nextVersion, updatedAt: game.publishedAt });
    }

    return res.json({ success: true, message: `Published v${nextVersion}`, game });
  } catch (err) {
    console.error("POST publish error:", err);
    return res.status(500).json({ success: false, message: "Failed to publish card game config" });
  }
});

// GET /api/admin/card-games/:gameKey/versions
router.get("/:gameKey/versions", adminProtect, async (req, res) => {
  try {
    const versions = await CardGameConfigVersion.find({ gameKey: req.params.gameKey })
      .sort({ version: -1 })
      .limit(50)
      .lean();
    return res.json({ success: true, versions });
  } catch (err) {
    console.error("GET versions error:", err);
    return res.status(500).json({ success: false, message: "Failed to load version history" });
  }
});

// POST /api/admin/card-games/:gameKey/rollback/:version
router.post("/:gameKey/rollback/:version", adminProtect, requirePermission("config.update"), async (req, res) => {
  try {
    const { gameKey } = req.params;
    const targetVersion = Number(req.params.version);
    const vDoc = await CardGameConfigVersion.findOne({ gameKey, version: targetVersion }).lean();
    if (!vDoc || !vDoc.snapshot) {
      return res.status(404).json({ success: false, message: "Version snapshot not found" });
    }
    const game = await CardGameDefinition.findOne({ key: gameKey });
    if (!game) return res.status(404).json({ success: false, message: "Card game not found" });

    Object.assign(game, vDoc.snapshot);
    game.draft = null;
    game.configVersion = targetVersion;
    game.publishedAt = new Date();
    game.updatedBy = `${req.admin?.email || "admin"} (rollback)`;
    await game.save();

    await CardGameConfigVersion.updateMany({ gameKey }, { $set: { status: "archived" } });
    await CardGameConfigVersion.updateOne(
      { gameKey, version: targetVersion },
      { $set: { status: "published", publishedAt: new Date() } }
    );

    await AdminAuditLog.create({
      adminId: req.admin?._id || null,
      adminEmail: req.admin?.email || "admin",
      action: "CARD_GAME_CONFIG_ROLLBACK",
      category: "card_games",
      details: { gameKey, targetVersion },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    if (req.io) {
      req.io.emit("card:config_updated", { gameKey, version: targetVersion, rollback: true });
    }

    return res.json({ success: true, message: `Rolled back to v${targetVersion}`, game });
  } catch (err) {
    console.error("POST rollback error:", err);
    return res.status(500).json({ success: false, message: "Failed to rollback config" });
  }
});

// GET /api/admin/card-games/points/ledger
router.get("/points/ledger", adminProtect, async (req, res) => {
  try {
    const { page = 1, limit = 30, pairId, userId, gameKey, rewardType } = req.query;
    const filter = {};
    if (pairId) filter.pairId = String(pairId);
    if (userId) filter.userId = String(userId);
    if (gameKey) filter.gameKey = String(gameKey);
    if (rewardType) filter.rewardType = String(rewardType);

    const p = Math.max(1, Number(page));
    const lim = Math.min(100, Math.max(1, Number(limit)));
    const [entries, total] = await Promise.all([
      GameRewardLedger.find(filter).sort({ createdAt: -1 }).skip((p - 1) * lim).limit(lim).lean(),
      GameRewardLedger.countDocuments(filter),
    ]);

    const userIds = new Set();
    entries.forEach((e) => {
      if (e.userId) userIds.add(String(e.userId));
      if (e.pairId && e.pairId.includes(":")) {
        e.pairId.split(":").forEach((id) => userIds.add(id));
      }
    });
    const users = await User.find({ _id: { $in: Array.from(userIds) } }, "username name email").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const enriched = entries.map((e) => {
      const u = uMap.get(String(e.userId));
      let pairNames = e.pairId;
      if (e.pairId && e.pairId.includes(":")) {
        const [a, b] = e.pairId.split(":");
        const ua = uMap.get(a);
        const ub = uMap.get(b);
        pairNames = `${ua?.name || ua?.username || a.slice(0, 6)} & ${ub?.name || ub?.username || b.slice(0, 6)}`;
      }
      return {
        ...e,
        userName: u?.name || u?.username || e.userId,
        pairNames,
      };
    });

    return res.json({
      success: true,
      entries: enriched,
      pagination: { page: p, limit: lim, total, totalPages: Math.ceil(total / lim) },
    });
  } catch (err) {
    console.error("GET points/ledger error:", err);
    return res.status(500).json({ success: false, message: "Failed to load points ledger" });
  }
});

// GET /api/admin/card-games/points/pairs
router.get("/points/pairs", adminProtect, async (req, res) => {
  try {
    const progress = await CoupleGameProgress.find().sort({ combinedEligiblePoints: -1 }).limit(100).lean();
    const userIds = new Set();
    progress.forEach((p) => {
      if (p.pairId && p.pairId.includes(":")) p.pairId.split(":").forEach((id) => userIds.add(id));
    });
    const users = await User.find({ _id: { $in: Array.from(userIds) } }, "username name email").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const pairs = progress.map((p) => {
      const [idA, idB] = (p.pairId || "").split(":");
      const ua = uMap.get(idA);
      const ub = uMap.get(idB);
      return {
        ...p,
        userA: ua || { _id: idA, username: "unknown", name: idA?.slice(0, 6) },
        userB: ub || { _id: idB, username: "unknown", name: idB?.slice(0, 6) },
        pairNames: `${ua?.name || ua?.username || idA?.slice(0, 6)} & ${ub?.name || ub?.username || idB?.slice(0, 6)}`,
      };
    });

    return res.json({ success: true, pairs });
  } catch (err) {
    console.error("GET points/pairs error:", err);
    return res.status(500).json({ success: false, message: "Failed to load pair summaries" });
  }
});

// POST /api/admin/card-games/points/adjust
router.post("/points/adjust", adminProtect, requirePermission("config.update"), async (req, res) => {
  try {
    const { pairId, userId, gameKey = "match_draw", points, reason } = req.body || {};
    const result = await createManualPointAdjustment({
      pairId,
      userId,
      gameKey,
      points: Number(points),
      reason,
      admin: req.admin,
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });
    return res.json({
      success: true,
      message: `Adjusted points by ${points}`,
      entry: result.entry,
      progress: result.progress,
    });
  } catch (err) {
    console.error("POST points/adjust error:", err);
    return res.status(400).json({ success: false, message: err.message || "Failed to adjust points" });
  }
});

// GET /api/admin/card-games/matches (never exposes privateStateByUserId or engineState)
router.get("/matches", adminProtect, async (req, res) => {
  try {
    const { gameKey, status, search, page = 1, limit = 25 } = req.query;
    const filter = {};
    if (gameKey) filter.gameKey = String(gameKey);
    if (status) filter.status = String(status);
    if (search) {
      const s = String(search).trim();
      filter.$or = [{ participantUserIds: s }, { pairId: { $regex: s, $options: "i" } }];
    }
    const p = Math.max(1, Number(page));
    const lim = Math.min(100, Math.max(1, Number(limit)));
    const [matches, total] = await Promise.all([
      CardMatch.find(filter)
        .select("-privateStateByUserId -engineState")
        .sort({ createdAt: -1 })
        .skip((p - 1) * lim)
        .limit(lim)
        .lean(),
      CardMatch.countDocuments(filter),
    ]);
    return res.json({
      success: true,
      matches,
      pagination: { page: p, limit: lim, total, totalPages: Math.ceil(total / lim) },
    });
  } catch (err) {
    console.error("GET matches error:", err);
    return res.status(500).json({ success: false, message: "Failed to load matches" });
  }
});

// GET /api/admin/card-games/matches/:matchId
router.get("/matches/:matchId", adminProtect, async (req, res) => {
  try {
    const match = await CardMatch.findById(req.params.matchId)
      .select("-privateStateByUserId -engineState")
      .lean();
    if (!match) return res.status(404).json({ success: false, message: "Match not found" });
    const actions = await CardMatchAction.find({ matchId: req.params.matchId })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, match, actions });
  } catch (err) {
    console.error("GET match detail error:", err);
    return res.status(500).json({ success: false, message: "Failed to load match details" });
  }
});

// POST /api/admin/card-games/matches/:matchId/invalidate
router.post("/matches/:matchId/invalidate", adminProtect, requirePermission("users.moderate"), async (req, res) => {
  try {
    const { reason } = req.body || {};
    if (!reason || String(reason).trim().length < 3) {
      return res.status(400).json({ success: false, message: "A reason is required to invalidate a match." });
    }
    const match = await CardMatch.findById(req.params.matchId);
    if (!match) return res.status(404).json({ success: false, message: "Match not found" });

    match.status = "invalidated";
    match.invalidatedReason = String(reason).trim();
    match.invalidatedBy = req.admin?.email || "admin";
    match.endedAt = match.endedAt || new Date();
    await match.save();

    await AdminAuditLog.create({
      adminId: req.admin?._id || null,
      adminEmail: req.admin?.email || "admin",
      action: "CARD_MATCH_INVALIDATED",
      category: "card_games",
      details: { matchId: String(match._id), reason: String(reason).trim() },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    if (req.io) {
      req.io.to(`card:${match._id}`).emit("card:match:expired", {
        matchId: String(match._id),
        status: "invalidated",
        reason: match.invalidatedReason,
      });
    }

    return res.json({ success: true, message: "Match invalidated", matchId: String(match._id) });
  } catch (err) {
    console.error("POST invalidate error:", err);
    return res.status(500).json({ success: false, message: "Failed to invalidate match" });
  }
});

module.exports = router;
