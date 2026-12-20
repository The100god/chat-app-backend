const { createStandardDeck, cryptoShuffle, cardsMatch, handPointValue } = require("./deckUtils");

const DEFAULT_RULES = {
  startingHandSize: 5,
  playDrawnCardImmediately: true,
  emptyDrawPileRule: "reshuffle_keep_top", // "reshuffle_keep_top" | "end_compare_hand"
  finalCardRule: "normal_win", // "normal_win" | "must_match_rank_or_suit"
  turnTimeoutSec: 30,
  matchExpiryMin: 30,
  reconnectGraceSec: 60,
  allowRematch: true,
  rematchCooldownSec: 5,
};

const DEFAULT_REWARDS = {
  participationEnabled: true,
  participationPoints: 20,
  winEnabled: true,
  winPoints: 50,
  lossEnabled: false,
  lossPoints: 5,
  streakEnabled: true,
  streakBonusPerWin: 5,
  maxStreakBonus: 25,
  dailyBonusEnabled: false,
  dailyBonusPoints: 15,
  minTurnsForReward: 2,
  minPlaySecondsForReward: 5,
  maxPointsPerMatch: 150,
  maxPointsPerDayPerPair: 1000,
  maxPointsPerDayPerUser: 1000,
  progressionScope: "pair_shared", // "pair_shared" | "personal" | "combined"
};

const DEFAULT_UNLOCK_RULES = {
  pointsRequired: 0,
  winsRequired: 0,
  prerequisiteGameKey: null,
  prerequisiteMinLevel: 0,
  logic: "AND", // "AND" | "OR"
};

const DEFAULT_LEVEL_THRESHOLDS = [
  0, 100, 250, 450, 700, 1000, 1400, 1850, 2350, 2900,
];

function validateRules(rules = {}) {
  const errors = [];
  const merged = { ...DEFAULT_RULES, ...rules };

  if (!Number.isInteger(merged.startingHandSize) || merged.startingHandSize < 3 || merged.startingHandSize > 10) {
    errors.push("startingHandSize must be an integer between 3 and 10.");
  }
  if (typeof merged.playDrawnCardImmediately !== "boolean") {
    errors.push("playDrawnCardImmediately must be a boolean.");
  }
  if (!["reshuffle_keep_top", "end_compare_hand"].includes(merged.emptyDrawPileRule)) {
    errors.push("emptyDrawPileRule must be 'reshuffle_keep_top' or 'end_compare_hand'.");
  }
  if (!["normal_win", "must_match_rank_or_suit"].includes(merged.finalCardRule)) {
    errors.push("finalCardRule must be 'normal_win' or 'must_match_rank_or_suit'.");
  }
  if (!Number.isInteger(merged.turnTimeoutSec) || merged.turnTimeoutSec < 10 || merged.turnTimeoutSec > 120) {
    errors.push("turnTimeoutSec must be an integer between 10 and 120.");
  }
  if (!Number.isInteger(merged.matchExpiryMin) || merged.matchExpiryMin < 5 || merged.matchExpiryMin > 180) {
    errors.push("matchExpiryMin must be an integer between 5 and 180.");
  }
  if (!Number.isInteger(merged.reconnectGraceSec) || merged.reconnectGraceSec < 15 || merged.reconnectGraceSec > 300) {
    errors.push("reconnectGraceSec must be an integer between 15 and 300.");
  }
  if (typeof merged.allowRematch !== "boolean") {
    errors.push("allowRematch must be a boolean.");
  }
  if (!Number.isInteger(merged.rematchCooldownSec) || merged.rematchCooldownSec < 0 || merged.rematchCooldownSec > 60) {
    errors.push("rematchCooldownSec must be an integer between 0 and 60.");
  }

  return { valid: errors.length === 0, errors, normalized: merged };
}

function validateRewards(rewards = {}) {
  const errors = [];
  const merged = { ...DEFAULT_REWARDS, ...rewards };
  const nonNegInt = (field, max = 10000) => {
    if (!Number.isInteger(merged[field]) || merged[field] < 0 || merged[field] > max) {
      errors.push(`${field} must be an integer between 0 and ${max}.`);
    }
  };
  nonNegInt("participationPoints", 500);
  nonNegInt("winPoints", 1000);
  nonNegInt("lossPoints", 500);
  nonNegInt("streakBonusPerWin", 100);
  nonNegInt("maxStreakBonus", 500);
  nonNegInt("dailyBonusPoints", 500);
  nonNegInt("minTurnsForReward", 50);
  nonNegInt("minPlaySecondsForReward", 600);
  nonNegInt("maxPointsPerMatch", 5000);
  nonNegInt("maxPointsPerDayPerPair", 50000);
  nonNegInt("maxPointsPerDayPerUser", 50000);
  if (!["pair_shared", "personal", "combined"].includes(merged.progressionScope)) {
    errors.push("progressionScope must be 'pair_shared', 'personal', or 'combined'.");
  }
  return { valid: errors.length === 0, errors, normalized: merged };
}

function validateUnlockRules(unlockRules = {}) {
  const errors = [];
  const merged = { ...DEFAULT_UNLOCK_RULES, ...unlockRules };
  if (!Number.isInteger(merged.pointsRequired) || merged.pointsRequired < 0) {
    errors.push("pointsRequired must be a non-negative integer.");
  }
  if (!Number.isInteger(merged.winsRequired) || merged.winsRequired < 0) {
    errors.push("winsRequired must be a non-negative integer.");
  }
  if (!["AND", "OR"].includes(merged.logic)) {
    errors.push("unlockRules.logic must be 'AND' or 'OR'.");
  }
  return { valid: errors.length === 0, errors, normalized: merged };
}

function resolveOtherPlayer(participants, userId) {
  return participants.find((id) => String(id) !== String(userId)) || null;
}

/**
 * Create initial authoritative game state for Match & Draw.
 * Keeps drawPile and both hands inside privateState (never exposed wholesale).
 */
function createInitialState({ participantUserIds, firstPlayerUserId, rules }) {
  const cfg = { ...DEFAULT_RULES, ...(rules || {}) };
  const [p1, p2] = participantUserIds.map(String);
  const deck = cryptoShuffle(createStandardDeck());

  const hand1 = deck.splice(0, cfg.startingHandSize);
  const hand2 = deck.splice(0, cfg.startingHandSize);
  const starterCard = deck.pop();

  const startUser = participantUserIds.map(String).includes(String(firstPlayerUserId))
    ? String(firstPlayerUserId)
    : p1;

  return {
    currentTurnUserId: startUser,
    turnNumber: 1,
    activeCard: starterCard,
    discardPile: [starterCard],
    drawPile: deck,
    hands: {
      [p1]: hand1,
      [p2]: hand2,
    },
    pendingDrawnCardId: null, // set if player drew a playable card and may play it immediately
    lastAction: {
      type: "deal",
      actorUserId: startUser,
      cardCount: cfg.startingHandSize,
      reshuffled: false,
      at: Date.now(),
    },
    winnerUserId: null,
    result: null,
    status: "playing",
    rules: cfg,
  };
}

function getPlayableCardIds(hand, activeCard, pendingDrawnCardId) {
  if (!Array.isArray(hand) || !activeCard) return [];
  return hand
    .filter((card) => {
      if (pendingDrawnCardId && card.id !== pendingDrawnCardId) return false;
      return cardsMatch(card, activeCard);
    })
    .map((c) => c.id);
}

function getLegalActions(engineState, userId) {
  if (engineState.status !== "playing") return { canPlay: [], canDraw: false, canPass: false };
  if (String(engineState.currentTurnUserId) !== String(userId)) {
    return { canPlay: [], canDraw: false, canPass: false };
  }
  const hand = engineState.hands[String(userId)] || [];
  const playable = getPlayableCardIds(hand, engineState.activeCard, engineState.pendingDrawnCardId);
  const canDraw = !engineState.pendingDrawnCardId;
  const canPass = Boolean(engineState.pendingDrawnCardId);
  return { canPlay: playable, canDraw, canPass };
}

function maybeReshuffleDiscard(state) {
  if (state.drawPile.length > 0) return false;
  if (state.rules.emptyDrawPileRule === "end_compare_hand") {
    return false;
  }
  if (state.discardPile.length <= 1) return false;
  const topCard = state.discardPile[state.discardPile.length - 1];
  const rest = state.discardPile.slice(0, -1);
  state.drawPile = cryptoShuffle(rest);
  state.discardPile = [topCard];
  return true;
}

function evaluateHandComparisonWinner(state, participants) {
  const [p1, p2] = participants.map(String);
  const h1 = state.hands[p1] || [];
  const h2 = state.hands[p2] || [];
  if (h1.length !== h2.length) {
    return h1.length < h2.length ? p1 : p2;
  }
  const v1 = handPointValue(h1);
  const v2 = handPointValue(h2);
  if (v1 !== v2) {
    return v1 < v2 ? p1 : p2;
  }
  return null; // true tie
}

/**
 * Pure state transition for Match & Draw actions:
 * - play: { type: "play", cardInstanceId }
 * - draw: { type: "draw" }
 * - pass: { type: "pass" } (only when pendingDrawnCardId is set)
 */
function applyAction(prevState, participants, actorUserId, action) {
  const actor = String(actorUserId);
  if (prevState.status !== "playing") {
    return { error: "Match is not active.", code: "MATCH_NOT_ACTIVE" };
  }
  if (String(prevState.currentTurnUserId) !== actor) {
    return { error: "It is not your turn.", code: "NOT_YOUR_TURN" };
  }

  const pIds = participants.map(String);
  const opponent = resolveOtherPlayer(pIds, actor);

  // Clone state safely
  const next = {
    ...prevState,
    discardPile: [...prevState.discardPile],
    drawPile: [...prevState.drawPile],
    hands: {
      [pIds[0]]: [...(prevState.hands[pIds[0]] || [])],
      [pIds[1]]: [...(prevState.hands[pIds[1]] || [])],
    },
  };

  if (action.type === "play") {
    const { cardInstanceId } = action;
    if (!cardInstanceId || typeof cardInstanceId !== "string") {
      return { error: "cardInstanceId is required.", code: "ILLEGAL_MOVE" };
    }
    const hand = next.hands[actor];
    const idx = hand.findIndex((c) => c.id === cardInstanceId);
    if (idx === -1) {
      return { error: "Card not found in your hand.", code: "ILLEGAL_MOVE" };
    }
    if (next.pendingDrawnCardId && next.pendingDrawnCardId !== cardInstanceId) {
      return { error: "You may only play the newly drawn card or pass.", code: "ILLEGAL_MOVE" };
    }
    const card = hand[idx];
    if (!cardsMatch(card, next.activeCard)) {
      return { error: "Card must match active card's rank or suit.", code: "ILLEGAL_MOVE" };
    }

    // Play the card
    hand.splice(idx, 1);
    next.discardPile.push(card);
    next.activeCard = card;
    next.pendingDrawnCardId = null;

    if (hand.length === 0) {
      next.status = "finished";
      next.winnerUserId = actor;
      next.result = {
        outcome: "win",
        winnerUserId: actor,
        reason: "emptied_hand",
      };
      next.lastAction = {
        type: "play",
        actorUserId: actor,
        card,
        reshuffled: false,
        at: Date.now(),
      };
      return { state: next, summary: { action: "play", rank: card.rank, suit: card.suit, won: true } };
    }

    next.currentTurnUserId = opponent;
    next.turnNumber += 1;
    next.lastAction = {
      type: "play",
      actorUserId: actor,
      card,
      reshuffled: false,
      at: Date.now(),
    };
    return { state: next, summary: { action: "play", rank: card.rank, suit: card.suit, won: false } };
  }

  if (action.type === "draw") {
    if (next.pendingDrawnCardId) {
      return { error: "Already drew this turn. Play the drawn card or pass.", code: "ILLEGAL_MOVE" };
    }

    let reshuffled = false;
    if (next.drawPile.length === 0) {
      if (next.rules.emptyDrawPileRule === "end_compare_hand") {
        const winner = evaluateHandComparisonWinner(next, pIds);
        next.status = "finished";
        next.winnerUserId = winner;
        next.result = {
          outcome: winner ? "win" : "draw",
          winnerUserId: winner,
          reason: "draw_pile_empty_compare",
        };
        next.lastAction = {
          type: "draw_end",
          actorUserId: actor,
          reshuffled: false,
          at: Date.now(),
        };
        return { state: next, summary: { action: "draw_end", winnerUserId: winner } };
      }
      reshuffled = maybeReshuffleDiscard(next);
      if (next.drawPile.length === 0) {
        const winner = evaluateHandComparisonWinner(next, pIds);
        next.status = "finished";
        next.winnerUserId = winner;
        next.result = {
          outcome: winner ? "win" : "draw",
          winnerUserId: winner,
          reason: "no_cards_left_to_draw",
        };
        next.lastAction = {
          type: "draw_end",
          actorUserId: actor,
          reshuffled,
          at: Date.now(),
        };
        return { state: next, summary: { action: "draw_end", winnerUserId: winner } };
      }
    }

    const drawn = next.drawPile.pop();
    next.hands[actor].push(drawn);
    const drawnIsPlayable = cardsMatch(drawn, next.activeCard);

    if (next.rules.playDrawnCardImmediately && drawnIsPlayable) {
      next.pendingDrawnCardId = drawn.id;
      next.lastAction = {
        type: "draw",
        actorUserId: actor,
        reshuffled,
        canPlayDrawn: true,
        at: Date.now(),
      };
      return { state: next, summary: { action: "draw", reshuffled, canPlayDrawn: true } };
    }

    next.pendingDrawnCardId = null;
    next.currentTurnUserId = opponent;
    next.turnNumber += 1;
    next.lastAction = {
      type: "draw",
      actorUserId: actor,
      reshuffled,
      canPlayDrawn: false,
      at: Date.now(),
    };
    return { state: next, summary: { action: "draw", reshuffled, canPlayDrawn: false } };
  }

  if (action.type === "pass") {
    if (!next.pendingDrawnCardId) {
      return { error: "Cannot pass without drawing a playable card first.", code: "ILLEGAL_MOVE" };
    }
    next.pendingDrawnCardId = null;
    next.currentTurnUserId = opponent;
    next.turnNumber += 1;
    next.lastAction = {
      type: "pass",
      actorUserId: actor,
      reshuffled: false,
      at: Date.now(),
    };
    return { state: next, summary: { action: "pass" } };
  }

  return { error: "Unsupported card action.", code: "ILLEGAL_MOVE" };
}

/**
 * Safe public projection: NEVER includes any player's hand cards or drawPile order.
 */
function buildPublicState(engineState, participants) {
  const handCounts = {};
  for (const uid of participants.map(String)) {
    handCounts[uid] = (engineState.hands[uid] || []).length;
  }
  return {
    activeCard: engineState.activeCard,
    discardCount: engineState.discardPile.length,
    drawCount: engineState.drawPile.length,
    handCounts,
    currentTurnUserId: engineState.currentTurnUserId,
    turnNumber: engineState.turnNumber,
    hasPendingDrawnCard: Boolean(engineState.pendingDrawnCardId),
    lastAction: engineState.lastAction,
    status: engineState.status,
    winnerUserId: engineState.winnerUserId,
    result: engineState.result,
  };
}

/**
 * Strictly private projection for a single authorized participant.
 */
function buildPrivateState(engineState, userId) {
  const uid = String(userId);
  const hand = engineState.hands[uid] || [];
  const legal = getLegalActions(engineState, uid);
  return {
    userId: uid,
    hand,
    pendingDrawnCardId:
      String(engineState.currentTurnUserId) === uid ? engineState.pendingDrawnCardId : null,
    legalActions: legal,
  };
}

module.exports = {
  GAME_KEY: "match_draw",
  DEFAULT_RULES,
  DEFAULT_REWARDS,
  DEFAULT_UNLOCK_RULES,
  DEFAULT_LEVEL_THRESHOLDS,
  validateRules,
  validateRewards,
  validateUnlockRules,
  createInitialState,
  getLegalActions,
  applyAction,
  buildPublicState,
  buildPrivateState,
};
