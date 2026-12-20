const crypto = require("crypto");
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
  processMatchRewards,
} = require("../services/cardRewardService");
const { getPublicConfigData, isFeatureEnabled } = require("./configGuard");

// Simple in-memory invalid-command rate limit per socket (no Redis needed for MVP)
const INVALID_WINDOW_MS = 10_000;
const MAX_INVALID_PER_WINDOW = 12;

function trackInvalid(socket) {
  const now = Date.now();
  if (!socket._cardInvalidTs) socket._cardInvalidTs = [];
  socket._cardInvalidTs = socket._cardInvalidTs.filter((t) => now - t < INVALID_WINDOW_MS);
  socket._cardInvalidTs.push(now);
  return socket._cardInvalidTs.length > MAX_INVALID_PER_WINDOW;
}

function reject(socket, { matchId, actionId, code, message, currentStateVersion }) {
  socket.emit("card:turn:rejected", {
    matchId: matchId || null,
    actionId: actionId || null,
    code,
    message,
    currentStateVersion: currentStateVersion ?? null,
  });
}

function resolveFirstPlayer(match) {
  const host = String(match.hostUserId);
  const guest = match.participantUserIds.find((id) => String(id) !== host) || host;
  if (match.firstPlayerSelection === "guest") return String(guest);
  if (match.firstPlayerSelection === "random") {
    return crypto.randomInt(0, 2) === 0 ? host : String(guest);
  }
  return host;
}

function emitMatchStates(io, matchDoc, engine, engineState) {
  const matchId = String(matchDoc._id);
  const roomName = `card:${matchId}`;
  const publicState = engine.buildPublicState(engineState, matchDoc.participantUserIds);

  io.to(roomName).emit("card:state:public", {
    matchId,
    gameKey: matchDoc.gameKey,
    status: matchDoc.status,
    phase: matchDoc.phase,
    stateVersion: matchDoc.stateVersion,
    configVersion: matchDoc.configVersion,
    turnDeadlineAt: matchDoc.turnDeadlineAt,
    publicState,
  });

  // Deliver private state ONLY to each authorized participant's personal room.
  for (const uid of matchDoc.participantUserIds.map(String)) {
    const privateState = engine.buildPrivateState(engineState, uid);
    io.to(uid).emit("card:state:private", {
      matchId,
      stateVersion: matchDoc.stateVersion,
      privateState,
    });
  }
}

function registerCardSocketHandlers(io, socket, { users }) {
  const getAuthUserId = () => socket.userId || [...users.entries()].find(([, sid]) => sid === socket.id)?.[0] || null;

  // Join / create match via socket
  socket.on("card:match:create", async ({ gameKey = "match_draw", partnerId, firstPlayerSelection = "host", actionId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { actionId, code: "NOT_AUTHENTICATED", message: "Please sign in first." });
      await ensureDefaultCardGamesSeeded();

      const sysConfig = await getPublicConfigData();
      if (!isFeatureEnabled(sysConfig?.features, "feature_together_hub")) {
        return reject(socket, { actionId, code: "FEATURE_DISABLED", message: "Together Hub is currently disabled." });
      }
      const user = await User.findById(userId).select("friends isSuspended username name profilePic").lean();
      if (!user || user.isSuspended) {
        return reject(socket, { actionId, code: "ACCOUNT_SUSPENDED", message: "Account is suspended." });
      }
      if (!partnerId || !(user.friends || []).some((fid) => String(fid) === String(partnerId))) {
        return reject(socket, { actionId, code: "NOT_PARTNER", message: "You can only invite an active friend." });
      }

      const gameDef = await CardGameDefinition.findOne({ key: gameKey }).lean();
      const engine = getCardEngine(gameKey);
      if (!gameDef || !gameDef.enabled || !engine) {
        return reject(socket, { actionId, code: "FEATURE_DISABLED", message: "Card game is currently disabled." });
      }

      const pointLocksEnabled = isFeatureEnabled(sysConfig?.features, "feature_game_point_locks");
      const pairId = computeCanonicalPairId(userId, partnerId);
      const pairProgress = await CoupleGameProgress.find({ pairId }).lean();
      if (pointLocksEnabled && !evaluateUnlockEligibility(gameDef, pairProgress)) {
        return reject(socket, { actionId, code: "GAME_LOCKED", message: "This card game is locked for your pair." });
      }

      const match = await CardMatch.create({
        gameKey,
        status: "waiting",
        phase: "waiting",
        participantUserIds: [String(userId), String(partnerId)],
        pairId,
        hostUserId: String(userId),
        acceptedUserIds: [String(userId)],
        readyUserIds: [],
        firstPlayerSelection: ["host", "guest", "random"].includes(firstPlayerSelection) ? firstPlayerSelection : "host",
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
        expiresAt: new Date(Date.now() + (gameDef.rules?.matchExpiryMin || 30) * 60 * 1000),
      });

      const matchId = String(match._id);
      socket.join(`card:${matchId}`);
      socket.emit("card:match:updated", {
        matchId,
        gameKey,
        status: match.status,
        phase: match.phase,
        participantUserIds: match.participantUserIds,
        hostUserId: match.hostUserId,
        acceptedUserIds: match.acceptedUserIds,
        firstPlayerSelection: match.firstPlayerSelection,
        stateVersion: match.stateVersion,
        rulesSnapshot: match.configSnapshot.rules,
        rewardsSnapshot: match.configSnapshot.rewardsConfig,
        configVersion: match.configVersion,
      });

      io.to(String(partnerId)).emit("card:match:created", {
        matchId,
        gameKey,
        gameTitle: gameDef.title,
        hostUserId: String(userId),
        hostUsername: user.name || user.username || "Friend",
        hostProfilePic: user.profilePic || null,
      });
    } catch (err) {
      console.error("card:match:create error:", err);
      reject(socket, { actionId, code: "SERVER_ERROR", message: "Could not create card match." });
    }
  });

  socket.on("card:match:accept", async ({ matchId, actionId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { matchId, actionId, code: "NOT_AUTHENTICATED", message: "Not authenticated" });
      const match = await CardMatch.findById(matchId);
      if (!match) return reject(socket, { matchId, actionId, code: "MATCH_EXPIRED", message: "Match not found" });
      if (!match.participantUserIds.map(String).includes(String(userId))) {
        return reject(socket, { matchId, actionId, code: "NOT_PARTICIPANT", message: "Not authorized" });
      }
      if (match.expiresAt && match.expiresAt < new Date() && match.status !== "finished") {
        match.status = "expired";
        await match.save();
        return io.to(`card:${matchId}`).emit("card:match:expired", { matchId, status: "expired" });
      }

      socket.join(`card:${matchId}`);
      if (!match.acceptedUserIds.includes(String(userId))) {
        match.acceptedUserIds.push(String(userId));
      }
      if (match.status === "waiting" && match.acceptedUserIds.length >= 2) {
        match.status = "setup";
        match.phase = "setup";
      }
      match.stateVersion += 1;
      await match.save();

      io.to(`card:${matchId}`).emit("card:match:updated", {
        matchId,
        gameKey: match.gameKey,
        status: match.status,
        phase: match.phase,
        participantUserIds: match.participantUserIds,
        hostUserId: match.hostUserId,
        acceptedUserIds: match.acceptedUserIds,
        readyUserIds: match.readyUserIds,
        firstPlayerSelection: match.firstPlayerSelection,
        stateVersion: match.stateVersion,
        rulesSnapshot: match.configSnapshot?.rules || {},
        rewardsSnapshot: match.configSnapshot?.rewardsConfig || {},
        configVersion: match.configVersion,
      });
    } catch (err) {
      console.error("card:match:accept error:", err);
      reject(socket, { matchId, actionId, code: "SERVER_ERROR", message: "Failed to accept match." });
    }
  });

  // Matches Chugli's setup flow: choose who goes first ("host" | "guest" | "random")
  socket.on("card:match:swapFirstTurn", async ({ matchId, firstPlayerSelection, actionId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { matchId, actionId, code: "NOT_AUTHENTICATED", message: "Not authenticated" });
      if (!["host", "guest", "random"].includes(firstPlayerSelection)) {
        return reject(socket, { matchId, actionId, code: "ILLEGAL_MOVE", message: "Invalid first player option." });
      }
      const match = await CardMatch.findById(matchId);
      if (!match || !match.participantUserIds.map(String).includes(String(userId))) {
        return reject(socket, { matchId, actionId, code: "NOT_PARTICIPANT", message: "Not authorized" });
      }
      if (!["waiting", "setup"].includes(match.status)) {
        return reject(socket, { matchId, actionId, code: "STALE_STATE", message: "Match has already started." });
      }

      match.firstPlayerSelection = firstPlayerSelection;
      match.stateVersion += 1;
      await match.save();

      io.to(`card:${matchId}`).emit("card:match:updated", {
        matchId,
        status: match.status,
        phase: match.phase,
        firstPlayerSelection: match.firstPlayerSelection,
        stateVersion: match.stateVersion,
      });
    } catch (err) {
      console.error("card:match:swapFirstTurn error:", err);
    }
  });

  // Start / ready — deals shuffled deck and splits private hands strictly per participant
  socket.on("card:match:ready", async ({ matchId, actionId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { matchId, actionId, code: "NOT_AUTHENTICATED", message: "Not authenticated" });

      const match = await CardMatch.findById(matchId).select("+engineState +privateStateByUserId");
      if (!match || !match.participantUserIds.map(String).includes(String(userId))) {
        return reject(socket, { matchId, actionId, code: "NOT_PARTICIPANT", message: "Not authorized" });
      }
      if (match.status === "playing") {
        // Already started — just resend latest state to caller
        const engine = getCardEngine(match.gameKey);
        if (engine && match.engineState) {
          socket.join(`card:${matchId}`);
          emitMatchStates(io, match, engine, match.engineState);
        }
        return;
      }
      if (!["waiting", "setup"].includes(match.status)) {
        return reject(socket, { matchId, actionId, code: "MATCH_NOT_ACTIVE", message: "Match cannot be started." });
      }

      const engine = getCardEngine(match.gameKey);
      if (!engine) return reject(socket, { matchId, actionId, code: "SERVER_ERROR", message: "Game engine unavailable." });

      socket.join(`card:${matchId}`);
      if (!match.readyUserIds.includes(String(userId))) {
        match.readyUserIds.push(String(userId));
      }

      const firstPlayerUserId = resolveFirstPlayer(match);
      const engineState = engine.createInitialState({
        participantUserIds: match.participantUserIds,
        firstPlayerUserId,
        rules: match.configSnapshot?.rules,
      });

      const privateByUser = {};
      for (const uid of match.participantUserIds.map(String)) {
        privateByUser[uid] = engine.buildPrivateState(engineState, uid);
      }
      const turnTimeoutSec = match.configSnapshot?.rules?.turnTimeoutSec || 30;

      match.status = "playing";
      match.phase = "playing";
      match.currentTurnUserId = engineState.currentTurnUserId;
      match.turnNumber = engineState.turnNumber;
      match.stateVersion += 1;
      match.startedAt = new Date();
      match.turnDeadlineAt = new Date(Date.now() + turnTimeoutSec * 1000);
      match.engineState = engineState;
      match.publicState = engine.buildPublicState(engineState, match.participantUserIds);
      match.privateStateByUserId = privateByUser;
      match.markModified("engineState");
      match.markModified("publicState");
      match.markModified("privateStateByUserId");
      await match.save();

      emitMatchStates(io, match, engine, engineState);
    } catch (err) {
      console.error("card:match:ready error:", err);
      reject(socket, { matchId, actionId, code: "SERVER_ERROR", message: "Failed to start match." });
    }
  });

  async function handleTurnIntent(type, payload = {}) {
    const { matchId, actionId, expectedStateVersion, cardInstanceId } = payload;
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { matchId, actionId, code: "NOT_AUTHENTICATED", message: "Not authenticated" });
      if (trackInvalid(socket)) {
        return reject(socket, { matchId, actionId, code: "RATE_LIMITED", message: "Too many rapid requests. Slow down." });
      }

      if (actionId) {
        const dup = await CardMatchAction.findOne({ matchId, actionId }).lean();
        if (dup) {
          return reject(socket, {
            matchId,
            actionId,
            code: "DUPLICATE_ACTION",
            message: "Action already processed.",
            currentStateVersion: dup.stateVersionAfter,
          });
        }
      }

      const match = await CardMatch.findById(matchId).select("+engineState +privateStateByUserId");
      if (!match) return reject(socket, { matchId, actionId, code: "MATCH_EXPIRED", message: "Match not found" });
      if (!match.participantUserIds.map(String).includes(String(userId))) {
        return reject(socket, { matchId, actionId, code: "NOT_PARTICIPANT", message: "Not authorized" });
      }
      if (match.status !== "playing" || !match.engineState) {
        return reject(socket, {
          matchId,
          actionId,
          code: "MATCH_NOT_ACTIVE",
          message: "Match is not active.",
          currentStateVersion: match.stateVersion,
        });
      }
      if (
        typeof expectedStateVersion === "number" &&
        expectedStateVersion !== match.stateVersion
      ) {
        return reject(socket, {
          matchId,
          actionId,
          code: "STALE_STATE",
          message: "State updated. Syncing latest cards...",
          currentStateVersion: match.stateVersion,
        });
      }

      const engine = getCardEngine(match.gameKey);
      const outcome = engine.applyAction(match.engineState, match.participantUserIds, userId, {
        type,
        cardInstanceId,
      });
      if (outcome.error) {
        return reject(socket, {
          matchId,
          actionId,
          code: outcome.code || "ILLEGAL_MOVE",
          message: outcome.error,
          currentStateVersion: match.stateVersion,
        });
      }

      const nextState = outcome.state;
      const prevVersion = match.stateVersion;
      const nextVersion = prevVersion + 1;
      const privateByUser = {};
      for (const uid of match.participantUserIds.map(String)) {
        privateByUser[uid] = engine.buildPrivateState(nextState, uid);
      }
      const turnTimeoutSec = match.configSnapshot?.rules?.turnTimeoutSec || 30;
      const publicState = engine.buildPublicState(nextState, match.participantUserIds);

      const updateFields = {
        status: nextState.status,
        phase: nextState.status,
        currentTurnUserId: nextState.currentTurnUserId,
        turnNumber: nextState.turnNumber,
        stateVersion: nextVersion,
        engineState: nextState,
        publicState,
        privateStateByUserId: privateByUser,
        turnDeadlineAt: nextState.status === "playing" ? new Date(Date.now() + turnTimeoutSec * 1000) : null,
      };
      if (nextState.status === "finished") {
        updateFields.winnerUserId = nextState.winnerUserId;
        updateFields.result = nextState.result;
        updateFields.endedAt = new Date();
      }

      // Atomic compare-and-swap on stateVersion
      const updated = await CardMatch.findOneAndUpdate(
        { _id: matchId, stateVersion: prevVersion, status: "playing" },
        { $set: updateFields },
        { new: true }
      ).select("+engineState +privateStateByUserId");

      if (!updated) {
        return reject(socket, {
          matchId,
          actionId,
          code: "STALE_STATE",
          message: "Concurrent move detected. Resyncing...",
        });
      }

      if (actionId) {
        await CardMatchAction.create({
          matchId,
          actionId,
          actorUserId: String(userId),
          actionType: type,
          summary: outcome.summary || {},
          stateVersionBefore: prevVersion,
          stateVersionAfter: nextVersion,
        }).catch(() => {});
      }

      emitMatchStates(io, updated, engine, nextState);

      if (updated.status === "finished") {
        const rewardSummary = await processMatchRewards(updated);
        io.to(`card:${matchId}`).emit("card:match:finished", {
          matchId,
          winnerUserId: updated.winnerUserId,
          result: updated.result,
          rewardSummary,
          stateVersion: updated.stateVersion,
        });
        if (rewardSummary) {
          io.to(`card:${matchId}`).emit("card:reward:awarded", {
            matchId,
            gameKey: updated.gameKey,
            rewardSummary,
          });
        }
      }
    } catch (err) {
      console.error(`card:turn:${type} error:`, err);
      reject(socket, { matchId, actionId, code: "SERVER_ERROR", message: "Could not process move." });
    }
  }

  socket.on("card:turn:play", (payload) => handleTurnIntent("play", payload));
  socket.on("card:turn:draw", (payload) => handleTurnIntent("draw", payload));
  socket.on("card:turn:pass", (payload) => handleTurnIntent("pass", payload));

  // Reconnect recovery
  socket.on("card:state:request", async ({ matchId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!userId) return reject(socket, { matchId, code: "NOT_AUTHENTICATED", message: "Not authenticated" });
      const match = await CardMatch.findById(matchId).select("+engineState +privateStateByUserId");
      if (!match) return reject(socket, { matchId, code: "MATCH_EXPIRED", message: "Match not found" });
      if (!match.participantUserIds.map(String).includes(String(userId))) {
        return reject(socket, { matchId, code: "NOT_PARTICIPANT", message: "Not authorized" });
      }
      socket.join(`card:${matchId}`);

      if (match.status === "playing" || match.status === "finished") {
        const engine = getCardEngine(match.gameKey);
        if (engine && match.engineState) {
          const publicState = engine.buildPublicState(match.engineState, match.participantUserIds);
          const privateState = engine.buildPrivateState(match.engineState, userId);
          socket.emit("card:state:public", {
            matchId,
            gameKey: match.gameKey,
            status: match.status,
            phase: match.phase,
            stateVersion: match.stateVersion,
            configVersion: match.configVersion,
            turnDeadlineAt: match.turnDeadlineAt,
            publicState,
          });
          socket.emit("card:state:private", {
            matchId,
            stateVersion: match.stateVersion,
            privateState,
          });
          if (match.status === "finished") {
            socket.emit("card:match:finished", {
              matchId,
              winnerUserId: match.winnerUserId,
              result: match.result,
              rewardSummary: match.rewardSummary,
              stateVersion: match.stateVersion,
            });
          }
          return;
        }
      }

      socket.emit("card:match:updated", {
        matchId,
        gameKey: match.gameKey,
        status: match.status,
        phase: match.phase,
        participantUserIds: match.participantUserIds,
        hostUserId: match.hostUserId,
        acceptedUserIds: match.acceptedUserIds,
        readyUserIds: match.readyUserIds,
        firstPlayerSelection: match.firstPlayerSelection,
        stateVersion: match.stateVersion,
        rulesSnapshot: match.configSnapshot?.rules || {},
        rewardsSnapshot: match.configSnapshot?.rewardsConfig || {},
        configVersion: match.configVersion,
      });
    } catch (err) {
      console.error("card:state:request error:", err);
    }
  });

  socket.on("card:match:leave", async ({ matchId } = {}) => {
    try {
      const userId = getAuthUserId();
      if (!matchId || !userId) return;
      socket.leave(`card:${matchId}`);
      io.to(`card:${matchId}`).emit("card:player:connection", {
        matchId,
        userId: String(userId),
        status: "left",
      });
    } catch {}
  });
}

module.exports = { registerCardSocketHandlers };
