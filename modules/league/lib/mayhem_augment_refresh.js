/**
 * Patch-aware Mayhem augment index.
 *
 * The match payload only carries numeric augment IDs. This module keeps the
 * ID index in sync with CommunityDragon and refuses to cross Arena/Mayhem
 * pools. It is intentionally safe to call from the match receiver: refresh
 * failures are logged and the existing index is kept.
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { patchLabel, isNewerVersion } = require('./augment_version.js');

const RUNTIME_DIR = path.join(__dirname, '..', 'data', 'augments');
const INDEX_FILE = path.join(RUNTIME_DIR, 'mayhem_augment_index.json');
const SEED_INDEX_FILE = path.join(__dirname, '..', 'mayhem_augment_index.json');
const WIKI_FILE = path.join(__dirname, '..', 'mayhem_wiki_data.json');
const METADATA_URL =
  'https://raw.communitydragon.org/latest/content-metadata.json';
const CATALOG_URL =
  'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/cherry-augments.json';
const LISTS_URL =
  'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/augment-lists.json';

const GOA_ALIASES = {
  HEAVY: 'Pentakill: HEAVY',
  POWER: 'Pentakill: POWER',
  THRASH: 'Pentakill: THRASH',
  DOOM: 'Pentakill: DOOM',
};
const NAME_OVERRIDES = {
  2102: 'Pressure Cooker',
  2108: 'Support Main',
  3176: 'Pentakill Augment',
};

let refreshPromise = null;
let lastVersionCheck = 0;
let lastFailureAt = 0;
const VERSION_CHECK_TTL_MS = 30 * 60 * 1000;
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return fallback;
  }
}

function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/quest:/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function readIndexVersion() {
  const index = readJson(INDEX_FILE) || readJson(SEED_INDEX_FILE);
  return index?.version || index?.patch || null;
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

function buildIndex(catalog, lists, wiki, version) {
  const byNameId = new Map(
    (catalog || [])
      .filter((entry) => entry && entry.augmentNameId)
      .map((entry) => [entry.augmentNameId, entry])
  );
  const wikiByName = new Map(
    Object.keys(wiki || {}).map((name) => [normalizeName(name), name])
  );

  const modes = {};
  for (const mode of lists || []) {
    const modeName = mode.modeName;
    if (!modeName) continue;
    const byId = {};
    for (const assetPath of mode.augmentList || []) {
      const key = String(assetPath).split('/').pop();
      const entry =
        byNameId.get(key) ||
        byNameId.get(`ARAM_${key}`) ||
        byNameId.get(key.replace(/^ARAM_/, ''));
      if (!entry) continue;

      const id = Number(entry.id);
      const rawName = String(entry.nameTRA || '').trim();
      const name = NAME_OVERRIDES[id] || rawName || `Augment ${id}`;
      let wikiName =
        wikiByName.get(normalizeName(name)) ||
        wikiByName.get(normalizeName(entry.augmentNameId)) ||
        null;
      if (!wikiName && GOA_ALIASES[name]) {
        wikiName = wikiByName.get(normalizeName(GOA_ALIASES[name])) || null;
      }
      if (!wikiName && name.startsWith('Quest: ')) {
        wikiName = wikiByName.get(normalizeName(name.slice(7))) || null;
      }

      byId[String(id)] = {
        id,
        name,
        nameId: entry.augmentNameId || null,
        icon: entry.augmentSmallIconPath || null,
        rarity: String(entry.rarity || '').replace(/^k/, '') || null,
        wikiName,
        mode: modeName,
      };
    }
    modes[modeName] = { byId };
  }

  return {
    version: version || 'latest',
    patch: patchLabel(version),
    generatedAt: new Date().toISOString(),
    source:
      'CommunityDragon cherry-augments.json + augment-lists.json; wiki names joined locally',
    modes,
  };
}

async function writeIndex(index) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const temp = `${INDEX_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(index, null, 2));
    fs.renameSync(temp, INDEX_FILE);
  } finally {
    try { fs.unlinkSync(temp); } catch (_err) {}
  }
}

async function refreshMayhemAugmentIndex({ force = false, version = null, liveVersion, logger = null } = {}) {
  // `undefined` means "look it up"; `null` means the caller already tried and
  // metadata was unavailable, so do not hit the endpoint twice.
  const resolvedLiveVersion = liveVersion !== undefined
    ? liveVersion
    : ((await getLiveVersion()) || version);
  const cachedVersion = readIndexVersion();
  if (!force && cachedVersion && resolvedLiveVersion && !isNewerVersion(resolvedLiveVersion, cachedVersion)) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date' };
  }

  try {
    const [catalog, lists] = await Promise.all([
      fetchJson(CATALOG_URL),
      fetchJson(LISTS_URL),
    ]);
    const wiki = readJson(WIKI_FILE, {}) || {};
    const index = buildIndex(catalog, lists, wiki, resolvedLiveVersion || cachedVersion);
    await writeIndex(index);
    lastFailureAt = 0;
    logger?.info?.('[MayhemAugments] Refreshed augment index', {
      version: index.version,
      patch: index.patch,
      modes: Object.fromEntries(
        Object.entries(index.modes).map(([mode, data]) => [mode, Object.keys(data.byId).length])
      ),
    });
    return { updated: true, version: index.version, patch: index.patch };
  } catch (err) {
    lastVersionCheck = 0;
    lastFailureAt = Date.now();
    logger?.warn?.('[MayhemAugments] Refresh failed; keeping existing index', {
      err: err?.message,
      cachedVersion,
    });
    return { updated: false, version: cachedVersion, error: err?.message || String(err) };
  }
}

async function ensureMayhemAugmentIndex({
  logger = null,
  force = false,
} = {}) {
  const cachedVersion = readIndexVersion();
  if (!force && lastFailureAt && Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) {
    return { updated: false, version: cachedVersion, reason: 'retry-backoff' };
  }
  if (!force && cachedVersion && Date.now() - lastVersionCheck < VERSION_CHECK_TTL_MS) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date-cached' };
  }

  // The payload's gameVersion is a Riot four-part build, while CDragon uses a
  // different concatenated build. Use CDragon metadata as the only version
  // source; poll it at most every 30 minutes.
  const liveVersion = await getLiveVersion();
  lastVersionCheck = Date.now();
  if (!force && cachedVersion && liveVersion && !isNewerVersion(liveVersion, cachedVersion)) {
    return { updated: false, version: cachedVersion, reason: 'up-to-date-metadata' };
  }
  if (!force && cachedVersion && !liveVersion) {
    return { updated: false, version: cachedVersion, reason: 'version-unavailable' };
  }

  if (refreshPromise) return refreshPromise;
  refreshPromise = refreshMayhemAugmentIndex({
    force,
    liveVersion,
    logger,
  }).finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function ensureMayhemAugmentIndexForPayload(payload, logger = null) {
  if (!payload || !isMayhemPayload(payload)) {
    return { updated: false, reason: 'not-mayhem' };
  }
  return ensureMayhemAugmentIndex({ logger });
}

function isMayhemPayload(payload) {
  const gameMode = String(payload?.gameMode || '').toUpperCase();
  return gameMode === 'KIWI' || gameMode === 'KIWI_JADE' || Number(payload?.queueId) === 2400;
}

module.exports = {
  INDEX_FILE,
  SEED_INDEX_FILE,
  refreshMayhemAugmentIndex,
  ensureMayhemAugmentIndex,
  ensureMayhemAugmentIndexForPayload,
  isNewerVersion,
  patchLabel,
  readIndexVersion,
  getLiveVersion,
  buildIndex,
};
