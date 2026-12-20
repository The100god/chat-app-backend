const SystemConfig = require("../models/SystemConfig");
const GameGamificationConfig = require("../models/GameGamificationConfig");
const defaultConfigs = require("../config/defaultAdminConfigs");

const CACHE_TTL_MS = 60 * 1000;
let cachedConfig = null;
let lastCacheTime = 0;

function detectPlatform(req) {
  const hint = (
    req.headers?.["x-client-platform"] ||
    req.headers?.["client-platform"] ||
    ""
  )
    .toString()
    .toLowerCase()
    .trim();
  if (hint === "mobile" || hint === "ios" || hint === "android") return "mobile";
  if (hint === "web") return "web";
  return "all";
}

function invalidateConfigCache() {
  cachedConfig = null;
  lastCacheTime = 0;
}

async function getConfigFromDbOrSeed(category) {
  let doc = await SystemConfig.findOne({ category }).lean();
  if (!doc && defaultConfigs[category]) {
    doc = await SystemConfig.create({
      category,
      key: `config_${category}`,
      data: defaultConfigs[category],
      updatedBy: "system",
      updatedAt: new Date(),
    });
  }
  const data = doc ? doc.data : defaultConfigs[category] || null;
  // Backfill newly introduced feature flags / games for existing DB documents without overwriting admin choices
  if ((category === "features" || category === "together_games") && data && defaultConfigs[category]) {
    return { ...defaultConfigs[category], ...data };
  }
  return data;
}

async function getPublicConfigData() {
  const now = Date.now();
  if (cachedConfig && now - lastCacheTime < CACHE_TTL_MS) {
    return cachedConfig;
  }
  const categories = [
    "features",
    "themes",
    "animated_bg",
    "together_games",
    "couple_activities",
    "mobile_app",
  ];
  const payload = {};
  for (const cat of categories) {
    payload[cat] = await getConfigFromDbOrSeed(cat);
  }
  cachedConfig = payload;
  lastCacheTime = now;
  return payload;
}

function isFeatureEnabled(features, key, platform = "all") {
  if (!features || typeof features !== "object") return true;
  const feat = features[key];
  if (!feat) return true;
  if (feat.platform && feat.platform !== "all" && platform !== "all" && feat.platform !== platform) {
    return false;
  }
  return feat.enabled !== false;
}

async function isGameAllowed(gameId) {
  try {
    const config = await getPublicConfigData();
    const features = config?.features;
    if (!isFeatureEnabled(features, "feature_together_hub")) {
      return { allowed: false, reason: "Together Hub is currently disabled by administrator." };
    }
    const normalizedId = gameId === "catchpartner" ? "pakdam_pakdai" : gameId;
    const gameEntry = config?.together_games?.[normalizedId] || config?.together_games?.[gameId];
    if (gameEntry && gameEntry.enabled === false) {
      return { allowed: false, reason: `${gameEntry.title || gameId} is currently disabled.` };
    }
    const gamificationId = gameId === "pakdam_pakdai" ? "catchpartner" : gameId;
    const gDoc = await GameGamificationConfig.findOne({ gameId: gamificationId }).select("enabled title").lean();
    if (gDoc && gDoc.enabled === false) {
      return { allowed: false, reason: `${gDoc.title || gameId} is currently disabled.` };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

async function isActivityAllowed(activityId) {
  try {
    const config = await getPublicConfigData();
    if (!isFeatureEnabled(config?.features, "feature_together_hub")) {
      return { allowed: false, reason: "Together Hub is currently disabled by administrator." };
    }
    const entry = config?.couple_activities?.[activityId];
    if (entry && entry.enabled === false) {
      return { allowed: false, reason: `${entry.title || activityId} is currently disabled.` };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

const MAINTENANCE_EXEMPT_PREFIXES = [
  "/api/health",
  "/api/config/public",
  "/api/admin",
  "/uploads",
];

async function maintenanceGuard(req, res, next) {
  try {
    if (MAINTENANCE_EXEMPT_PREFIXES.some((p) => req.path.startsWith(p))) {
      return next();
    }
    const config = await getPublicConfigData();
    const platform = detectPlatform(req);
    const globalMaint = config?.features?.maintenance_mode;
    if (globalMaint?.enabled) {
      return res.status(503).json({
        success: false,
        code: "MAINTENANCE_MODE",
        message: globalMaint.message || "Chugli is currently undergoing scheduled maintenance. Please check back soon.",
      });
    }
    if (platform === "mobile" && config?.mobile_app?.maintenanceMode) {
      return res.status(503).json({
        success: false,
        code: "MAINTENANCE_MODE",
        message:
          config.mobile_app.maintenanceMessage ||
          "Chugli Mobile is currently undergoing scheduled maintenance. Please check back soon.",
      });
    }
    return next();
  } catch {
    return next();
  }
}

function requireFeature(featureKey) {
  return async (req, res, next) => {
    try {
      const config = await getPublicConfigData();
      const platform = detectPlatform(req);
      if (!isFeatureEnabled(config?.features, featureKey, platform)) {
        const feat = config?.features?.[featureKey];
        return res.status(403).json({
          success: false,
          code: "FEATURE_DISABLED",
          feature: featureKey,
          message: feat?.message || `${feat?.name || featureKey} is currently disabled by administrator.`,
        });
      }
      return next();
    } catch {
      return next();
    }
  };
}

module.exports = {
  detectPlatform,
  invalidateConfigCache,
  getConfigFromDbOrSeed,
  getPublicConfigData,
  isFeatureEnabled,
  isGameAllowed,
  isActivityAllowed,
  maintenanceGuard,
  requireFeature,
};
