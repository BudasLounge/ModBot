/**
 * Patch-aware Arena augment index.
 *
 * Arena post-game payloads contain numeric augment platform IDs. CDragon's
 * cherry-augments catalog is the authoritative ID -> name/icon source, and it
 * changes when the game is patched. This module keeps the runtime index in
 * sync and stores the CDragon version that produced it so a hotfix or patch
 * can invalidate the data without an operator running a fetch script.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { patchLabel, isNewerVersion } = require('./augment_version.js');

const RUNTIME_DIR = path.join(__dirname, '..', 'data', 'augments');
const INDEX_FILE = path.join(RUNTIME_DIR, 'arena_augment_index.json');
const METADATA_URL =
  'https://raw.communitydragon.org/latest/content-metadata.json';
const CHERRY_CATALOG_URL =
  'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/cherry-augments.json';
const CDRAGON_GAME_BASE = 'https://raw.communitydragon.org/latest/game';

const VERSION_CHECK_TTL_MS = 30 * 60 * 1000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

let refreshPromise = null;
let lastVersionCheck = 0;
let lastFailureAt = 0;

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return fallback;
  }
}

function normalizeCdragonIconPath(iconPath) {
  if (!iconPath) return null;
  let p = String(iconPath).trim();
  if (!p) return null;
  if (/^https?:\/\//i.test(p)) return p;

  p = p.replace(/^\/+/, '');
  p = p.replace(/^lol-game-data\/assets\//i, '');
  p = p.replace(/^assets\//i, '');
  p = p.toLowerCase();
  p = p.replace(/\.(dds|tex)$/i, '.png');
  return `${CDRAGON_GAME_BASE}/assets/${p}`;
}

function buildArenaIndex(cherryList, gameVersion = null) {
  const byId = {};
  for (const augment of cherryList || []) {
    if (!augment || augment.id === undefined || augment.id === null) continue;
    const icon =
      augment.augmentLargeIconPath || augment.augmentSmallIconPath || null;
    const rarity = String(augment.rarity || '').replace(/^k/, '');
    byId[String(augment.id)] = {
      id: augment.id,
      apiName: augment.augmentNameId || null,
      name: augment.nameTRA || augment.augmentNameId || `Augment ${augment.id}`,
      rarity: augment.rarity ?? null,
      rarityLabel: rarity
        ? rarity.charAt(0).toUpperCase() + rarity.slice(1)
        : 'Unknown',
      desc: augment.summaryDescription || '',
      iconUrl: normalizeCdragonIconPath(icon),
      icon: null,
      wikiDescription: '',
      wikiNotes: '',
      wikiTier: null,
    };
  }

  return {
    gameVersion: gameVersion || 'latest',
    patch: patchLabel(gameVersion),
    fetchedAt: new Date().toISOString(),
    source: 'CommunityDragon cherry-augments.json (all platform IDs)',
    byId,
  };
}

function writeArenaIndex(index) {
  if (!index || !index.byId || Object.keys(index.byId).length === 0) {
    throw new Error('refusing to write an empty Arena augment index');
  }
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const tempPath = `${INDEX_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(index, null, 2));
    fs.renameSync(tempPath, INDEX_FILE);
  } finally {
    try { fs.unlinkSync(tempPath); } catch (_err) {}
  }
}

function readIndexVersion() {
  const index = readJson(INDEX_FILE);
  return index?.gameVersion || index?.version || null;
}

async function fetchJson(url) {
  const response = await axios.get(url, {
    timeout: 30000,
    headers: { 'User-Agent': 'ModBot/1.0 (+https://budaslounge.com)' },
  });
  return response.data;
}

async function getLiveVersion() {
  try {
    const metadata = await fetchJson(METADATA_URL);
    return metadata?.version || null;
  } catch (_err) {
    return null;
  }
}

async function fetchCherryCatalog() {
  const catalog = await fetchJson(CHERRY_CATALOG_URL);
  if (!Array.isArray(catalog) || catalog.length === 0) {
    throw new Error('CommunityDragon cherry-augments payload had no augments');
  }
  return catalog;
}

async function refreshArenaAugmentIndex({
  force = false,
  liveVersion,
  logger = null,
} = {}) {
  const cachedVersion = readIndexVersion();
  // `undefined` means "look it up"; `null` means the caller already tried and
  // metadata was unavailable, so do not hit the endpoint twice.
  const resolvedLiveVersion = liveVersion !== undefined
    ? liveVersion
    : await getLiveVersion();

  if (
    !force &&
    cachedVersion &&
    resolvedLiveVersion &&
    !isNewerVersion(resolvedLiveVersion, cachedVersion)
  ) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date' };
  }
  if (!force && cachedVersion && !resolvedLiveVersion) {
    return { updated: false, version: cachedVersion, reason: 'version-unavailable' };
  }

  try {
    const catalog = await fetchCherryCatalog();
    const index = buildArenaIndex(
      catalog,
      resolvedLiveVersion || cachedVersion || 'latest'
    );
    writeArenaIndex(index);
    lastFailureAt = 0;
    logger?.info?.('[ArenaAugments] Refreshed Arena augment index', {
      version: index.gameVersion,
      patch: index.patch,
      count: Object.keys(index.byId).length,
    });
    return {
      updated: true,
      version: index.gameVersion,
      patch: index.patch,
      count: Object.keys(index.byId).length,
    };
  } catch (err) {
    lastFailureAt = Date.now();
    lastVersionCheck = 0;
    logger?.warn?.('[ArenaAugments] Refresh failed; keeping existing index', {
      err: err?.message,
      cachedVersion,
    });
    return {
      updated: false,
      version: cachedVersion,
      error: err?.message || String(err),
    };
  }
}

/**
 * Refresh the Arena index when a new CDragon version is available.
 *
 * The payload's `gameVersion` is a Riot four-part build (for example
 * 16.9.772.1032), while CDragon's metadata uses a different concatenated build
 * (16.9.7728292+branch...). They cannot be compared directly, so the CDragon
 * metadata poll is the only version source. The payload is accepted for API
 * compatibility but deliberately not used for the comparison.
 */
async function ensureArenaAugmentIndex({ payload = null, logger = null, force = false } = {}) {
  const cachedVersion = readIndexVersion();

  if (!force && lastFailureAt && Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) {
    return { updated: false, version: cachedVersion, reason: 'retry-backoff' };
  }
  if (!force && cachedVersion && Date.now() - lastVersionCheck < VERSION_CHECK_TTL_MS) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date-cached' };
  }

  const liveVersion = await getLiveVersion();
  lastVersionCheck = Date.now();

  if (
    !force &&
    cachedVersion &&
    liveVersion &&
    !isNewerVersion(liveVersion, cachedVersion)
  ) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date-metadata' };
  }
  if (!force && cachedVersion && !liveVersion) {
    return { updated: false, version: cachedVersion, reason: 'version-unavailable' };
  }

  if (refreshPromise) return refreshPromise;
  refreshPromise = refreshArenaAugmentIndex({
    force,
    liveVersion,
    logger,
  }).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

module.exports = {
  INDEX_FILE,
  normalizeCdragonIconPath,
  buildArenaIndex,
  writeArenaIndex,
  readIndexVersion,
  getLiveVersion,
  refreshArenaAugmentIndex,
  ensureArenaAugmentIndex,
};
