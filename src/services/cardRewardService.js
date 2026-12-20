const crypto = require("crypto");
const CardGameDefinition = require("../models/CardGameDefinition");
const CardGameConfigVersion = require("../models/CardGameConfigVersion");
const CoupleGameProgress = require("../models/CoupleGameProgress");
const GameRewardLedger = require("../models/GameRewardLedger");
const AdminAuditLog = require("../models/AdminAuditLog");
const matchDrawEngine = require("../games/cards/matchDrawEngine");

function computeCanonicalPairId(userA, userB) {
  return [String(userA), String(userB)].sort().join(":");
}

function computeLevel(points, thresholds = matchDrawEngine.DEFAULT_LEVEL_THRESHOLDS) {
  const arr = Array.isArray(thresholds) && thresholds.length > 0
    ? thresholds
    : matchDrawEngine.DEFAULT_LEVEL_THRESHOLDS;
  let lvl = 1;
  for (let i = 0; i < arr.length; i++) {
    if (points >= arr[i]) lvl = i + 1;
  }
  return lvl;
}

function startOfUtcDay() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

async function ensureDefaultCardGamesSeeded() {
  const existing = await CardGameDefinition.findOne({ key: matchDrawEngine.GAME_KEY }).lean();
  if (existing) return existing;

  const created = await CardGameDefinition.create({
    key: matchDrawEngine.GAME_KEY,
    title: "Match & Draw",
    description: "Play a card matching the active rank or suit, or draw from the deck. Empty your hand first to win!",
    icon: "🃏",
    category: "cards",
    enabled: true,
    lobbyVisible: true,
    sortOrder: 1,
    rulesSchemaVersion: 1,
    rules: matchDrawEngine.DEFAULT_RULES,
    rewardsConfig: matchDrawEngine.DEFAULT_REWARDS,
    unlockRules: matchDrawEngine.DEFAULT_UNLOCK_RULES,
    levelThresholds: matchDrawEngine.DEFAULT_LEVEL_THRESHOLDS,
    configVersion: 1,
    publishedAt: new Date(),
    updatedBy: "system",
  });

  await CardGameConfigVersion.findOneAndUpdate(
    { gameKey: matchDrawEngine.GAME_KEY, version: 1 },
    {
      $setOnInsert: {
        status: "published",
        snapshot: {
          title: created.title,
          description: created.description,
          enabled: created.enabled,
          lobbyVisible: created.lobbyVisible,
          sortOrder: created.sortOrder,
          rules: created.rules,
          rewardsConfig: created.rewardsConfig,
          unlockRules: created.unlockRules,
          levelThresholds: created.levelThresholds,
        },
        changelog: "Initial seeded configuration",
        publishedBy: "system",
        publishedAt: new Date(),
      },
    },
    { upsert: true }
  );

  return created.toObject();
}

function evaluateUnlockEligibility(gameDef, pairProgressList) {
  const u = gameDef.unlockRules || matchDrawEngine.DEFAULT_UNLOCK_RULES;
  const totalPoints = pairProgressList.reduce((s, p) => s + (p.combinedEligiblePoints || 0), 0);
  const totalWins = pairProgressList.reduce((s, p) => s + (p.combinedWins || 0), 0);

  const checks = [];
  if (u.pointsRequired > 0) checks.push(totalPoints >= u.pointsRequired);
  if (u.winsRequired > 0) checks.push(totalWins >= u.winsRequired);
  if (u.prerequisiteGameKey) {
    const prereq = pairProgressList.find((p) => p.gameKey === u.prerequisiteGameKey);
    checks.push(Boolean(prereq && prereq.level >= (u.prerequisiteMinLevel || 1)));
  }

  if (checks.length === 0) return true;
  return u.logic === "OR" ? checks.some(Boolean) : checks.every(Boolean);
}

function previewMatchPayout(rewardsConfig, { outcome = "win", currentStreak = 0 } = {}) {
  const r = { ...matchDrawEngine.DEFAULT_REWARDS, ...(rewardsConfig || {}) };
  const items = [];
  if (r.participationEnabled && r.participationPoints > 0) {
    items.push({ type: "participation", points: r.participationPoints });
  }
  if (outcome === "win" && r.winEnabled && r.winPoints > 0) {
    items.push({ type: "win", points: r.winPoints });
    if (r.streakEnabled && currentStreak > 0 && r.streakBonusPerWin > 0) {
      const bonus = Math.min(r.maxStreakBonus, currentStreak * r.streakBonusPerWin);
      if (bonus > 0) items.push({ type: "streak_bonus", points: bonus });
    }
  }
  if (outcome === "loss" && r.lossEnabled && r.lossPoints > 0) {
    items.push({ type: "loss", points: r.lossPoints });
  }
  const rawTotal = items.reduce((s, i) => s + i.points, 0);
  const cappedTotal = Math.min(r.maxPointsPerMatch, rawTotal);
  return {
    items,
    rawTotal,
    cappedTotal,
    capApplied: cappedTotal < rawTotal,
  };
}

/**
 * Idempotently finalize rewards for a finished CardMatch using the match's configSnapshot.
 * Never rewrites historical ledger entries.
 */
async function processMatchRewards(matchDoc) {
  if (!matchDoc || matchDoc.status !== "finished" || matchDoc.rewardsProcessed) {
    return matchDoc?.rewardSummary || null;
  }

  const snap = matchDoc.configSnapshot || {};
  const rewardsCfg = { ...matchDrawEngine.DEFAULT_REWARDS, ...(snap.rewardsConfig || {}) };
  const thresholds = snap.levelThresholds || matchDrawEngine.DEFAULT_LEVEL_THRESHOLDS;
  const playSec = matchDoc.startedAt && matchDoc.endedAt
    ? Math.max(0, Math.round((new Date(matchDoc.endedAt) - new Date(matchDoc.startedAt)) / 1000))
    : 0;
  const eligible =
    (matchDoc.turnNumber || 0) >= (rewardsCfg.minTurnsForReward || 0) &&
    playSec >= (rewardsCfg.minPlaySecondsForReward || 0);

  const pairId = matchDoc.pairId;
  const gameKey = matchDoc.gameKey;
  const matchId = String(matchDoc._id);
  const winnerId = matchDoc.winnerUserId ? String(matchDoc.winnerUserId) : null;
  const dayStart = startOfUtcDay();

  const pairProgress = await CoupleGameProgress.findOneAndUpdate(
    { pairId, gameKey },
    { $setOnInsert: { pairId, gameKey, unlocked: true, level: 1 } },
    { upsert: true, new: true }
  );

  const dailyPairAgg = await GameRewardLedger.aggregate([
    { $match: { pairId, createdAt: { $gte: dayStart }, points: { $gt: 0 } } },
    { $group: { _id: null, total: { $sum: "$points" } } },
  ]);
  let remainingPairDailyCap = Math.max(
    0,
    (rewardsCfg.maxPointsPerDayPerPair || 10000) - (dailyPairAgg[0]?.total || 0)
  );

  const byUser = {};
  let totalPairAwarded = 0;

  if (eligible) {
    for (const rawUid of matchDoc.participantUserIds) {
      const uid = String(rawUid);
      const isWinner = Boolean(winnerId && winnerId === uid);
      const isDraw = !winnerId;
      const outcome = isWinner ? "win" : isDraw ? "draw" : "loss";

      const dailyUserAgg = await GameRewardLedger.aggregate([
        { $match: { userId: uid, createdAt: { $gte: dayStart }, points: { $gt: 0 } } },
        { $group: { _id: null, total: { $sum: "$points" } } },
      ]);
      let remainingUserDailyCap = Math.max(
        0,
        (rewardsCfg.maxPointsPerDayPerUser || 10000) - (dailyUserAgg[0]?.total || 0)
      );

      const preview = previewMatchPayout(rewardsCfg, {
        outcome,
        currentStreak: isWinner ? pairProgress.currentStreak : 0,
      });

      const entries = [];
      let userAwarded = 0;
      let userRemainingMatchCap = rewardsCfg.maxPointsPerMatch || 5000;
      let capApplied = preview.capApplied;

      const alreadyGotParticipation = await GameRewardLedger.exists({
        pairId,
        userId: uid,
        rewardType: "participation",
      });

      for (const item of preview.items) {
        // Participation points are awarded ONLY ONCE (first time playing in this pair)
        if (item.type === "participation" && alreadyGotParticipation) continue;

        const allowed = Math.min(item.points, userRemainingMatchCap, remainingUserDailyCap, remainingPairDailyCap);
        if (allowed < item.points) capApplied = true;
        if (allowed <= 0) continue;

        const idempotencyKey = `card:${matchId}:${uid}:${item.type}`;
        try {
          await GameRewardLedger.create({
            userId: uid,
            pairId,
            gameKey,
            matchId,
            rewardType: item.type,
            points: allowed,
            configVersion: matchDoc.configVersion || 1,
            idempotencyKey,
            metadata: { outcome },
          });
          entries.push({ type: item.type, points: allowed });
          userAwarded += allowed;
          userRemainingMatchCap -= allowed;
          remainingUserDailyCap -= allowed;
          remainingPairDailyCap -= allowed;
        } catch (err) {
          if (err && err.code === 11000) {
            // Already recorded — idempotent no-op
            continue;
          }
          throw err;
        }
      }

      totalPairAwarded += userAwarded;
      byUser[uid] = {
        outcome,
        entries,
        totalAwarded: userAwarded,
        capApplied,
      };
    }
  }

  // Update pair progress strictly for { pairId, gameKey }
  const nextPoints = (pairProgress.combinedEligiblePoints || 0) + totalPairAwarded;
  const nextLevel = computeLevel(nextPoints, thresholds);
  const nextStreak = winnerId ? (pairProgress.currentStreak || 0) + 1 : 0;

  pairProgress.combinedEligiblePoints = nextPoints;
  pairProgress.matchesPlayed = (pairProgress.matchesPlayed || 0) + 1;
  if (winnerId) pairProgress.combinedWins = (pairProgress.combinedWins || 0) + 1;
  pairProgress.currentStreak = nextStreak;
  pairProgress.level = nextLevel;
  await pairProgress.save();

  const summary = {
    eligible,
    ineligibleReason: eligible ? null : "Match did not meet minimum turns or duration.",
    configVersion: matchDoc.configVersion || 1,
    totalPairAwarded,
    pairTotalPoints: pairProgress.combinedEligiblePoints,
    pairLevel: pairProgress.level,
    pairWins: pairProgress.combinedWins,
    pairStreak: pairProgress.currentStreak,
    byUser,
  };

  matchDoc.rewardsProcessed = true;
  matchDoc.rewardSummary = summary;
  await matchDoc.save();

  return summary;
}

/**
 * Append-only audited manual point adjustment (credit or debit).
 */
async function createManualPointAdjustment({
  pairId,
  userId,
  gameKey = matchDrawEngine.GAME_KEY,
  points,
  reason,
  admin,
  ipAddress,
  userAgent,
}) {
  if (!pairId || !userId || !Number.isInteger(points) || points === 0) {
    throw new Error("pairId, userId, and a non-zero integer points value are required.");
  }
  if (!reason || String(reason).trim().length < 3) {
    throw new Error("A mandatory reason (at least 3 characters) is required for point adjustments.");
  }

  const idempotencyKey = `card_adj:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
  const entry = await GameRewardLedger.create({
    userId: String(userId),
    pairId: String(pairId),
    gameKey,
    matchId: `adj_${Date.now()}`,
    rewardType: "admin_adjustment",
    points,
    configVersion: 0,
    idempotencyKey,
    metadata: {
      reason: String(reason).trim(),
      adjustedBy: admin?.email || admin?.username || "admin",
    },
  });

  const gameDef = await CardGameDefinition.findOne({ key: gameKey }).lean();
  const thresholds = gameDef?.levelThresholds || matchDrawEngine.DEFAULT_LEVEL_THRESHOLDS;

  const progress = await CoupleGameProgress.findOneAndUpdate(
    { pairId: String(pairId), gameKey },
    {
      $inc: { combinedEligiblePoints: points },
      $setOnInsert: { unlocked: true },
    },
    { upsert: true, new: true }
  );

  if (progress.combinedEligiblePoints < 0) {
    progress.combinedEligiblePoints = 0;
  }
  progress.level = computeLevel(progress.combinedEligiblePoints, thresholds);
  await progress.save();

  await AdminAuditLog.create({
    adminId: admin?._id || null,
    adminEmail: admin?.email || "admin",
    action: "CARD_POINTS_ADJUSTED",
    category: "card_games",
    details: { pairId, userId, gameKey, points, reason: String(reason).trim(), ledgerId: entry._id },
    ipAddress,
    userAgent,
  });

  return { entry, progress };
}

module.exports = {
  computeCanonicalPairId,
  computeLevel,
  ensureDefaultCardGamesSeeded,
  evaluateUnlockEligibility,
  previewMatchPayout,
  processMatchRewards,
  createManualPointAdjustment,
};
