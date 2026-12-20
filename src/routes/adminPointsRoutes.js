const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const { adminProtect, requirePermission } = require("../middleware/adminAuth");
const User = require("../models/User");
const GameGamificationConfig = require("../models/GameGamificationConfig");
const PairGamificationSummary = require("../models/PairGamificationSummary");
const PairGameProgress = require("../models/PairGameProgress");
const PointTransaction = require("../models/PointTransaction");
const UserGamification = require("../models/UserGamification");
const CardGameDefinition = require("../models/CardGameDefinition");
const CoupleGameProgress = require("../models/CoupleGameProgress");
const GameRewardLedger = require("../models/GameRewardLedger");
const AdminAuditLog = require("../models/AdminAuditLog");
const {
  computeCanonicalPairId,
  ensureDefaultCardGamesSeeded,
  createManualPointAdjustment,
} = require("../services/cardRewardService");

function formatUserLabel(u, fallbackId) {
  if (!u) return { id: fallbackId, name: fallbackId.slice(0, 8), username: "unknown", label: fallbackId.slice(0, 8) };
  const name = u.name || u.username || String(u._id).slice(0, 8);
  const username = u.username || "unknown";
  return {
    id: String(u._id),
    name,
    username,
    email: u.email || "",
    label: `${name} (@${username})`,
  };
}

function buildPairLabel(idA, idB, userMap) {
  const ua = formatUserLabel(userMap.get(String(idA)), String(idA));
  const ub = formatUserLabel(userMap.get(String(idB)), String(idB));
  return {
    pairId: computeCanonicalPairId(idA, idB),
    userA: ua,
    userB: ub,
    pairName: `${ua.name} & ${ub.name}`,
    displayLabel: `${ua.name} & ${ub.name} (${ua.username}:${ub.username})`,
  };
}

// GET /api/admin/points/overview?gameKey=all|<gameId>
router.get("/overview", adminProtect, async (req, res) => {
  try {
    await ensureDefaultCardGamesSeeded();
    const gameKey = String(req.query.gameKey || "all");

    const [
      allUsers,
      togetherConfigs,
      cardDefs,
      pairSummaries,
      togetherGameProgs,
      cardProgs,
      userGams,
      cardUserAgg,
    ] = await Promise.all([
      User.find({}, "username name email friends").sort({ name: 1, username: 1 }).limit(300).lean(),
      GameGamificationConfig.find({}, "gameId title category icon enabled rules").sort({ order: 1 }).lean(),
      CardGameDefinition.find({}, "key title category icon enabled rewardsConfig").sort({ sortOrder: 1 }).lean(),
      PairGamificationSummary.find().lean(),
      PairGameProgress.find().lean(),
      CoupleGameProgress.find().lean(),
      UserGamification.find().lean(),
      GameRewardLedger.aggregate([
        { $group: { _id: "$userId", totalPoints: { $sum: "$points" } } },
      ]),
    ]);

    const userMap = new Map(allUsers.map((u) => [String(u._id), u]));

    // Build canonical pair set from active friendships + existing summaries/progress
    const pairMetaMap = new Map();
    const ensurePair = (idA, idB) => {
      if (!idA || !idB || String(idA) === String(idB)) return null;
      const pId = computeCanonicalPairId(idA, idB);
      if (!pairMetaMap.has(pId)) {
        const [a, b] = pId.split(":");
        pairMetaMap.set(pId, {
          ...buildPairLabel(a, b, userMap),
          totalPoints: 0,
          togetherPoints: 0,
          cardPoints: 0,
          totalWins: 0,
          matchesPlayed: 0,
          byGame: {},
        });
      }
      return pairMetaMap.get(pId);
    };

    // Active friend pairs (even with 0 points so admin can award before first match!)
    for (const u of allUsers) {
      for (const fid of u.friends || []) {
        if (userMap.has(String(fid))) {
          ensurePair(u._id, fid);
        }
      }
    }

    for (const ps of pairSummaries) {
      const [a, b] = (ps.pairId || "").split(":");
      const p = ensurePair(a, b);
      if (p) {
        p.togetherPoints = ps.totalCombinedPoints || 0;
        p.totalWins += ps.totalCombinedWins || 0;
      }
    }

    for (const tp of togetherGameProgs) {
      const [a, b] = (tp.pairId || "").split(":");
      const p = ensurePair(a, b);
      if (p) {
        p.byGame[tp.gameId] = {
          points: tp.combinedEligiblePoints || 0,
          wins: tp.combinedWins || 0,
          plays: tp.combinedPlays || 0,
          level: tp.currentLevel || 1,
        };
        p.matchesPlayed += tp.combinedPlays || 0;
      }
    }

    for (const cp of cardProgs) {
      const [a, b] = (cp.pairId || "").split(":");
      const p = ensurePair(a, b);
      if (p) {
        p.cardPoints += cp.combinedEligiblePoints || 0;
        p.totalWins += cp.combinedWins || 0;
        p.matchesPlayed += cp.matchesPlayed || 0;
        p.byGame[cp.gameKey] = {
          points: cp.combinedEligiblePoints || 0,
          wins: cp.combinedWins || 0,
          plays: cp.matchesPlayed || 0,
          level: cp.level || 1,
        };
      }
    }

    const pairs = Array.from(pairMetaMap.values()).map((p) => {
      const combined = p.togetherPoints + p.cardPoints;
      const filteredPoints =
        gameKey === "all" ? combined : p.byGame[gameKey]?.points || 0;
      return {
        ...p,
        combinedPoints: combined,
        filteredPoints,
      };
    }).sort((a, b) => b.filteredPoints - a.filteredPoints);

    // Build individual users dropdown & totals
    const gamUserMap = new Map(userGams.map((ug) => [String(ug.userId), ug.lifetimeEarnedPoints || 0]));
    const cardUserMap = new Map(cardUserAgg.map((row) => [String(row._id), row.totalPoints || 0]));
    const users = allUsers.map((u) => {
      const id = String(u._id);
      const togetherPts = gamUserMap.get(id) || 0;
      const cardPts = cardUserMap.get(id) || 0;
      return {
        ...formatUserLabel(u, id),
        togetherPoints: togetherPts,
        cardPoints: cardPts,
        totalPoints: togetherPts + cardPts,
      };
    });

    const games = [
      ...togetherConfigs.map((g) => ({
        key: g.gameId,
        title: g.title,
        icon: g.icon || "🎮",
        source: "together",
        enabled: g.enabled !== false,
        participationPoints: g.rules?.participationPoints ?? 0,
        winPoints: g.rules?.winBonusPoints ?? 0,
      })),
      ...cardDefs.map((c) => ({
        key: c.key,
        title: c.title,
        icon: c.icon || "🃏",
        source: "card",
        enabled: c.enabled !== false,
        participationPoints: c.rewardsConfig?.participationPoints ?? 0,
        winPoints: c.rewardsConfig?.winPoints ?? 0,
      })),
    ];

    return res.json({
      success: true,
      gameKey,
      games,
      pairs,
      users,
    });
  } catch (err) {
    console.error("GET /api/admin/points/overview error:", err);
    return res.status(500).json({ success: false, message: "Failed to load points overview" });
  }
});

// GET /api/admin/points/ledger?gameKey=all&pairId=&userId=&type=&page=1&limit=30
router.get("/ledger", adminProtect, async (req, res) => {
  try {
    const { gameKey = "all", pairId, userId, type, page = 1, limit = 30 } = req.query;
    const p = Math.max(1, Number(page));
    const lim = Math.min(100, Math.max(1, Number(limit)));

    const togetherFilter = {};
    const cardFilter = {};
    if (pairId) {
      togetherFilter.pairId = String(pairId);
      cardFilter.pairId = String(pairId);
    }
    if (userId) {
      togetherFilter.userId = String(userId);
      cardFilter.userId = String(userId);
    }
    if (type) {
      togetherFilter.type = String(type);
      cardFilter.rewardType = String(type);
    }

    const fetchTogether = gameKey === "all" || gameKey !== "match_draw";
    const fetchCard = gameKey === "all" || gameKey === "match_draw";
    if (gameKey !== "all" && gameKey !== "match_draw") {
      togetherFilter.gameId = String(gameKey);
    }

    const [tRows, cRows] = await Promise.all([
      fetchTogether ? PointTransaction.find(togetherFilter).sort({ createdAt: -1 }).limit(200).lean() : [],
      fetchCard ? GameRewardLedger.find(cardFilter).sort({ createdAt: -1 }).limit(200).lean() : [],
    ]);

    const merged = [
      ...tRows.map((r) => ({
        id: String(r._id),
        source: "together",
        gameKey: r.gameId,
        pairId: r.pairId,
        userId: String(r.userId),
        rewardType: r.type,
        points: r.points,
        reason: r.metadata?.reason || "",
        createdAt: r.createdAt,
      })),
      ...cRows.map((r) => ({
        id: String(r._id),
        source: "card",
        gameKey: r.gameKey,
        pairId: r.pairId,
        userId: String(r.userId),
        rewardType: r.rewardType,
        points: r.points,
        reason: r.metadata?.reason || "",
        createdAt: r.createdAt,
      })),
    ].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const total = merged.length;
    const pageRows = merged.slice((p - 1) * lim, p * lim);

    const userIds = new Set();
    pageRows.forEach((e) => {
      if (e.userId && e.userId !== "pair") userIds.add(e.userId);
      if (e.pairId && e.pairId.includes(":")) {
        e.pairId.split(":").forEach((id) => userIds.add(id));
      }
    });
    const users = await User.find({ _id: { $in: Array.from(userIds) } }, "username name email").lean();
    const uMap = new Map(users.map((u) => [String(u._id), u]));

    const entries = pageRows.map((e) => {
      let targetLabel = e.userId;
      if (e.pairId && e.pairId.includes(":")) {
        const [a, b] = e.pairId.split(":");
        targetLabel = buildPairLabel(a, b, uMap).displayLabel;
      }
      const userInfo = e.userId && e.userId !== "pair" ? formatUserLabel(uMap.get(e.userId), e.userId).label : "Pair Bonus";
      return {
        ...e,
        userLabel: userInfo,
        pairLabel: targetLabel,
      };
    });

    return res.json({
      success: true,
      entries,
      pagination: { page: p, limit: lim, total, totalPages: Math.max(1, Math.ceil(total / lim)) },
    });
  } catch (err) {
    console.error("GET /api/admin/points/ledger error:", err);
    return res.status(500).json({ success: false, message: "Failed to load unified ledger" });
  }
});

// POST /api/admin/points/adjust
// Supports targetType: "pair" | "user", gameKey: "all" | "match_draw" | <togetherGameId>
router.post("/adjust", adminProtect, requirePermission("config.update"), async (req, res) => {
  try {
    const {
      targetType = "pair",
      pairId,
      userId,
      gameKey = "all",
      points,
      reason,
    } = req.body || {};

    const numPoints = Number(points);
    if (!Number.isInteger(numPoints) || numPoints === 0) {
      return res.status(400).json({ success: false, message: "Points must be a non-zero integer." });
    }
    if (!reason || String(reason).trim().length < 3) {
      return res.status(400).json({ success: false, message: "A mandatory reason (min 3 chars) is required." });
    }
    if (targetType === "pair" && (!pairId || !String(pairId).includes(":"))) {
      return res.status(400).json({ success: false, message: "Please select a valid pair." });
    }
    if (targetType === "user" && !userId) {
      return res.status(400).json({ success: false, message: "Please select a valid user." });
    }

    const cleanReason = String(reason).trim();

    if (gameKey === "match_draw") {
      const targetUser = targetType === "user" ? String(userId) : String(pairId).split(":")[0];
      const targetPair = targetType === "pair" ? String(pairId) : `personal:${userId}`;
      const result = await createManualPointAdjustment({
        pairId: targetPair,
        userId: targetUser,
        gameKey: "match_draw",
        points: numPoints,
        reason: cleanReason,
        admin: req.admin,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });

      if (req.io) {
        req.io.emit("points:updated", { targetType, pairId: targetPair, userId: targetUser, gameKey });
        req.io.emit("card:config_updated", { gameKey: "match_draw" });
      }
      return res.json({ success: true, message: `Adjusted Match & Draw points by ${numPoints}`, result });
    }

    // Together games / "all" combined bonus
    const resolvedPairId = targetType === "pair" ? String(pairId) : `personal:${userId}`;
    const resolvedUserId = targetType === "user" ? String(userId) : String(pairId).split(":")[0];
    const resolvedGameId = gameKey === "all" ? "admin_adjustment" : String(gameKey);

    const tx = await PointTransaction.create({
      transactionId: `tx_adj_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      matchId: `admin_adj_${Date.now()}`,
      pairId: resolvedPairId,
      userId: resolvedUserId,
      gameId: resolvedGameId,
      type: "admin_adjustment",
      points: numPoints,
      levelAtMatch: 1,
      metadata: {
        adjustedBy: req.admin?.email || "admin",
        reason: cleanReason,
        targetType,
      },
    });

    if (targetType === "pair") {
      await PairGamificationSummary.findOneAndUpdate(
        { pairId: resolvedPairId },
        { $inc: { totalCombinedPoints: numPoints } },
        { upsert: true, new: true }
      );
      if (resolvedGameId !== "admin_adjustment") {
        await PairGameProgress.findOneAndUpdate(
          { pairId: resolvedPairId, gameId: resolvedGameId },
          { $inc: { combinedEligiblePoints: numPoints } },
          { upsert: true }
        );
      }
    } else {
      await UserGamification.findOneAndUpdate(
        { userId: resolvedUserId },
        { $inc: { lifetimeEarnedPoints: numPoints } },
        { upsert: true }
      );
    }

    await AdminAuditLog.create({
      adminId: req.admin?._id || null,
      adminEmail: req.admin?.email || "admin",
      action: "POINTS_MANUAL_ADJUSTMENT",
      category: "points",
      details: { targetType, pairId: resolvedPairId, userId: resolvedUserId, gameKey: resolvedGameId, points: numPoints, reason: cleanReason },
      ipAddress: req.ip,
      userAgent: req.headers["user-agent"],
    });

    if (req.io) {
      req.io.emit("points:updated", { targetType, pairId: resolvedPairId, userId: resolvedUserId, gameKey: resolvedGameId });
      req.io.emit("gamification:config_updated", { adjusted: true });
    }

    return res.json({ success: true, message: `Adjusted points by ${numPoints}`, transaction: tx });
  } catch (err) {
    console.error("POST /api/admin/points/adjust error:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to adjust points" });
  }
});

module.exports = router;
