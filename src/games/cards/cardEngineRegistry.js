const matchDrawEngine = require("./matchDrawEngine");

const CARD_ENGINES = {
  [matchDrawEngine.GAME_KEY]: matchDrawEngine,
};

function getCardEngine(gameKey) {
  return CARD_ENGINES[gameKey] || null;
}

function listCardEngineKeys() {
  return Object.keys(CARD_ENGINES);
}

module.exports = {
  getCardEngine,
  listCardEngineKeys,
};
