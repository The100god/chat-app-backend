const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const User = require("../models/User");
const CardGameDefinition = require("../models/CardGameDefinition");
const CardMatch = require("../models/CardMatch");
const CardMatchAction = require("../models/CardMatchAction");
const CoupleGameProgress = require("../models/CoupleGameProgress");
const { getCardEngine } = require("../games/cards/cardEngineRegistry");
const {
  computeCanonicalPairId,
  ensureDefaultCardGamesSeeded,
  evaluateUnlockEligibility,
} = require("../services/cardRewardService");
const { getPublicConfigData, isFeatureEnabled } = require("../utils/configGuard");

async function verifyActivePartner(userId, partnerId) {
  if (!partnerId || String(userId) === String(partnerId)) return false;
  const user = await User.findById(userId).select("friends isSuspended").lean();
  if (!user || user.isSuspended) return false;
  return (user.friends || []).some((fid) => String(fid) === String(partnerId));
}

function sanitizeMatchForUser(matchDoc, userId) {
  const uid = String(userId);
  const privateMap = matchDoc.privateStateByUserId || {};
  return {
    matchId: String(matchDoc._id),
    gameKey: matchDoc.gameKey,
    status: matchDoc.status,
    phase: matchDoc.phase,
    participantUserIds: matchDoc.participantUserIds,
    hostUserId: matchDoc.hostUserId,
    acceptedUserIds: matchDoc.acceptedUserIds || [],
    readyUserIds: matchDoc.readyUserIds || [],
    firstPlayerSelection: matchDoc.firstPlayerSelection,
    currentTurnUserId: matchDoc.currentTurnUserId,
    turnNumber: matchDoc.turnNumber,
    stateVersion: matchDoc.stateVersion,
    publicState: matchDoc.publicState || {},
    privateState: privateMap[uid] || null,
    configVersion: matchDoc.configVersion,
    rulesSnapshot: matchDoc.configSnapshot?.rules || {},
    rewardsSnapshot: matchDoc.configSnapshot?.rewardsConfig || {},
    winnerUserId: matchDoc.winnerUserId,
    result: matchDoc.result,
    rewardSummary: matchDoc.rewardSummary,
    turnDeadlineAt: matchDoc.turnDeadlineAt,
    startedAt: matchDoc.startedAt,
    endedAt: matchDoc.endedAt,
    expiresAt: matchDoc.expiresAt,
  };
}

// GET /api/together/card-games?partnerId=...
router.get("/card-games", protect, async (req, res) => {
  try {
    await ensureDefaultCardGamesSeeded();
    const { partnerId } = req.query;
    const userId = String(req.user._id);

    const sysConfig = await getPublicConfigData();
    const hubEnabled = isFeatureEnabled(sysConfig?.features, "feature_together_hub");
    const pointLocksEnabled = isFeatureEnabled(sysConfig?.features, "feature_game_point_locks");

    const games = await CardGameDefinition.find({ lobbyVisible: true })
      .sort({ sortOrder: 1 })
      .lean();

    let pairProgress = [];
    let pairId = null;
    if (partnerId && (await verifyActivePartner(userId, partnerId))) {
      pairId = computeCanonicalPairId(userId, partnerId);
      pairProgress = await CoupleGameProgress.find({ pairId }).lean();
    }

    const enriched = games.map((g) => {
      const progress = pairProgress.find((p) => p.gameKey === g.key) || null;
      const unlocked = !pointLocksEnabled ? true : pairId ? evaluateUnlockEligibility(g, pairProgress) : true;
      return {
        key: g.key,
        title: g.title,
        description: g.description,
        icon: g.icon,
        category: g.category,
        enabled: hubEnabled && g.enabled,
        sortOrder: g.sortOrder,
        configVersion: g.configVersion,
        rules: g.rules,
        rewardsConfig: g.rewardsConfig,
        unlockRules: g.unlockRules,
        levelThresholds: g.levelThresholds,
        pairProgress: progress
          ? {
              combinedEligiblePoints: progress.combinedEligiblePoints,
              combinedWins: progress.combinedWins,
              matchesPlayed: progress.matchesPlayed,
              currentStreak: progress.currentStreak,
              level: progress.level,
              unlocked,
            }
          : {
              combinedEligiblePoints: 0,
              combinedWins: 0,
              matchesPlayed: 0,
              currentStreak: 0,
              level: 1,
              unlocked,
            },
      };
    });

    return res.json({ success: true, pairId, games: enriched });
  } catch (err) {
    console.error("GET /card-games error:", err);
    return res.status(500).json({ success: false, message: "Failed to load card games" });
  }
});

// GET /api/together/card-games/:gameKey
router.get("/card-games/:gameKey", protect, async (req, res) => {
  try {
    await ensureDefaultCardGamesSeeded();
    const g = await CardGameDefinition.findOne({ key: req.params.gameKey }).lean();
    if (!g) {
      return res.status(404).json({ success: false, message: "Card game not found" });
    }
    return res.json({
      success: true,
      game: {
        key: g.key,
        title: g.title,
        description: g.description,
        icon: g.icon,
        category: g.category,
        enabled: g.enabled,
        configVersion: g.configVersion,
        rules: g.rules,
        rewardsConfig: g.rewardsConfig,
        unlockRules: g.unlockRules,
        levelThresholds: g.levelThresholds,
      },
    });
  } catch (err) {
    console.error("GET /card-games/:gameKey error:", err);
    return res.status(500).json({ success: false, message: "Failed to load card game" });
  }
});

// POST /api/together/card-matches
router.post("/card-matches", protect, async (req, res) => {
  try {
    await ensureDefaultCardGamesSeeded();
    const hostId = String(req.user._id);
    const { gameKey = "match_draw", partnerId, firstPlayerSelection = "host" } = req.body || {};

    const sysConfig = await getPublicConfigData();
    if (!isFeatureEnabled(sysConfig?.features, "feature_together_hub")) {
      return res.status(403).json({
        success: false,
        code: "FEATURE_DISABLED",
        message: "Together Hub is currently disabled.",
      });
    }

    const engine = getCardEngine(gameKey);
    const gameDef = await CardGameDefinition.findOne({ key: gameKey }).lean();
    if (!engine || !gameDef || !gameDef.enabled) {
      return res.status(403).json({
        success: false,
        code: "FEATURE_DISABLED",
        message: "This card game is currently unavailable.",
      });
    }

    if (!partnerId || !(await verifyActivePartner(hostId, partnerId))) {
      return res.status(403).json({
        success: false,
        code: "NOT_PARTNER",
        message: "You can only start a card match with an active friend.",
      });
    }

    const pointLocksEnabled = isFeatureEnabled(sysConfig?.features, "feature_game_point_locks");
    const pairId = computeCanonicalPairId(hostId, partnerId);
    const pairProgress = await CoupleGameProgress.find({ pairId }).lean();
    if (pointLocksEnabled && !evaluateUnlockEligibility(gameDef, pairProgress)) {
      return res.status(403).json({
        success: false,
        code: "GAME_LOCKED",
        message: "This card game is locked for your pair. Earn more points or wins to unlock it.",
      });
    }

    const validFirst = ["host", "guest", "random"].includes(firstPlayerSelection)
      ? firstPlayerSelection
      : "host";
    const expiryMin = gameDef.rules?.matchExpiryMin || 30;
    const expiresAt = new Date(Date.now() + expiryMin * 60 * 1000);

    const match = await CardMatch.create({
      gameKey,
      status: "waiting",
      phase: "waiting",
      participantUserIds: [hostId, String(partnerId)],
      pairId,
      hostUserId: hostId,
      acceptedUserIds: [hostId],
      readyUserIds: [],
      firstPlayerSelection: validFirst,
      stateVersion: 1,
      publicState: { status: "waiting" },
      privateStateByUserId: {},
      configSnapshot: {
        title: gameDef.title,
        rules: gameDef.rules,
        rewardsConfig: gameDef.rewardsConfig,
        levelThresholds: gameDef.levelThresholds,
      },
      configVersion: gameDef.configVersion || 1,
      expiresAt,
    });

    const hostUser = await User.findById(hostId).select("username name profilePic").lean();
    if (req.io) {
      req.io.to(String(partnerId)).emit("card:match:created", {
        matchId: String(match._id),
        gameKey,
        gameTitle: gameDef.title,
        hostUserId: hostId,
        hostUsername: hostUser?.name || hostUser?.username || "Friend",
        hostProfilePic: hostUser?.profilePic || null,
      });
    }

    return res.status(201).json({
      success: true,
      match: sanitizeMatchForUser(match, hostId),
    });
  } catch (err) {
    console.error("POST /card-matches error:", err);
    return res.status(500).json({ success: false, message: "Failed to create card match" });
  }
});

// GET /api/together/card-matches/:matchId
router.get("/card-matches/:matchId", protect, async (req, res) => {
  try {
    const userId = String(req.user._id);
    const match = await CardMatch.findById(req.params.matchId).select("+privateStateByUserId").lean();
    if (!match) {
      return res.status(404).json({ success: false, message: "Match not found" });
    }
    if (!match.participantUserIds.map(String).includes(userId)) {
      return res.status(403).json({
        success: false,
        code: "NOT_PARTICIPANT",
        message: "You are not authorized to view this match.",
      });
    }
    return res.json({ success: true, match: sanitizeMatchForUser(match, userId) });
  } catch (err) {
    console.error("GET /card-matches/:matchId error:", err);
    return res.status(500).json({ success: false, message: "Failed to load match" });
  }
});

// POST /api/together/card-matches/:matchId/invite
router.post("/card-matches/:matchId/invite", protect, async (req, res) => {
  try {
    const userId = String(req.user._id);
    const match = await CardMatch.findById(req.params.matchId).lean();
    if (!match || !match.participantUserIds.map(String).includes(userId)) {
      return res.status(403).json({ success: false, code: "NOT_PARTICIPANT", message: "Not authorized" });
    }
    const partnerId = match.participantUserIds.find((id) => String(id) !== userId);
    const hostUser = await User.findById(userId).select("username name profilePic").lean();
    if (req.io && partnerId) {
      req.io.to(String(partnerId)).emit("card:match:created", {
        matchId: String(match._id),
        gameKey: match.gameKey,
        gameTitle: match.configSnapshot?.title || "Match & Draw",
        hostUserId: userId,
        hostUsername: hostUser?.name || hostUser?.username || "Friend",
        hostProfilePic: hostUser?.profilePic || null,
      });
    }
    return res.json({ success: true, message: "Invite sent" });
  } catch (err) {
    console.error("POST /card-matches/:matchId/invite error:", err);
    return res.status(500).json({ success: false, message: "Failed to send invite" });
  }
});

// POST /api/together/card-matches/:matchId/rematch
router.post("/card-matches/:matchId/rematch", protect, async (req, res) => {
  try {
    const userId = String(req.user._id);
    const prev = await CardMatch.findById(req.params.matchId).lean();
    if (!prev || !prev.participantUserIds.map(String).includes(userId)) {
      return res.status(403).json({ success: false, code: "NOT_PARTICIPANT", message: "Not authorized" });
    }
    if (prev.configSnapshot?.rules?.allowRematch === false) {
      return res.status(403).json({ success: false, message: "Rematch is disabled for this game." });
    }
    const cooldownSec = prev.configSnapshot?.rules?.rematchCooldownSec || 0;
    if (prev.endedAt && Date.now() - new Date(prev.endedAt).getTime() < cooldownSec * 1000) {
      return res.status(429).json({ success: false, message: `Please wait ${cooldownSec}s before rematching.` });
    }

    const gameDef = await CardGameDefinition.findOne({ key: prev.gameKey }).lean();
    if (!gameDef || !gameDef.enabled) {
      return res.status(403).json({ success: false, code: "FEATURE_DISABLED", message: "Game is disabled." });
    }

    const partnerId = prev.participantUserIds.find((id) => String(id) !== userId);
    const expiryMin = gameDef.rules?.matchExpiryMin || 30;
    const match = await CardMatch.create({
      gameKey: prev.gameKey,
      status: "setup",
      phase: "setup",
      participantUserIds: [userId, String(partnerId)],
      pairId: prev.pairId,
      hostUserId: userId,
      acceptedUserIds: [userId, String(partnerId)],
      readyUserIds: [],
      firstPlayerSelection: "host",
      stateVersion: 1,
      publicState: { status: "setup" },
      privateStateByUserId: {},
      configSnapshot: {
        title: gameDef.title,
        rules: gameDef.rules,
        rewardsConfig: gameDef.rewardsConfig,
        levelThresholds: gameDef.levelThresholds,
      },
      configVersion: gameDef.configVersion || 1,
      expiresAt: new Date(Date.now() + expiryMin * 60 * 1000),
    });

    if (req.io) {
      prev.participantUserIds.forEach((uid) => {
        req.io.to(String(uid)).emit("card:match:updated", sanitizeMatchForUser(match, uid));
      });
    }

    return res.status(201).json({ success: true, match: sanitizeMatchForUser(match, userId) });
  } catch (err) {
    console.error("POST /card-matches/:matchId/rematch error:", err);
    return res.status(500).json({ success: false, message: "Failed to create rematch" });
  }
});

// GET /api/together/card-matches/:matchId/history
router.get("/card-matches/:matchId/history", protect, async (req, res) => {
  try {
    const userId = String(req.user._id);
    const match = await CardMatch.findById(req.params.matchId).select("participantUserIds").lean();
    if (!match || !match.participantUserIds.map(String).includes(userId)) {
      return res.status(403).json({ success: false, code: "NOT_PARTICIPANT", message: "Not authorized" });
    }
    const actions = await CardMatchAction.find({ matchId: req.params.matchId })
      .sort({ createdAt: 1 })
      .limit(200)
      .lean();
    return res.json({ success: true, actions });
  } catch (err) {
    console.error("GET /card-matches/:matchId/history error:", err);
    return res.status(500).json({ success: false, message: "Failed to load match history" });
  }
});

module.exports = router;
