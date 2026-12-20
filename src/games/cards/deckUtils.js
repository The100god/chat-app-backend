const crypto = require("crypto");

const SUITS = ["hearts", "diamonds", "clubs", "spades"];
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];

/**
 * Create a standard 52-card deck with unique server-generated cardInstanceIds.
 * Clients never supply or mutate card faces/values.
 */
function createStandardDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({
        id: crypto.randomUUID(),
        suit,
        rank,
      });
    }
  }
  return deck;
}

/**
 * Cryptographically secure Fisher-Yates shuffle using crypto.randomInt.
 */
function cryptoShuffle(cards) {
  const arr = [...cards];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function cardsMatch(a, b) {
  if (!a || !b) return false;
  return a.suit === b.suit || a.rank === b.rank;
}

function cardPointValue(card) {
  if (!card) return 0;
  if (card.rank === "A") return 1;
  if (card.rank === "J" || card.rank === "Q" || card.rank === "K") return 10;
  return parseInt(card.rank, 10) || 0;
}

function handPointValue(hand) {
  if (!Array.isArray(hand)) return 0;
  return hand.reduce((sum, c) => sum + cardPointValue(c), 0);
}

module.exports = {
  SUITS,
  RANKS,
  createStandardDeck,
  cryptoShuffle,
  cardsMatch,
  cardPointValue,
  handPointValue,
};
