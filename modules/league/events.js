const axios = require('axios');
const http = require('http');
const fs = require('fs');
const path = require('path');
const nodeHtmlToImage = require('node-html-to-image');

const {
  ActionRowBuilder,
  ModalBuilder,
  RadioGroupBuilder,
  RadioGroupOptionBuilder,
  CheckboxBuilder,
  TextInputBuilder,
  TextInputStyle,
  EmbedBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags
} = require('discord.js');

require('dotenv').config();

const ApiClient = require("../../core/js/APIClient.js");
const api = new ApiClient();
const {
  buildMatchTagLine,
  parseMatchTagLine,
  normalizeManualKeywords,
  upsertKeywordsInContent,
} = require('./lib/match_tags.js');
const MatchArchive = require('./lib/match_archive.js');
const { prepareArenaScoreboardData, buildChampionIdMap } = require('./lib/arena_scoreboard.js');
const {
  ensureMayhemAugmentIndexForPayload,
  INDEX_FILE: MAYHEM_AUGMENT_INDEX_FILE,
  SEED_INDEX_FILE: MAYHEM_SEED_INDEX_FILE,
} = require('./lib/mayhem_augment_refresh.js');
const { ensureArenaAugmentIndex } = require('./lib/arena_augment_refresh.js');
const {
  isMatchEventPayload,
  normalizeMatchEvent,
  sessionKey,
  buildLiveScoreboardData,
  buildMatchEventEmbedData,
  buildMatchEventContent,
} = require('./lib/live_events.js');

// Persistent on-disk archive of final post-match payloads. Instantiated in
// register_handlers once the module logger is available so the archive can
// share the same log stream as the rest of the league module.
let matchArchive = null;

// Cache for recent matches to allow "Identify Augment" interactions
// Key: gameId, Value: { players: [{ user_id, augments: [id1, id2...] }] }
const recentMatchAugments = new Map();

// Cache for full match payload to support "Show More Stats" (5-min TTL)
// Key: gameId (string), Value: { payload, uploaderInfos }
const recentMatchData = new Map();

// File path for persistent Augment ID->Name mapping
const AUGMENT_ID_FILE = path.join(__dirname, 'augment_ids.json');

const RIOT_API_KEY = process.env.RIOT_API_KEY;
let logger;
const pendingMatches = new Map();
// partyId -> timestamp (ms) of the last invite we posted, for debouncing.
const recentLobbyInvites = new Map();
// sessionId (or partyId fallback) -> tracked match-event message.
const recentMatchEvents = new Map();
// Bound concurrent puppeteer renders so a burst of games cannot exhaust the host.
const MATCH_EVENT_RENDER_MAX_CONCURRENT = 2;
const MATCH_EVENT_RENDER_TIMEOUT_MS = 20000;
let liveRenderInFlight = 0;

const MATCH_WEBHOOK_PORT = parseInt(process.env.MATCH_WEBHOOK_PORT || '38900', 10);
const MATCH_WEBHOOK_HOST = process.env.MATCH_WEBHOOK_HOST || '0.0.0.0';
const MATCH_WEBHOOK_PATH = process.env.MATCH_WEBHOOK_PATH || '/lol/match';
const MATCH_WEBHOOK_SECRET = process.env.MATCH_WEBHOOK_SECRET;
const MATCH_WEBHOOK_CHANNEL = process.env.MATCH_WEBHOOK_CHANNEL;
const LOBBY_INVITE_CHANNEL = process.env.LOBBY_INVITE_CHANNEL || '1140019871736938537';
const MATCH_DEBOUNCE_MS = 10000;

// --- Lobby invite ingest ---
// How long to wait before applying a debounced embed edit when rapid
// join/leave payloads arrive for the same partyId.
const LOBBY_INVITE_EDIT_DEBOUNCE_MS = 5000; // 5 seconds
// After this much inactivity the in-memory tracking entry is discarded.
// The posted Discord message is NOT deleted; only the Map entry is freed.
const LOBBY_INVITE_TTL_MS = 30 * 60 * 1000; // 30 minutes
// How long after a lobby-closed edit before the message is deleted from the channel.
const LOBBY_CLOSED_DELETE_DELAY_MS = 10 * 60 * 1000; // 10 minutes
// Lobby capacity for the "spaces left" calculation.
// Custom games seat a full SR custom (2×5 = 10); Arena uses 2×8 = 16;
// every other matchmade queue caps the premade party at 5.
const LOBBY_SLOTS_CUSTOM = 10;
const LOBBY_SLOTS_ARENA = 16;
const LOBBY_SLOTS_DUO = 2;
const LOBBY_SLOTS_DEFAULT = 5;

// --- Match event stream (in queue / in game / live scoreboard) ---
// Tracking entries expire after this much inactivity. The message is deleted
// immediately on an explicit `ended` event; the final scoreboard is posted by
// the separate match-webhook channel.
const MATCH_EVENT_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours

const LEAGUE_EDIT_KEYWORDS_PREFIX = 'LEAGUE_EDIT_KEYWORDS_';
const LEAGUE_KEYWORDS_MODAL_PREFIX = 'LEAGUE_KW_MODAL_';
const LEAGUE_KEYWORDS_FIELD_ID = 'match_keywords';
let matchServerStarted = false;

/* =====================================================
   Riot Endpoints (NA)
===================================================== */

const RIOT_ACCOUNT_BY_RIOT_ID =
  'https://americas.api.riotgames.com/riot/account/v1/accounts/by-riot-id/';
const RIOT_ACCOUNT_BY_PUUID =
  'https://americas.api.riotgames.com/riot/account/v1/accounts/by-puuid/';
const RIOT_SUMMONER_BY_NAME_NA =
  'https://na1.api.riotgames.com/lol/summoner/v4/summoners/by-name/';
const RIOT_SUMMONER_BY_PUUID_NA =
  'https://na1.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/';
const RIOT_LEAGUE_BY_SUMMONER_NA =
  'https://na1.api.riotgames.com/lol/league/v4/entries/by-summoner/';
const RIOT_LEAGUE_BY_PUUID_NA =
  'https://na1.api.riotgames.com/lol/league/v4/entries/by-puuid/';

const riotHttp = axios.create({ timeout: 15000 });

async function riotGet(url) {
  logger.info(`[Riot] GET ${url}`);
  return riotHttp.get(url, {
    headers: { 'X-Riot-Token': RIOT_API_KEY },
  });
}

/* =====================================================
   Helpers
===================================================== */

function normalizeRole(input) {
  if (!input) return 'fill';
  const map = {
    top: 'top',
    jungle: 'jg',
    jg: 'jg',
    mid: 'mid',
    adc: 'adc',
    bot: 'adc',
    sup: 'sup',
    support: 'sup',
  };
  return map[input.toLowerCase()] || 'fill';
}

function extractRanks(entries) {
  let soloRank = 'unranked';
  let flexRank = null;

  for (const e of entries) {
    if (e.queueType === 'RANKED_SOLO_5x5') {
      soloRank = `${e.tier} ${e.rank}`;
    }
    if (e.queueType === 'RANKED_FLEX_SR') {
      flexRank = `${e.tier} ${e.rank}`;
    }
  }

  return { soloRank, flexRank };
}

function parseRiotId(raw) {
  const idx = raw.lastIndexOf('#');
  if (idx === -1) return null;
  return {
    gameName: raw.slice(0, idx).trim(),
    tagLine: raw.slice(idx + 1).trim(),
  };
}

function formatName(player) {
  if (!player) return 'unknown';
  if (player.riotIdGameName) {
    return `${player.riotIdGameName}${player.riotIdTagLine ? '#' + player.riotIdTagLine : ''}`;
  }
  if (player.summonerName) return player.summonerName;
  return 'unknown';
}

async function resolvePlayerIdentityByPuuid(puuid) {
  const normalizedPuuid = String(puuid || '').trim();
  if (!normalizedPuuid) return null;
  if (!RIOT_API_KEY) {
    logger?.info?.('[LoL Match Ingest] Riot API key missing; skipping PUUID identity lookup', { puuid: normalizedPuuid });
    return null;
  }

  try {
    logger.info('[LoL Match Ingest] Resolving Riot account by PUUID', { puuid: normalizedPuuid });
    const response = await riotGet(
      `${RIOT_ACCOUNT_BY_PUUID}${encodeURIComponent(normalizedPuuid)}`
    );
    const gameName = String(response?.data?.gameName || '').trim();
    const tagLine = String(response?.data?.tagLine || '').trim();

    if (!gameName) {
      logger.info('[LoL Match Ingest] Riot account lookup returned no username for PUUID', {
        puuid: normalizedPuuid,
      });
      return null;
    }

    return {
      puuid: normalizedPuuid,
      riotIdGameName: gameName,
      riotIdTagLine: tagLine || null,
      summonerName: gameName,
    };
  } catch (err) {
    logger.error('[LoL Match Ingest] Failed to resolve Riot account by PUUID', {
      puuid: normalizedPuuid,
      err: err?.message,
    });
    return null;
  }
}

async function enrichPayloadPlayerIdentities(payload, resolver = resolvePlayerIdentityByPuuid) {
  if (!payload || typeof payload !== 'object') return payload;

  const playersByPuuid = new Map();
  const addPlayer = (player) => {
    if (!player || typeof player !== 'object') return;

    const puuid = String(player.puuid || player.PUUID || '').trim();
    if (!puuid) return;

    const hasName = Boolean(String(player.riotIdGameName || player.summonerName || '').trim());
    if (hasName) return;

    if (!playersByPuuid.has(puuid)) {
      playersByPuuid.set(puuid, []);
    }
    playersByPuuid.get(puuid).push(player);
  };

  for (const team of payload?.teams || []) {
    for (const player of team?.players || []) {
      addPlayer(player);
    }
  }
  for (const player of payload?.arenaPlayers || []) {
    addPlayer(player);
  }
  for (const player of payload?.statsBlock?.players || []) {
    addPlayer(player);
  }
  addPlayer(payload?.localPlayer);

  if (playersByPuuid.size === 0) return payload;

  logger?.info?.('[LoL Match Ingest] Resolving missing player identities from PUUIDs', {
    gameId: payload.gameId || payload.reportGameId || null,
    playerCount: playersByPuuid.size,
  });

  const resolvedPlayers = await Promise.all(
    Array.from(playersByPuuid.keys()).map(async (puuid) => [puuid, await resolver(puuid)])
  );

  let resolvedCount = 0;
  for (const [puuid, identity] of resolvedPlayers) {
    if (!identity) continue;
    resolvedCount += 1;

    for (const player of playersByPuuid.get(puuid) || []) {
      if (!player.puuid && player.PUUID) {
        player.puuid = player.PUUID;
      }
      if (!player.riotIdGameName && identity.riotIdGameName) {
        player.riotIdGameName = identity.riotIdGameName;
      }
      if (!player.riotIdTagLine && identity.riotIdTagLine) {
        player.riotIdTagLine = identity.riotIdTagLine;
      }
      if (!player.summonerName && identity.summonerName) {
        player.summonerName = identity.summonerName;
      }
    }
  }

  logger?.info?.('[LoL Match Ingest] Finished PUUID identity resolution', {
    gameId: payload.gameId || payload.reportGameId || null,
    attempted: playersByPuuid.size,
    resolved: resolvedCount,
  });

  return payload;
}

function getUploaderInfo(payload) {
  const teams = Array.isArray(payload?.teams) ? payload.teams : [];
  const winningTeam = teams.find((t) => t.isWinningTeam);

  // Arena (CHERRY) matches don't expose a winningTeam in the SR sense;
  // resolve the uploader from arenaPlayers[] when present and fall back
  // to its placement to populate `result`.
  if (isArenaMatch(payload) && Array.isArray(payload?.arenaPlayers) && payload.arenaPlayers.length > 0) {
    const localArena = payload.arenaPlayers.find((p) => p?.isLocalPlayer);
    const arenaName =
      payload?.uploader ||
      payload?.uploadedBy ||
      payload?.uploaderName ||
      payload?.uploaderId ||
      (localArena
        ? (localArena.riotIdGameName
            ? (localArena.riotIdTagLine
                ? `${localArena.riotIdGameName}#${localArena.riotIdTagLine}`
                : localArena.riotIdGameName)
            : (localArena.puuid || 'unknown'))
        : 'unknown');
    let result = 'Unknown';
    const placement = Number(localArena?.placement ?? payload?.arenaLocalPlacement);
    if (Number.isFinite(placement) && placement > 0) {
      if (placement === 1) result = 'Win';
      else if (placement <= 4) result = 'Top 4';
      else result = 'Loss';
    }
    return { name: arenaName, result };
  }

  const localPlayer = payload?.localPlayer || teams.flatMap((t) => t.players || []).find((p) => p?.isLocalPlayer);
  const uploaderName =
    payload?.uploader ||
    payload?.uploadedBy ||
    payload?.uploaderName ||
    payload?.uploaderId ||
    formatName(localPlayer);

  const uploaderPlayer = localPlayer || teams.flatMap((t) => t.players || []).find((p) => formatName(p) === uploaderName);
  const uploaderTeamId = uploaderPlayer?.teamId ?? null;
  const winningTeamId = winningTeam?.teamId ?? null;
  const result = uploaderTeamId && winningTeamId
    ? (uploaderTeamId === winningTeamId ? 'Win' : 'Loss')
    : 'Unknown';

  return { name: uploaderName, result };
}

function mergeUploaderInfos(payload, uploaderInfos = []) {
  const merged = Array.isArray(uploaderInfos) ? uploaderInfos.filter(Boolean) : [];
  const derived = getUploaderInfo(payload);
  const derivedName = normalizeLeagueName(derived?.name);

  if (!derivedName || derivedName === 'unknown') {
    return merged.length > 0 ? merged : (derived ? [derived] : []);
  }

  const existingIndex = merged.findIndex(
    (info) => normalizeLeagueName(info?.name) === derivedName
  );

  if (existingIndex === 0) return merged;
  if (existingIndex > 0) {
    const [existing] = merged.splice(existingIndex, 1);
    merged.unshift(existing);
    return merged;
  }

  merged.unshift(derived);
  return merged;
}

function toDiscordSnowflake(value) {
  const asString = String(value || '').trim();
  if (!/^\d{15,22}$/.test(asString)) return null;
  return asString;
}

function normalizeLeagueName(value) {
  return String(value || '').trim().toLowerCase();
}

function stripRiotTag(value) {
  const normalized = normalizeLeagueName(value);
  const idx = normalized.lastIndexOf('#');
  return idx === -1 ? normalized : normalized.slice(0, idx);
}

function parseLeagueAdminFlag(value) {
  if (typeof value === 'boolean') return value;
  return value === 1 || value === '1' || value === 'true';
}

function collectUploaderDiscordIds(payload) {
  const rawCandidates = [
    payload?.user_id,
    payload?.uploaderId,
    payload?.uploaderUserId,
    payload?.uploadedByUserId,
    payload?.discordUserId,
    payload?.uploaderDiscordId,
  ];

  return Array.from(
    new Set(rawCandidates.map(toDiscordSnowflake).filter(Boolean))
  );
}

function extractParsedMatchTags(content) {
  const lines = String(content || '').split(/\r?\n/);
  for (const line of lines) {
    const parsed = parseMatchTagLine(line);
    if (parsed) return parsed;
  }
  return null;
}

async function loadLeaguePlayerByUserId(userId) {
  try {
    const response = await api.get('league_player', { user_id: userId });
    const rows = Array.isArray(response?.league_players) ? response.league_players : [];
    return rows[0] || null;
  } catch (err) {
    logger.error('[LoL Match Tags] Failed to load league_player row', { userId, err: err?.message });
    return null;
  }
}

async function loadLeaguePlayerByLeagueName(leagueName) {
  if (!leagueName) return null;
  try {
    const response = await api.get('league_player', {});
    const rows = Array.isArray(response?.league_players) ? response.league_players : [];
    const normalized = normalizeLeagueName(leagueName);
    const base = stripRiotTag(leagueName);
    return rows.find((p) => {
      const pFull = normalizeLeagueName(p?.league_name);
      const pBase = stripRiotTag(p?.league_name);
      return (normalized && pFull === normalized) || (base && pBase === base);
    }) || null;
  } catch (err) {
    logger.error('[LoL Match Tags] Failed to load league_player by name', { leagueName, err: err?.message });
    return null;
  }
}

async function canEditMatchKeywords(userId, payload, uploaderInfos = [], tagUploader = null, tagUploaderId = null) {
  if (tagUploaderId && tagUploaderId === userId) {
    return { allowed: true, reason: 'tag_uploader_id', isAdmin: false };
  }

  const uploaderIds = collectUploaderDiscordIds(payload);
  if (uploaderIds.includes(userId)) {
    return { allowed: true, reason: 'uploader_id', isAdmin: false };
  }

  const leaguePlayer = await loadLeaguePlayerByUserId(userId);
  const isAdmin = parseLeagueAdminFlag(leaguePlayer?.league_admin);

  const uploaderNameSet = new Set();
  for (const info of uploaderInfos) {
    const full = normalizeLeagueName(info?.name);
    const base = stripRiotTag(info?.name);
    if (full) uploaderNameSet.add(full);
    if (base) uploaderNameSet.add(base);
  }

  const tagUploaderFull = normalizeLeagueName(tagUploader);
  const tagUploaderBase = stripRiotTag(tagUploader);
  if (tagUploaderFull) uploaderNameSet.add(tagUploaderFull);
  if (tagUploaderBase) uploaderNameSet.add(tagUploaderBase);

  const linkedLeagueName = normalizeLeagueName(leaguePlayer?.league_name);
  const linkedLeagueNameBase = stripRiotTag(leaguePlayer?.league_name);
  if ((linkedLeagueName && uploaderNameSet.has(linkedLeagueName)) ||
      (linkedLeagueNameBase && uploaderNameSet.has(linkedLeagueNameBase))) {
    return { allowed: true, reason: 'uploader_name', isAdmin };
  }

  if (isAdmin) {
    return { allowed: true, reason: 'league_admin', isAdmin: true };
  }

  return { allowed: false, reason: 'not_allowed', isAdmin: false };
}


/* =====================================================
   League DB helpers (for match mentions)
===================================================== */

function collectMatchPuuids(payload) {
  logger.info('[LoL Match Ingest] Collecting PUUIDs from payload');
  const puuidSet = new Set();

  if (!payload?.teams) return [];

  for (const team of payload.teams) {
    for (const player of team.players || []) {
      if (player?.puuid) {
        puuidSet.add(player.puuid);
      }
    }
  }

  const list = Array.from(puuidSet);
  logger.info('[LoL Match Ingest] Collected PUUIDs', { count: list.length });
  return list;
}

async function fetchPlayersByPuuid(puuids) {
  if (!Array.isArray(puuids) || puuids.length === 0) return [];

  try {
    logger.info('[LoL Match Ingest] Fetching league_player records for match PUUIDs', { count: puuids.length });
    const res = await api.get('league_player', {});
    const players = Array.isArray(res?.league_players) ? res.league_players : [];
    const puuidSet = new Set(puuids);

    const matched = players.filter((p) => p?.puuid && puuidSet.has(p.puuid));
    logger.info('[LoL Match Ingest] Matched players against DB', { matched: matched.length });
    return matched;
  } catch (err) {
    logger.error('[LoL Match Ingest] Failed to fetch league players', err);
    return [];
  }
}

// LoL Match Ingest helper: resolve DB rows by Riot ID (NAME#TAG) instead of PUUID
async function resolveMatchPlayers(payload) {
  const teams = Array.isArray(payload?.teams) ? payload.teams : [];

  const riotIds = [];
  for (const team of teams) {
    for (const player of team.players || []) {
      const name = (player?.riotIdGameName || '').trim();
      const tag = (player?.riotIdTagLine || '').trim();
      if (name && tag) {
        riotIds.push(`${name}#${tag}`);
      }
    }
  }

  // Arena payloads carry their roster in arenaPlayers[]; harvest those too so
  // CHERRY matches can be linked to Discord accounts the same way.
  if (Array.isArray(payload?.arenaPlayers)) {
    for (const player of payload.arenaPlayers) {
      const name = (player?.riotIdGameName || '').trim();
      const tag = (player?.riotIdTagLine || '').trim();
      if (name && tag) {
        riotIds.push(`${name}#${tag}`);
      }
    }
  }

  const normalizedRiotIds = Array.from(new Set(riotIds.map((id) => id.toLowerCase())));

  logger.info('[LoL Match Ingest] Resolving match players by Riot ID', {
    riotIdCount: normalizedRiotIds.length,
    riotIds: normalizedRiotIds
  });

  if (normalizedRiotIds.length === 0) return [];

  let players = [];
  try {
    const resAll = await api.get('league_player', {});
    players = Array.isArray(resAll?.league_players) ? resAll.league_players : [];
    logger.info('[LoL Match Ingest] Loaded league_player rows for matching', { totalPlayers: players.length });
  } catch (err) {
    logger.error('[LoL Match Ingest] Failed to load league_player table', err);
    return [];
  }

  const riotIdSet = new Set(normalizedRiotIds);
  const matched = new Map();

  for (const row of players) {
    const leagueName = (row?.league_name || '').trim().toLowerCase();
    if (!leagueName) continue;
    if (riotIdSet.has(leagueName) && !matched.has(leagueName)) {
      matched.set(leagueName, row);
    }
  }

  logger.info('[LoL Match Ingest] Matched players by Riot ID', {
    matched: matched.size,
    matchedLeagueNames: Array.from(matched.keys())
  });

  return Array.from(matched.values());
}

async function createMentionThread(parentMessage, matchedPlayers, gameId, payload) {
  if (!parentMessage || !Array.isArray(matchedPlayers) || matchedPlayers.length === 0) return;

  try {
    logger.info('[LoL Match Ingest] Creating mention thread for matched players', {
      matchedPlayers: matchedPlayers.length,
      gameId,
    });

    // Map riotId (name#tag) to champion for display
    const riotIdToChamp = new Map();
    const teams = Array.isArray(payload?.teams) ? payload.teams : [];
    for (const team of teams) {
      for (const player of team.players || []) {
        const name = (player?.riotIdGameName || '').trim();
        const tag = (player?.riotIdTagLine || '').trim();
        if (name && tag) {
          riotIdToChamp.set(`${name.toLowerCase()}#${tag.toLowerCase()}`, player.championName || 'Unknown');
        }
      }
    }
    const uniqueUserIds = Array.from(
      new Set(
        matchedPlayers
          .map((p) => (p?.user_id ? String(p.user_id).trim() : ''))
          .filter(Boolean)
      )
    );

    if (uniqueUserIds.length === 0) return;

    const threadNameBase = gameId ? `Match ${gameId} players` : 'Match participants';
    const threadName = threadNameBase.slice(0, 90);

    const thread = await parentMessage.startThread({
      name: threadName,
      autoArchiveDuration: 1440,
    });
    logger.info('[LoL Match Ingest] Mention thread created', { threadName, mentions: uniqueUserIds.length });

    const lines = matchedPlayers.map((p, idx) => {
      const label = `Player${idx + 1}`;
      const leagueName = (p?.league_name || 'Unknown').trim();
      const mention = p?.user_id ? ` (<@${String(p.user_id).trim()}>)` : '';
      const champ = riotIdToChamp.get(leagueName.toLowerCase()) || 'Unknown';
      return `${label}: ${leagueName} — ${champ}${mention}`;
    });

    await thread.send({ content: `Players in this match:\n${lines.join('\n')}` });
  } catch (err) {
    logger.error('[LoL Match Ingest] Failed to create mention thread', err);
  }
}


/* =====================================================
   Infographic Logic (Dynamic & Season 2026 Ready)
===================================================== */

// 1. Dynamic Version Cache
let cachedVersion = '14.3.1';
let lastVersionFetch = 0;

// Forfeit helpers
function getForfeitDetails(payload) {
  const isForfeit = Boolean(payload?.forfeit);
  const reasonRaw = payload?.forfeitReason;
  const reasonLabel = reasonRaw === 'early_surrender'
    ? 'Early surrender'
    : reasonRaw === 'surrender'
      ? 'Surrender'
      : 'Forfeit';

  const teamId = payload?.forfeitTeamId || null;
  const teamIsPlayer = Boolean(payload?.forfeitTeamIsPlayer);
  const teamLabel = teamId === 100 ? 'Blue team' : teamId === 200 ? 'Red team' : 'Unknown team';

  const forfeitingNames = Array.isArray(payload?.forfeitPlayers)
    ? payload.forfeitPlayers
        .map((p) => {
          if (!p) return null;
          if (p.riotIdTagLine) return `${p.riotIdGameName || p.summonerName || 'Unknown'}#${p.riotIdTagLine}`;
          return p.riotIdGameName || p.summonerName || null;
        })
        .filter(Boolean)
    : [];

  if (isForfeit && forfeitingNames.length === 0) {
    logger?.warn('[LoL Match Ingest] Forfeit flagged but no forfeitPlayers provided');
  }

  return {
    isForfeit,
    reasonLabel,
    teamLabel,
    teamId,
    teamIsPlayer,
    forfeitingNames,
  };
}

function isAramMayhem(payload) {
  const mode = (payload?.gameMode || '').toUpperCase();
  const queue = (payload?.queueType || '').toUpperCase();
  return Boolean(payload?.isAramMayhem) || mode === 'KIWI' || queue === 'KIWI';
}

/**
 * Detect Arena (CHERRY) match payloads. Mirrors the rule from
 * arena_ingestion_guide.md §2: any of `isArena`, `queueId === 1700`, or
 * `gameMode === "CHERRY"` qualifies. Both annotated payloads (post-LeagueLoader
 * client) and raw LCU dumps are handled.
 */
function isArenaMatch(payload) {
  if (!payload) return false;
  if (payload.isArena === true) return true;
  if (Number(payload.queueId) === 1700) return true;
  if (Number(payload.arenaQueueId) === 1700) return true;
  const mode = String(payload.gameMode || '').toUpperCase();
  if (mode === 'CHERRY') return true;
  const queueType = String(payload.queueType || '').toUpperCase();
  if (queueType === 'CHERRY') return true;
  return false;
}

function isSRGame(payload) {
  if (isAramMayhem(payload)) return false;
  const mode = (payload?.gameMode || '').toUpperCase();
  const qt   = (payload?.queueType || '').toUpperCase();
  return mode === 'CLASSIC' || qt.includes('RANKED') || qt === 'CLASH' || qt.includes('NORMAL') || qt === 'DRAFT';
}

function rankedNameKey(value) {
  return String(value || '').trim().toLowerCase();
}

function payloadPuuidMap(payload) {
  const map = new Map();
  const add = (player) => {
    if (!player || !player.puuid) return;
    const names = [
      player.riotId,
      player.summonerName,
      player.riotIdGameName && player.riotIdTagLine
        ? `${player.riotIdGameName}#${player.riotIdTagLine}`
        : null,
    ];
    for (const raw of names) {
      const key = rankedNameKey(raw);
      if (!key) continue;
      map.set(key, player.puuid);
      if (key.includes('#')) map.set(key.split('#')[0], player.puuid);
    }
  };

  const teams = Array.isArray(payload?.teams) ? payload.teams : [];
  for (const team of teams) {
    for (const player of team?.players || []) add(player);
  }
  for (const player of payload?.arenaPlayers || []) add(player);
  return map;
}

async function resolvePuuidForRankedName(payload, playerName) {
  if (!RIOT_API_KEY || !playerName) return null;
  const map = payloadPuuidMap(payload);
  const key = rankedNameKey(playerName);
  if (!key) return null;
  const direct = map.get(key) || map.get(key.split('#')[0]);
  if (direct) return direct;

  const parts = String(playerName).split('#');
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) return null;
  try {
    const res = await riotGet(
      `${RIOT_ACCOUNT_BY_RIOT_ID}${encodeURIComponent(parts[0].trim())}/${encodeURIComponent(parts[1].trim())}`
    );
    return res?.data?.puuid || null;
  } catch (err) {
    logger.warn('[LoL Match Ingest] Riot account lookup failed for ranked enrichment', {
      playerName,
      err: err?.response?.status || err?.message,
    });
    return null;
  }
}

async function fetchRiotRankForPuuid(puuid, queueLabel = '') {
  if (!RIOT_API_KEY || !puuid) return null;
  try {
    const res = await riotGet(
      `${RIOT_LEAGUE_BY_PUUID_NA}${encodeURIComponent(puuid)}`
    );
    const entries = Array.isArray(res?.data) ? res.data : [];
    const wantsFlex = String(queueLabel).toLowerCase().includes('flex');
    const preferred = wantsFlex ? 'RANKED_FLEX_SR' : 'RANKED_SOLO_5x5';
    const entry =
      entries.find((item) => item?.queueType === preferred) ||
      entries.find((item) => item?.queueType === 'RANKED_SOLO_5x5') ||
      null;
    if (!entry) return null;
    return {
      queueType: entry.queueType,
      tier: entry.tier || null,
      division: entry.rank || null,
      leaguePoints: Number.isFinite(Number(entry.leaguePoints))
        ? Number(entry.leaguePoints)
        : null,
      wins: entry.wins ?? null,
      losses: entry.losses ?? null,
    };
  } catch (err) {
    logger.warn('[LoL Match Ingest] Riot rank lookup failed', {
      puuid,
      err: err?.response?.status || err?.message,
    });
    return null;
  }
}

function rankedCurrentLabel(rank) {
  if (!rank) return 'Rank unavailable';
  const parts = [rank.tier, rank.division].filter(Boolean);
  const lp = rank.leaguePoints;
  if (!parts.length) return lp !== null && lp !== undefined ? `${lp} LP` : 'Rank unavailable';
  return `${parts.join(' ')}${lp !== null && lp !== undefined ? ` (${lp} LP)` : ' (LP unknown)'}`;
}

function rankedLpNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function rankedDeltaBetween(pre, post) {
  if (!pre || !post) return null;
  const oldLp = rankedLpNumber(pre.leaguePoints);
  const newLp = rankedLpNumber(post.leaguePoints);
  if (oldLp === null || newLp === null) return null;
  const oldTier = String(pre.tier || '').toUpperCase();
  const newTier = String(post.tier || '').toUpperCase();
  const oldDiv = String(pre.division || pre.rank || '').toUpperCase();
  const newDiv = String(post.division || post.rank || '').toUpperCase();
  if (oldTier !== newTier || oldDiv !== newDiv) return null;
  return newLp - oldLp;
}

function rankedMovement(pre, post) {
  if (!pre || !post) return null;
  const tiers = {
    IRON: 1, BRONZE: 2, SILVER: 3, GOLD: 4, PLATINUM: 5,
    EMERALD: 6, DIAMOND: 7, MASTER: 8, GRANDMASTER: 9, CHALLENGER: 10,
  };
  const divisions = { IV: 1, III: 2, II: 3, I: 4 };
  const pos = (rank) => [
    tiers[String(rank?.tier || '').toUpperCase()] || 0,
    divisions[String(rank?.division || rank?.rank || '').toUpperCase()] || 0,
  ];
  const oldPos = pos(pre);
  const newPos = pos(post);
  if (!oldPos[0] || !newPos[0] || oldPos[0] === newPos[0] && oldPos[1] === newPos[1]) {
    return null;
  }
  // An absent division is normal for Master+; it must not look like a
  // division change within the same tier.
  if (oldPos[0] === newPos[0] && (!oldPos[1] || !newPos[1])) {
    return null;
  }
  return newPos[0] > oldPos[0] || (newPos[0] === oldPos[0] && newPos[1] > oldPos[1])
    ? 'promoted'
    : 'demoted';
}

async function enrichRankedLpEntriesWithRiot(payload, rankedLpEntries = []) {
  if (!RIOT_API_KEY) return rankedLpEntries;
  const entries = Array.isArray(rankedLpEntries)
    ? rankedLpEntries.map((entry) => ({ ...entry }))
    : [];
  const rankInfo = extractRankedLpInfo(payload);
  if (entries.length === 0 && rankInfo.hasRankedLp) {
    entries.push({
      playerName: getUploaderInfo(payload)?.name || 'Player',
      rankedQueueLabel: rankInfo.rankedQueueLabel,
      rankedTier: rankInfo.rankedTier,
      rankedDivision: rankInfo.rankedDivision,
      rankedLeaguePoints: rankInfo.rankedLeaguePoints,
      rankedCurrent: rankInfo.rankedCurrent,
      rankedDelta: rankInfo.rankedDelta,
      rankedDeltaClass: rankInfo.rankedDeltaClass,
      rankedPreGame: payload?.rankedPreGame || payload?.rankedSummary?.rankedPreGame || null,
    });
  }

  for (const entry of entries) {
    const puuid = await resolvePuuidForRankedName(payload, entry.playerName);
    if (!puuid) continue;
    const current = await fetchRiotRankForPuuid(puuid, entry.rankedQueueLabel);
    if (!current) continue;

    // buildRankedLpEntries stores each uploader's own snapshot. Only fall
    // back to the latest payload for callers that pass bare entries.
    const previous = entry.rankedPreGame !== undefined
      ? entry.rankedPreGame
      : (payload?.rankedPreGame || payload?.rankedSummary?.rankedPreGame || null);
    const delta = rankedDeltaBetween(previous, current);
    const movement = rankedMovement(previous, current);
    entry.rankedTier = current.tier;
    entry.rankedDivision = current.division;
    entry.rankedLeaguePoints = current.leaguePoints;
    entry.rankedCurrent = rankedCurrentLabel(current);
    if (delta !== null) {
      entry.rankedDelta = `${delta >= 0 ? '+' : ''}${delta} LP`;
      entry.rankedDeltaClass = delta >= 0 ? 'ranked-delta-up' : 'ranked-delta-down';
    } else if (movement === 'promoted') {
      entry.rankedDelta = 'Promoted';
      entry.rankedDeltaClass = 'ranked-delta-up';
    } else if (movement === 'demoted') {
      entry.rankedDelta = 'Demoted';
      entry.rankedDeltaClass = 'ranked-delta-down';
    }
    logger.info('[LoL Match Ingest] Enriched ranked entry from Riot API', {
      playerName: entry.playerName,
      tier: current.tier,
      division: current.division,
      lp: current.leaguePoints,
      delta,
    });
  }
  return entries;
}

function extractRankedLpInfo(payload) {
  const hasRankedPayload = Boolean(payload?.isRanked || payload?.rankedSummary || payload?.rankedLpChange || payload?.rankedCurrent);
  if (!hasRankedPayload) {
    return {
      hasRankedLp: false,
      rankedQueueLabel: null,
      rankedCurrent: null,
      rankedDelta: null,
      rankedDeltaClass: 'ranked-delta-neutral'
    };
  }

  const top = payload?.rankedLpChange || null;
  const summary = payload?.rankedSummary || null;
  const change = top || summary?.rankedChange || null;
  const current = payload?.rankedCurrent || summary?.rankedCurrent || null;

  const pick = (...vals) => vals.find(v => v !== undefined && v !== null && v !== '');
  const toNum = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const queueRaw = String(pick(payload?.queueType, change?.queueType, current?.queueType, summary?.queueType, '')).toUpperCase();
  const rankedQueueLabel = queueRaw.includes('FLEX')
    ? 'Ranked Flex'
    : queueRaw.includes('SOLO')
      ? 'Ranked Solo'
      : 'Ranked';

  const tier = pick(change?.tier, current?.tier, summary?.tier, change?.currentTier, summary?.currentTier);
  const division = pick(
    change?.rank,
    change?.division,
    current?.division,
    current?.rank,
    summary?.rank,
    summary?.division,
    change?.currentRank,
    summary?.currentRank
  );
  const lp = toNum(pick(
    change?.lp,
    change?.leaguePoints,
    change?.currentLp,
    change?.currentLP,
    current?.lp,
    current?.leaguePoints,
    current?.currentLp,
    current?.currentLP,
    summary?.lp,
    summary?.leaguePoints,
    summary?.currentLp,
    summary?.currentLP
  ));

  const delta = toNum(pick(
    change?.lpChange,
    change?.lpDelta,
    change?.deltaLp,
    change?.deltaLP,
    change?.change,
    summary?.lpChange,
    summary?.lpDelta
  ));

  const rankParts = [tier, division].filter(Boolean);
  const rankedCurrent = rankParts.length
    ? `${rankParts.join(' ')}${lp !== null ? ` (${lp} LP)` : ' (LP unknown)'}`
    : (lp !== null ? `${lp} LP` : 'Rank unavailable');

  const promoted = Boolean(change?.promoted || change?.promotion);
  const demoted = Boolean(change?.demoted || change?.demotion);
  const rankedDelta = delta !== null
    ? `${delta >= 0 ? '+' : ''}${delta} LP`
    : promoted
      ? 'Promoted'
      : demoted
        ? 'Demoted'
        : 'LP change unavailable';
  const rankedDeltaClass = delta !== null
    ? (delta >= 0 ? 'ranked-delta-up' : 'ranked-delta-down')
    : promoted
      ? 'ranked-delta-up'
      : demoted
        ? 'ranked-delta-down'
        : 'ranked-delta-neutral';

  return {
    hasRankedLp: true,
    rankedQueueLabel,
    rankedTier: tier || null,
    rankedDivision: division || null,
    rankedLeaguePoints: lp,
    rankedCurrent,
    rankedDelta,
    rankedDeltaClass
  };
}

function formatCompactRankLabel(entry) {
  if (!entry) return null;

  const abbr = {
    IRON: 'Iron',
    BRONZE: 'Bronze',
    SILVER: 'Silver',
    GOLD: 'Gold',
    PLATINUM: 'Plat',
    EMERALD: 'Emrld',
    DIAMOND: 'Dia',
    MASTER: 'Master',
    GRANDMASTER: 'GMaster',
    CHALLENGER: 'Chlngr',
  };

  let tier = String(entry.rankedTier || '').toUpperCase();
  let division = entry.rankedDivision ? String(entry.rankedDivision).toUpperCase() : null;
  let lp = Number.isFinite(Number(entry.rankedLeaguePoints)) ? Number(entry.rankedLeaguePoints) : null;

  // Back-compat parse from existing label when tier/div/lp are not explicitly present.
  if (!tier || lp === null) {
    const current = String(entry.rankedCurrent || '');
    const rankMatch = current.match(/(IRON|BRONZE|SILVER|GOLD|PLATINUM|EMERALD|DIAMOND|MASTER|GRANDMASTER|CHALLENGER)\s*(I|II|III|IV)?/i);
    const lpMatch = current.match(/(\d+)\s*LP/i);
    if (!tier && rankMatch?.[1]) tier = rankMatch[1].toUpperCase();
    if (!division && rankMatch?.[2]) division = rankMatch[2].toUpperCase();
    if (lp === null && lpMatch?.[1]) lp = Number(lpMatch[1]);
  }

  if (!tier && lp === null) return entry.rankedCurrent || null;

  const tierLabel = abbr[tier] || tier;
  const parts = [tierLabel];
  if (division) parts.push(division);
  if (lp !== null) parts.push(String(lp));
  return parts.join(' ');
}

function buildRankedLpEntries(payloads = []) {
  if (!Array.isArray(payloads) || payloads.length === 0) return [];

  const entriesByPlayerAndQueue = new Map();

  for (const payload of payloads) {
    const ranked = extractRankedLpInfo(payload);
    if (!ranked.hasRankedLp) continue;

    const uploader = getUploaderInfo(payload);
    const playerName = (uploader?.name || 'Player').trim() || 'Player';
    const key = `${playerName.toLowerCase()}::${ranked.rankedQueueLabel || 'Ranked'}`;
    const preGame = payload?.rankedPreGame || payload?.rankedSummary?.rankedPreGame || null;

    entriesByPlayerAndQueue.set(key, {
      playerName,
      rankedQueueLabel: ranked.rankedQueueLabel,
      rankedTier: ranked.rankedTier,
      rankedDivision: ranked.rankedDivision,
      rankedLeaguePoints: ranked.rankedLeaguePoints,
      rankedCurrent: ranked.rankedCurrent,
      rankedDelta: ranked.rankedDelta,
      rankedDeltaClass: ranked.rankedDeltaClass,
      // Each bundle can contain several uploaders (e.g. a duo). Keep the
      // pre-game snapshot with the entry it belongs to instead of applying
      // the latest payload's snapshot to every player.
      rankedPreGame: preGame ? { ...preGame } : null,
    });
  }

  return Array.from(entriesByPlayerAndQueue.values());
}

const AUGMENT_NAME_MAP = {
  // Populate with known ID->name pairs as they become available.
};

// Load persistent ID map
try {
  if (fs.existsSync(AUGMENT_ID_FILE)) {
    const savedIds = JSON.parse(fs.readFileSync(AUGMENT_ID_FILE, 'utf8'));
    Object.assign(AUGMENT_NAME_MAP, savedIds);
    // logger.info('Loaded augment IDs', { count: Object.keys(savedIds).length });
  }
} catch (err) {
  console.error('Failed to load augment_ids.json', err);
}

const WIKI_AUGMENT_DATA_FILE = path.join(__dirname, 'mayhem_wiki_data.json');

/**
 * Reads the mayhem wiki augment data fresh from disk on every call so that
 * updates produced by fetch_mayhem_augments.js are picked up without requiring
 * a bot restart or module cache bust. Returns both the original-cased map and
 * a lowercase-keyed map for case-insensitive lookups.
 */
function loadWikiAugmentData() {
  try {
    const raw = fs.readFileSync(WIKI_AUGMENT_DATA_FILE, 'utf8');
    const data = JSON.parse(raw);
    const lower = {};
    for (const key of Object.keys(data)) {
      lower[key.toLowerCase()] = data[key];
    }
    return { data, lower };
  } catch (err) {
    if (err && err.code !== 'ENOENT' && logger) {
      logger.error('[Infographic] Failed to load mayhem_wiki_data.json', err);
    }
    return { data: {}, lower: {} };
  }
}

function getWikiAugmentEntry(name) {
  if (!name) return null;
  const { data, lower } = loadWikiAugmentData();
  return data[name] || lower[String(name).toLowerCase()] || null;
}

let mayhemAugmentIndexCache = { mtimeMs: 0, path: null, data: { modes: {} } };

function loadMayhemAugmentIndex() {
  const candidates = [MAYHEM_AUGMENT_INDEX_FILE, MAYHEM_SEED_INDEX_FILE];
  for (const indexPath of candidates) {
    try {
      const stat = fs.statSync(indexPath);
      if (stat.mtimeMs !== mayhemAugmentIndexCache.mtimeMs || indexPath !== mayhemAugmentIndexCache.path) {
        mayhemAugmentIndexCache = {
          mtimeMs: stat.mtimeMs,
          path: indexPath,
          data: JSON.parse(fs.readFileSync(indexPath, 'utf8')),
        };
      }
      return mayhemAugmentIndexCache.data;
    } catch (err) {
      if (err?.code !== 'ENOENT' && logger) {
        logger.error(`[Infographic] Failed to load ${path.basename(indexPath)}`, err);
      }
    }
  }
  return mayhemAugmentIndexCache.data;
}

function getMayhemAugmentMode(payload) {
  if (!payload) return null;
  const gameMode = String(payload.gameMode || '').toUpperCase();
  const queueId = Number(payload.queueId);
  if (gameMode === 'KIWI_JADE') return 'KIWI_JADE';
  const mutators = Array.isArray(payload.gameModeMutators)
    ? payload.gameModeMutators.join(' ')
    : String(payload.gameModeMutators || '');
  if (mutators.toUpperCase().includes('KIWI_JADE')) return 'KIWI_JADE';
  if (gameMode === 'KIWI' || queueId === 2400) return 'KIWI';
  return null;
}

function getMayhemAugmentEntry(id, mode) {
  if (!mode || !Number.isFinite(Number(id))) return null;
  const index = loadMayhemAugmentIndex();
  const modeData = index?.modes?.[mode];
  return modeData?.byId?.[String(id)] || null;
}

function cdragonAugmentIconUrl(iconPath) {
  if (!iconPath) return null;
  return (
    'https://raw.communitydragon.org/latest/game/' +
    String(iconPath)
      .replace(/^\/+/, '')
      .replace(/^lol-game-data\/assets\//i, '')
      .toLowerCase()
  );
}

const AUGMENT_ICON_DIR = path.join(__dirname, 'assets', 'mayhem');

function getAugmentName(id) {
  // If the ID is already a string (Name), return it.
  if (typeof id === 'string') return id;

  if (!Number.isFinite(id)) return 'Augment';
  return AUGMENT_NAME_MAP[id] || `Augment ${id}`;
}

function augmentShort(name) {
  const words = String(name || '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return words.slice(0, 3).map((word) => word[0]).join('').toUpperCase().slice(0, 3);
  }
  return (words[0] || 'AUG').slice(0, 3).toUpperCase();
}

function buildAugmentDisplay(id, mode = null) {
  const entry = getMayhemAugmentEntry(id, mode);
  let name = entry ? (entry.name || entry.wikiName || `Augment ${id}`) : getAugmentName(id);
  let wikiEntry = entry
    ? (entry.wikiName ? getWikiAugmentEntry(entry.wikiName) : getWikiAugmentEntry(name))
    : getWikiAugmentEntry(name);

  let icon = null;
  if (wikiEntry && wikiEntry.icon) {
    const iconName = wikiEntry.icon;
    const fullPath = path.join(AUGMENT_ICON_DIR, iconName);

    if (fs.existsSync(fullPath)) {
      try {
        // Read as base64 to avoid Puppeteer local file permission issues
        const imgParams = fs.readFileSync(fullPath, 'base64');
        icon = `data:image/png;base64,${imgParams}`;
      } catch (err) {
        if (logger) logger.error(`[Infographic] Failed to read icon file: ${fullPath}`, err);
      }
    } else if (logger) {
      logger.warn(`[Infographic] Icon file missing: ${fullPath} (Augment: ${name})`);
    }
  }

  // The Mayhem wiki does not have every new augment yet. Fall back to the
  // CDragon icon for those entries rather than showing an empty "AUG" tile.
  if (!icon && entry && entry.icon) {
    icon = cdragonAugmentIconUrl(entry.icon);
  }

  if (wikiEntry && wikiEntry.name) name = wikiEntry.name;

  return {
    id,
    name,
    short: augmentShort(name),
    icon,
  };
}

function extractPlayerAugments(player, mode = null) {
  if (!player) return [];

  let ids = [];
  if (Array.isArray(player.augments)) {
    ids = player.augments;
  } else {
    const stats = player.stats || {};
    ids = [1, 2, 3, 4, 5, 6]
      .map((i) => stats[`PLAYER_AUGMENT_${i}`])
      .filter((v) => v !== undefined && v !== null && v !== 0);
  }

  // Allow Numbers or non-empty Strings
  const unique = Array.from(new Set(ids.filter((v) => Number.isFinite(v) || (typeof v === 'string' && v.length > 0))));
  return unique.map((id) => buildAugmentDisplay(id, mode));
}

/* =====================================================
   Augment View Helpers
===================================================== */

/**
 * Extracts augments for a player with full wiki details (tier, description).
 * Returns: [{ id, name, tier, description, isUnknown }]
 */
function extractPlayerAugmentsWithDetails(player, mode = null) {
  if (!player) return [];

  let ids = [];
  if (Array.isArray(player.augments)) {
    ids = player.augments;
  } else {
    const stats = player.stats || {};
    ids = [1, 2, 3, 4, 5, 6]
      .map((i) => stats[`PLAYER_AUGMENT_${i}`])
      .filter((v) => v !== undefined && v !== null && v !== 0);
  }

  const unique = Array.from(new Set(ids.filter((v) => Number.isFinite(v) || (typeof v === 'string' && v.length > 0))));

  return unique.map((id) => {
    const entry = getMayhemAugmentEntry(id, mode);
    if (entry) {
      const wikiEntry = entry.wikiName
        ? getWikiAugmentEntry(entry.wikiName)
        : getWikiAugmentEntry(entry.name);
      return {
        id,
        name: entry.name || entry.wikiName || `Augment ${id}`,
        tier: wikiEntry?.tier || entry.rarity || null,
        description: wikiEntry?.description || null,
        isUnknown: false,
      };
    }

    // No mode index entry: keep the legacy/manual path for arena or old data.
    const isNumericId = typeof id === 'number' && Number.isFinite(id);
    const mappedName = isNumericId ? AUGMENT_NAME_MAP[id] : null;
    const resolvedName = typeof id === 'string' ? id : (mappedName || null);
    const wikiEntry = resolvedName ? getWikiAugmentEntry(resolvedName) : null;
    const displayName = wikiEntry ? wikiEntry.name : (resolvedName || `Augment ${id}`);
    const isUnknown = mode ? true : (isNumericId && !mappedName && !wikiEntry);

    return { id, name: displayName, tier: wikiEntry?.tier || null, description: wikiEntry?.description || null, isUnknown };
  });
}

const TIER_COLORS = { Silver: 0xC0C0C0, Gold: 0xFFD700, Prismatic: 0x9B59B6 };

// ANSI escape sequences for Discord ```ansi code blocks
const ANSI = {
  reset:     '\u001b[0m',
  prismatic: '\u001b[1;35m',  // bold magenta
  gold:      '\u001b[1;33m',  // bold yellow
  silver:    '\u001b[0;37m',  // white
  unknown:   '\u001b[0;31m',  // red
  dim:       '\u001b[2;37m',  // dim white (description text)
  label:     '\u001b[0;36m',  // cyan (augment name when no tier)
};

/**
 * Strips League wiki template markup from a description string, returning plain text.
 */
function stripWikiMarkup(text) {
  if (!text) return '';

  // Keep first pipe-delimited argument; discards type hints like |mana, |hp, |physical
  const firstArg = (_, args) => args.split('|')[0];
  // Keep last pipe-delimited argument (used for templates where last arg is the plain-text label)
  const lastArg  = (_, args) => { const p = args.split('|'); return p[p.length - 1]; };

  let result = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\[\[File:[^\]]+\]\]/gi, '');

  // Named rules that KEEP or TRANSFORM content.
  // Run iteratively to handle nesting before the catch-all wipes unknowns.
  // Catch-alls are intentionally OUTSIDE the loop so that resolving an inner
  // template doesn't cause the now-exposed outer template to be wiped in the
  // same pass before the named rule can fire.
  for (let pass = 0; pass < 14; pass++) {
    const before = result;
    result = result
      // ── Icon-only tips: drop entirely ({{tip|cr|icononly=true}}) ──────────
      .replace(/\{\{tip\|[^|{}]+\|icononly[^{}]*\}\}/gi, '')
      // ── Core existing rules ───────────────────────────────────────────────
      .replace(/\{\{cai\|([^|{}]+)\|[^{}]*\}\}/gi, '$1')            // {{cai|name|champ}}
      .replace(/\{\{tip\|([^|{}]+)(?:\|([^{}]*))?\}\}/gi, (_, first, second) => (second || first)) // {{tip|term|display}}
      .replace(/\{\{tt\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')        // {{tt|text|tooltip}}
      .replace(/\{\{ft\|[^{}|]+\|([^{}|]+)\}\}/gi, '$1')            // {{ft|complex|simple}} → keep plain-text last arg
      .replace(/\{\{ft\|([^{}]+)\}\}/gi, firstArg)                   // {{ft|single-arg}} fallback
      .replace(/\{\{stil?\|([^{}]+)\}\}/gi, firstArg)                // {{sti|...}}, {{stil|...}}
      .replace(/\{\{as\|([^{}]+)\}\}/gi, firstArg)                   // {{as|value|color}}
      .replace(/\{\{fd\|([^{}]+)\}\}/gi, '$1')                       // {{fd|decimal}}
      .replace(/\{\{pp\|([^{}]+)\}\}/gi, (_, args) => {            // {{pp|range}} — skip named params, append % if key=%
        const parts = args.split('|');
        const positional = parts.filter(p => !p.includes('='));
        const hasPercent = parts.some(p => p.trim() === 'key=%' || p.trim() === 'key1=%');
        const val = (positional[0] || parts[0]).replace(/\s+for\s+\d+$/i, '').trim();
        return hasPercent ? val + '%' : val;
      })
      .replace(/\{\{ap\|([^{}]+)\}\}/gi, firstArg)                   // {{ap|value}}
      .replace(/\{\{hp\}\}/gi, 'HP')                                 // {{hp}}
      .replace(/\{\{critical damage\|([^{}]+)\}\}/gi, (_, args) => args.split('|')[0] + '%') // {{critical damage|N}} → N%
      // ── New rules: content-bearing templates ─────────────────────────────
      .replace(/\{\{adaptive\|([^{}]+)\}\}/gi, (_, v) => v.split('|')[0] + ' Adaptive Force') // {{adaptive|value}}
      .replace(/\{\{ais?\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')      // {{ai|name|champ}}, {{ais|name|champ}}
      .replace(/\{\{bi\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')        // {{bi|buff name}}
      .replace(/\{\{cis?\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')      // {{ci|champ}}, {{cis|champ}}
      .replace(/\{\{ccs\|([^{}]+)\}\}/gi, firstArg)                  // {{ccs|text|type}} → keep text
      .replace(/\{\{csl\|[^|{}]+\|([^{}|]+)\}\}/gi, '$1')           // {{csl|champ|skin}} → keep skin name
      .replace(/\{\{csl\|([^|{}]+)\}\}/gi, '$1')                     // {{csl|name}} single-arg fallback
      .replace(/\{\{g\|([^{}]+)\}\}/gi, firstArg)                    // {{g|amount}} gold value
      .replace(/\{\{iis?\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')      // {{ii|item}}, {{iis|item}}
      .replace(/\{\{nie\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')       // {{nie|status effect}}
      .replace(/\{\{rd\|([^{}]+)\}\}/gi, firstArg)                   // {{rd|value|modifier}}
      .replace(/\{\{ri\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')        // {{ri|rune name}}
      .replace(/\{\{rutngt\|([^{}]+)\}\}/gi, firstArg)               // {{rutngt|time value}}
      .replace(/\{\{sbc\|([^{}]+)\}\}/gi, firstArg)                  // {{sbc|section header}}
      .replace(/\{\{sis?\|([^|{}]+)(?:\|[^{}]*)?\}\}/gi, '$1')      // {{si|spell}}, {{sis|spell}}
      // ── New rules: symbol / drop ──────────────────────────────────────────
      .replace(/\{\{times\}\}/gi, '\u00d7')                          // {{times}} → ×
      .replace(/\{\{recurring\|[^{}]*\}\}/gi, '')                    // {{recurring|n}} repeating decimal marker
      .replace(/\{\{#invoke:[^|}{}]+\|geteffect\|([^|}{}]+)[^{}]*\}\}/gi, '(Spell data unavailable for: $1)') // {{#invoke:SpellData|geteffect|name}}
      .replace(/\{\{#[^|{}]+(?:\|[^{}]*)?\}\}/gi, '');              // other parser functions
    if (result === before) break;
  }

  // Catch-all: only after named rules are stable, strip remaining unknown templates
  result = result
    .replace(/\{\{[^|{}]+\}\}/g, '')    // zero-arg unknown: {{foo}}
    .replace(/\{\{[^{}]+\}\}/g, '');    // single-level unknown with args

  return result
    .replace(/\[\[[^\]]*\|([^\]]+)\]\]/g, '$1')   // [[Article|display]] → display
    .replace(/\[\[([^\]]+)\]\]/g, '$1')             // [[Article]] → Article
    .replace(/'{2,3}/g, '')                          // '''bold''' / ''italic''
    .replace(/<[^>]+>/g, '')                         // leftover HTML tags
    .replace(/[ \t]{2,}/g, ' ')                      // collapse spaces
    .replace(/\n[ \t]+/g, '\n')                       // trim leading whitespace on each line
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Builds a paginated EmbedBuilder showing one player's augments using ANSI coloring.
 */
function buildAugmentPageEmbed(allPlayers, activeIdx, gameId, mode = null) {
  const player = allPlayers[activeIdx];
  const playerName = formatName(player);
  const champName = player.championName || 'Unknown';
  const teamLabel = player.teamId === 100 ? 'Blue' : 'Red';
  const augments = extractPlayerAugmentsWithDetails(player, mode);

  let embedColor = 0x7289DA;
  if (augments.some((a) => a.tier === 'Prismatic')) embedColor = TIER_COLORS.Prismatic;
  else if (augments.some((a) => a.tier === 'Gold')) embedColor = TIER_COLORS.Gold;
  else if (augments.some((a) => a.tier === 'Silver')) embedColor = TIER_COLORS.Silver;

  const tierAnsi = { Prismatic: ANSI.prismatic, Gold: ANSI.gold, Silver: ANSI.silver };
  const DESC_LIMIT = 280;

  const lines = [];
  if (augments.length === 0) {
    lines.push(`${ANSI.dim}No augments recorded for this player.${ANSI.reset}`);
  } else {
    for (let i = 0; i < augments.length; i++) {
      const aug = augments[i];
      if (i > 0) lines.push('');

      if (aug.isUnknown) {
        lines.push(`${ANSI.unknown}[Unknown] Augment ID: ${aug.id}${ANSI.reset}`);
        lines.push(`${ANSI.dim}Not yet identified — use the Identify button below.${ANSI.reset}`);
      } else {
        const color = (aug.tier && tierAnsi[aug.tier]) || ANSI.label;
        const tierTag = aug.tier ? `[${aug.tier}] ` : '';
        lines.push(`${color}${tierTag}${aug.name}${ANSI.reset}`);

        if (aug.description) {
          const cleaned = stripWikiMarkup(aug.description);
          const paragraphs = cleaned.split('\n').filter((l) => l.trim());
          const firstPara = paragraphs[0] || '';
          const truncated = firstPara.length > DESC_LIMIT
            ? firstPara.slice(0, DESC_LIMIT - 1) + '…'
            : firstPara;
          lines.push(`${ANSI.dim}${truncated}${ANSI.reset}`);
          if (paragraphs.length > 1) {
            const second = paragraphs[1];
            const truncated2 = second.length > DESC_LIMIT
              ? second.slice(0, DESC_LIMIT - 1) + '…'
              : second;
            lines.push(`${ANSI.dim}${truncated2}${ANSI.reset}`);
          }
        } else {
          lines.push(`${ANSI.dim}No description available.${ANSI.reset}`);
        }
      }
    }
  }

  const codeBlock = `\`\`\`ansi\n${lines.join('\n')}\n\`\`\``;

  return new EmbedBuilder()
    .setTitle(`${playerName} — ${champName}`)
    .setDescription(`${teamLabel} Team · Player ${activeIdx + 1} of ${allPlayers.length}\n${codeBlock}`)
    .setColor(embedColor)
    .setFooter({ text: `Match Augments | Game ${gameId}` });
}

/**
 * Builds ActionRows for the augment view: prev/next navigation + identify buttons for unknowns.
 */
function buildAugmentPageComponents(allPlayers, gameId, activeIdx, mode = null) {
  const rows = [];
  const hasPrev = activeIdx > 0;
  const hasNext = activeIdx < allPlayers.length - 1;

  if (hasPrev || hasNext) {
    const navRow = new ActionRowBuilder();
    if (hasPrev) {
      navRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`LEAGUE_AUGS_PAGE_${gameId}_${activeIdx - 1}`)
          .setLabel('← Prev')
          .setStyle(ButtonStyle.Secondary)
      );
    }
    if (hasNext) {
      navRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`LEAGUE_AUGS_PAGE_${gameId}_${activeIdx + 1}`)
          .setLabel('Next →')
          .setStyle(ButtonStyle.Secondary)
      );
    }
    rows.push(navRow);
  }

  const augments = extractPlayerAugmentsWithDetails(allPlayers[activeIdx], mode);
  const unknowns = augments.filter((a) => a.isUnknown).slice(0, 5);
  if (unknowns.length > 0) {
    const identifyRow = new ActionRowBuilder();
    for (const aug of unknowns) {
      identifyRow.addComponents(
        new ButtonBuilder()
          .setCustomId(`LEAGUE_AUGS_IDENTIFY_${gameId}_${activeIdx}_${aug.id}`)
          .setLabel(`Identify #${aug.id}`)
          .setStyle(ButtonStyle.Danger)
      );
    }
    rows.push(identifyRow);
  }

  return rows;
}

async function getLatestDDVersion() {
  const now = Date.now();
  // Fetch only once every hour to be polite
  if (now - lastVersionFetch > 1000 * 60 * 60) {
    try {
      const res = await axios.get('https://ddragon.leagueoflegends.com/api/versions.json');
      if (res.data && res.data[0]) {
        cachedVersion = res.data[0];
        logger.info(`[Infographic] Updated DataDragon version to: ${cachedVersion}`);
      }
    } catch (e) {
      logger.warn('[Infographic] Failed to fetch versions, using cache', e.message);
    }
    lastVersionFetch = now;
  } else {
    logger.info('[Infographic] Using cached DataDragon version', { cachedVersion });
  }
  return cachedVersion;
}

function fixChampName(name) {
  if (!name) return 'Unknown';
  // Normalize curly/smart apostrophes to straight apostrophe first
  const normalized = name.replace(/[\u2018\u2019\u02BC]/g, "'");
  const map = {
    'Wukong': 'MonkeyKing', 'Renata Glasc': 'Renata', 'Bel\'Veth': 'Belveth',
    'Kog\'Maw': 'KogMaw', 'Rek\'Sai': 'RekSai', 'Dr. Mundo': 'DrMundo',
    'Nunu & Willump': 'Nunu', 'Fiddlesticks': 'Fiddlesticks', 'LeBlanc': 'Leblanc',
    // Apostrophe champs where stripping leaves wrong capitalisation vs DDragon filenames
    'Cho\'Gath': 'Chogath', 'Kai\'Sa': 'Kaisa', 'Kha\'Zix': 'Khazix',
    'Vel\'Koz': 'Velkoz', 'Nunu & Willump': 'Nunu',
  };
  return map[normalized] || normalized.replace(/[' .&]/g, '');
}

/* =====================================================
   Infographic Logic (Clean Badges + Detailed Footer)
===================================================== */

// LCU end-of-game payloads ship a partial UPPERCASE stat block alongside the
// full Match-V5 camelCase shape. Some award stats only exist in camelCase
// (e.g. TOTAL_TIME_SPENT_DEAD), which used to read as 0 and produce a
// fabricated award for whichever player happened to be listed first.
const STAT_CAMEL_FALLBACK = {
  TOTAL_HEAL_ON_TEAMMATES: 'totalHealsOnTeammates',
  TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: 'totalDamageShieldedOnTeammates',
  LARGEST_KILLING_SPREE: 'largestKillingSpree',
  TOTAL_DAMAGE_TAKEN: 'totalDamageTaken',
  TOTAL_DAMAGE_SELF_MITIGATED: 'damageSelfMitigated',
  TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: 'totalDamageDealtToChampions',
  TOTAL_DAMAGE_DEALT_TO_TURRETS: 'damageDealtToTurrets',
  TIME_CCING_OTHERS: 'timeCCingOthers',
  TOTAL_TIME_SPENT_DEAD: 'totalTimeSpentDead',
  VISION_SCORE: 'visionScore',
};

function getAwardStat(player, key) {
  const stats = player && player.stats ? player.stats : {};
  const camelKey = STAT_CAMEL_FALLBACK[key];
  const raw = stats[key] !== undefined && stats[key] !== null
    ? stats[key]
    : (camelKey ? stats[camelKey] : undefined);
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

function computeAwardMaxima(allPlayers) {
  const players = Array.isArray(allPlayers) ? allPlayers : [];
  const stat = (p, key) => getAwardStat(p, key);
  return {
    protector: Math.max(0, ...players.map(p => stat(p, 'TOTAL_HEAL_ON_TEAMMATES') + stat(p, 'TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES'))),
    spree: Math.max(0, ...players.map(p => stat(p, 'LARGEST_KILLING_SPREE'))),
    damage: Math.max(0, ...players.map(p => stat(p, 'TOTAL_DAMAGE_DEALT_TO_CHAMPIONS'))),
    tank: Math.max(0, ...players.map(p => stat(p, 'TOTAL_DAMAGE_TAKEN') + stat(p, 'TOTAL_DAMAGE_SELF_MITIGATED'))),
    vision: Math.max(0, ...players.map(p => stat(p, 'VISION_SCORE'))),
    turret: Math.max(0, ...players.map(p => stat(p, 'TOTAL_DAMAGE_DEALT_TO_TURRETS'))),
    cc: Math.max(0, ...players.map(p => stat(p, 'TIME_CCING_OTHERS'))),
    dead: Math.max(0, ...players.map(p => stat(p, 'TOTAL_TIME_SPENT_DEAD')))
  };
}

async function prepareScoreboardData(payload, uploaderInfos = [], rankedLpEntries = []) {
  const teams = Array.isArray(payload.teams) ? payload.teams : [];
  const isMayhem = isAramMayhem(payload);
  const augmentMode = getMayhemAugmentMode(payload);
  const fallbackRanked = extractRankedLpInfo(payload);
  const effectiveRankedEntries = Array.isArray(rankedLpEntries) && rankedLpEntries.length > 0
    ? rankedLpEntries
    : (fallbackRanked.hasRankedLp
      ? [{
          playerName: (uploaderInfos?.[0]?.name || 'Player'),
          rankedQueueLabel: fallbackRanked.rankedQueueLabel,
          rankedTier: fallbackRanked.rankedTier,
          rankedDivision: fallbackRanked.rankedDivision,
          rankedLeaguePoints: fallbackRanked.rankedLeaguePoints,
          rankedCurrent: fallbackRanked.rankedCurrent,
          rankedDelta: fallbackRanked.rankedDelta,
          rankedDeltaClass: fallbackRanked.rankedDeltaClass,
        }]
      : []);
  const primaryRanked = effectiveRankedEntries[0] || {
    rankedQueueLabel: fallbackRanked.rankedQueueLabel,
    rankedCurrent: fallbackRanked.rankedCurrent,
    rankedDelta: fallbackRanked.rankedDelta,
    rankedDeltaClass: fallbackRanked.rankedDeltaClass,
  };
  const forfeit = getForfeitDetails(payload);
  const ver = await getLatestDDVersion();
  const championIdMap = await buildChampionIdMap(ver, logger).catch(() => new Map());
  const CDN = `https://ddragon.leagueoflegends.com/cdn/${ver}/img`;
  const ITEM_CDN = `${CDN}/item`;
  const SPELL_CDN = `${CDN}/spell`;
  const RUNE_CDN = `https://ddragon.leagueoflegends.com/cdn/img/perk-images/Styles`;

  // --- SVG ICONS ---
  const ICONS = {
    HEART: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>`,
    FIRE: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M13.5.67s.74 2.65.74 4.8c0 2.06-1.35 3.73-3.41 3.73-2.07 0-3.63-1.67-3.63-3.73l.03-.36C5.21 7.51 4 10.62 4 14c0 4.42 3.58 8 8 8s8-3.58 8-8C20 8.61 17.41 3.8 13.5.67zM11.71 19c-1.78 0-3.22-1.4-3.22-3.14 0-1.62 1.05-2.76 2.81-3.12 1.77-.36 3.6-1.21 4.62-2.58.39 1.29.59 2.65.59 4.04 0 2.65-2.15 4.8-4.8 4.8z"/></svg>`,
    SHIELD: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4z"/></svg>`,
    TOWER: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 2h-4V0h-4v2H6v4h2v8H6v6h12v-6h-2V6h2z"/></svg>`,
    CC: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L10 6H6l2 4-2 4h4l2 4 2-4h4l-2-4 2-4h-4z"/></svg>`,
    SKULL: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2c-4.42 0-8 3.58-8 8 0 4.42 8 10 8 10s8-5.58 8-10c0-4.42-3.58-8-8-8zm0 14c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zM9 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm6 0c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2z"/></svg>`,
    SWORD: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14.5 17.5L3 6V3h3l11.5 11.5-3 3zM5 5l10 10"/><path d="M6 6l12 12M6 18L18 6"/></svg>`,
    EYE: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/></svg>`
  };

  const spellMap = { 1:'SummonerBoost', 3:'SummonerExhaust', 4:'SummonerFlash', 6:'SummonerHaste', 7:'SummonerHeal', 11:'SummonerSmite', 12:'SummonerTeleport', 13:'SummonerMana', 14:'SummonerDot', 21:'SummonerBarrier', 32:'SummonerSnowball' };
  const runeMap = { 8000:'7201_Precision', 8100:'7200_Domination', 8200:'7202_Sorcery', 8300:'7203_Whimsy', 8400:'7204_Resolve', 40500:'7201_Precision', 41300:'7200_Domination' };

  const allPlayers = teams.flatMap((t) => t.players || []);
  const getStat = (p, key) => getAwardStat(p, key);

  const maxVals = computeAwardMaxima(allPlayers);

  const uploaderNameSet = new Set(
    uploaderInfos
      .map((u) => (u?.name || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const normalizeName = (name) => String(name || '').trim().toLowerCase();
  const stripTag = (name) => {
    const raw = String(name || '').trim();
    const idx = raw.lastIndexOf('#');
    return idx === -1 ? raw : raw.slice(0, idx);
  };
  const compactQueueLabel = (label) => {
    const upper = String(label || '').toUpperCase();
    if (upper.includes('SOLO')) return 'Solo';
    if (upper.includes('FLEX')) return 'Flex';
    return 'Ranked';
  };

  const rankedEntryByName = new Map();
  for (const entry of effectiveRankedEntries) {
    const full = normalizeName(entry?.playerName);
    const base = normalizeName(stripTag(entry?.playerName));
    if (full && !rankedEntryByName.has(full)) rankedEntryByName.set(full, entry);
    if (base && !rankedEntryByName.has(base)) rankedEntryByName.set(base, entry);
  }

  const mapPlayer = (p) => {
    const stats = p.stats || {};
    
    // Items
    const itemIds = [0, 1, 2, 3, 4, 5, 6].map(i => (p.items && p.items[i]) ? p.items[i] : (stats[`ITEM${i}`] || 0));
    const trinketId = itemIds[6];
    const mainItemIds = itemIds.slice(0, 6);
    const roleItem = stats.ROLE_BOUND_ITEM || 0;
    const buildUrl = (id) => id ? `${ITEM_CDN}/${id}.png` : null;

    const displayItems = [
      ...mainItemIds.map(id => ({ url: buildUrl(id), isPlaceholder: !id })),
      { url: buildUrl(roleItem), isPlaceholder: !roleItem, isRole: true },
      { url: buildUrl(trinketId), isPlaceholder: !trinketId, isTrinket: true }
    ];

    // --- ASSIGN BADGES (Icon + Title Only) ---
    const badges = [];

    // The Protector
    const myProtection = getStat(p, 'TOTAL_HEAL_ON_TEAMMATES') + getStat(p, 'TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES');
    if (myProtection === maxVals.protector && maxVals.protector > 1000) 
      badges.push({ icon: ICONS.HEART, title: 'The Protector' });
    
    // Unstoppable
    if (getStat(p, 'LARGEST_KILLING_SPREE') === maxVals.spree && maxVals.spree >= 3)
      badges.push({ icon: ICONS.FIRE, title: 'Unstoppable' });

    // Most Tanked
    if ((getStat(p, 'TOTAL_DAMAGE_TAKEN') + getStat(p, 'TOTAL_DAMAGE_SELF_MITIGATED')) === maxVals.tank && maxVals.tank > 0)
      badges.push({ icon: ICONS.SHIELD, title: 'Most Tanked' });

    // Objective Boss
    if (getStat(p, 'TOTAL_DAMAGE_DEALT_TO_TURRETS') === maxVals.turret && maxVals.turret > 0)
      badges.push({ icon: ICONS.TOWER, title: 'Objective Boss' });

    // CC King
    if (getStat(p, 'TIME_CCING_OTHERS') === maxVals.cc && maxVals.cc > 0)
      badges.push({ icon: ICONS.CC, title: 'CC King' });
      
    // Grey Screen
    if (getStat(p, 'TOTAL_TIME_SPENT_DEAD') === maxVals.dead && maxVals.dead > 0)
      badges.push({ icon: ICONS.SKULL, title: 'Grey Screen King' });
    // ------------------------------------------

    const k = stats.CHAMPIONS_KILLED || 0;
    const d = stats.NUM_DEATHS || 0;
    const a = stats.ASSISTS || 0;
    const dmg = stats.TOTAL_DAMAGE_DEALT_TO_CHAMPIONS || 0;
    
    let isHighlight = p.isLocalPlayer || (payload.user_id && p.puuid === payload.puuid);
    const playerName = p.summonerName || p.riotIdGameName;
    const normalizedPlayerName = (playerName || '').trim().toLowerCase();
    const normalizedFormattedName = (formatName(p) || '').trim().toLowerCase();
    if (!isHighlight && uploaderNameSet.size > 0) {
      if (uploaderNameSet.has(normalizedPlayerName) || uploaderNameSet.has(normalizedFormattedName)) {
        isHighlight = true;
      }
    }

    const s1 = spellMap[p.spell1Id] || 'SummonerFlash';
    const s2 = spellMap[p.spell2Id] || 'SummonerFlash';
    const pStyle = stats.PERK_PRIMARY_STYLE || 8000;
    const sStyle = stats.PERK_SUB_STYLE || 8100;

    const playerRiotId = p.riotIdGameName && p.riotIdTagLine
      ? `${p.riotIdGameName}#${p.riotIdTagLine}`
      : null;
    const rankedCandidateNames = [
      formatName(p),
      playerName,
      playerRiotId,
      p.riotIdGameName,
      stripTag(formatName(p)),
    ]
      .map(normalizeName)
      .filter(Boolean);

    let playerRankedEntry = null;
    for (const candidate of rankedCandidateNames) {
      const found = rankedEntryByName.get(candidate);
      if (found) {
        playerRankedEntry = found;
        break;
      }
    }

    const resolvedChampionName =
      p.championName ||
      championIdMap.get(Number(p.championId))?.name ||
      'Unknown';
    return {
      name: playerName || 'Unknown',
      championName: resolvedChampionName,
      championIcon: `${CDN}/champion/${fixChampName(resolvedChampionName)}.png`,
      level: stats.LEVEL || 18,
      spell1: `${SPELL_CDN}/${s1}.png`,
      spell2: `${SPELL_CDN}/${s2}.png`,
      rune1: `${RUNE_CDN}/${runeMap[pStyle]||'7201_Precision'}.png`,
      rune2: `${RUNE_CDN}/${runeMap[sStyle]||'7200_Domination'}.png`,
      displayItems,
      badges,
      augments: isMayhem ? extractPlayerAugments(p, augmentMode) : [],
      k, d, a,
      kdaRatio: d === 0 ? (k + a).toFixed(2) : ((k + a) / d).toFixed(2),
      totalDamage: dmg.toLocaleString(),
      damagePercent: maxVals.damage > 0 ? ((dmg / maxVals.damage) * 100).toFixed(1) : 0,
      gold: ((stats.GOLD_EARNED || 0) / 1000).toFixed(1) + 'k',
      cs: (stats.MINIONS_KILLED || 0) + (stats.NEUTRAL_MINIONS_KILLED || 0),
      vision: stats.VISION_SCORE || 0,
      isLocal: isHighlight,
      hasRankedCard: Boolean(playerRankedEntry),
      rankedQueueCompact: playerRankedEntry ? compactQueueLabel(playerRankedEntry.rankedQueueLabel) : null,
      rankedCurrentCompact: formatCompactRankLabel(playerRankedEntry),
      rankedDeltaCompact: playerRankedEntry?.rankedDelta || null,
      rankedDeltaClassCompact: playerRankedEntry?.rankedDeltaClass || 'ranked-delta-neutral',
    };
  };

  const t100 = teams.find((t) => t.teamId === 100) || { players: [] };
  const t200 = teams.find((t) => t.teamId === 200) || { players: [] };

  const getTotals = (team) => ({
    k: team.players.reduce((a,b) => a + (b.stats.CHAMPIONS_KILLED||0), 0),
    d: team.players.reduce((a,b) => a + (b.stats.NUM_DEATHS||0), 0),
    a: team.players.reduce((a,b) => a + (b.stats.ASSISTS||0), 0),
    gold: (team.players.reduce((a,b) => a + (b.stats.GOLD_EARNED||0), 0) / 1000).toFixed(1) + 'k',
    towers: team.towerKills || 0,
    dragons: team.dragonKills || 0,
    barons: team.baronKills || 0,
    grubs: team.hordeKills || 0,
    heralds: team.riftHeraldKills || 0,
    inhibitors: team.inhibitorKills || 0,
    objectivesKnown: [
      team.towerKills,
      team.dragonKills,
      team.baronKills,
      team.hordeKills,
      team.riftHeraldKills,
      team.inhibitorKills,
    ].some((value) => value !== undefined),
  });

  // Build badge winners for the visual awards section
  const formatK = (n) => n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  const findWinnerName = (statFn) => {
    if (!allPlayers.length) return 'Unknown';
    const winner = allPlayers.reduce((best, p) => statFn(p) > statFn(best) ? p : best, allPlayers[0]);
    return winner ? (winner.summonerName || winner.riotIdGameName || 'Unknown') : 'Unknown';
  };

  // Awards with no underlying data (max === 0) are dropped instead of being
  // attributed to the first player in the list.
  const badgeWinners = [
    {
      icon: ICONS.HEART,
      title: 'The Protector',
      desc: 'Most Heals & Shields',
      winnerName: findWinnerName(p => getStat(p, 'TOTAL_HEAL_ON_TEAMMATES') + getStat(p, 'TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES')),
      value: formatK(maxVals.protector),
      max: maxVals.protector
    },
    {
      icon: ICONS.FIRE,
      title: 'Unstoppable',
      desc: 'Largest Kill Spree',
      winnerName: findWinnerName(p => getStat(p, 'LARGEST_KILLING_SPREE')),
      value: maxVals.spree + ' kill spree',
      max: maxVals.spree
    },
    {
      icon: ICONS.SHIELD,
      title: 'Most Tanked',
      desc: 'Dmg Taken + Mitigated',
      winnerName: findWinnerName(p => getStat(p, 'TOTAL_DAMAGE_TAKEN') + getStat(p, 'TOTAL_DAMAGE_SELF_MITIGATED')),
      value: formatK(maxVals.tank),
      max: maxVals.tank
    },
    {
      icon: ICONS.TOWER,
      title: 'Objective Boss',
      desc: 'Most Tower Dmg',
      winnerName: findWinnerName(p => getStat(p, 'TOTAL_DAMAGE_DEALT_TO_TURRETS')),
      value: formatK(maxVals.turret),
      max: maxVals.turret
    },
    {
      icon: ICONS.CC,
      title: 'CC King',
      desc: 'Crowd Control Time',
      winnerName: findWinnerName(p => getStat(p, 'TIME_CCING_OTHERS')),
      value: maxVals.cc + 's',
      max: maxVals.cc
    },
    {
      icon: ICONS.SKULL,
      title: 'Grey Screen',
      desc: 'Time Spent Dead',
      winnerName: findWinnerName(p => getStat(p, 'TOTAL_TIME_SPENT_DEAD')),
      value: maxVals.dead + 's',
      max: maxVals.dead
    }
  ].filter((award) => award.max > 0);

  const blueTeamWon = Boolean(t100.isWinningTeam);
  const redTeamWon = Boolean(t200.isWinningTeam);

  let outcomeText = 'MATCH COMPLETE';
  let outcomeClass = 'neutral';
  if (blueTeamWon && !redTeamWon) {
    outcomeText = 'BLUE TEAM VICTORY';
    outcomeClass = 'victory';
  } else if (redTeamWon && !blueTeamWon) {
    outcomeText = 'RED TEAM VICTORY';
    outcomeClass = 'defeat';
  }

  // Use clashSummary existence check or explicit queueType override where applicable
  let gameModeLabel = payload.gameMode || payload.queueType || 'LoL Match';
  const qt = (payload.queueType || '').toUpperCase();
  const gt = (payload.gameType || '').toUpperCase();

  if (isMayhem) {
    gameModeLabel = 'ARAM Mayhem';
  } else if (qt === 'CLASH' || payload.clashSummary) {
    gameModeLabel = 'Clash';
  } else if (qt.includes('RANKED')) {
    if (qt.includes('SOLO')) gameModeLabel = 'Ranked Solo';
    else if (qt.includes('FLEX')) gameModeLabel = 'Ranked Flex';
    else gameModeLabel = 'Ranked Match';
  } else if (qt === 'ARAM' || qt.includes('ARAM')) {
    gameModeLabel = 'ARAM';
  } else if (qt === 'CHERRY' || qt === 'ARENA') {
    gameModeLabel = 'Arena';
  } else if (qt.includes('NORMAL')) {
    gameModeLabel = 'Normal';
  } else if (qt.includes('BOT')) {
    gameModeLabel = 'Co-op vs AI';
  }

  if (gt === 'CUSTOM_GAME') {
    gameModeLabel = `${gameModeLabel} (Custom game)`;
  }

  return {
    gameMode: gameModeLabel,
    duration: `${Math.floor(payload.gameLength / 60)}m ${payload.gameLength % 60}s`,
    uploaderResult: outcomeText,
    resultClass: outcomeClass,
    isMayhem,
    augmentsVersion: payload.augmentsVersion || null,
    forfeit: forfeit.isForfeit,
    forfeitReason: forfeit.reasonLabel,
    forfeitTeam: forfeit.teamLabel,
    forfeitNames: forfeit.forfeitingNames.length ? forfeit.forfeitingNames.join(', ') : 'Unknown players',
    team100: t100.players.map(mapPlayer),
    t100Stats: getTotals(t100),
    t100Win: t100.isWinningTeam,
    team200: t200.players.map(mapPlayer),
    t200Stats: getTotals(t200),
    t200Win: t200.isWinningTeam,
    badgeWinners,
    hasRankedLp: effectiveRankedEntries.length > 0,
    rankedEntries: effectiveRankedEntries,
    rankedQueueLabel: primaryRanked.rankedQueueLabel,
    rankedCurrent: primaryRanked.rankedCurrent,
    rankedDelta: primaryRanked.rankedDelta,
    rankedDeltaClass: primaryRanked.rankedDeltaClass,
  };
}

const AUGMENT_REFRESH_TIMEOUT_MS = 8000;

function withTimeout(promise, timeoutMs, fallback) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function generateInfographicImage(payload, uploaderInfos, rankedLpEntries = []) {
  try {
    if (isAramMayhem(payload)) {
      const refresh = await withTimeout(
        ensureMayhemAugmentIndexForPayload(payload, logger),
        AUGMENT_REFRESH_TIMEOUT_MS,
        { updated: false, timedOut: true }
      );
      if (refresh.updated) {
        logger.info('[Infographic] Refreshed Mayhem augment index for new patch', {
          version: refresh.version,
          patch: refresh.patch,
        });
      } else if (refresh.timedOut) {
        logger.warn('[Infographic] Mayhem augment refresh still running; using current index');
      } else if (refresh.error) {
        logger.warn('[Infographic] Mayhem augment refresh failed; using cached index', {
          error: refresh.error,
        });
      }
    }
    const arena = isArenaMatch(payload);
    if (arena) {
      const refresh = await withTimeout(
        ensureArenaAugmentIndex({ payload, logger }),
        AUGMENT_REFRESH_TIMEOUT_MS,
        { updated: false, timedOut: true }
      );
      if (refresh.updated) {
        logger.info('[Infographic] Refreshed Arena augment index for new patch', {
          version: refresh.version,
          patch: refresh.patch,
        });
      } else if (refresh.timedOut) {
        logger.warn('[Infographic] Arena augment refresh still running; using current index');
      } else if (refresh.error) {
        logger.warn('[Infographic] Arena augment refresh failed; using cached index', {
          error: refresh.error,
        });
      }
    }
    const templateFile = arena
      ? 'match-template-arena.html'
      : (isAramMayhem(payload) ? 'match-template-mayhem.html' : 'match-template.html');
    const templatePath = path.join(__dirname, templateFile);
    const template = fs.readFileSync(templatePath, 'utf8');

    // Await the data preparation (since it fetches version)
    let data;
    if (arena) {
      const ddVersion = await getLatestDDVersion();
      data = await prepareArenaScoreboardData(payload, ddVersion, uploaderInfos, logger);
    } else {
      data = await prepareScoreboardData(payload, uploaderInfos, rankedLpEntries);
    }

    logger.info('[Infographic] Generating infographic image', { templateFile, arena });
    const imageBuffer = await nodeHtmlToImage({
      html: template,
      content: data,
      puppeteerArgs: { args: ['--no-sandbox', '--disable-setuid-sandbox'] }
    });

    logger.info('[Infographic] Infographic generation completed');
    return { imageBuffer, errorMessage: null };
  } catch (err) {
    logger.error('[Infographic] Generation failed', err);
    return { imageBuffer: null, errorMessage: err?.message || 'unknown error' };
  }
}


/* =====================================================
   Clash Adaptation
===================================================== */

function parseClashSummary(summary) {
  // Use teams directly from summary, mapping players to include stats for compatibility
  const teams = (summary.teams || []).map(t => {
    const players = (t.players || []).map(p => ({
      ...p,
      summonerName: p.riotIdGameName,
      stats: {
        CHAMPIONS_KILLED: p.kills,
        NUM_DEATHS: p.deaths,
        ASSISTS: p.assists,
        TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: p.damageDealt,
        GOLD_EARNED: p.gold,
        MINIONS_KILLED: p.cs,
        VISION_SCORE: p.visionScore,
        // Add defaults for missing fields to avoid crashes
        TOTAL_DAMAGE_TAKEN: 0,
        TOTAL_DAMAGE_SELF_MITIGATED: 0,
        TOTAL_HEAL_ON_TEAMMATES: 0,
        TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: 0,
        LARGEST_KILLING_SPREE: 0,
        TOTAL_DAMAGE_DEALT_TO_TURRETS: 0,
        TIME_CCING_OTHERS: 0,
        TOTAL_TIME_SPENT_DEAD: 0
      }
    }));
    return { ...t, players };
  });
  
  return {
    gameId: summary.matchId,
    teams, // These teams contain players with mapped stats
    forfeit: summary.forfeit,
    forfeitReason: summary.forfeitReason,
    forfeitTeamId: summary.forfeitTeamId,
    forfeitTeamIsPlayer: summary.forfeitTeamIsPlayer,
    forfeitPlayers: summary.forfeitPlayers
  };
}

/**
 * The LCU match-history fallback returns raw Match-V5 data (participants +
 * participantIdentities) instead of the EOG teams[].players shape. Normalise it
 * so scoreboard rendering works for spectated games and other fallback uploads.
 */
function convertMatchHistoryPayload(payload) {
  if (!payload || !Array.isArray(payload.participants) || payload.participants.length === 0) {
    return null;
  }

  const identities = new Map(
    (payload.participantIdentities || [])
      .filter((entry) => entry && entry.participantId != null)
      .map((entry) => [entry.participantId, entry.player || {}])
  );

  const teamsById = new Map();
  for (const team of payload.teams || []) {
    if (!team || team.teamId == null) continue;
    const teamId = Number(team.teamId);
    const winValue = String(team.win ?? '').toLowerCase();
    teamsById.set(teamId, {
      teamId,
      isWinningTeam: team.win === true || winValue === 'win' || winValue === 'true',
      isPlayerTeam: false,
      bans: team.bans || [],
      towerKills: team.towerKills || 0,
      dragonKills: team.dragonKills || 0,
      baronKills: team.baronKills || 0,
      hordeKills: team.hordeKills || 0,
      riftHeraldKills: team.riftHeraldKills || 0,
      inhibitorKills: team.inhibitorKills || 0,
      players: [],
    });
  }

  for (const participant of payload.participants) {
    if (!participant) continue;
    const stats = participant.stats || {};
    const identity = identities.get(participant.participantId) || {};
    const team = teamsById.get(Number(participant.teamId));
    if (!team) continue;

    const itemIds = Array.from({ length: 7 }, (_, index) => Number(stats[`item${index}`]) || 0);
    const augments = [];
    for (let slot = 1; slot <= 6; slot += 1) {
      const augmentId = stats[`playerAugment${slot}`];
      if (augmentId) augments.push(augmentId);
    }

    const mappedStats = {
      CHAMPIONS_KILLED: stats.kills || 0,
      NUM_DEATHS: stats.deaths || 0,
      ASSISTS: stats.assists || 0,
      MINIONS_KILLED: stats.totalMinionsKilled || 0,
      NEUTRAL_MINIONS_KILLED: stats.neutralMinionsKilled || 0,
      GOLD_EARNED: stats.goldEarned || 0,
      TOTAL_DAMAGE_DEALT_TO_CHAMPIONS: stats.totalDamageDealtToChampions || 0,
      TOTAL_DAMAGE_TAKEN: stats.totalDamageTaken || 0,
      TOTAL_DAMAGE_SELF_MITIGATED: stats.damageSelfMitigated || 0,
      TOTAL_HEAL_ON_TEAMMATES: stats.totalHealsOnTeammates || 0,
      TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES: stats.totalDamageShieldedOnTeammates || 0,
      LARGEST_KILLING_SPREE: stats.largestKillingSpree || 0,
      TOTAL_DAMAGE_DEALT_TO_TURRETS: stats.damageDealtToTurrets || 0,
      TIME_CCING_OTHERS: stats.timeCCingOthers || 0,
      TOTAL_TIME_SPENT_DEAD: stats.totalTimeSpentDead || 0,
      VISION_SCORE: stats.visionScore || 0,
      LEVEL: stats.champLevel || 1,
      PERK_PRIMARY_STYLE: stats.perkPrimaryStyle || 0,
      PERK_SUB_STYLE: stats.perkSubStyle || 0,
      ROLE_BOUND_ITEM: stats.roleBoundItem || 0,
      ...Object.fromEntries(itemIds.map((id, index) => [`ITEM${index}`, id])),
      ...Object.fromEntries(augments.map((id, index) => [`PLAYER_AUGMENT_${index + 1}`, id])),
    };

    team.players.push({
      puuid: identity.puuid || '',
      summonerName: identity.summonerName || identity.gameName || '',
      riotIdGameName: identity.gameName || '',
      riotIdTagLine: identity.tagLine || '',
      championId: participant.championId || 0,
      championName: participant.championName || '',
      spell1Id: participant.spell1Id || 0,
      spell2Id: participant.spell2Id || 0,
      teamId: Number(participant.teamId),
      items: itemIds,
      augments,
      stats: mappedStats,
    });
  }

  if (teamsById.size === 0) return null;

  const queueTypeById = {
    400: 'NORMAL',
    420: 'RANKED_SOLO_5x5',
    430: 'NORMAL',
    440: 'RANKED_FLEX_SR',
    450: 'ARAM',
    1700: 'CHERRY',
    3100: 'NORMAL',
  };

  return {
    ...payload,
    gameLength: payload.gameLength ?? payload.gameDuration ?? 0,
    queueType:
      payload.queueType || queueTypeById[Number(payload.queueId)] || '',
    teams: [...teamsById.values()],
  };
}

function normalizeMatchPayload(payload) {
  const converted = convertMatchHistoryPayload(payload);
  if (converted) return converted;

  if (payload.clashSummary) {
    const derived = parseClashSummary(payload.clashSummary);
    
    // Check if the original payload has detailed team data (items, runes)
    // Detailed payloads usually have items array on players
    const hasDetailedStats = Array.isArray(payload.teams) && 
      payload.teams.some(t => t.players && t.players.some(p => p.items && p.items.length > 0));

    // If detailed stats exist, we prefer them for the 'teams' property
    // But we still want derived metadata (gameId mapping, forfeit info)
    if (hasDetailedStats) {
      return {
        ...payload,
        // Override simplified derived teams with detailed payload teams
        teams: payload.teams,
        // Apply derived metadata
        gameId: derived.gameId,
        forfeit: derived.forfeit,
        forfeitReason: derived.forfeitReason,
        forfeitTeamId: derived.forfeitTeamId,
        forfeitTeamIsPlayer: derived.forfeitTeamIsPlayer,
        forfeitPlayers: derived.forfeitPlayers
      };
    }

    // Fallback to derived data entirely if detailed stats are missing
    return {
      ...payload,
      ...derived
    };
  } else if (payload.rankedSummary) {
    // If rankedSummary exists, ensure we have top-level queue info
    return {
      ...payload,
      queueType: payload.queueType || payload.rankedSummary.queueType,
      gameMode: payload.gameMode || payload.rankedSummary.gameMode
    };
  }
  return payload;
}

/* =====================================================
   Match ingest server
===================================================== */

async function enqueueMatchPayload(rawPayload, client) {
  const payload = normalizeMatchPayload(rawPayload);
  const gameId = payload.gameId || payload.reportGameId;

  logger.info('[LoL Match Ingest] Enqueue match payload', { gameId });

  // If no gameId, send immediately.
  if (!gameId) {
    logger.info('[LoL Match Ingest] No gameId present, handling immediately');
    return handleMatchPayload(payload, client, [getUploaderInfo(payload)], null, buildRankedLpEntries([payload]));
  }

  if (!MATCH_WEBHOOK_CHANNEL) {
    logger.error('[LoL Match Ingest] MATCH_WEBHOOK_CHANNEL not configured; dropping payload');
    return Promise.resolve();
  }

  const key = String(gameId);
  let existing = pendingMatches.get(key);
  // Lock the match entry immediately to avoid concurrent placeholders
  if (!existing) {
    existing = { timer: null, payloads: [], placeholderMessage: null, placeholderPromise: null };
    pendingMatches.set(key, existing);
  }

  if (existing.timer) {
    clearTimeout(existing.timer);
  }

  existing.payloads.push(payload);

  // If this is the first payload in the window, post a placeholder message
  if (!existing.placeholderMessage && !existing.placeholderPromise) {
    existing.placeholderPromise = (async () => {
      try {
        const channel = await client.channels.fetch(MATCH_WEBHOOK_CHANNEL);
        if (channel) {
          const msg = await channel.send(`Receiving data from Match ${gameId}...`);
          existing.placeholderMessage = msg;
          logger.info('[LoL Match Ingest] Posted placeholder message', { gameId, messageId: msg.id });
          return msg;
        }
        logger.warn('[LoL Match Ingest] Could not fetch channel for placeholder', { MATCH_WEBHOOK_CHANNEL });
        return null;
      } catch (err) {
        existing.placeholderMessage = null;
        logger.warn('[LoL Match Ingest] Failed to post placeholder message', { gameId, err: err?.message });
        return null;
      } finally {
        // Release the promise so future matches can retry if needed
        existing.placeholderPromise = existing.placeholderMessage ? Promise.resolve(existing.placeholderMessage) : null;
      }
    })();
  }
  existing.timer = setTimeout(async () => {
    try {
      const bundle = pendingMatches.get(key) || existing;
      pendingMatches.delete(key);

      const latest = (bundle.payloads && bundle.payloads[bundle.payloads.length - 1]) || payload;
      const uploaderInfos = (bundle.payloads || []).map(getUploaderInfo).filter(Boolean);
      const rankedLpEntries = buildRankedLpEntries(bundle.payloads || []);
      const placeholderMessage = bundle.placeholderMessage || (bundle.placeholderPromise ? await bundle.placeholderPromise.catch(() => null) : null);

      logger.info('[LoL Match Ingest] Debounced payload bundle ready', {
        gameId,
        bundleCount: bundle.payloads?.length || 1,
        rankedLpEntries: rankedLpEntries.length,
      });

      // Persist the final (latest) payload to disk before rendering. We
      // wrap this in its own try/catch as a defense-in-depth measure even
      // though saveMatch already swallows its own errors -- archive
      // failures must never block the Discord-facing match handling.
      try {
        if (matchArchive) {
          matchArchive.saveMatch(latest);
        }
      } catch (archiveErr) {
        logger.error('[LoL Match Ingest] Archive save threw unexpectedly', {
          gameId,
          err: archiveErr?.message,
        });
      }

      await handleMatchPayload(latest, client, uploaderInfos, placeholderMessage, rankedLpEntries);
    } catch (err) {
      logger.error('[LoL Match Ingest] Debounce handler error', { gameId, err: err?.message });
    }
  }, MATCH_DEBOUNCE_MS);

  logger.info('[LoL Match Ingest] Payload enqueued with debounce', {
    gameId,
    debounceMs: MATCH_DEBOUNCE_MS,
    queueSize: existing.payloads.length,
  });

  return Promise.resolve();
}

async function handleMatchPayload(payload, client, uploaderInfos = [], placeholderMessage = null, rankedLpEntries = []) {
  const gameId = payload.gameId || payload.reportGameId || 'unknown';
  logger.info('[LoL Match Ingest] Payload received, generating infographic...', { gameId });

  payload = await enrichPayloadPlayerIdentities(payload);
  uploaderInfos = mergeUploaderInfos(payload, uploaderInfos);

  const forfeit = getForfeitDetails(payload);
  const rankedInfo = extractRankedLpInfo(payload);
  const enrichedRankedLpEntries = await enrichRankedLpEntriesWithRiot(payload, rankedLpEntries);
  const effectiveRankedEntries = Array.isArray(enrichedRankedLpEntries) && enrichedRankedLpEntries.length > 0
    ? enrichedRankedLpEntries
    : (rankedInfo.hasRankedLp
      ? [{
          playerName: uploaderInfos?.[0]?.name || 'Player',
          rankedQueueLabel: rankedInfo.rankedQueueLabel,
          rankedTier: rankedInfo.rankedTier,
          rankedDivision: rankedInfo.rankedDivision,
          rankedLeaguePoints: rankedInfo.rankedLeaguePoints,
          rankedCurrent: rankedInfo.rankedCurrent,
          rankedDelta: rankedInfo.rankedDelta,
          rankedDeltaClass: rankedInfo.rankedDeltaClass,
        }]
      : []);
  const primaryUploaderInfo = uploaderInfos?.[0] || getUploaderInfo(payload);
  const uploaderDiscordIds = collectUploaderDiscordIds(payload);
  if (uploaderDiscordIds.length === 0 && primaryUploaderInfo?.name) {
    const linkedPlayer = await loadLeaguePlayerByLeagueName(primaryUploaderInfo.name);
    if (linkedPlayer?.user_id) {
      const snowflake = toDiscordSnowflake(linkedPlayer.user_id);
      if (snowflake) {
        uploaderDiscordIds.push(snowflake);
        logger.info('[LoL Match Ingest] Resolved uploader Discord ID from linked account', { leagueName: primaryUploaderInfo.name, userId: snowflake });
      }
    }
  }
  const matchTagLine = buildMatchTagLine({
    payload,
    gameId,
    uploaderInfo: primaryUploaderInfo,
    uploaderDiscordId: uploaderDiscordIds[0] || null,
    keywords: [],
  });
  const forfeitText = forfeit.isForfeit
    ? `${forfeit.reasonLabel} by ${forfeit.teamLabel}${forfeit.forfeitingNames.length ? `: ${forfeit.forfeitingNames.join(', ')}` : ''}`
    : '';

  if (forfeit.isForfeit) {
    logger.info('[LoL Match Ingest] Forfeit detected', {
      gameId,
      reason: forfeit.reasonLabel,
      teamId: forfeit.teamId,
      teamIsPlayer: forfeit.teamIsPlayer,
      forfeitingCount: forfeit.forfeitingNames.length,
    });
  }

  if (effectiveRankedEntries.length > 0) {
    logger.info('[LoL Match Ingest] Ranked LP payload detected', {
      gameId,
      rankedEntries: effectiveRankedEntries,
    });
  }

  if (!MATCH_WEBHOOK_CHANNEL) {
    logger.error('[LoL Match Ingest] MATCH_WEBHOOK_CHANNEL not configured');
    return;
  }

  try {
    const channel = await client.channels.fetch(MATCH_WEBHOOK_CHANNEL);
    if (!channel) {
      logger.error('[LoL Match Ingest] Failed to fetch webhook channel', { MATCH_WEBHOOK_CHANNEL });
      return;
    }

    const matchedPlayersPromise = resolveMatchPlayers(payload);

    // Generate image in memory
    const { imageBuffer, errorMessage: imageError } = await generateInfographicImage(payload, uploaderInfos, effectiveRankedEntries);
    let scoreboardMessage = placeholderMessage;

    if (imageBuffer) {
      const attachment = new AttachmentBuilder(imageBuffer, { name: `match-${gameId}.png` });
      if (scoreboardMessage) {
        await scoreboardMessage.edit({ content: matchTagLine, files: [attachment] });
        logger.info('[LoL Match Ingest] Infographic edited into placeholder.', { gameId });
      } else {
        scoreboardMessage = await channel.send({ content: matchTagLine, files: [attachment] });
        logger.info('[LoL Match Ingest] Infographic sent (no placeholder).');
      }
      logger.info('[LoL Match Ingest] Added searchable match tags to post', { gameId });
    } else {
      const reason = imageError ? `: ${imageError}` : '';
      const fallbackContent = `Match ${gameId} completed (Image generation failed${reason}).`;
      const taggedFallbackContent = `${fallbackContent}\n${matchTagLine}`;
      if (scoreboardMessage) {
        await scoreboardMessage.edit({ content: taggedFallbackContent, files: [] });
        logger.info('[LoL Match Ingest] Fallback text edited into placeholder', { gameId });
      } else {
        scoreboardMessage = await channel.send(taggedFallbackContent);
        logger.info('[LoL Match Ingest] Fallback text sent for match', { gameId });
      }
    }

    const matchedPlayers = await matchedPlayersPromise;
    logger.info('[LoL Match Ingest] Matched players fetched', { matchedPlayers: matchedPlayers.length });

    // Handle Augment Identification (Mayhem)
    if (isAramMayhem(payload)) {
      const matchAugmentsData = { players: [] };
      const teams = Array.isArray(payload.teams) ? payload.teams : [];
      const payloadPlayers = teams.flatMap(t => t.players || []);

      for (const dbPlayer of matchedPlayers) {
        let p = null;
        if (dbPlayer.puuid && dbPlayer.puuid !== 'none') {
          p = payloadPlayers.find(pp => pp.puuid === dbPlayer.puuid);
        }
        if (!p && dbPlayer.league_name) {
          const lowerDB = dbPlayer.league_name.trim().toLowerCase();
          p = payloadPlayers.find(pp => {
            const name = (pp.riotIdGameName || '').trim().toLowerCase();
            const tag = (pp.riotIdTagLine || '').trim().toLowerCase();
            const full = name && tag ? `${name}#${tag}` : name;
            return full === lowerDB;
          });
        }

        if (p) {
          let ids = [];
          if (Array.isArray(p.augments)) {
            ids = p.augments;
          } else {
            const stats = p.stats || {};
            // Try to grab from stats if not in top-level array
            ids = [1, 2, 3, 4, 5, 6]
              .map((i) => stats[`PLAYER_AUGMENT_${i}`])
              .filter((v) => v !== undefined && v !== null && v !== 0);
          }
          
          // Filter valid IDs
          const validIds = ids.filter(id => (typeof id === 'number' && id > 0) || (typeof id === 'string' && id.length > 0));

          if (validIds.length > 0) {
            matchAugmentsData.players.push({
              user_id: dbPlayer.user_id,
              augments: validIds
            });
          }
        }
      }

      if (matchAugmentsData.players.length > 0) {
        recentMatchAugments.set(String(gameId), matchAugmentsData);
        // Expire after 2 hours
        setTimeout(() => recentMatchAugments.delete(String(gameId)), 2 * 60 * 60 * 1000);
      }
    }

    // Cache full payload for "Show More Stats" button (30-min TTL)
    recentMatchData.set(String(gameId), {
      payload,
      uploaderInfos,
      matchedPlayers,
      v5Data: null,
      messageId: scoreboardMessage?.id || null,
      channelId: scoreboardMessage?.channelId || MATCH_WEBHOOK_CHANNEL,
      manualKeywords: [],
      uploaderDiscordIds,
    });
    setTimeout(() => recentMatchData.delete(String(gameId)), 30 * 60 * 1000);
    logger.info('[LoL Match Ingest] Cached match data for Show More Stats', { gameId });

    // Build combined button row: always "Show More Stats", plus "Identify Augments" for Mayhem
    if (scoreboardMessage) {
      try {
        const augmentsData = recentMatchAugments.get(String(gameId));
        const arenaMatch = isArenaMatch(payload);
        const row = new ActionRowBuilder();

        if (isAramMayhem(payload)) {
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(`LEAGUE_VIEW_AUGS_${gameId}`)
              .setLabel('View Augments')
              .setStyle(ButtonStyle.Primary)
          );
        }

        if (augmentsData) {
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(`LEAGUE_ID_AUGMENTS_${gameId}`)
              .setLabel('Identify Augments')
              .setStyle(ButtonStyle.Secondary)
          );
        }

        // The "Show More Stats" handler renders a per-player card off
        // payload.teams[] which doesn't exist in the canonical Arena
        // schema. Skip the button for Arena matches to avoid confusing
        // empty replies; Arena scoreboard already surfaces the full set
        // of stats the user requested.
        if (!arenaMatch) {
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(`LEAGUE_MORE_STATS_${gameId}`)
              .setLabel('Show More Stats')
              .setStyle(ButtonStyle.Secondary)
          );
        }

        row.addComponents(
          new ButtonBuilder()
            .setCustomId(`${LEAGUE_EDIT_KEYWORDS_PREFIX}${gameId}`)
            .setLabel('Edit Keywords')
            .setStyle(ButtonStyle.Secondary)
        );

        await scoreboardMessage.edit({ components: [row] });
        logger.info('[LoL Match Ingest] Added match buttons', { gameId, augments: !!augmentsData, arenaMatch });
      } catch (err) {
        logger.error('[LoL Match Ingest] Failed to add match buttons', err);
      }
    }

    // TODO: Re-enable mention threads once we have a better UX; currently floods the sidebar.
    // await createMentionThread(scoreboardMessage, matchedPlayers, gameId, payload);

  } catch (err) {
    logger.error('[LoL Match Ingest] Handler error', err);
  }
}

/* =====================================================
   Lobby invite ingest
===================================================== */

// Map common Riot queueIds to readable labels for matchmade lobbies. Custom
// lobbies (queueId 0) are handled separately via lobbyName/gameMode.
const LOBBY_QUEUE_LABELS = {
  400: 'Normal Draft',
  420: 'Ranked Solo/Duo',
  430: 'Normal Blind',
  440: 'Ranked Flex',
  450: 'ARAM',
  490: 'Quickplay',
  700: 'Clash',
  900: 'ARURF',
  1700: 'Arena',
  1900: 'URF',
  3140: 'Practice Tool',
};

/**
 * Resolve the maximum number of players a lobby can hold. Custom games are
 * treated as full SR customs (2×5 = 10); non-custom Arena uses its 16-player
 * format; Ranked Solo/Duo is a two-player party; every other matchmade queue
 * caps the premade party at 5.
 */
function getLobbyMaxSlots(payload) {
  if (payload?.isCustom) return LOBBY_SLOTS_CUSTOM;
  if (isArenaMatch(payload)) return LOBBY_SLOTS_ARENA;

  const queueId = Number(payload?.queueId);
  const queueType = String(payload?.queueType || payload?.gameMode || '').toUpperCase();
  if (queueId === 420 || queueType.includes('RANKED_SOLO')) {
    return LOBBY_SLOTS_DUO;
  }

  return LOBBY_SLOTS_DEFAULT;
}

/**
 * Build a short human-readable label describing the lobby's mode/queue.
 * Uses the same predicates as the scoreboard generator so raw Riot codenames
 * (KIWI, CHERRY, CLASSIC, etc.) resolve to the same display strings.
 */
function describeLobbyMode(payload) {
  const lobbyName = String(payload?.lobbyName || '').trim();
  if (payload?.isCustom) {
    return lobbyName ? `Custom — ${lobbyName}` : 'Custom Lobby';
  }

  // Run the same predicates the scoreboard uses before any string fallback.
  if (isAramMayhem(payload)) return 'ARAM Mayhem';
  if (isArenaMatch(payload))  return 'Arena';

  // Numeric queueId lookup (fastest path for well-known matchmade queues).
  const queueId = Number(payload?.queueId);
  if (Number.isFinite(queueId) && LOBBY_QUEUE_LABELS[queueId]) {
    return LOBBY_QUEUE_LABELS[queueId];
  }

  // String-based fallback mirroring the scoreboard's queueType resolution.
  // Lobby payloads carry gameMode rather than queueType, so we read from both.
  const qt = String(payload?.queueType || payload?.gameMode || '').toUpperCase();
  if (qt === 'CLASH')               return 'Clash';
  if (qt.includes('RANKED_SOLO'))   return 'Ranked Solo';
  if (qt.includes('RANKED_FLEX'))   return 'Ranked Flex';
  if (qt.includes('RANKED'))        return 'Ranked Match';
  if (qt === 'ARAM' || qt.includes('ARAM')) return 'ARAM';
  if (qt.includes('NORMAL'))        return 'Normal';
  if (qt.includes('BOT'))           return 'Co-op vs AI';
  if (qt === 'CLASSIC')             return 'Normal';

  return lobbyName || 'Lobby';
}

const ROLE_LABEL = {
  TOP:     'Top',
  JUNGLE:  'Jg',
  MIDDLE:  'Mid',
  BOTTOM:  'Bot',
  UTILITY: 'Sup',
  FILL:    'Fill',
};
const ROLE_ORDER = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY', 'FILL'];

function sortRoleAssignments(assignments) {
  return [...assignments].sort(
    (a, b) => (ROLE_ORDER.indexOf(a.role) ?? 99) - (ROLE_ORDER.indexOf(b.role) ?? 99)
  );
}

/**
 * Build the role assignment section of the embed description (layout 5a).
 *
 * Lobbies with `teams` data (custom 100/200 OR Arena subteams 1..8):
 *   - Uses `teams` as the source of truth (includes players with no role set).
 *   - Looks up each member's role from `roleAssignments`; shows [?] if absent.
 *   - Renders one section per team: 🔵 Blue / 🔴 Red for 100/200,
 *     ⚔️ Team N for Arena-style subteams.
 *   - Roleless lobbies (Arena, ARAM Mayhem) render plain names — no [?] spam.
 *
 * Custom lobbies with role team tags but no `teams` field:
 *   - Falls back to splitting roleAssignments by team tag.
 *
 * Matchmade lobbies with roles:
 *   - Single sorted list from roleAssignments.
 *
 * Roleless, teamless lobbies (e.g. ARAM Mayhem):
 *   - Falls back to the plain `members` roster list when provided.
 *
 * Returns null if there is nothing to display.
 */
function buildRoleDescription(payload) {
  const assignments  = Array.isArray(payload?.roleAssignments) ? payload.roleAssignments : [];

  // Normalize `teams` — client sends an array of { teamId, players: [riotIds] }
  // (older payloads used a dict keyed by teamId). Accept ANY teamId: custom
  // lobbies use 100/200, Arena lobbies use 1-based subteam indices (1..8).
  // Empty rosters are dropped so the fallbacks below still get a chance.
  const grouped = new Map();
  if (payload?.teams && typeof payload.teams === 'object') {
    const push = (teamId, players) => {
      const id = String(teamId ?? '').trim();
      if (!id || !Array.isArray(players)) return;
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(...players.filter(Boolean));
    };
    if (Array.isArray(payload.teams)) {
      for (const team of payload.teams) push(team?.teamId, team?.players);
    } else {
      for (const [id, players] of Object.entries(payload.teams)) push(id, players);
    }
  }
  const teamsData = [...grouped.entries()]
    .filter(([, players]) => players.length > 0)
    .sort(([a], [b]) => Number(a) - Number(b));

  // Build riotId (lowercase) → role map from roleAssignments for fast lookup.
  const roleByRiotId = new Map();
  for (const { riotId, role } of assignments) {
    if (riotId && role) roleByRiotId.set(String(riotId).toLowerCase(), role);
  }
  const hasAnyRole = roleByRiotId.size > 0;

  const fmtMember = (riotId) => {
    // Roleless lobby (Arena, ARAM Mayhem): plain names, no [?] tags.
    if (!hasAnyRole) return String(riotId);
    const role  = roleByRiotId.get(String(riotId).toLowerCase());
    const label = role ? (ROLE_LABEL[role] ?? role) : '?';
    return `**[${label}]** ${riotId}`;
  };

  const teamHeader = (teamId) =>
    teamId === '100' ? '**🔵 Blue Team**'
    : teamId === '200' ? '**🔴 Red Team**'
    : `**⚔️ Team ${teamId}**`;

  // ── Lobby with `teams` data (custom or Arena subteams) ────────────────────
  if (teamsData.length > 0) {
    const sortMembers = (members) => {
      if (!hasAnyRole) return members;
      const withRole    = members.filter(id => roleByRiotId.has(String(id).toLowerCase()));
      const withoutRole = members.filter(id => !roleByRiotId.has(String(id).toLowerCase()));
      withRole.sort((a, b) => {
        const ra = roleByRiotId.get(String(a).toLowerCase());
        const rb = roleByRiotId.get(String(b).toLowerCase());
        return (ROLE_ORDER.indexOf(ra) ?? 99) - (ROLE_ORDER.indexOf(rb) ?? 99);
      });
      return [...withRole, ...withoutRole];
    };

    const sections = teamsData.map(([teamId, members]) =>
      `${teamHeader(teamId)}\n${sortMembers(members).map(fmtMember).join('\n')}`);
    return sections.join('\n\n');
  }

  // ── Custom lobby — team tags on roleAssignments but no `teams` field ──────
  const hasTeamTags = payload?.isCustom &&
    assignments.some(r => r.team === '100' || r.team === '200');

  if (hasTeamTags) {
    const fmt  = list =>
      sortRoleAssignments(list)
        .map(({ riotId, role }) => `**[${ROLE_LABEL[role] ?? role}]** ${riotId}`)
        .join('\n');
    const blue = assignments.filter(r => r.team === '100');
    const red  = assignments.filter(r => r.team === '200');
    const sections = [];
    if (blue.length) sections.push(`**🔵 Blue Team**\n${fmt(blue)}`);
    if (red.length)  sections.push(`**🔴 Red Team**\n${fmt(red)}`);
    if (sections.length) return sections.join('\n\n');
  }

  // ── Matchmade / no team data — single sorted role list ────────────────────
  if (assignments.length > 0) {
    return sortRoleAssignments(assignments)
      .map(({ riotId, role }) => `**[${ROLE_LABEL[role] ?? role}]** ${riotId}`)
      .join('\n');
  }

  // ── Roleless, teamless lobby (ARAM Mayhem etc.) — plain member roster ─────
  const members = Array.isArray(payload?.members) ? payload.members.filter(Boolean) : [];
  if (members.length > 0) {
    return `**Players**\n${members.join('\n')}`;
  }

  return null;
}

function buildLobbyInviteEmbed(payload) {
  const smartUrl = String(payload?.smartUrl || '').trim();
  const owner = String(payload?.ownerName || '').trim() || 'Unknown';
  const modeLabel = describeLobbyMode(payload);

  const maxSlots = getLobbyMaxSlots(payload);
  const rawCount = Number(payload?.playerCount);
  const playerCount = Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : null;
  const spacesLeft = playerCount !== null ? Math.max(0, maxSlots - playerCount) : null;

  const playersValue = playerCount !== null
    ? (spacesLeft === 0
        ? `${playerCount}/${maxSlots} — Full`
        : `${playerCount}/${maxSlots} — ${spacesLeft} space${spacesLeft === 1 ? '' : 's'} left`)
    : `Up to ${maxSlots}`;

  const roleDesc = buildRoleDescription(payload);
  const description = roleDesc
    ? `**[Join Lobby](${smartUrl})**\n\n${roleDesc}`
    : `**[Join Lobby](${smartUrl})**`;

  return new EmbedBuilder()
    .setColor(0x1e90ff)
    .setTitle('League Lobby Open')
    .setURL(smartUrl || null)
    .setDescription(description)
    .addFields(
      { name: 'Host',    value: owner,         inline: true },
      { name: 'Mode',    value: modeLabel,      inline: true },
      { name: 'Players', value: playersValue,   inline: true },
    )
    .setFooter({ text: 'League of Legends Lobby Invite' })
    .setTimestamp(new Date());
}

/**
 * Handle an inbound lobby-invite payload.
 *
 * First payload for a partyId → post embed immediately and track the message.
 * Subsequent payloads for the same partyId → validate ownerName matches the
 * original post (non-leaders are rejected server-side), then debounce an edit
 * so rapid join/leave events are batched into a single Discord API call.
 * Tracking entries expire after LOBBY_INVITE_TTL_MS of inactivity; the posted
 * Discord message is NOT deleted, only the in-memory state is freed.
 */
async function postLobbyInvite(payload, client) {
  const partyId  = String(payload?.partyId   || '').trim();
  const smartUrl = String(payload?.smartUrl  || '').trim();
  const incomingOwner = String(payload?.ownerName || '').trim().toLowerCase();

  logger.info('[LoL Lobby Invite] Received lobby invite payload', {
    partyId:     partyId || null,
    isCustom:    Boolean(payload?.isCustom),
    gameMode:    payload?.gameMode || null,
    playerCount: payload?.playerCount ?? null,
    ownerName:   payload?.ownerName  || null,
  });

  if (!smartUrl && payload?.closed !== true) {
    logger.warn('[LoL Lobby Invite] Missing smartUrl; dropping payload', { partyId: partyId || null });
    return;
  }

  if (!LOBBY_INVITE_CHANNEL) {
    logger.error('[LoL Lobby Invite] LOBBY_INVITE_CHANNEL not configured; dropping invite');
    return;
  }

  // A match-event session owns the message once the queue starts. Ignore
  // late invite posts/edits for that party so they cannot overwrite the
  // in-queue/in-game embed.
  if (partyId && findActiveMatchEventForParty(partyId)) {
    logger.info('[LoL Lobby Invite] Ignoring invite: match event owns this party', { partyId });
    return;
  }

  // ── Update path: partyId already tracked ──────────────────────────────────
  if (partyId && recentLobbyInvites.has(partyId)) {
    const entry = recentLobbyInvites.get(partyId);

    // ── Closed path ──────────────────────────────────────────────────────────
    if (payload?.closed === true) {
      // Cancel any pending edit so the closed state is never overwritten.
      clearTimeout(entry.editTimer);
      clearTimeout(entry.cleanupTimer);
      recentLobbyInvites.delete(partyId);

      try {
        const msg = entry.message ?? (entry.postPromise ? await entry.postPromise : null);
        if (!msg) {
          logger.warn('[LoL Lobby Invite] Closed payload received but no message to edit', { partyId });
          return;
        }

        const closedEmbed = new EmbedBuilder()
          .setColor(0x5c5c5c)
          .setTitle('League Lobby Closed')
          .setDescription('This lobby is no longer open.')
          .addFields(
            { name: 'Host', value: String(entry.latestPayload?.ownerName || entry.ownerName || 'Unknown'), inline: true },
            { name: 'Mode', value: describeLobbyMode(entry.latestPayload || {}), inline: true },
          )
          .setFooter({ text: 'League of Legends Lobby Invite' })
          .setTimestamp(new Date());

        await msg.edit({ embeds: [closedEmbed], components: [] });
        logger.info('[LoL Lobby Invite] Marked lobby as closed', { partyId, messageId: msg.id });

        setTimeout(async () => {
          try {
            await msg.delete();
            logger.info('[LoL Lobby Invite] Deleted closed lobby message', { partyId, messageId: msg.id });
          } catch (err) {
            logger.warn('[LoL Lobby Invite] Failed to delete closed lobby message', { partyId, messageId: msg.id, err: err?.message });
          }
        }, LOBBY_CLOSED_DELETE_DELAY_MS);
      } catch (err) {
        logger.error('[LoL Lobby Invite] Failed to mark lobby as closed', { partyId, err: err?.message });
      }
      return;
    }

    // Only the original lobby owner's app may push updates.
    const storedOwner = String(entry.ownerName || '').toLowerCase();
    if (storedOwner && incomingOwner && incomingOwner !== storedOwner) {
      logger.warn('[LoL Lobby Invite] Update rejected: ownerName mismatch (non-leader payload)', {
        partyId,
        expected: storedOwner,
        received: incomingOwner,
      });
      return;
    }

    // Refresh TTL and store latest payload.
    clearTimeout(entry.cleanupTimer);
    entry.cleanupTimer  = setTimeout(() => recentLobbyInvites.delete(partyId), LOBBY_INVITE_TTL_MS);
    entry.latestPayload = payload;

    // Debounce the edit so rapid join/leave events are batched.
    clearTimeout(entry.editTimer);
    entry.editTimer = setTimeout(async () => {
      try {
        // If the initial post is still in-flight, wait for it.
        const msg = entry.message ?? (entry.postPromise ? await entry.postPromise : null);
        if (!msg) {
          // Do not keep a dead tracking entry; a later update can repost.
          recentLobbyInvites.delete(partyId);
          logger.warn('[LoL Lobby Invite] No message to edit; cleared tracking', { partyId });
          return;
        }
        const embed = buildLobbyInviteEmbed(entry.latestPayload);
        await msg.edit({ embeds: [embed] });
        logger.info('[LoL Lobby Invite] Edited lobby invite', { partyId, messageId: msg.id });
      } catch (err) {
        if (err?.code === 10008) {
          // The invite was deleted (manually or by moderation). Drop the
          // stale tracking entry so the next lobby update posts a fresh one.
          recentLobbyInvites.delete(partyId);
          logger.warn('[LoL Lobby Invite] Invite message was deleted; cleared tracking for repost', {
            partyId,
          });
        } else {
          logger.error('[LoL Lobby Invite] Failed to edit lobby invite', { partyId, err: err?.message });
        }
      }
    }, LOBBY_INVITE_EDIT_DEBOUNCE_MS);

    return;
  }

  // ── Closed payload with no tracked entry (e.g. after bot restart) ─────────
  if (payload?.closed === true) {
    logger.warn('[LoL Lobby Invite] Closed payload received for untracked partyId; nothing to update', { partyId });
    return;
  }

  // ── Initial post path ─────────────────────────────────────────────────────
  let channel;
  try {
    channel = await client.channels.fetch(LOBBY_INVITE_CHANNEL);
  } catch (err) {
    logger.error('[LoL Lobby Invite] Failed to fetch invite channel', {
      LOBBY_INVITE_CHANNEL,
      err: err?.message,
    });
    return;
  }

  if (!channel) {
    logger.error('[LoL Lobby Invite] Invite channel not found', { LOBBY_INVITE_CHANNEL });
    return;
  }

  const embed = buildLobbyInviteEmbed(payload);
  const components = [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setStyle(ButtonStyle.Link)
        .setLabel('Join Lobby')
        .setURL(smartUrl)
    ),
  ];

  if (partyId) {
    // Register the entry before awaiting the send so that any payload that
    // arrives while the POST is in-flight is routed to the update path.
    const entry = {
      ownerName:      incomingOwner,
      message:        null,
      postPromise:    null,
      editTimer:      null,
      cleanupTimer:   null,
      latestPayload:  payload,
    };
    recentLobbyInvites.set(partyId, entry);

    entry.postPromise = channel.send({ embeds: [embed], components })
      .then((msg) => {
        entry.message     = msg;
        entry.postPromise = null;
        logger.info('[LoL Lobby Invite] Posted lobby invite', { partyId, messageId: msg.id });
        return msg;
      })
      .catch((err) => {
        entry.postPromise = null;
        clearTimeout(entry.cleanupTimer);
        if (recentLobbyInvites.get(partyId) === entry) {
          recentLobbyInvites.delete(partyId);
        }
        logger.error('[LoL Lobby Invite] Failed to post lobby invite', { partyId, err: err?.message });
        return null;
      });

    entry.cleanupTimer = setTimeout(() => recentLobbyInvites.delete(partyId), LOBBY_INVITE_TTL_MS);
    await entry.postPromise;
  } else {
    // No partyId — post without tracking; updates will not be possible.
    try {
      const msg = await channel.send({ embeds: [embed], components });
      logger.info('[LoL Lobby Invite] Posted lobby invite (untracked, no partyId)', { messageId: msg.id });
    } catch (err) {
      logger.error('[LoL Lobby Invite] Failed to post lobby invite', { err: err?.message });
    }
  }
}

/* =====================================================
   Match event stream (in queue / in game / live scoreboard)
===================================================== */

/** Return the live match-event entry currently owning a party, if any. */
function findActiveMatchEventForParty(partyId) {
  if (!partyId) return null;
  for (const entry of recentMatchEvents.values()) {
    if (entry.partyId === partyId && !entry.ended) return entry;
  }
  return null;
}

function clearMatchEventEntry(entry) {
  if (!entry) return;
  clearTimeout(entry.cleanupTimer);
  entry.cleanupTimer = null;
  if (recentMatchEvents.get(entry.key) === entry) {
    recentMatchEvents.delete(entry.key);
  }
}

function scheduleMatchEventCleanup(entry) {
  clearTimeout(entry.cleanupTimer);
  entry.cleanupTimer = setTimeout(() => {
    if (recentMatchEvents.get(entry.key) === entry) {
      recentMatchEvents.delete(entry.key);
      logger.info('[LoL Match Event] Tracking entry expired', { key: entry.key });
    }
  }, MATCH_EVENT_TTL_MS);
  if (entry.cleanupTimer.unref) entry.cleanupTimer.unref();
}

function buildMatchEventEmbed(event) {
  const data = buildMatchEventEmbedData(event, describeLobbyMode(event));
  const embed = new EmbedBuilder()
    .setColor(data.color)
    .setTitle(data.title)
    .setDescription(data.description)
    .setFooter({ text: 'League of Legends Match Events' })
    .setTimestamp(new Date());
  if (data.fields.length > 0) {
    embed.addFields(data.fields);
  }
  return embed;
}

function buildMatchEventCreatePayload(event, imageBuffer) {
  const content = buildMatchEventContent(event);
  if (imageBuffer) {
    return {
      content,
      files: [new AttachmentBuilder(imageBuffer, { name: 'live-scoreboard.png' })],
    };
  }
  return { content, embeds: [buildMatchEventEmbed(event)] };
}

function buildMatchEventEditPayload(event, imageBuffer) {
  const content = buildMatchEventContent(event);
  if (imageBuffer) {
    // `attachments: []` drops the previous minute's image before adding the new one.
    return {
      content,
      files: [new AttachmentBuilder(imageBuffer, { name: 'live-scoreboard.png' })],
      attachments: [],
      embeds: [],
      components: [],
    };
  }
  return {
    content,
    embeds: [buildMatchEventEmbed(event)],
    attachments: [],
    components: [],
  };
}

/**
 * Render the live scoreboard image. Returns a null buffer on any failure so
 * callers can fall back to the plain embed instead of dropping the update.
 */
async function renderLiveScoreboardImage(event) {
  if (!Array.isArray(event?.teams) || !event.teams.some((team) => team.players?.length)) {
    return { imageBuffer: null, errorMessage: 'no team data' };
  }
  if (liveRenderInFlight >= MATCH_EVENT_RENDER_MAX_CONCURRENT) {
    return { imageBuffer: null, errorMessage: 'renderer busy' };
  }

  liveRenderInFlight += 1;
  let timeoutHandle = null;
  try {
    const isArena =
      Boolean(event?.isArena) ||
      String(event?.gameMode || '').toUpperCase() === 'CHERRY' ||
      Number(event?.queueId) === 1700;
    const templateName = isArena
      ? 'match-template-live-arena.html'
      : 'match-template-live.html';
    const template = fs.readFileSync(path.join(__dirname, templateName), 'utf8');
    const ddVersion = await getLatestDDVersion();
    const data = buildLiveScoreboardData(event, ddVersion, describeLobbyMode(event));
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error('live scoreboard render timed out')),
        MATCH_EVENT_RENDER_TIMEOUT_MS
      );
    });
    const imageBuffer = await Promise.race([
      nodeHtmlToImage({
        html: template,
        content: data,
        puppeteerArgs: { args: ['--no-sandbox', '--disable-setuid-sandbox'] },
      }),
      timeoutPromise,
    ]);
    logger.info('[LoL Match Event] Rendered live scoreboard', {
      key: event.sessionId || event.partyId,
      gameTime: event.gameTime,
    });
    return { imageBuffer, errorMessage: null };
  } catch (err) {
    logger.warn('[LoL Match Event] Live scoreboard render failed; using embed fallback', {
      key: event.sessionId || event.partyId,
      err: err?.message,
    });
    return { imageBuffer: null, errorMessage: err?.message || 'unknown error' };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    liveRenderInFlight = Math.max(0, liveRenderInFlight - 1);
  }
}

async function createMatchEventMessage(entry, event, client, imageBuffer) {
  let channel;
  try {
    channel = await client.channels.fetch(LOBBY_INVITE_CHANNEL);
  } catch (err) {
    logger.error('[LoL Match Event] Failed to fetch event channel', {
      LOBBY_INVITE_CHANNEL,
      err: err?.message,
    });
    return null;
  }
  if (!channel) {
    logger.error('[LoL Match Event] Event channel not found', { LOBBY_INVITE_CHANNEL });
    return null;
  }
  try {
    const msg = await channel.send(buildMatchEventCreatePayload(event, imageBuffer));
    entry.message = msg;
    logger.info('[LoL Match Event] Posted match event message', {
      key: entry.key,
      messageId: msg.id,
      event: event.event,
    });
    return msg;
  } catch (err) {
    logger.error('[LoL Match Event] Failed to post match event message', {
      key: entry.key,
      err: err?.message,
    });
    return null;
  }
}

async function applyMatchEvent(entry, event, client) {
  if (entry.ended && event.event !== 'ended') return;
  if (!client) return;
  if (!LOBBY_INVITE_CHANNEL) {
    logger.error('[LoL Match Event] LOBBY_INVITE_CHANNEL not configured; dropping event');
    return;
  }

  // The post-match scoreboard already goes to the match channel. Delete the
  // event message as soon as the game ends instead of keeping a duplicate
  // final scoreboard (and instead of relying on a restart-lost timer).
  if (event.event === 'ended') {
    let message = entry.message;
    if (!message && entry.postPromise) {
      try {
        message = await entry.postPromise;
      } catch (err) {
        logger.warn('[LoL Match Event] Initial post failed before ended cleanup', {
          key: entry.key,
          err: err?.message,
        });
      }
    }
    if (message) {
      try {
        await message.delete();
        logger.info('[LoL Match Event] Deleted ended match message', {
          key: entry.key,
          messageId: message.id,
        });
      } catch (err) {
        if (err?.code === 10008) {
          logger.info('[LoL Match Event] Ended message was already deleted', {
            key: entry.key,
          });
        } else {
          logger.warn('[LoL Match Event] Failed to delete ended match message', {
            key: entry.key,
            err: err?.message,
          });
        }
      }
    } else {
      logger.info('[LoL Match Event] Ended event had no posted message', {
        key: entry.key,
      });
    }
    // Keep a tombstone until TTL so late/out-of-order events for this session
    // cannot create a fresh message after cleanup.
    entry.ended = true;
    entry.message = null;
    entry.postPromise = null;
    scheduleMatchEventCleanup(entry);
    return;
  }

  const shouldRender = event.event === 'scoreboard';
  const rendered = shouldRender
    ? await renderLiveScoreboardImage(event)
    : { imageBuffer: null };

  let message = entry.message;
  if (!message) {
    if (entry.postPromise) {
      try {
        message = await entry.postPromise;
      } catch (err) {
        logger.warn('[LoL Match Event] Initial post failed while applying update', {
          key: entry.key,
          err: err?.message,
        });
      }
    } else {
      message = await createMatchEventMessage(entry, event, client, rendered.imageBuffer);
      if (message) {
        entry.latestEvent = event;
        entry.lastEventAt = Date.now();
        scheduleMatchEventCleanup(entry);
      }
      return;
    }
  }

  if (!message) {
    logger.warn('[LoL Match Event] No message available; dropping update', {
      key: entry.key,
      event: event.event,
    });
    return;
  }

  try {
    await message.edit(buildMatchEventEditPayload(event, rendered.imageBuffer));
    entry.latestEvent = event;
    entry.lastEventAt = Date.now();
    logger.info('[LoL Match Event] Edited match event message', {
      key: entry.key,
      event: event.event,
      messageId: message.id,
      image: Boolean(rendered.imageBuffer),
    });
    scheduleMatchEventCleanup(entry);
  } catch (err) {
    if (err?.code === 10008) {
      logger.warn('[LoL Match Event] Message no longer exists; clearing tracking', {
        key: entry.key,
      });
      clearMatchEventEntry(entry);
    } else {
      logger.error('[LoL Match Event] Failed to edit match event message', {
        key: entry.key,
        event: event.event,
        err: err?.message,
      });
      // Keep tracking and retry on the next event; schedule cleanup anyway.
      scheduleMatchEventCleanup(entry);
    }
  }
}

/**
 * Handle a match-event payload. Events are validated/normalised here and then
 * serialised per session so concurrent HTTP requests cannot reorder edits.
 * The first event reuses an existing lobby-invite message when possible.
 */
async function postMatchEvent(payload, client) {
  const event = normalizeMatchEvent(payload);
  if (!event) {
    logger.warn('[LoL Match Event] Invalid match event payload; dropping', {
      eventType: payload?.eventType,
      event: payload?.event,
    });
    return { accepted: false };
  }

  const key = sessionKey(event);
  logger.info('[LoL Match Event] Received match event', {
    key,
    event: event.event,
    sequence: event.sequence,
    queueId: event.queueId,
    gameId: event.gameId,
    playerCount: event.playerCount,
  });

  let entry = recentMatchEvents.get(key);

  if (!entry) {
    if (event.event === 'ended') {
      logger.warn('[LoL Match Event] Ended event for untracked session; nothing to update', {
        key,
      });
      return { accepted: true, ignored: true };
    }

    // If the client restarted mid-game it will use a new sessionId for the
    // same party. Adopt the existing message instead of posting a duplicate.
    let invite = null;
    const activeForParty = event.partyId
      ? findActiveMatchEventForParty(event.partyId)
      : null;
    if (activeForParty && activeForParty.key !== key) {
      clearMatchEventEntry(activeForParty);
      invite = {
        message: activeForParty.message,
        postPromise: activeForParty.postPromise,
        ownerName: activeForParty.ownerName,
        partyId: activeForParty.partyId,
      };
      logger.info('[LoL Match Event] Adopted message from previous session for party', {
        key,
        previousKey: activeForParty.key,
        partyId: event.partyId,
      });
    }

    // Reuse the lobby invite message when one is already tracked for this
    // party. This is the preferred "one message per lobby" lifecycle.
    if (!invite && event.partyId && recentLobbyInvites.has(event.partyId)) {
      invite = recentLobbyInvites.get(event.partyId);
      clearTimeout(invite.editTimer);
      clearTimeout(invite.cleanupTimer);
      recentLobbyInvites.delete(event.partyId);
      logger.info('[LoL Match Event] Reusing lobby invite message', {
        key,
        partyId: event.partyId,
        hasMessage: Boolean(invite.message),
      });
    }

    entry = {
      key,
      sessionId: event.sessionId,
      partyId: event.partyId || invite?.partyId || '',
      ownerName: event.ownerName || invite?.ownerName || '',
      message: invite?.message ?? null,
      postPromise: null,
      chain: Promise.resolve(),
      latestEvent: event,
      lastSequence: 0,
      lastEventAt: Date.now(),
      cleanupTimer: null,
      ended: false,
    };
    if (invite?.postPromise) {
      entry.postPromise = invite.postPromise.then((msg) => {
        entry.message = msg;
        entry.postPromise = null;
        return msg;
      });
    }
    recentMatchEvents.set(key, entry);
  }

  if (entry.ended && event.event !== 'ended') {
    logger.info('[LoL Match Event] Ignoring late event for finished session', {
      key,
      event: event.event,
    });
    return { accepted: true, ignored: true };
  }

  if (
    event.sequence !== null &&
    entry.lastSequence > 0 &&
    event.sequence <= entry.lastSequence
  ) {
    logger.info('[LoL Match Event] Ignoring duplicate/out-of-order event', {
      key,
      sequence: event.sequence,
      lastSequence: entry.lastSequence,
    });
    return { accepted: true, ignored: true };
  }

  if (
    entry.ownerName &&
    event.ownerName &&
    entry.ownerName.toLowerCase() !== event.ownerName.toLowerCase()
  ) {
    logger.warn('[LoL Match Event] ownerName mismatch; ignoring event', {
      key,
      expected: entry.ownerName,
      received: event.ownerName,
    });
    return { accepted: false, conflict: true };
  }

  if (!entry.ownerName && event.ownerName) entry.ownerName = event.ownerName;
  if (!entry.partyId && event.partyId) entry.partyId = event.partyId;
  if (event.sequence !== null) {
    entry.lastSequence = Math.max(entry.lastSequence, event.sequence);
  }
  entry.lastEventAt = Date.now();
  scheduleMatchEventCleanup(entry);

  entry.chain = entry.chain
    .then(() => applyMatchEvent(entry, event, client))
    .catch((err) => {
      logger.error('[LoL Match Event] Handler error', { key, err: err?.message });
    });
  return { accepted: true };
}

/**
 * Distinguish a lobby-invite payload from a post-match payload. Lobby invites
 * carry a smartUrl/partyId and never include a gameId; post-match payloads
 * always carry gameId/reportGameId and never partyId/smartUrl.
 * Lobby-closed payloads carry partyId + closed:true with no other fields.
 *
 * NOTE: invite payloads DO include a `teams` key (custom-lobby team lists,
 * empty array otherwise), so the presence of `teams` must NOT be used to
 * classify a payload as match data.
 */
function isLobbyInvitePayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const hasPartyId = typeof payload.partyId === 'string' && payload.partyId.trim().length > 0;
  if (!hasPartyId) return false;
  // Real post-match payloads always carry a game identifier; invites never do.
  if (payload.gameId || payload.reportGameId) return false;
  // Closed-lobby signal: partyId present, closed flag set, no smartUrl required.
  if (payload.closed === true) return true;
  // Normal invite: partyId + smartUrl both present.
  const hasInviteUrl = typeof payload.smartUrl === 'string' && payload.smartUrl.trim().length > 0;
  return hasInviteUrl;
}

function startMatchWebhook(event_registry) {
  if (matchServerStarted) return;
  matchServerStarted = true;

  const client = event_registry.client;

  const server = http.createServer((req, res) => {
    logger.info('[LoL Match Ingest] Incoming webhook request', {
      url: req.url,
      method: req.method,
    });

    if (!req.url || !req.url.startsWith(MATCH_WEBHOOK_PATH) || req.method !== 'POST') {
      res.statusCode = 404;
      res.end();
      return;
    }

    if (MATCH_WEBHOOK_SECRET) {
      const provided = req.headers['x-match-secret'] || req.headers['x-webhook-secret'];
      if (provided !== MATCH_WEBHOOK_SECRET) {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
    }

    let raw = '';
    let tooLarge = false;
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        logger.warn('[LoL Match Ingest] Payload exceeded 5MB, dropping');
        tooLarge = true;
        res.statusCode = 429;
        res.setHeader('Retry-After', '5');
        res.end('payload too large');
        req.destroy();
      }
    });

    req.on('end', () => {
      if (tooLarge) return;
      let payload;
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch (err) {
        res.statusCode = 400;
        res.end('invalid json');
        return;
      }

      // Match-event payloads (in queue / in game / live scoreboard) are
      // explicitly discriminated by eventType; route before the invite check
      // because they also carry a partyId but never a smartUrl.
      if (isMatchEventPayload(payload)) {
        postMatchEvent(payload, client)
          .then((result) => {
            res.writeHead(result?.conflict ? 409 : 200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: !result?.conflict }));
            logger.info('[LoL Match Event] Event accepted');
          })
          .catch((err) => {
            logger.error('[LoL Match Event] Handler error', err);
            res.statusCode = 503;
            res.setHeader('Retry-After', '5');
            res.end('error');
          });
        return;
      }

      // Lobby-invite payloads share the match path but carry a smartUrl/partyId
      // and no match data. Route them to the invite handler instead.
      if (isLobbyInvitePayload(payload)) {
        postLobbyInvite(payload, client)
          .then(() => {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            logger.info('[LoL Lobby Invite] Invite accepted');
          })
          .catch((err) => {
            logger.error('[LoL Lobby Invite] Handler error', err);
            res.statusCode = 503;
            res.setHeader('Retry-After', '5');
            res.end('error');
          });
        return;
      }

      enqueueMatchPayload(payload, client)
        .then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          logger.info('[LoL Match Ingest] Payload accepted');
        })
        .catch((err) => {
          logger.error('[LoL Match Ingest] Handler error', err);
          res.statusCode = 503;
          res.setHeader('Retry-After', '5');
          res.end('error');
        });
    });

    req.on('error', (err) => {
      logger.error('[LoL Match Ingest] Request error', err);
    });
  });

  server.on('error', (err) => {
    logger.error('[LoL Match Ingest] Server error', err);
  });

  server.listen(MATCH_WEBHOOK_PORT, MATCH_WEBHOOK_HOST, () => {
    logger.info(
      `[LoL Match Ingest] Listening on http://${MATCH_WEBHOOK_HOST}:${MATCH_WEBHOOK_PORT}${MATCH_WEBHOOK_PATH}`
    );
  });
}

/* =====================================================
   Identity Resolution (wins.js-compatible)
===================================================== */

async function resolvePUUID(userId, input) {
  logger.info('[LoL Link] Resolving PUUID for user', { userId, input });
  // 1. Try DB first (wins.js behavior)
  const db = await api.get('league_player', { user_id: userId });
  const existing = db?.league_players?.[0];

  if (existing?.puuid && existing.puuid !== 'none') {
    logger.info('[LoL Link] Using PUUID from DB', { puuid: existing.puuid });
    return { puuid: existing.puuid, existing };
  }

  // 2. Riot ID path
  if (input.includes('#')) {
    const parsed = parseRiotId(input);
    if (!parsed) throw new Error('Invalid Riot ID format');

    logger.info('[LoL Link] Resolving PUUID via Account-V1', parsed);

    const res = await riotGet(
      `${RIOT_ACCOUNT_BY_RIOT_ID}${encodeURIComponent(parsed.gameName)}/${encodeURIComponent(parsed.tagLine)}`
    );

    if (!res.data?.puuid) {
      throw new Error('Account-V1 returned no PUUID');
    }

    return { puuid: res.data.puuid, existing };
  }

  // 3. Legacy summoner-name path
  logger.info('[LoL Link] Resolving PUUID via Summoner-V4 by-name', { input });

  const res = await riotGet(
    `${RIOT_SUMMONER_BY_NAME_NA}${encodeURIComponent(input)}`
  );

  if (!res.data?.puuid) {
    throw new Error('Summoner-V4 returned no PUUID');
  }

  return { puuid: res.data.puuid, existing };
}

/* =====================================================
   Rank Fetch (explicit success vs failure)
===================================================== */

async function fetchRanksNA(puuid, summonerName) {
  try {
    logger.info('[LoL Link] Resolving summonerId by PUUID');

    const summonerRes = await riotGet(
      `${RIOT_SUMMONER_BY_PUUID_NA}${puuid}`
    );

    let summonerId = summonerRes.data?.id;

    // 🔑 IMPORTANT FIX:
    // Riot sometimes returns a PUUID shell without `id`
    if (!summonerId && summonerName) {
      logger.warn(
        '[LoL Link] Summoner-V4 by-puuid returned no id; retrying by-name',
        summonerRes.data
      );

      const byNameRes = await riotGet(
        `${RIOT_SUMMONER_BY_NAME_NA}${encodeURIComponent(summonerName)}`
      );

      summonerId = byNameRes.data?.id;
    }

    if (!summonerId) {
      logger.warn('[LoL Link] Unable to resolve summonerId by any method');
      return { success: false };
    }

    logger.info('[LoL Link] Fetching ranked entries', { summonerId });

    const leagueRes = await riotGet(
      `${RIOT_LEAGUE_BY_SUMMONER_NA}${summonerId}`
    );

    // SUCCESS: empty array = unranked
    const ranks = extractRanks(leagueRes.data);
    return { success: true, ...ranks };

  } catch (err) {
    logger.warn('[LoL Link] Rank fetch failed', {
      status: err?.response?.status,
      data: err?.response?.data,
    });
    return { success: false };
  }
}


/* =====================================================
   Per-Player Stats Data + Image Generation
===================================================== */

async function preparePlayerStatsData(player, payload, allPlayers) {
  const stats = player.stats || {};
  const isMayhem = isAramMayhem(payload);
  const augmentMode = getMayhemAugmentMode(payload);
  const ver = await getLatestDDVersion();
  const CDN = `https://ddragon.leagueoflegends.com/cdn/${ver}/img`;
  const ITEM_CDN = `${CDN}/item`;
  const SPELL_CDN = `${CDN}/spell`;

  const spellMap = {
    1:'SummonerBoost', 3:'SummonerExhaust', 4:'SummonerFlash',
    6:'SummonerHaste', 7:'SummonerHeal', 11:'SummonerSmite',
    12:'SummonerTeleport', 13:'SummonerMana', 14:'SummonerDot',
    21:'SummonerBarrier', 32:'SummonerSnowball'
  };

  const k = stats.CHAMPIONS_KILLED || 0;
  const d = stats.NUM_DEATHS || 0;
  const a = stats.ASSISTS || 0;
  const kdaRatio = d === 0 ? '\u221e' : ((k + a) / d).toFixed(2) + ':1';

  const teams = Array.isArray(payload.teams) ? payload.teams : [];
  const myTeam = teams.find(t => t.teamId === player.teamId) || {};
  const isWinner = Boolean(myTeam.isWinningTeam);
  const teamLabel = player.teamId === 100 ? 'Blue' : 'Red';
  const teamBarClass = player.teamId === 100 ? 'bar-blue' : 'bar-red';

  // Items
  const itemIds = [0,1,2,3,4,5,6].map(i =>
    (player.items && player.items[i] != null) ? player.items[i] : (stats[`ITEM${i}`] || 0)
  );
  const displayItems = [
    ...itemIds.slice(0, 6).map(id => ({ url: id ? `${ITEM_CDN}/${id}.png` : null, isPlaceholder: !id })),
    { url: itemIds[6] ? `${ITEM_CDN}/${itemIds[6]}.png` : null, isPlaceholder: !itemIds[6], isTrinket: true }
  ];

  const augments = isMayhem ? extractPlayerAugments(player, augmentMode) : [];

  const s1Name = spellMap[player.spell1Id] || 'SummonerFlash';
  const s2Name = spellMap[player.spell2Id] || 'SummonerFlash';
  const champKey = fixChampName(player.championName || '');
  const championIcon = `${CDN}/champion/${champKey}.png`;

  // Bar percentages relative to game max
  const maxDmg  = Math.max(...allPlayers.map(p => (p.stats || {}).TOTAL_DAMAGE_DEALT_TO_CHAMPIONS || 0), 1);
  const maxTaken = Math.max(...allPlayers.map(p => (p.stats || {}).TOTAL_DAMAGE_TAKEN || 0), 1);
  const myDmg   = stats.TOTAL_DAMAGE_DEALT_TO_CHAMPIONS || 0;
  const myTaken = stats.TOTAL_DAMAGE_TAKEN || 0;

  const fmtN = (n) => (n || 0).toLocaleString();

  const timeDead = stats.TOTAL_TIME_SPENT_DEAD || 0;
  const timeDeadFmt = timeDead >= 60
    ? `${Math.floor(timeDead / 60)}m ${timeDead % 60}s`
    : `${timeDead}s`;
  const gameLength = payload.gameLength || 1;
  const isHighDeathTime = timeDead > gameLength * 0.25;

  const multiKillLabels = ['\u2014', '\u2014', 'Double Kill', 'Triple Kill', 'Quadra Kill', 'Penta Kill'];
  const lmk = stats.LARGEST_MULTI_KILL || 0;
  const largestMultiKillLabel = (lmk >= 2 && lmk <= 5) ? multiKillLabels[lmk] : (lmk > 5 ? `${lmk}x Kill` : '\u2014');

  const wins = player.wins || 0;
  const losses = player.losses || 0;
  const totalGames = wins + losses;
  const winRate = totalGames > 0 ? Math.round((wins / totalGames) * 100) + '%' : 'N/A';

  const qt = (payload.queueType || '').toUpperCase();
  const gt = (payload.gameType || '').toUpperCase();
  let gameModeLabel = payload.gameMode || payload.queueType || 'LoL Match';
  if (isMayhem) gameModeLabel = 'ARAM Mayhem';
  else if (qt === 'CLASH' || payload.clashSummary) gameModeLabel = 'Clash';
  else if (qt.includes('RANKED_SOLO')) gameModeLabel = 'Ranked Solo';
  else if (qt.includes('RANKED_FLEX')) gameModeLabel = 'Ranked Flex';
  else if (qt === 'ARAM' || qt.includes('ARAM')) gameModeLabel = 'ARAM';
  else if (qt === 'CHERRY' || qt === 'ARENA') gameModeLabel = 'Arena';
  else if (qt.includes('NORMAL')) gameModeLabel = 'Normal';

  if (gt === 'CUSTOM_GAME') gameModeLabel = `${gameModeLabel} (Custom game)`;

  const healAlliesRaw = stats.TOTAL_HEAL_ON_TEAMMATES || 0;
  const shieldsRaw    = stats.TOTAL_DAMAGE_SHIELDED_ON_TEAMMATES || 0;

  // Height: base 572px, add 46px augments row for Mayhem
  const bodyHeight = isMayhem ? '618px' : '572px';

  return {
    playerName: formatName(player),
    championName: player.championName || 'Unknown',
    championIcon,
    level: stats.LEVEL || 18,
    accountLevel: player.level || '?',
    teamLabel,
    teamBarClass,
    resultText: isWinner ? 'VICTORY' : 'DEFEAT',
    resultClass: isWinner ? 'victory' : 'defeat',
    gameMode: gameModeLabel,
    duration: `${Math.floor(gameLength / 60)}m ${gameLength % 60}s`,
    isMayhem,
    bodyHeight,
    displayItems,
    augments,
    kills: k, deaths: d, assists: a,
    kdaRatio,
    largestSpree: stats.LARGEST_KILLING_SPREE || 0,
    largestMultiKillLabel,
    largestCrit: fmtN(stats.LARGEST_CRITICAL_STRIKE || 0),
    totalDamageToChamps: fmtN(myDmg),
    physicalDamage: fmtN(stats.PHYSICAL_DAMAGE_DEALT_TO_CHAMPIONS || 0),
    magicDamage: fmtN(stats.MAGIC_DAMAGE_DEALT_TO_CHAMPIONS || 0),
    trueDamage: fmtN(stats.TRUE_DAMAGE_DEALT_TO_CHAMPIONS || 0),
    totalDamageAll: fmtN(stats.TOTAL_DAMAGE_DEALT || 0),
    turretDamage: fmtN(stats.TOTAL_DAMAGE_DEALT_TO_TURRETS || 0),
    objectiveDamage: fmtN(stats.TOTAL_DAMAGE_DEALT_TO_OBJECTIVES || 0),
    dmgPercent: Math.round((myDmg / maxDmg) * 100),
    totalTaken: fmtN(myTaken),
    physicalTaken: fmtN(stats.PHYSICAL_DAMAGE_TAKEN || 0),
    magicTaken: fmtN(stats.MAGIC_DAMAGE_TAKEN || 0),
    trueTaken: fmtN(stats.TRUE_DAMAGE_TAKEN || 0),
    mitigated: fmtN(stats.TOTAL_DAMAGE_SELF_MITIGATED || 0),
    takenPercent: Math.round((myTaken / maxTaken) * 100),
    timeDead, timeDeadFmt, isHighDeathTime,
    wasAfk: Boolean(stats.WAS_AFK),
    ccTime: stats.TIME_CCING_OTHERS || 0,
    ccDealt: stats.TOTAL_TIME_CROWD_CONTROL_DEALT || 0,
    heals: fmtN(stats.TOTAL_HEAL || 0),
    healAllies: fmtN(healAlliesRaw),
    shields: fmtN(shieldsRaw),
    hasHealAllies: healAlliesRaw > 0,
    hasShields: shieldsRaw > 0,
    combinedSupport: fmtN(healAlliesRaw + shieldsRaw),
    turretKills: stats.TURRETS_KILLED || 0,
    inhibKills: stats.BARRACKS_KILLED || 0,
    spell1Icon: `${SPELL_CDN}/${s1Name}.png`,
    spell2Icon: `${SPELL_CDN}/${s2Name}.png`,
    spell1Name: s1Name.replace('Summoner', ''),
    spell2Name: s2Name.replace('Summoner', ''),
    spell1Casts: stats.SPELL1_CAST || 0,
    spell2Casts: stats.SPELL2_CAST || 0,
    leaves: player.leaves || 0,
    hadLeaverPenalty: (player.leaves || 0) > 0,
    gold: fmtN(stats.GOLD_EARNED || 0),
    cs: stats.MINIONS_KILLED || 0,
    neutralCs: stats.NEUTRAL_MINIONS_KILLED || 0,
    visionScore: stats.VISION_SCORE || 0,
    wardsPlaced: stats.SIGHT_WARDS_BOUGHT_IN_GAME || 0,
    visionWards: stats.VISION_WARDS_BOUGHT_IN_GAME || 0,
    wins, losses, winRate,
  };
}

async function generatePlayerStatsImage(player, payload, allPlayers) {
  try {
    const templatePath = path.join(__dirname, 'match-template-player-stats.html');
    const template = fs.readFileSync(templatePath, 'utf8');
    const data = await preparePlayerStatsData(player, payload, allPlayers);
    logger.info('[PlayerStats] Generating player stats image', { player: formatName(player) });
    const imageBuffer = await nodeHtmlToImage({
      html: template,
      content: data,
      puppeteerArgs: { args: ['--no-sandbox', '--disable-setuid-sandbox'] }
    });
    logger.info('[PlayerStats] Player stats image generated');
    return { imageBuffer, errorMessage: null };
  } catch (err) {
    logger.error('[PlayerStats] Image generation failed', err);
    return { imageBuffer: null, errorMessage: err?.message || 'unknown error' };
  }
}

/* =====================================================
   SR (Summoner's Rift) Per-Player Stats
===================================================== */

async function fetchMatchV5Data(gameId) {
  try {
    const matchId = `NA1_${gameId}`;
    logger.info('[PlayerStats] Fetching Match V5 data', { gameId, matchId });
    const res = await riotGet(`https://americas.api.riotgames.com/lol/match/v5/matches/${matchId}`);
    logger.info('[PlayerStats] Match V5 data fetched', { gameId });
    return res.data;
  } catch (err) {
    logger.error('[PlayerStats] Failed to fetch Match V5 data', { gameId, err: err?.message });
    return null;
  }
}

async function preparePlayerStatsDataSR(participant, v5Match, allParticipants) {
  const p    = participant;
  const info = v5Match.info || {};
  const ver  = await getLatestDDVersion();
  const CDN       = `https://ddragon.leagueoflegends.com/cdn/${ver}/img`;
  const ITEM_CDN  = `${CDN}/item`;
  const SPELL_CDN = `${CDN}/spell`;

  const spellMap = {
    1:'SummonerBoost', 3:'SummonerExhaust', 4:'SummonerFlash', 6:'SummonerHaste',
    7:'SummonerHeal', 11:'SummonerSmite', 12:'SummonerTeleport', 13:'SummonerMana',
    14:'SummonerDot', 21:'SummonerBarrier', 32:'SummonerSnowball'
  };
  const spellDisplayNames = {
    SummonerBoost:'Cleanse', SummonerExhaust:'Exhaust', SummonerFlash:'Flash',
    SummonerHaste:'Ghost', SummonerHeal:'Heal', SummonerSmite:'Smite',
    SummonerTeleport:'Teleport', SummonerMana:'Clarity', SummonerDot:'Ignite',
    SummonerBarrier:'Barrier', SummonerSnowball:'Mark'
  };

  const k = p.kills || 0;
  const d = p.deaths || 0;
  const a = p.assists || 0;
  const kdaRatio = d === 0 ? '∞' : ((k + a) / d).toFixed(2) + ':1';
  const isWinner     = Boolean(p.win);
  const teamBarClass = p.teamId === 100 ? 'bar-blue' : 'bar-red';
  const teamLabel    = p.teamId === 100 ? 'Blue' : 'Red';

  const posMap = { TOP:'Top', JUNGLE:'Jungle', MIDDLE:'Mid', BOTTOM:'Bot', UTILITY:'Support', '':'Fill' };
  const posKey        = p.teamPosition || p.individualPosition || '';
  const positionLabel = posMap[posKey] || posKey;

  const s1Key = spellMap[p.summoner1Id] || 'SummonerFlash';
  const s2Key = spellMap[p.summoner2Id] || 'SummonerFlash';

  const itemIds     = [0,1,2,3,4,5].map(i => p[`item${i}`] || 0);
  const trinketId   = p.item6 || 0;
  const displayItems = [
    ...itemIds.map(id => ({ url: id ? `${ITEM_CDN}/${id}.png` : null, isPlaceholder: !id })),
    { url: trinketId ? `${ITEM_CDN}/${trinketId}.png` : null, isPlaceholder: !trinketId, isTrinket: true }
  ];

  const maxDmg   = Math.max(...allParticipants.map(pp => pp.totalDamageDealtToChampions || 0), 1);
  const maxTaken = Math.max(...allParticipants.map(pp => pp.totalDamageTaken || 0), 1);
  const myDmg    = p.totalDamageDealtToChampions || 0;
  const myTaken  = p.totalDamageTaken || 0;

  const gameLength = info.gameDuration || 1;
  const timeDead   = p.totalTimeSpentDead || 0;
  const timeDeadFmt    = timeDead   >= 60 ? `${Math.floor(timeDead/60)}m ${timeDead%60}s`   : `${timeDead}s`;
  const isHighDeathTime = timeDead > gameLength * 0.25;
  const longestAlive    = p.longestTimeSpentLiving || 0;
  const longestAliveFmt = longestAlive >= 60 ? `${Math.floor(longestAlive/60)}m ${longestAlive%60}s` : `${longestAlive}s`;

  const queueMap = {
    420:'Ranked Solo/Duo', 440:'Ranked Flex', 400:'Normal Draft', 430:'Normal Blind',
    700:'Clash', 900:'URF', 1020:'One for All', 1700:'Arena', 450:'ARAM'
  };
  const gameModeLabel = queueMap[info.queueId] || info.gameMode || 'LoL Match';

  const fmtN = (n) => (n || 0).toLocaleString();

  const multiKillMax = Math.max(
    (p.doubleKills||0) > 0 ? 2 : 0,
    (p.tripleKills||0) > 0 ? 3 : 0,
    (p.quadraKills||0) > 0 ? 4 : 0,
    (p.pentaKills||0)  > 0 ? 5 : 0
  );
  const mkLabels = { 0:'—', 2:'Double', 3:'Triple', 4:'Quadra', 5:'Penta' };
  const largestMultiKillLabel = mkLabels[multiKillMax] || `${multiKillMax}x`;

  const healAlliesRaw = p.totalHealsOnTeammates || 0;
  const shieldsRaw    = p.totalDamageShieldedOnTeammates || 0;
  const totalPings =
    (p.allInPings||0)+(p.assistMePings||0)+(p.basicPings||0)+(p.commandPings||0)+
    (p.dangerPings||0)+(p.enemyMissingPings||0)+(p.getBackPings||0)+(p.holdPings||0)+
    (p.needVisionPings||0)+(p.onMyWayPings||0)+(p.pushPings||0)+(p.retreatPings||0)+
    (p.visionClearedPings||0);

  return {
    playerName:   p.riotIdGameName || 'Unknown',
    riotTag:      p.riotIdTagline  ? `#${p.riotIdTagline}` : '',
    championName: p.championName   || 'Unknown',
    championIcon: `${CDN}/champion/${fixChampName(p.championName || '')}.png`,
    level:        p.champLevel   || 18,
    accountLevel: p.summonerLevel || '?',
    teamLabel, teamBarClass, position: positionLabel,
    resultText:  isWinner ? 'VICTORY' : 'DEFEAT',
    resultClass: isWinner ? 'victory' : 'defeat',
    gameMode: gameModeLabel,
    duration: `${Math.floor(gameLength/60)}m ${gameLength%60}s`,
    displayItems,
    spell1Icon: `${SPELL_CDN}/${s1Key}.png`,
    spell2Icon: `${SPELL_CDN}/${s2Key}.png`,
    spell1Name:  spellDisplayNames[s1Key] || s1Key.replace('Summoner',''),
    spell2Name:  spellDisplayNames[s2Key] || s2Key.replace('Summoner',''),
    spell1Casts: p.summoner1Casts || 0,
    spell2Casts: p.summoner2Casts || 0,
    abilityCasts: [
      { key: 'Q', count: p.spell1Casts || 0 },
      { key: 'W', count: p.spell2Casts || 0 },
      { key: 'E', count: p.spell3Casts || 0 },
      { key: 'R', count: p.spell4Casts || 0 },
    ],
    // Combat
    kills: k, deaths: d, assists: a, kdaRatio,
    largestSpree: p.largestKillingSpree || 0,
    killingSprees: p.killingSprees || 0,
    largestMultiKillLabel,
    doubleKills: p.doubleKills || 0,
    tripleKills: p.tripleKills || 0,
    quadraKills: p.quadraKills || 0,
    pentaKills:  p.pentaKills  || 0,
    firstBloodKill:   Boolean(p.firstBloodKill),
    firstBloodAssist: Boolean(p.firstBloodAssist),
    firstTowerKill:   Boolean(p.firstTowerKill),
    firstTowerAssist: Boolean(p.firstTowerAssist),
    largestCrit: fmtN(p.largestCriticalStrike || 0),
    longestAliveFmt,
    // Damage dealt
    totalDamageToChamps: fmtN(myDmg),
    physicalDamage:  fmtN(p.physicalDamageDealtToChampions || 0),
    magicDamage:     fmtN(p.magicDamageDealtToChampions    || 0),
    trueDamage:      fmtN(p.trueDamageDealtToChampions     || 0),
    totalDamageAll:  fmtN(p.totalDamageDealt               || 0),
    turretDamage:    fmtN(p.damageDealtToTurrets           || 0),
    objectiveDamage: fmtN(p.damageDealtToObjectives        || 0),
    epicMonsterDmg:  fmtN(p.damageDealtToEpicMonsters      || 0),
    dmgPercent:      Math.round((myDmg   / maxDmg)   * 100),
    // Survivability
    totalTaken:    fmtN(myTaken),
    physicalTaken: fmtN(p.physicalDamageTaken || 0),
    magicTaken:    fmtN(p.magicDamageTaken    || 0),
    trueTaken:     fmtN(p.trueDamageTaken     || 0),
    mitigated:     fmtN(p.damageSelfMitigated || 0),
    takenPercent:  Math.round((myTaken / maxTaken) * 100),
    timeDead, timeDeadFmt, isHighDeathTime,
    // Support
    ccTime:  p.timeCCingOthers  || 0,
    ccDealt: p.totalTimeCCDealt || 0,
    heals:      fmtN(p.totalHeal || 0),
    healAllies: fmtN(healAlliesRaw),
    shields:    fmtN(shieldsRaw),
    hasHealAllies: healAlliesRaw > 0,
    hasShields:    shieldsRaw    > 0,
    combinedSupport: fmtN(healAlliesRaw + shieldsRaw),
    // Objectives
    turretKills:         p.turretKills         || 0,
    turretTakedowns:     p.turretTakedowns      || 0,
    inhibitorKills:      p.inhibitorKills       || 0,
    inhibitorTakedowns:  p.inhibitorTakedowns   || 0,
    dragonKills:         p.dragonKills          || 0,
    baronKills:          p.baronKills           || 0,
    objectivesStolen:    p.objectivesStolen     || 0,
    objectivesStolenAssists: p.objectivesStolenAssists || 0,
    // Vision
    visionScore:   p.visionScore              || 0,
    wardsPlaced:   p.wardsPlaced              || 0,
    wardsKilled:   p.wardsKilled              || 0,
    controlWards:  p.visionWardsBoughtInGame   || 0,
    detectorWards: p.detectorWardsPlaced       || 0,
    sightWards:    p.sightWardsBoughtInGame    || 0,
    // Resources
    gold:      fmtN(p.goldEarned || 0),
    goldSpent: fmtN(p.goldSpent  || 0),
    cs:        p.totalMinionsKilled          || 0,
    neutralCs: p.neutralMinionsKilled        || 0,
    allyJungleCs:  p.totalAllyJungleMinionsKilled  || 0,
    enemyJungleCs: p.totalEnemyJungleMinionsKilled || 0,
    itemsPurchased:      p.itemsPurchased    || 0,
    consumablesPurchased: p.consumablesPurchased || 0,
    // Pings
    allInPings:   p.allInPings       || 0,
    dangerPings:  p.dangerPings      || 0,
    missingPings: p.enemyMissingPings || 0,
    onMyWayPings: p.onMyWayPings     || 0,
    assistMePings: p.assistMePings   || 0,
    retreatPings:  p.retreatPings    || 0,
    totalPings,
  };
}

async function generatePlayerStatsImageSR(participant, v5Match, allParticipants) {
  try {
    const templatePath = path.join(__dirname, 'match-template-player-stats-sr.html');
    const template = fs.readFileSync(templatePath, 'utf8');
    const data = await preparePlayerStatsDataSR(participant, v5Match, allParticipants);
    logger.info('[PlayerStats] Generating SR player stats image', { player: participant.riotIdGameName });
    const imageBuffer = await nodeHtmlToImage({
      html: template,
      content: data,
      puppeteerArgs: { args: ['--no-sandbox', '--disable-setuid-sandbox'] }
    });
    logger.info('[PlayerStats] SR player stats image generated');
    return { imageBuffer, errorMessage: null };
  } catch (err) {
    logger.error('[PlayerStats] SR image generation failed', err);
    return { imageBuffer: null, errorMessage: err?.message || 'unknown error' };
  }
}

/* =====================================================
   Show More Stats Handler
===================================================== */

/**
 * Builds the ordered all-players list from a payload (team100 first, then team200).
 */
function getAllPlayersOrdered(payload) {
  const teams = Array.isArray(payload.teams) ? payload.teams : [];
  const t100 = teams.find(t => t.teamId === 100);
  const t200 = teams.find(t => t.teamId === 200);
  return [...(t100?.players || []), ...(t200?.players || [])];
}

/**
 * Builds ActionRows for player selector buttons, highlighting the active player.
 */
function buildPlayerSelectorRows(allPlayers, gameId, activeIdx) {
  const rows = [];
  for (let rowStart = 0; rowStart < allPlayers.length; rowStart += 5) {
    const slice = allPlayers.slice(rowStart, rowStart + 5);
    const row = new ActionRowBuilder();
    for (let i = 0; i < slice.length; i++) {
      const idx = rowStart + i;
      const p   = slice[i];
      const isTeam100 = p.teamId === 100;
      const isActive  = idx === activeIdx;
      const label = (p.championName || `Player ${idx + 1}`).slice(0, 20);
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`LEAGUE_PLAYER_STATS_${gameId}_${idx}`)
          .setLabel(label)
          .setStyle(isActive ? ButtonStyle.Success : (isTeam100 ? ButtonStyle.Primary : ButtonStyle.Danger))
      );
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Called when a user clicks "Show More Stats" on a match post.
 * @param {import('discord.js').ButtonInteraction} interaction - already deferred (ephemeral)
 * @param {object} payload        - full normalised match payload
 * @param {Array}  uploaderInfos  - uploader info array
 * @param {Array}  matchedPlayers - DB players matched in this match
 * @param {object} cachedEntry    - live cache entry (for storing fetched V5 data)
 */
async function handleMoreStatsInteraction(interaction, payload, uploaderInfos, matchedPlayers = [], cachedEntry = null) {
  const gameId = String(payload.gameId || payload.reportGameId || 'unknown');
  const userId = String(interaction.user.id);

  // ─── SR: fetch Match V5 and use the SR template ───
  if (isSRGame(payload) && gameId !== 'unknown') {
    let v5Data = cachedEntry?.v5Data || null;
    if (!v5Data) {
      v5Data = await fetchMatchV5Data(gameId);
      if (cachedEntry && v5Data) cachedEntry.v5Data = v5Data;
    }

    if (v5Data) {
      const allParticipants = v5Data.info.participants;

      // Find default index – linked player first, then local player, then 0
      let defaultIdx = 0;
      const linked = matchedPlayers.find(mp => String(mp.user_id) === userId);
      if (linked) {
        const idx = allParticipants.findIndex(p => {
          if (linked.puuid && linked.puuid !== 'none') return p.puuid === linked.puuid;
          const lName = (linked.league_name || '').trim().toLowerCase();
          return lName && (
            `${(p.riotIdGameName||'').toLowerCase()}#${(p.riotIdTagline||'').toLowerCase()}` === lName
            || (p.riotIdGameName||'').toLowerCase() === lName
          );
        });
        if (idx !== -1) defaultIdx = idx;
      } else {
        const localPlayer = payload.localPlayer
          || (Array.isArray(payload.teams) ? payload.teams.flatMap(t => t.players || []).find(p => p.isLocalPlayer) : null);
        if (localPlayer?.puuid) {
          const idx = allParticipants.findIndex(p => p.puuid === localPlayer.puuid);
          if (idx !== -1) defaultIdx = idx;
        }
      }

      logger.info('[PlayerStats] Show More Stats (SR)', { gameId, defaultIdx, userId });
      const result = await generatePlayerStatsImageSR(allParticipants[defaultIdx], v5Data, allParticipants);
      if (!result.imageBuffer) {
        return interaction.editReply({ content: `Could not generate player stats: ${result.errorMessage || 'unknown error'}` });
      }
      const rows = buildPlayerSelectorRows(allParticipants, gameId, defaultIdx);
      const attachment = new AttachmentBuilder(result.imageBuffer, { name: `player-stats-${gameId}-${defaultIdx}.png` });
      return interaction.editReply({ files: [attachment], components: rows });
    }
    logger.info('[PlayerStats] V5 fetch failed, falling back to LCU data', { gameId });
  }

  // ─── ARAM / Mayhem / V5 fallback: use LCU data ───
  const allPlayers = getAllPlayersOrdered(payload);
  if (allPlayers.length === 0) {
    logger.info('[PlayerStats] No players found in payload', { gameId });
    return interaction.editReply({ content: 'No player data found in this match.' });
  }

  let defaultIdx = 0;
  const linked = matchedPlayers.find(mp => String(mp.user_id) === userId);
  if (linked) {
    const idx = allPlayers.findIndex(p => {
      if (linked.puuid && linked.puuid !== 'none' && p.puuid) return p.puuid === linked.puuid;
      const lName = (linked.league_name || '').trim().toLowerCase();
      const pName = (formatName(p) || '').trim().toLowerCase();
      return lName && lName === pName;
    });
    if (idx !== -1) defaultIdx = idx;
  }

  logger.info('[PlayerStats] Show More Stats (LCU/Mayhem)', { gameId, defaultIdx, userId });
  const result = await generatePlayerStatsImage(allPlayers[defaultIdx], payload, allPlayers);
  if (!result.imageBuffer) {
    return interaction.editReply({ content: `Could not generate player stats: ${result.errorMessage || 'unknown error'}` });
  }

  const rows = buildPlayerSelectorRows(allPlayers, gameId, defaultIdx);
  const attachment = new AttachmentBuilder(result.imageBuffer, { name: `player-stats-${gameId}-${defaultIdx}.png` });
  await interaction.editReply({ files: [attachment], components: rows });
}

/* =====================================================
   Interaction Handler
===================================================== */

async function onInteraction(interaction) {
  if (!interaction.isButton() && !interaction.isModalSubmit()) return;

  // Button
  if (interaction.isButton()) {
    if (interaction.customId === 'LEAGUE_LINK_BUTTON') {

      logger.info('[LoL Link] Link button pressed', { user: interaction.user.id });

      const modal = new ModalBuilder()
        .setCustomId('LEAGUE_LINK_MODAL')
        .setTitle('Link League Account (NA)');

      modal.addLabelComponents(
        label => label
          .setLabel('Riot ID (Name#TAG) or Summoner Name')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('account_input')
              .setStyle(TextInputStyle.Short)
              .setRequired(true),
          ),
        label => label
          .setLabel('Main Role')
          .setRadioGroupComponent(
            new RadioGroupBuilder()
              .setCustomId('main_role')
              .setRequired(false)
              .addOptions(
                new RadioGroupOptionBuilder().setLabel('Fill').setValue('fill').setDefault(true),
                new RadioGroupOptionBuilder().setLabel('Top').setValue('top'),
                new RadioGroupOptionBuilder().setLabel('Jungle').setValue('jg'),
                new RadioGroupOptionBuilder().setLabel('Mid').setValue('mid'),
                new RadioGroupOptionBuilder().setLabel('ADC').setValue('adc'),
                new RadioGroupOptionBuilder().setLabel('Support').setValue('sup'),
              ),
          ),
        label => label
          .setLabel('Looking for group?')
          .setCheckboxComponent(
            new CheckboxBuilder()
              .setCustomId('lfg_status')
              .setDefault(false),
          ),
      );

      await interaction.showModal(modal);
      return;
    }

    if (interaction.customId.startsWith('LEAGUE_MORE_STATS_')) {
      const gameId = interaction.customId.replace('LEAGUE_MORE_STATS_', '');
      const cached = recentMatchData.get(gameId);

      if (!cached) {
        return interaction.reply({ content: 'Match data has expired (30-minute window). Re-upload to refresh.', flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await handleMoreStatsInteraction(interaction, cached.payload, cached.uploaderInfos, cached.matchedPlayers || [], cached);
      return;
    }

    if (interaction.customId.startsWith(LEAGUE_EDIT_KEYWORDS_PREFIX)) {
      const gameId = interaction.customId.replace(LEAGUE_EDIT_KEYWORDS_PREFIX, '');
      const cached = recentMatchData.get(gameId);
      const parsedTags = extractParsedMatchTags(interaction.message?.content || '');

      if (!cached && !parsedTags) {
        return interaction.reply({ content: 'Match data has expired (30-minute window). Re-upload to refresh.', flags: MessageFlags.Ephemeral });
      }

      const uploaderInfos = Array.isArray(cached?.uploaderInfos) && cached.uploaderInfos.length > 0
        ? cached.uploaderInfos
        : (parsedTags?.uploader ? [{ name: parsedTags.uploader }] : []);

      if (uploaderInfos.length === 0 && cached?.payload) {
        uploaderInfos.push(getUploaderInfo(cached.payload));
      }

      const permission = await canEditMatchKeywords(
        interaction.user.id,
        cached?.payload || null,
        uploaderInfos,
        parsedTags?.uploader || null,
        parsedTags?.uploaderId || null
      );
      if (!permission.allowed) {
        logger.info('[LoL Match Tags] Keyword edit denied', { gameId, userId: interaction.user.id, reason: permission.reason });
        return interaction.reply({
          content: 'Only the uploader or a league admin can edit match keywords.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const currentKeywords = parsedTags?.keywords || cached?.manualKeywords || [];
      const modalToken = interaction.message?.id
        ? `${gameId}_${interaction.message.id}`
        : gameId;

      const modal = new ModalBuilder()
        .setCustomId(`${LEAGUE_KEYWORDS_MODAL_PREFIX}${modalToken}`)
        .setTitle('Edit Match Keywords');

      modal.addLabelComponents(
        label => label
          .setLabel('Keywords (comma separated)')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId(LEAGUE_KEYWORDS_FIELD_ID)
              .setStyle(TextInputStyle.Short)
              .setPlaceholder('comeback, baron_steal, finals_scrim')
              .setValue(currentKeywords.join(', '))
              .setRequired(false)
          )
      );

      logger.info('[LoL Match Tags] Opening keyword modal', { gameId, userId: interaction.user.id, reason: permission.reason });
      await interaction.showModal(modal);
      return;
    }

    if (interaction.customId.startsWith('LEAGUE_PLAYER_STATS_')) {
      // Format: LEAGUE_PLAYER_STATS_{gameId}_{playerIdx}
      const withoutPrefix = interaction.customId.replace('LEAGUE_PLAYER_STATS_', '');
      const lastUnderscore = withoutPrefix.lastIndexOf('_');
      const gameId    = withoutPrefix.slice(0, lastUnderscore);
      const playerIdx = parseInt(withoutPrefix.slice(lastUnderscore + 1), 10);

      // Prefer the in-memory cache (fresh post-match: includes V5 data + uploader
      // context). Fall back to the on-disk archive so pagination buttons on old
      // posts and /match_stats results remain responsive after the 5-min cache TTL.
      let cached = recentMatchData.get(gameId);
      if (!cached && matchArchive) {
        const envelope = await matchArchive.readMatch(gameId);
        if (envelope && envelope.payload) {
          logger.info('[PlayerStats] Cache miss, loaded from archive', { gameId });
          // Synthesize a minimal cache shape. v5Data is archive-unaware, so we
          // always render via the LCU/Mayhem branch for archived matches.
          cached = { payload: envelope.payload, v5Data: null, uploaderInfos: [], matchedPlayers: [] };
        }
      }
      if (!cached) {
        return interaction.reply({ content: 'Match data unavailable (not cached and not archived).', flags: MessageFlags.Ephemeral });
      }

      await interaction.deferUpdate();

      // ─── SR branch: use V5 participants ───
      if (isSRGame(cached.payload) && cached.v5Data) {
        const allParticipants = cached.v5Data.info.participants;
        if (isNaN(playerIdx) || playerIdx < 0 || playerIdx >= allParticipants.length) {
          return interaction.editReply({ content: 'Invalid player selection.' });
        }
        logger.info('[PlayerStats] SR Player button clicked', { gameId, playerIdx });
        const result = await generatePlayerStatsImageSR(allParticipants[playerIdx], cached.v5Data, allParticipants);
        if (!result.imageBuffer) {
          return interaction.editReply({ content: `Could not generate stats: ${result.errorMessage || 'unknown error'}` });
        }
        const rows = buildPlayerSelectorRows(allParticipants, gameId, playerIdx);
        const attachment = new AttachmentBuilder(result.imageBuffer, { name: `player-stats-${gameId}-${playerIdx}.png` });
        await interaction.editReply({ files: [attachment], components: rows });
        return;
      }

      // ─── LCU / Mayhem branch ───
      const allPlayers = getAllPlayersOrdered(cached.payload);
      if (isNaN(playerIdx) || playerIdx < 0 || playerIdx >= allPlayers.length) {
        return interaction.editReply({ content: 'Invalid player selection.' });
      }

      logger.info('[PlayerStats] Player button clicked', { gameId, playerIdx });

      const result = await generatePlayerStatsImage(allPlayers[playerIdx], cached.payload, allPlayers);
      if (!result.imageBuffer) {
        return interaction.editReply({ content: `Could not generate stats: ${result.errorMessage || 'unknown error'}` });
      }

      const rows = buildPlayerSelectorRows(allPlayers, gameId, playerIdx);
      const attachment = new AttachmentBuilder(result.imageBuffer, { name: `player-stats-${gameId}-${playerIdx}.png` });

      await interaction.editReply({ files: [attachment], components: rows });
      return;
    }

    if (interaction.customId.startsWith('LEAGUE_ID_AUGMENTS_')) {
      const gameId = interaction.customId.replace('LEAGUE_ID_AUGMENTS_', '');
      const gameData = recentMatchAugments.get(gameId);
      
      if (!gameData) {
        return interaction.reply({ content: 'Match data expired or not found.', flags: MessageFlags.Ephemeral });
      }

      const playerInfo = gameData.players.find(p => p.user_id === interaction.user.id);
      if (!playerInfo) {
          return interaction.reply({ content: 'You were not detected in this match (or are not linked).', flags: MessageFlags.Ephemeral });
      }

      const editableAugments = playerInfo.augments.filter(id => typeof id === 'number');

      if (editableAugments.length === 0) {
          return interaction.reply({ content: 'You have no augments that need identification!', flags: MessageFlags.Ephemeral });
      }
      
      const modal = new ModalBuilder()
        .setCustomId(`LEAGUE_ID_MODAL_${gameId}`)
        .setTitle('Identify Augments');
      
      const maxFields = Math.min(editableAugments.length, 5);
      
      for (let i = 0; i < maxFields; i++) {
        const id = editableAugments[i];
        const knownName = AUGMENT_NAME_MAP[id] || '';
        
          modal.addLabelComponents(
            label => label
              .setLabel(`Augment ${id} Name`)
              .setTextInputComponent(
                new TextInputBuilder()
                  .setCustomId(`aug_${id}`)
                  .setStyle(TextInputStyle.Short)
                  .setPlaceholder(knownName || 'e.g. Poltergeist')
                  .setValue(knownName)
                  .setRequired(true)
              )
          );
      }
      
      await interaction.showModal(modal);
      return;
    }

    // ── View Augments: paginated embed for all players ──
    if (interaction.customId.startsWith('LEAGUE_VIEW_AUGS_')) {
      const gameId = interaction.customId.replace('LEAGUE_VIEW_AUGS_', '');
      const cached = recentMatchData.get(gameId);

      if (!cached) {
        return interaction.reply({ content: 'Match data has expired (30-minute window). Re-upload to refresh.', flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const allPlayers = getAllPlayersOrdered(cached.payload);
      if (allPlayers.length === 0) {
        return interaction.editReply({ content: 'No player data found for this match.' });
      }

      const augmentMode = getMayhemAugmentMode(cached.payload);
      const embed = buildAugmentPageEmbed(allPlayers, 0, gameId, augmentMode);
      const components = buildAugmentPageComponents(allPlayers, gameId, 0, augmentMode);

      logger.info('[AugmentView] View Augments opened', { gameId, userId: interaction.user.id, playerCount: allPlayers.length });
      return interaction.editReply({ embeds: [embed], components });
    }

    // ── Augment page navigation ──
    if (interaction.customId.startsWith('LEAGUE_AUGS_PAGE_')) {
      const withoutPrefix = interaction.customId.replace('LEAGUE_AUGS_PAGE_', '');
      const lastUnder = withoutPrefix.lastIndexOf('_');
      const gameId = withoutPrefix.slice(0, lastUnder);
      const playerIdx = parseInt(withoutPrefix.slice(lastUnder + 1), 10);

      const cached = recentMatchData.get(gameId);
      if (!cached) {
        return interaction.reply({ content: 'Match data expired. Re-upload to refresh.', flags: MessageFlags.Ephemeral });
      }

      const allPlayers = getAllPlayersOrdered(cached.payload);
      if (isNaN(playerIdx) || playerIdx < 0 || playerIdx >= allPlayers.length) {
        return interaction.reply({ content: 'Invalid player selection.', flags: MessageFlags.Ephemeral });
      }

      await interaction.deferUpdate();

      const augmentMode = getMayhemAugmentMode(cached.payload);
      const embed = buildAugmentPageEmbed(allPlayers, playerIdx, gameId, augmentMode);
      const components = buildAugmentPageComponents(allPlayers, gameId, playerIdx, augmentMode);

      logger.info('[AugmentView] Navigated to player', { gameId, playerIdx, userId: interaction.user.id });
      return interaction.editReply({ embeds: [embed], components });
    }

    // ── Identify unknown augment (Moderator only) ──
    if (interaction.customId.startsWith('LEAGUE_AUGS_IDENTIFY_')) {
      // Format: LEAGUE_AUGS_IDENTIFY_{gameId}_{playerIdx}_{augId}
      const withoutPrefix = interaction.customId.replace('LEAGUE_AUGS_IDENTIFY_', '');
      const lastUnder = withoutPrefix.lastIndexOf('_');
      const augId = withoutPrefix.slice(lastUnder + 1);
      const remainder = withoutPrefix.slice(0, lastUnder);
      const secondLastUnder = remainder.lastIndexOf('_');
      const playerIdx = parseInt(remainder.slice(secondLastUnder + 1), 10);
      const gameId = remainder.slice(0, secondLastUnder);

      const isModerator = interaction.member?.roles?.cache?.some(
        (r) => r.name.toLowerCase() === 'moderator'
      );

      if (!isModerator) {
        logger.info('[AugmentView] Identify denied — not a Moderator', { augId, userId: interaction.user.id });
        return interaction.reply({ content: 'Only members with the **Moderator** role can identify augments.', flags: MessageFlags.Ephemeral });
      }

      const numericId = parseInt(augId, 10);
      const knownName = Number.isFinite(numericId) ? (AUGMENT_NAME_MAP[numericId] || '') : '';

      const modal = new ModalBuilder()
        .setCustomId(`LEAGUE_AUGS_ID_MODAL_${gameId}_${playerIdx}_${augId}`)
        .setTitle(`Identify Augment #${augId}`);

      modal.addLabelComponents(
        label => label
          .setLabel('Augment Name')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('aug_name')
              .setStyle(TextInputStyle.Short)
              .setPlaceholder('e.g. Poltergeist')
              .setValue(knownName)
              .setRequired(true)
          )
      );

      logger.info('[AugmentView] Identify modal opened', { augId, gameId, userId: interaction.user.id });
      await interaction.showModal(modal);
      return;
    }
  }

  // Modal submit
if (interaction.isModalSubmit()) {
    // ── Moderator augment identification from View Augments ──
    if (interaction.customId.startsWith('LEAGUE_AUGS_ID_MODAL_')) {
      // Format: LEAGUE_AUGS_ID_MODAL_{gameId}_{playerIdx}_{augId}
      const withoutPrefix = interaction.customId.replace('LEAGUE_AUGS_ID_MODAL_', '');
      const lastUnder = withoutPrefix.lastIndexOf('_');
      const augId = withoutPrefix.slice(lastUnder + 1);
      const remainder = withoutPrefix.slice(0, lastUnder);
      const secondLastUnder = remainder.lastIndexOf('_');
      const playerIdx = parseInt(remainder.slice(secondLastUnder + 1), 10);
      const gameId = remainder.slice(0, secondLastUnder);

      const augName = interaction.fields.getTextInputValue('aug_name').trim();
      if (!augName) {
        return interaction.reply({ content: 'Augment name cannot be empty.', flags: MessageFlags.Ephemeral });
      }

      const numericId = parseInt(augId, 10);
      if (Number.isFinite(numericId)) {
        AUGMENT_NAME_MAP[numericId] = augName;
        try {
          let fileData = {};
          if (fs.existsSync(AUGMENT_ID_FILE)) {
            fileData = JSON.parse(fs.readFileSync(AUGMENT_ID_FILE, 'utf8'));
          }
          fileData[numericId] = augName;
          fs.writeFileSync(AUGMENT_ID_FILE, JSON.stringify(fileData, null, 2));
          logger.info('[AugmentView] Augment identified and saved', { augId: numericId, name: augName, userId: interaction.user.id });
        } catch (err) {
          logger.error('[AugmentView] Failed to save augment identification', err);
        }
      }

      // Reply with confirmation + updated embed for the same player page
      const cached = recentMatchData.get(gameId);
      if (cached) {
        const allPlayers = getAllPlayersOrdered(cached.payload);
        const validIdx = !isNaN(playerIdx) && playerIdx >= 0 && playerIdx < allPlayers.length ? playerIdx : 0;
        const augmentMode = getMayhemAugmentMode(cached.payload);
        const embed = buildAugmentPageEmbed(allPlayers, validIdx, gameId, augmentMode);
        const components = buildAugmentPageComponents(allPlayers, gameId, validIdx, augmentMode);
        return interaction.reply({ content: `✅ Augment ID \`${augId}\` identified as **${augName}**.`, embeds: [embed], components, flags: MessageFlags.Ephemeral });
      }

      return interaction.reply({ content: `✅ Augment ID \`${augId}\` identified as **${augName}**. (Match data has since expired.)`, flags: MessageFlags.Ephemeral });
    }

    if (interaction.customId.startsWith(LEAGUE_KEYWORDS_MODAL_PREFIX)) {
      const modalToken = interaction.customId.replace(LEAGUE_KEYWORDS_MODAL_PREFIX, '');
      const tokenSplitIdx = modalToken.lastIndexOf('_');
      const gameId = tokenSplitIdx === -1 ? modalToken : modalToken.slice(0, tokenSplitIdx);
      const modalMessageId = tokenSplitIdx === -1 ? null : modalToken.slice(tokenSplitIdx + 1);
      const cached = recentMatchData.get(gameId);

      const rawKeywords = interaction.fields.getTextInputValue(LEAGUE_KEYWORDS_FIELD_ID);
      const normalizedKeywords = normalizeManualKeywords(rawKeywords);

      let targetMessage = null;
      try {
        if (cached?.channelId && cached?.messageId) {
          const targetChannel = await interaction.client.channels.fetch(cached.channelId);
          if (targetChannel?.messages?.fetch) {
            targetMessage = await targetChannel.messages.fetch(cached.messageId);
          }
        }

        if (!targetMessage && modalMessageId && interaction.channel?.messages?.fetch) {
          targetMessage = await interaction.channel.messages.fetch(modalMessageId);
        }

        if (!targetMessage && modalMessageId && interaction.channelId) {
          const interactionChannel = await interaction.client.channels.fetch(interaction.channelId);
          if (interactionChannel?.messages?.fetch) {
            targetMessage = await interactionChannel.messages.fetch(modalMessageId);
          }
        }
      } catch (err) {
        logger.error('[LoL Match Tags] Failed to fetch target message for keyword update', {
          gameId,
          err: err?.message,
          channelId: cached?.channelId || interaction.channelId,
          messageId: cached?.messageId || modalMessageId,
        });
      }

      if (!targetMessage) {
        return interaction.reply({
          content: 'Could not find the original match message to update keywords.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const parsedTags = extractParsedMatchTags(targetMessage.content || '');
      if (!cached && !parsedTags) {
        return interaction.reply({
          content: 'This match message does not contain searchable tags to update.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const uploaderInfos = Array.isArray(cached?.uploaderInfos) && cached.uploaderInfos.length > 0
        ? cached.uploaderInfos
        : (parsedTags?.uploader ? [{ name: parsedTags.uploader }] : []);

      if (uploaderInfos.length === 0 && cached?.payload) {
        uploaderInfos.push(getUploaderInfo(cached.payload));
      }

      const permission = await canEditMatchKeywords(
        interaction.user.id,
        cached?.payload || null,
        uploaderInfos,
        parsedTags?.uploader || null,
        parsedTags?.uploaderId || null
      );
      if (!permission.allowed) {
        logger.info('[LoL Match Tags] Keyword modal submit denied', {
          gameId,
          userId: interaction.user.id,
          reason: permission.reason,
        });
        return interaction.reply({
          content: 'Only the uploader or a league admin can edit match keywords.',
          flags: MessageFlags.Ephemeral,
        });
      }

      let updatedContent = upsertKeywordsInContent(targetMessage.content, normalizedKeywords);
      if (!updatedContent) {
        if (cached?.payload) {
          const rebuiltTagLine = buildMatchTagLine({
            payload: cached.payload,
            gameId,
            uploaderInfo: uploaderInfos[0],
            uploaderDiscordId: cached?.uploaderDiscordIds?.[0] || parsedTags?.uploaderId || null,
            matchedPlayers: cached.matchedPlayers || [],
            keywords: normalizedKeywords,
          });

          const existingContent = String(targetMessage.content || '').trim();
          updatedContent = existingContent
            ? `${existingContent}\n${rebuiltTagLine}`
            : rebuiltTagLine;
        } else {
          return interaction.reply({
            content: 'Could not update keywords because no match tag line was found.',
            flags: MessageFlags.Ephemeral,
          });
        }
      }

      if (updatedContent !== targetMessage.content) {
        await targetMessage.edit({ content: updatedContent });
      }

      if (cached) {
        cached.manualKeywords = normalizedKeywords;
        recentMatchData.set(gameId, cached);
      }

      logger.info('[LoL Match Tags] Match keywords updated', {
        gameId,
        userId: interaction.user.id,
        keywordCount: normalizedKeywords.length,
      });

      const keywordText = normalizedKeywords.length > 0
        ? normalizedKeywords.join(', ')
        : 'none';
      await interaction.reply({
        content: `Updated match keywords: ${keywordText}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (interaction.customId.startsWith('LEAGUE_ID_MODAL_')) {
        const updates = {};
        // Iterate through all fields submitted
        for (const [key, component] of interaction.fields.fields) {
           if (key.startsWith('aug_')) {
              const idStr = key.replace('aug_', '');
              const id = parseInt(idStr, 10);
              const name = component.value.trim();
              if (name) {
                 updates[id] = name;
              }
           }
        }
        
        Object.assign(AUGMENT_NAME_MAP, updates);
        
        try {
           let fileData = {};
           if (fs.existsSync(AUGMENT_ID_FILE)) {
              fileData = JSON.parse(fs.readFileSync(AUGMENT_ID_FILE, 'utf8'));
           }
           Object.assign(fileData, updates);
           fs.writeFileSync(AUGMENT_ID_FILE, JSON.stringify(fileData, null, 2));
           
           logger.info('Updated augment IDs from user input', { count: Object.keys(updates).length });
        } catch (e) {
           logger.error('Failed to save augments', e);
        }

        await interaction.reply({ content: `Thank you for uploading augment data!`, flags: MessageFlags.Ephemeral });
        return;
    }

  if (interaction.customId !== 'LEAGUE_LINK_MODAL') return;

  logger.info('[LoL Link] Link modal submitted', { user: interaction.user.id });

  // ✅ ACKNOWLEDGE THE INTERACTION IMMEDIATELY
  // This MUST be the first awaited call
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const input =
      interaction.fields.getTextInputValue('account_input').trim();

    const mainRole = normalizeRole(
      interaction.fields.getRadioGroup('main_role', false) || 'fill'
    );

    const lfg = interaction.fields.getCheckbox('lfg_status');

    logger.info('[LoL Link] Modal submit', {
      user: interaction.user.id,
      input,
    });

    const { puuid, existing } = await resolvePUUID(
      interaction.user.id,
      input
    );

    const rankResult = await fetchRanksNA(puuid, existing?.league_name || input);


    const payload = {
      user_id: interaction.user.id,
      league_name: input,
      discord_name: interaction.user.username,
      puuid,
      main_role: mainRole,
      lfg,
    };

    // ✅ Only write ranks if Riot explicitly succeeded
    if (rankResult.success) {
      payload.solo_rank = rankResult.soloRank;
      payload.flex_rank = rankResult.flexRank;
    }

    if (existing) {
      const merged = {
        ...existing,
        ...payload,

        // ✅ enforce boolean typing
        league_admin:
            typeof existing.league_admin === 'boolean'
            ? existing.league_admin
            : existing.league_admin === 1 ||
                existing.league_admin === '1' ||
                existing.league_admin === 'true',
        };

        await api.put('league_player', merged);

    } else {
      await api.post('league_player', {
        ...payload,
      });
    }

    const embed = new EmbedBuilder()
      .setTitle('✅ League Account Linked')
      .setColor('#2ecc71')
      .addFields(
        { name: 'Input', value: input },
        { name: 'Region', value: 'NA', inline: true },
        {
          name: 'Solo Rank',
          value: rankResult.success
            ? rankResult.soloRank
            : 'unchanged',
          inline: true,
        },
        {
          name: 'Flex Rank',
          value: rankResult.success
            ? rankResult.flexRank || 'Unranked'
            : 'unchanged',
          inline: true,
        },
        { name: 'Role', value: mainRole, inline: true },
        { name: 'LFG', value: lfg ? 'Yes' : 'No', inline: true },
      );

    // ✅ After deferReply, ALWAYS use editReply
    await interaction.editReply({ embeds: [embed] });

  } catch (err) {
    logger.error('[LoL Link] Fatal error', err);

    // ✅ Safe fallback — editReply only
    try {
      await interaction.editReply({
        content:
          'An unexpected error occurred while linking your League account.',
      });
    } catch (e) {
      logger.error('[LoL Link] Failed to edit reply after error', e);
    }
  }
}
}

/* =====================================================
   Register
===================================================== */

function register_handlers(event_registry) {
  logger = event_registry.logger;
  // Stand up the on-disk match archive now that we have a logger to share.
  matchArchive = new MatchArchive(logger);
  startMatchWebhook(event_registry);
  event_registry.register('interactionCreate', onInteraction);
}

// Expose select internals so the /match_stats command (and any future
// archive-backed analysis commands) can reuse the exact same rendering +
// selector pipeline the live post-match embed uses. Attaching these to the
// function object preserves the callable default export for module_handler.
register_handlers.generatePlayerStatsImage = generatePlayerStatsImage;
register_handlers.getAllPlayersOrdered = getAllPlayersOrdered;
register_handlers.buildPlayerSelectorRows = buildPlayerSelectorRows;
register_handlers.getMatchArchive = () => matchArchive;
// Exposed for targeted integration checks (CLI harness / future commands).
register_handlers.postMatchEvent = postMatchEvent;
register_handlers.postLobbyInvite = postLobbyInvite;
register_handlers.normalizeMatchPayload = normalizeMatchPayload;
register_handlers.prepareScoreboardData = prepareScoreboardData;
register_handlers.extractPlayerAugments = extractPlayerAugments;
register_handlers.stripWikiMarkup = stripWikiMarkup;
register_handlers.generateInfographicImage = generateInfographicImage;
register_handlers.getAwardStat = getAwardStat;
register_handlers.computeAwardMaxima = computeAwardMaxima;

module.exports = register_handlers;
module.exports.getLobbyMaxSlots = getLobbyMaxSlots;
module.exports.extractRankedLpInfo = extractRankedLpInfo;
module.exports.enrichRankedLpEntriesWithRiot = enrichRankedLpEntriesWithRiot;
