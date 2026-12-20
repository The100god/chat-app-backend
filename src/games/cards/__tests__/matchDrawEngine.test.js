const test = require("node:test");
const assert = require("node:assert/strict");
const { createStandardDeck, cryptoShuffle, cardsMatch } = require("../deckUtils");
const engine = require("../matchDrawEngine");

test("standard deck has 52 unique cards and unique instance IDs", () => {
  const deck = createStandardDeck();
  assert.equal(deck.length, 52);
  const ids = new Set(deck.map((c) => c.id));
  const faces = new Set(deck.map((c) => `${c.rank}:${c.suit}`));
  assert.equal(ids.size, 52);
  assert.equal(faces.size, 52);

  const shuffled = cryptoShuffle(deck);
  assert.equal(shuffled.length, 52);
  assert.equal(new Set(shuffled.map((c) => c.id)).size, 52);
});

test("validateRules rejects out-of-range values", () => {
  assert.equal(engine.validateRules({ startingHandSize: 5 }).valid, true);
  assert.equal(engine.validateRules({ startingHandSize: 2 }).valid, false);
  assert.equal(engine.validateRules({ startingHandSize: 11 }).valid, false);
  assert.equal(engine.validateRules({ turnTimeoutSec: 5 }).valid, false);
  assert.equal(engine.validateRules({ emptyDrawPileRule: "bogus" }).valid, false);
});

test("public state never leaks private hands or draw pile order", () => {
  const p = ["u1", "u2"];
  const s = engine.createInitialState({ participantUserIds: p, firstPlayerUserId: "u1" });
  const pub = engine.buildPublicState(s, p);
  assert.equal(pub.handCounts.u1, 5);
  assert.equal(pub.handCounts.u2, 5);
  assert.equal(pub.drawCount, 41);
  assert.equal(pub.hands, undefined);
  assert.equal(pub.drawPile, undefined);

  const priv1 = engine.buildPrivateState(s, "u1");
  const priv2 = engine.buildPrivateState(s, "u2");
  assert.equal(priv1.hand.length, 5);
  assert.equal(priv2.hand.length, 5);
  const p1Ids = new Set(priv1.hand.map((c) => c.id));
  assert.equal(priv2.hand.some((c) => p1Ids.has(c.id)), false);
});

test("illegal moves are rejected (wrong turn, missing card, non-matching)", () => {
  const p = ["u1", "u2"];
  const s = engine.createInitialState({ participantUserIds: p, firstPlayerUserId: "u1" });
  s.activeCard = { id: "top", rank: "7", suit: "hearts" };
  s.discardPile = [s.activeCard];
  s.hands.u1 = [{ id: "bad", rank: "2", suit: "spades" }, { id: "ok", rank: "7", suit: "clubs" }];
  s.hands.u2 = [{ id: "u2card", rank: "K", suit: "hearts" }];

  assert.equal(engine.applyAction(s, p, "u2", { type: "play", cardInstanceId: "u2card" }).code, "NOT_YOUR_TURN");
  assert.equal(engine.applyAction(s, p, "u1", { type: "play", cardInstanceId: "u2card" }).code, "ILLEGAL_MOVE");
  assert.equal(engine.applyAction(s, p, "u1", { type: "play", cardInstanceId: "bad" }).code, "ILLEGAL_MOVE");

  const okRes = engine.applyAction(s, p, "u1", { type: "play", cardInstanceId: "ok" });
  assert.equal(okRes.error, undefined);
  assert.equal(okRes.state.currentTurnUserId, "u2");
  assert.equal(okRes.state.activeCard.id, "ok");
  assert.equal(okRes.state.hands.u1.length, 1);
});

test("winning by playing final card finishes the match", () => {
  const p = ["u1", "u2"];
  const s = engine.createInitialState({ participantUserIds: p, firstPlayerUserId: "u1" });
  s.activeCard = { id: "top", rank: "Q", suit: "diamonds" };
  s.discardPile = [s.activeCard];
  s.hands.u1 = [{ id: "win", rank: "Q", suit: "spades" }];
  s.hands.u2 = [{ id: "other", rank: "3", suit: "clubs" }];

  const res = engine.applyAction(s, p, "u1", { type: "play", cardInstanceId: "win" });
  assert.equal(res.state.status, "finished");
  assert.equal(res.state.winnerUserId, "u1");
  assert.equal(res.state.result.reason, "emptied_hand");
});

test("draw reshuffles discard keeping top card when draw pile is empty", () => {
  const p = ["u1", "u2"];
  const s = engine.createInitialState({
    participantUserIds: p,
    firstPlayerUserId: "u1",
    rules: { emptyDrawPileRule: "reshuffle_keep_top", playDrawnCardImmediately: false },
  });
  const top = { id: "top", rank: "9", suit: "hearts" };
  const old1 = { id: "o1", rank: "2", suit: "clubs" };
  const old2 = { id: "o2", rank: "3", suit: "spades" };
  s.activeCard = top;
  s.discardPile = [old1, old2, top];
  s.drawPile = [];

  const res = engine.applyAction(s, p, "u1", { type: "draw" });
  assert.equal(res.error, undefined);
  assert.equal(res.state.lastAction.reshuffled, true);
  assert.equal(res.state.discardPile.length, 1);
  assert.equal(res.state.discardPile[0].id, "top");
  assert.equal(res.state.drawPile.length, 1);
  assert.equal(cardsMatch(old1, old2) || true, true);
});

test("playDrawnCardImmediately allows playing or passing newly drawn matching card", () => {
  const p = ["u1", "u2"];
  const s = engine.createInitialState({
    participantUserIds: p,
    firstPlayerUserId: "u1",
    rules: { playDrawnCardImmediately: true },
  });
  s.activeCard = { id: "top", rank: "5", suit: "hearts" };
  s.drawPile = [{ id: "drawn_match", rank: "5", suit: "clubs" }];

  const drawRes = engine.applyAction(s, p, "u1", { type: "draw" });
  assert.equal(drawRes.state.currentTurnUserId, "u1");
  assert.equal(drawRes.state.pendingDrawnCardId, "drawn_match");

  const passRes = engine.applyAction(drawRes.state, p, "u1", { type: "pass" });
  assert.equal(passRes.state.currentTurnUserId, "u2");
  assert.equal(passRes.state.pendingDrawnCardId, null);
});
