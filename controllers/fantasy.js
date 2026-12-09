// controllers/fantasy.js
import mongoose from "mongoose";
import { createError } from "../error.js";
import User from "../models/User.js";
import Player from "../models/Player.js";

import Team from "../models/Team.js";
import Match from "../models/Match.js";
import Fixture from "../models/Fixtures.js";
import Gameweek from "../models/Gameweek.js";
import FantasyTeam from "../models/Felteam.js";
import Competition from "../models/Competition.js";
const { Types } = mongoose;
/**
 * NOTE / Model expectations:
 * - FantasyTeam.players : [{ player: ObjectId, isStarting: Boolean, playerPrice: Number, position: String, team: ObjectId }]
 * - FantasyTeam.budget : number (initial budget)
 * - FantasyTeam.points : total points across season
 * - FantasyTeam.effectiveGameweek : number indicating first GW team applies (optional)
 * - Player.matchPerformances[] as in your model (match, goals, assists, yellowCards, redCard, manOfTheMatch)
 *
 * If your FantasyTeam model doesn't have these fields, add them.
 */

/* -----------------------
   Config: squad rules
   ----------------------- */
const SQUAD_SIZE = 15;
const GK_REQUIRED = 2; // exactly 2
const DEF_MIN = 4;
const DEF_MAX = 5;
const MID_MIN = 4;
const MID_MAX = 5;
const FWD_MIN = 2;
const FWD_MAX = 3;
const MAX_FROM_SAME_TEAM = 3;
const MAX_FREE_TRANSFERS_PER_GW = 3;
const TRANSFER_LIMITS_ENABLED = true;
const POWERUP_KEYS = ["wildcard", "benchBoost", "tripleCaptain"];
const POWERUP_ALIASES = {
  wildcard: "wildcard",
  wildCard: "wildcard",
  wild_card: "wildcard",
  "wild card": "wildcard",
  benchBoost: "benchBoost",
  benchboost: "benchBoost",
  bench_boost: "benchBoost",
  "bench boost": "benchBoost",
  tripleCaptain: "tripleCaptain",
  triplecaptain: "tripleCaptain",
  triple_captain: "tripleCaptain",
  "triple captain": "tripleCaptain",
};

function normalizePositionCategory(pos) {
  const q = (pos || "").toUpperCase();
  if (q === "GK") return "GK";
  if (["CB", "LB", "RB", "LWB", "RWB", "DEF", "DF", "WB"].includes(q)) return "DEF";
  if (["CM", "DM", "AM", "LM", "RM", "MID", "MF"].includes(q)) return "MID";
  if (["ST", "CF", "LW", "RW", "FW", "FWD", "ATT"].includes(q)) return "FWD";
  return "MID";
}

function ensurePowerupsShape(teamDoc) {
  if (!teamDoc.powerups || typeof teamDoc.powerups !== "object") {
    teamDoc.powerups = {};
  }
  for (const key of POWERUP_KEYS) {
    if (!teamDoc.powerups[key] || typeof teamDoc.powerups[key] !== "object") {
      teamDoc.powerups[key] = { available: true, usedGameweek: null };
      continue;
    }
    if (typeof teamDoc.powerups[key].available !== "boolean") {
      teamDoc.powerups[key].available = true;
    }
    if (typeof teamDoc.powerups[key].usedGameweek !== "number") {
      teamDoc.powerups[key].usedGameweek = null;
    }
  }
}

function normalizePowerupKey(name) {
  if (typeof name !== "string") return null;
  const compact = name.trim();
  return POWERUP_ALIASES[compact] || POWERUP_ALIASES[compact.toLowerCase()] || null;
}

function parsePowerupSelection(raw) {
  const selected = new Set();
  if (typeof raw === "string") {
    const key = normalizePowerupKey(raw);
    if (key) selected.add(key);
    return selected;
  }
  if (Array.isArray(raw)) {
    for (const name of raw) {
      const key = normalizePowerupKey(name);
      if (key) selected.add(key);
    }
    return selected;
  }
  if (raw && typeof raw === "object") {
    for (const [name, value] of Object.entries(raw)) {
      if (!value) continue;
      const key = normalizePowerupKey(name);
      if (key) selected.add(key);
    }
  }
  return selected;
}

function activatePowerupForGw(teamDoc, powerupKey, gameweekNumber) {
  ensurePowerupsShape(teamDoc);
  const slot = teamDoc.powerups[powerupKey];
  if (slot.available) {
    slot.available = false;
    slot.usedGameweek = Number(gameweekNumber);
    return;
  }
  if (Number(slot.usedGameweek) === Number(gameweekNumber)) {
    return;
  }
  throw createError(400, `${powerupKey} has already been used`);
}

function isPowerupActiveForGw(teamDoc, powerupKey, gameweekNumber) {
  ensurePowerupsShape(teamDoc);
  return Number(teamDoc.powerups[powerupKey]?.usedGameweek) === Number(gameweekNumber);
}

function keepTransferCounterOpenForWildcard(teamDoc) {
  if (!teamDoc.transfers) return;
  const used = Number(teamDoc.transfers.freeTransfersUsedInGw || 0);
  if (used >= MAX_FREE_TRANSFERS_PER_GW) {
    teamDoc.transfers.freeTransfersUsedInGw = MAX_FREE_TRANSFERS_PER_GW - 1;
  }
}

function getActivePowerupsForGw(teamDoc, gameweekNumber) {
  ensurePowerupsShape(teamDoc);
  return POWERUP_KEYS.filter((key) => isPowerupActiveForGw(teamDoc, key, gameweekNumber));
}

function toIdString(value) {
  if (!value) return null;
  if (typeof value === "object" && value._id) return String(value._id);
  return String(value);
}

function getMapValue(mapLike, key) {
  if (!mapLike) return null;
  if (typeof mapLike.get === "function") return mapLike.get(String(key)) || null;
  return mapLike[String(key)] || null;
}

function setMapValue(mapLike, key, value) {
  if (mapLike && typeof mapLike.set === "function") {
    mapLike.set(String(key), value);
    return mapLike;
  }
  return { ...(mapLike || {}), [String(key)]: value };
}

function mapToPlainObject(mapLike) {
  return mapLike && typeof mapLike.entries === "function"
    ? Object.fromEntries(mapLike.entries())
    : { ...(mapLike || {}) };
}

// Match entries are the source of truth. Always replace the full GW summary so
// corrected/reverted matches cannot leave stale values in a prior GW bucket.
function rebuildFantasyTeamTotals(teamDoc) {
  const entries = teamDoc.matchPoints && typeof teamDoc.matchPoints.entries === "function"
    ? Array.from(teamDoc.matchPoints.entries())
    : Object.entries(teamDoc.matchPoints || {});
  const byGameweek = {};
  for (const [, entry] of entries) {
    const gw = Number(entry?.gameweek);
    if (!Number.isInteger(gw) || gw < 1) continue;
    byGameweek[String(gw)] = (byGameweek[String(gw)] || 0) + (Number(entry?.points) || 0);
  }
  const total = Object.values(byGameweek).reduce((sum, points) => sum + points, 0);
  if (teamDoc.gameweekPoints && typeof teamDoc.gameweekPoints.set === "function") {
    teamDoc.gameweekPoints.clear?.();
    for (const [gw, points] of Object.entries(byGameweek)) teamDoc.gameweekPoints.set(gw, points);
  } else {
    teamDoc.gameweekPoints = byGameweek;
  }
  teamDoc.points = total;
  return { byGameweek, total };
}

function bindSession(query, session) {
  return session ? query.session(session) : query;
}

function getCurrentSquadIds(teamDoc) {
  return (teamDoc.players || [])
    .map((entry) => toIdString(entry?.player))
    .filter(Boolean);
}

function getCurrentStartingIds(teamDoc) {
  return (teamDoc.players || [])
    .filter((entry) => !!entry?.isStarting)
    .map((entry) => toIdString(entry?.player))
    .filter(Boolean);
}

function buildLineupSnapshot(teamDoc, startingIds, captain, viceCaptain, isDefault = false) {
  return {
    squad: getCurrentSquadIds(teamDoc),
    starting: (startingIds || []).map(String),
    captain: captain ? String(captain) : null,
    viceCaptain: viceCaptain ? String(viceCaptain) : null,
    setAt: new Date(),
    isDefault: !!isDefault,
  };
}

function getLatestPreviousGwSnapshot(teamDoc, gameweekNumber) {
  if (gameweekNumber == null) return null;
  const entries = teamDoc.lineupSnapshots && typeof teamDoc.lineupSnapshots.entries === "function"
    ? Array.from(teamDoc.lineupSnapshots.entries())
    : Object.entries(teamDoc.lineupSnapshots || {});
  return entries
    .filter(([key, value]) => /^\d+$/.test(String(key)) && Number(key) < Number(gameweekNumber) && value)
    .sort(([a], [b]) => Number(b) - Number(a))[0]?.[1] || null;
}

function getStoredSnapshotForGw(teamDoc, gameweekNumber) {
  return getMapValue(teamDoc.lineupSnapshots, String(gameweekNumber))
    || getLatestPreviousGwSnapshot(teamDoc, gameweekNumber)
    || getMapValue(teamDoc.lineupSnapshots, "default")
    || {};
}

function getFantasyTeamGwSnapshot(teamDoc, gameweekNumber) {
  const gwKey = gameweekNumber != null ? String(gameweekNumber) : null;
  const gwSnapshot = gwKey ? getMapValue(teamDoc.lineupSnapshots, gwKey) : null;
  // If a manager does not submit a new lineup for this gameweek, carry forward
  // their most recent saved gameweek lineup. The default snapshot is only the
  // fallback before any gameweek lineup exists.
  const snapshot = gwSnapshot || getLatestPreviousGwSnapshot(teamDoc, gameweekNumber) || getMapValue(teamDoc.lineupSnapshots, "default") || {};

  const currentSquad = getCurrentSquadIds(teamDoc);
  const currentStarting = getCurrentStartingIds(teamDoc);
  const squad = Array.isArray(snapshot.squad) && snapshot.squad.length
    ? snapshot.squad.map(String)
    : currentSquad;
  // Always score from the manager's saved XI here. Auto-sub resolution is
  // recomputed separately after every fixture in the gameweek is full-time;
  // reusing a prior resolved XI here would leak substitutions after a revert.
  const starting = Array.isArray(snapshot.starting) && snapshot.starting.length
    ? snapshot.starting.map(String)
    : currentStarting;

  return {
    squad,
    starting,
    captain: snapshot.captain ? String(snapshot.captain) : (teamDoc.captain ? String(teamDoc.captain) : null),
    viceCaptain: snapshot.viceCaptain ? String(snapshot.viceCaptain) : (teamDoc.viceCaptain ? String(teamDoc.viceCaptain) : null),
  };
}

function saveSnapshotForGw(teamDoc, gameweekNumber, snapshot) {
  if (!teamDoc.lineupSnapshots || typeof teamDoc.lineupSnapshots !== "object") teamDoc.lineupSnapshots = {};
  teamDoc.lineupSnapshots = setMapValue(teamDoc.lineupSnapshots, gameweekNumber, snapshot);
  if (typeof teamDoc.markModified === "function") teamDoc.markModified("lineupSnapshots");
}

function assertPowerupSelectionAllowed(teamDoc, selectedPowerups, gameweekNumber) {
  if (!selectedPowerups || selectedPowerups.size === 0) return;
  ensurePowerupsShape(teamDoc);

  for (const key of selectedPowerups) {
    const slot = teamDoc.powerups[key];
    const activeThisGw = Number(slot?.usedGameweek) === Number(gameweekNumber);
    if (slot?.available === false && !activeThisGw) {
      throw createError(400, `${key} has already been used`);
    }
  }
}

/* -----------------------
   Helpers
   ----------------------- */

/**
 * Determine which gameweek a moment (Date) falls into:
 * We consider a team created before a GW's deadline => takes effect in that GW.
 * If created after every GW.deadline (or GW.deadline null), it will take effect in the next GW
 * (or null if none exist).
 */
async function findEffectiveGameweekForTime(competitionId, time = new Date()) {
  const scope = competitionId ? { competitionId } : {};
  // Find the earliest gameweek whose deadline is after 'time'
  // If a GW has null deadline, ignore it for effect calculation.
  const gw = await Gameweek.findOne({
    ...scope,
    $or: [{ deadline: null }, { deadline: { $gt: time } }],
  }).sort({ number: 1 }).exec();
  if (gw) return gw.number;
  // If none found, try max number + 1 (future GW placeholder)
  const last = await Gameweek.findOne(scope).sort({ number: -1 }).lean().exec();
  if (last) return last.number + 1;
  return null;
}

/**
 * Get active gameweek for "now" - the GW whose deadline is next (deadline > now) or current running GW.
 * This is used for transfers/lineups validation.
 */
async function getUpcomingGameweek(competitionId) {
  const now = new Date();
  return await Gameweek.findOne({ ...(competitionId ? { competitionId } : {}), deadline: { $ne: null, $gt: now } }).sort({ number: 1 }).exec();
}

/**
 * Validate squad composition and budget.
 * players: array of { player: ObjectId }
 * budget: available budget number (max allowed to spend)
 * existingSpending: optional number already spent (useful for transfers; defaults 0)
 *
 * Also returns enriched players map with position/team info and price to be stored.
 */
async function validateAndEnrichSquad(playersInput = [], budget = 150, options = {}) {
  if (!Array.isArray(playersInput)) throw new Error("players must be an array");
  const priceByPlayerId = options?.priceByPlayerId || {};
  const skipBudgetValidation = options?.skipBudgetValidation === true;

  if (playersInput.length !== SQUAD_SIZE) {
    throw createError(400, `Squad must be exactly ${SQUAD_SIZE} players`);
  }

  // Load all players to validate
  const playerIds = playersInput.map((p) => new  mongoose.Types.ObjectId(p.player || p));
  const players = await Player.find({ _id: { $in: playerIds } }).populate("team").lean().exec();

  if (players.length !== SQUAD_SIZE) {
    return { valid: false, message: "Some players not found" };
  }

  const posCounts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  const teamCounts = {};
  let totalPrice = 0;

  const enriched = players.map((p) => {
    const pos = (p.position || "").toUpperCase();
    const cat = normalizePositionCategory(pos);

    posCounts[cat] = (posCounts[cat] || 0) + 1;
    const teamId = p.team ? p.team._id.toString() : "unknown";
    teamCounts[teamId] = (teamCounts[teamId] || 0) + 1;
    const customPrice = priceByPlayerId[String(p._id)];
    const price = typeof customPrice === "number" ? customPrice : (typeof p.price === "number" ? p.price : 7);
    totalPrice += price;

    return {
      player: p._id,
      isStarting: false,
      playerPrice: price,
      position: pos,
      team: p.team ? p.team._id : null,
    };
  });

  // Validate per-team limit
  for (const [teamId, cnt] of Object.entries(teamCounts)) {
    if (cnt > MAX_FROM_SAME_TEAM) {
      return { valid: false, message: `You cannot have more than ${MAX_FROM_SAME_TEAM} players from the same team` };
    }
  }

  // Position validations
  if (posCounts.GK !== GK_REQUIRED) return { valid: false, message: `You must have exactly ${GK_REQUIRED} goalkeepers` };
  if (posCounts.DEF < DEF_MIN || posCounts.DEF > DEF_MAX) return { valid: false, message: `Defenders must be between ${DEF_MIN}-${DEF_MAX}` };
  if (posCounts.MID < MID_MIN || posCounts.MID > MID_MAX) return { valid: false, message: `Midfielders must be between ${MID_MIN}-${MID_MAX}` };
  if (posCounts.FWD < FWD_MIN || posCounts.FWD > FWD_MAX) return { valid: false, message: `Forwards must be between ${FWD_MIN}-${FWD_MAX}` };

  if (!skipBudgetValidation && totalPrice > budget) {
    return { valid: false, message: `Total squad cost ${totalPrice} exceeds budget ${budget}` };
  }

  return { valid: true, enriched, totalPrice };
}

// New squads get a valid, editable 4-4-2 by default so four players remain on
// the bench. Managers can change the XI from the team page before the deadline.
function applyDefaultStartingXI(players = []) {
  const limits = { GK: 1, DEF: 4, MID: 4, FWD: 2 };
  const used = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  return players.map((entry) => {
    const category = normalizePositionCategory(entry.position);
    const isStarting = (used[category] || 0) < (limits[category] || 0);
    if (isStarting) used[category] += 1;
    return { ...entry, isStarting };
  });
}

function openingSquadPrices(players = []) {
  return Object.fromEntries(players.map((entry) => {
    const playerId = entry?.player?._id || entry?.player || entry?._id || entry;
    return [String(playerId), 7];
  }));
}

/* -----------------------
   Controller actions
   ----------------------- */

/**
 * Create fantasy team
 * Body: { teamName, players: [{player: playerId}], teamLogo?, budget?, competitionId? }
 */
export const createFantasyTeam = async (req, res, next) => {
  try {
    const userId = req.user.id;
    let { teamName, players, teamLogo, competitionId } = req.body;
    const budget = 150;
    if (!teamName) return next(createError(400, "teamName required"));
    if (!players || !Array.isArray(players)) return next(createError(400, "players array required"));
    if (!competitionId) competitionId = (await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).lean())?._id || null;
    const checking = await FantasyTeam.findOne({ user: userId, competitionId });
    if (checking) return next(createError(409, "You already have a fantasy team for this competition"));
    // Validate/enrich squad
    const validation = await validateAndEnrichSquad(players, budget, { priceByPlayerId: openingSquadPrices(players) });
    if (!validation.valid) return next(createError(400, validation.message));

    // Determine effective gameweek
    const createdAt = new Date();
    const effectiveGameweek = await findEffectiveGameweekForTime(competitionId, createdAt);

    const ft = new FantasyTeam({
      user: userId,
      teamName,
      teamLogo: teamLogo || null,
      players: applyDefaultStartingXI(validation.enriched),
      budget,
      points: 0,
      competitionId: competitionId || null,
      createdAt,
      effectiveGameweek,
      transfers: {
        lastResetGw: effectiveGameweek ?? 1,
        // The initial squad is selected in full during registration. Free
        // transfers start with the following gameweek.
        freeTransfersUsedInGw: MAX_FREE_TRANSFERS_PER_GW
      },
      powerups: {
        wildcard: { available: true, usedGameweek: null },
        benchBoost: { available: true, usedGameweek: null },
        tripleCaptain: { available: true, usedGameweek: null },
      }
    });

    const saved = await ft.save();

    return res.status(201).json({ success: true, data: saved });
  } catch (err) {
    console.error("[createFantasyTeam] error:", err);
    next(err);
  }
};

/**
 * Edit fantasy team metadata (team name, logo) or replace entire squad BEFORE effective deadline.
 * Body: { fantasyTeamId, teamName?, teamLogo?, players? }
 * Editing players uses same validations as create and must be done before the upcoming GW deadline
 */
export const editFantasyTeam = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { fantasyTeamId, teamName, teamLogo, players } = req.body;
    if (!fantasyTeamId) return next(createError(400, "fantasyTeamId required"));

    const team = await FantasyTeam.findById(fantasyTeamId);
    if (!team) return next(createError(404, "Fantasy team not found"));
    if (team.user.toString() !== userId) return next(createError(403, "Not authorized"));

    // transfers/edits deadline: must be before upcoming gameweek deadline OR before the team's effective GW deadline
    const upcomingGW = await getUpcomingGameweek(team.competitionId);
    const now = new Date();

    if (upcomingGW && upcomingGW.deadline) {
      // If now >= deadline, edits for that GW are closed.
      if (now >= upcomingGW.deadline) {
        return next(createError(403, "Cannot edit squad after gameweek deadline"));
      }
    }

    // If players provided, validate
    if (players) {
      const isNewSeasonSquad = (team.players || []).length === 0;
      const validation = await validateAndEnrichSquad(players, team.budget, {
        ...(isNewSeasonSquad ? { priceByPlayerId: openingSquadPrices(players) } : {}),
      });
      if (!validation.valid) return next(createError(400, validation.message));
      // replace players
      team.players = isNewSeasonSquad ? applyDefaultStartingXI(validation.enriched) : validation.enriched;
      if (isNewSeasonSquad) {
        team.budget = 150;
        team.captain = null;
        team.viceCaptain = null;
        team.effectiveGameweek = 1;
        team.transfers = { lastResetGw: 1, freeTransfersUsedInGw: MAX_FREE_TRANSFERS_PER_GW, openingTransfersRemaining: 0, openingTransferWindow: false };
        const snapshots = team.lineupSnapshots || new Map();
        const defaultSnapshot = { squad: team.players.map((entry) => entry.player), starting: team.players.filter((entry) => entry.isStarting).map((entry) => entry.player), captain: null, viceCaptain: null, isDefault: true, setAt: new Date() };
        if (typeof snapshots.set === "function") snapshots.set("default", defaultSnapshot);
        else snapshots.default = defaultSnapshot;
        team.lineupSnapshots = snapshots;
        team.markModified("lineupSnapshots");
      }
    }

    if (teamName) team.teamName = teamName;
    if (teamLogo) team.teamLogo = teamLogo;

    await team.save();
    return res.status(200).json({ success: true, data: team });
  } catch (err) {
    console.error("[editFantasyTeam] error:", err);
    next(err);
  }
};

/**
 * Make transfers
 * Body: { fantasyTeamId, transfers: [{ out: playerIdOut, in: playerIdIn }] }
 *
 * - Up to MAX_FREE_TRANSFERS_PER_GW per gameweek free (this logic counts freeTransfersUsedInGw)
 * - Each transfer pair counts as one transfer
 * - Replacing player retains original playerPrice for bookkeeping (we store playerPrice for new incoming player)
 * - Validate budget and squad rules after transfers.
 */
// controllers/fantasyController.js (or wherever you keep it)
// NOTE: adjust import paths/names to match your project structure


// Example export style matches your earlier code
export const makeTransfers = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const {
      fantasyTeamId,
      transfers,
      powerup,
      powerups,
      useWildcard = false,
      wildcard = false,
      wildCard = false,
      wild_card = false,
    } = req.body;
    if (!fantasyTeamId || !Array.isArray(transfers)) {
      return next(createError(400, "fantasyTeamId and transfers required"));
    }

    const team = await FantasyTeam.findById(fantasyTeamId);
    if (!team) return next(createError(404, "Fantasy team not found"));
    if (String(team.user) !== String(userId)) return next(createError(403, "Not authorized"));

    // upcoming GW & deadline guard
    const upcomingGW = await getUpcomingGameweek(team.competitionId);
    const now = new Date();
    if (!upcomingGW || !upcomingGW.deadline) {
      return next(createError(400, "No active gameweek found for transfers"));
    }
    if (now >= new Date(upcomingGW.deadline)) {
      return next(createError(403, "Transfers are closed for the current gameweek"));
    }

    ensurePowerupsShape(team);
    const selectedPowerups = parsePowerupSelection(powerups);
    for (const key of parsePowerupSelection(powerup)) selectedPowerups.add(key);
    if (useWildcard || wildcard || wildCard || wild_card) selectedPowerups.add("wildcard");
    assertPowerupSelectionAllowed(team, selectedPowerups, upcomingGW.number);
    if (selectedPowerups.has("wildcard")) {
      activatePowerupForGw(team, "wildcard", upcomingGW.number);
    }
    if (selectedPowerups.has("benchBoost")) {
      activatePowerupForGw(team, "benchBoost", upcomingGW.number);
    }
    if (selectedPowerups.has("tripleCaptain")) {
      activatePowerupForGw(team, "tripleCaptain", upcomingGW.number);
    }
    team.markModified("powerups");

    // initialize/reset transfer counters for new gameweek
    if (!team.transfers) team.transfers = { lastResetGw: upcomingGW.number, freeTransfersUsedInGw: 0 };
    if (team.transfers.lastResetGw !== upcomingGW.number) {
      team.transfers.lastResetGw = upcomingGW.number;
      team.transfers.freeTransfersUsedInGw = 0;
    }

    const numRequested = transfers.length;
    if (numRequested === 0) {
      return next(createError(400, "Select at least one player to transfer"));
    }
    // Reject malformed and repeated pairs before querying Mongo or changing the
    // working roster. Repeated ids can otherwise produce ambiguous replacements.
    if (transfers.some((transfer) => !transfer || !transfer.out || !transfer.in)) {
      return next(createError(400, "Each transfer must include an outgoing and incoming player"));
    }
    const requestedOutIds = transfers.map((transfer) => String(transfer.out));
    const requestedInIds = transfers.map((transfer) => String(transfer.in));
    if (new Set(requestedOutIds).size !== requestedOutIds.length || new Set(requestedInIds).size !== requestedInIds.length) {
      return next(createError(400, "A player can only appear once in a transfer request"));
    }
    const wildcardActive = isPowerupActiveForGw(team, "wildcard", upcomingGW.number);
    if (wildcardActive) keepTransferCounterOpenForWildcard(team);
    // The opening roster is chosen in the squad builder. Legacy opening-window
    // flags must not grant more than the normal three free transfers.
    team.transfers.openingTransferWindow = false;
    team.transfers.openingTransfersRemaining = 0;
    const freeLeft = Math.max(0, MAX_FREE_TRANSFERS_PER_GW - (team.transfers.freeTransfersUsedInGw || 0));
    if (TRANSFER_LIMITS_ENABLED && !wildcardActive && numRequested > freeLeft) {
      return next(createError(400, `You have ${freeLeft} free transfers left for this gameweek`));
    }

    // Build current roster map (normalize to simple objects)
    const roster = (team.players || []).map((p) => {
      const obj = p && p.toObject ? p.toObject() : { ...(p || {}) };
      const playerId = obj.player ? (typeof obj.player === "object" ? String(obj.player._id ?? obj.player) : String(obj.player)) : null;
      return {
        // keep existing fields present on team.players
        _raw: obj,
        player: playerId,
        isStarting: !!obj.isStarting,
        playerPrice: obj.playerPrice ?? obj.price ?? null,
        position: obj.position ?? (obj.player && obj.player.position) ?? null,
        team: obj.team ? (obj.team._id ? String(obj.team._id) : String(obj.team)) : null,
      };
    });

    const rosterMap = new Map(roster.map((r) => [String(r.player), r]));

    // Validate out/in ids presence and uniqueness
    const outIds = requestedOutIds;
    const inIds = requestedInIds;

    // ensure outs exist in roster
    for (const outId of outIds) {
      if (!rosterMap.has(outId)) return next(createError(400, `Attempting to remove player not in squad: ${outId}`));
    }
    // ensure ins are not already in roster (can't add existing player)
    for (const inId of inIds) {
      if (rosterMap.has(inId)) return next(createError(400, `Incoming player already in squad: ${inId}`));
    }

    // load incoming players to get team/price/position metadata
    const incomingPlayers = await Player.find({ _id: { $in: inIds } }).populate("team").lean().exec();
    if (incomingPlayers.length !== inIds.length) return next(createError(404, "Some incoming players not found"));

    // Map incoming player id => player doc
    const incomingById = {};
    for (const p of incomingPlayers) incomingById[String(p._id)] = p;

    // Build newRoster: remove outs and add ins. Preserve isStarting mapping:
    // Map each transfer pair by order: transfers[i] => outIds[i] replaced by inIds[i].
    // If out was starting -> incoming will be starting.
    let newRoster = roster.filter((r) => !outIds.includes(String(r.player)));

    // Keep track of which outgoing players were captain/vice to clear if needed
    const captainStr = team.captain ? String(team.captain) : null;
    const viceStr = team.viceCaptain ? String(team.viceCaptain) : null;
    const outsSet = new Set(outIds.map(String));

    // If captain or vice are being removed, clear them
    if (captainStr && outsSet.has(captainStr)) team.captain = null;
    if (viceStr && outsSet.has(viceStr)) team.viceCaptain = null;

    // For each transfer mapping, add incoming with isStarting set to out.isStarting
    for (const tr of transfers) {
      const outId = String(tr.out);
      const inId = String(tr.in);

      const outEntry = rosterMap.get(outId);
      if (!outEntry) return next(createError(400, `Out player not found in roster: ${outId}`));

      const incomingDoc = incomingById[inId];
      if (!incomingDoc) return next(createError(404, `Incoming player not found: ${inId}`));

      // create new roster entry: set isStarting to outEntry.isStarting so incoming replaces the starter if needed
      const newEntry = {
        player: String(incomingDoc._id),
        isStarting: !!outEntry.isStarting,
        playerPrice: incomingDoc.price ?? outEntry.playerPrice ?? 0,
        position: incomingDoc.position ?? outEntry.position ?? null,
        team: incomingDoc.team ? (incomingDoc.team._id ? String(incomingDoc.team._id) : String(incomingDoc.team)) : null,
      };

      newRoster.push(newEntry);
    }

    // Defensive: roster length should remain same
    if (newRoster.length !== roster.length) {
      return next(createError(400, "Roster size mismatch after applying transfers"));
    }

    // Validate max players from the same real-world team
    const teamCounts = new Map();
    for (const r of newRoster) {
      const teamIdStr = r.team ? String(r.team) : null;
      if (!teamIdStr) continue;
      const cur = teamCounts.get(teamIdStr) || 0;
      const nextCount = cur + 1;
      if (nextCount > MAX_FROM_SAME_TEAM) {
        return next(createError(400, `A fantasy team cannot have more than ${MAX_FROM_SAME_TEAM} players from the same real-world team`));
      }
      teamCounts.set(teamIdStr, nextCount);
    }

    // At this point, prepare simplified players array for your validator
    const simplifiedPlayers = newRoster.map((r) => ({ player: String(r.player) }));
    const priceByPlayerId = {};
    for (const entry of newRoster) {
      const pid = String(entry.player);
      if (typeof entry.playerPrice === "number") {
        priceByPlayerId[pid] = entry.playerPrice;
      }
    }

    // Run validation/enrichment (this should return { valid: true, enriched: [...] } or { valid:false, message })
    const validation = await validateAndEnrichSquad(simplifiedPlayers, team.budget, {
      priceByPlayerId,
      skipBudgetValidation: true,
    });
    if (!validation || !validation.valid) {
      const msg = validation && validation.message ? validation.message : "Squad validation failed";
      return next(createError(400, msg));
    }

    // Apply isStarting mapping to enriched entries
    // Build map of playerId -> isStarting from newRoster
    const startingMap = new Map();
    for (const r of newRoster) {
      startingMap.set(String(r.player), !!r.isStarting);
    }

    const enriched = (validation.enriched || []).map((entry) => {
      const pid = String(entry.player);
      const shouldStart = !!startingMap.get(pid);
      // ensure the enriched entry shape accepts isStarting
      return { ...entry, isStarting: shouldStart };
    });

    // Final defensive formation check: ensure starting count is 11 and formation rules satisfied
    const startingCount = enriched.filter((e) => e.isStarting).length;
    if (startingCount !== 11) {
      return next(createError(400, `After transfers, starting XI must have 11 players (found ${startingCount}).`));
    }
    // Optionally re-check positional composition using enriched entries
    const posCounts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const e of enriched) {
      if (!e.isStarting) continue;
      const cat = normalizePositionCategory(e.position || e.playerPosition || e.pos || e.position);
      posCounts[cat] = (posCounts[cat] || 0) + 1;
    }
    if (posCounts.GK !== 1) return next(createError(400, "Starting XI must include exactly 1 GK after transfers"));
    if (posCounts.DEF < 3 || posCounts.DEF > 5) return next(createError(400, "DEF must be between 3 and 5 after transfers"));
    if (posCounts.MID < 3 || posCounts.MID > 5) return next(createError(400, "MID must be between 3 and 5 after transfers"));
    if (posCounts.FWD < 1 || posCounts.FWD > 3) return next(createError(400, "FWD must be between 1 and 3 after transfers"));

    // Replace team.players with enriched roster
    team.players = enriched;

    // Update free transfers used
    if (TRANSFER_LIMITS_ENABLED && !wildcardActive) {
      team.transfers.freeTransfersUsedInGw = (team.transfers.freeTransfersUsedInGw || 0) + numRequested;
    }
    team.transfers.lastResetGw = upcomingGW.number;

    const transferSnapshot = buildLineupSnapshot(
      team,
      getCurrentStartingIds(team),
      team.captain,
      team.viceCaptain,
      false
    );
    saveSnapshotForGw(team, upcomingGW.number, transferSnapshot);

    await team.save();

    // Return populated team so frontend receives populated player objects (and player.team)
    const populated = await FantasyTeam.findById(team._id)
      .populate({
        path: "players.player",
        select: "name position price fantasyStats team teamLogo totalFantasyPoints playerPic",
        populate: { path: "team", select: "name _id" },
      })
      .populate({ path: "user", select: "username email _id" })
      .lean();

    return res.status(200).json({ success: true, data: populated });
  } catch (err) {
    console.error("[makeTransfers] error:", err);
    return next(err);
  }
};



/**
 * Set lineup and captain/vice-captain before deadline.
 * Body: { fantasyTeamId, startingPlayerIds: [playerId... 11 total], captain: playerId, viceCaptain: playerId }
 *
 * Rules:
 * - Starting players must be from team's roster
 * - Exactly 11 starting players (we don't strictly validate formation here beyond counts)
 * - Captain must be among starting players
 */
// controllers/fantasyController.js (Node/Express style)

// controllers/fantasyController.js

/**
 * POST /api/fantasy/lineup  (or whatever route you use)
 * Body: { fantasyTeamId, startingPlayerIds: string[11], captain, viceCaptain?, target? }
 */
export const setLineup = async (req, res, next) => {
  try {
    const userId = req.user && (req.user.id || req.user._id);
    const { fantasyTeamId, startingPlayerIds, captain, viceCaptain, target, powerup, powerups } = req.body;

    // basic validation
    if (!fantasyTeamId) return next(createError(400, "fantasyTeamId required"));
    if (!Array.isArray(startingPlayerIds) || startingPlayerIds.length !== 11)
      return next(createError(400, "startingPlayerIds must be an array of 11 player ids"));
    if (!captain) return next(createError(400, "captain required"));

    // load team
    const team = await FantasyTeam.findById(fantasyTeamId);
    if (!team) return next(createError(404, "Fantasy team not found"));

    // owner check
    if (!userId || String(team.user) !== String(userId)) return next(createError(403, "Not authorized"));

    // roster ids (stringified)
    const rosterIds = (team.players || []).map((p) => {
      // p.player might be an ObjectId or populated object; handle both
      if (!p || typeof p !== "object") return String(p);
      const raw = p.player;
      if (!raw) return "";
      if (typeof raw === "string") return String(raw);
      if (raw._id) return String(raw._id);
      return String(raw);
    }).filter(Boolean);

    // ensure every starting id is in roster
    for (const sid of startingPlayerIds) {
      if (!rosterIds.includes(String(sid))) return next(createError(400, "Starting players must be from your roster"));
    }

    // ensure captain/vice are among starting
    const startingSet = new Set(startingPlayerIds.map(String));
    if (!startingSet.has(String(captain))) return next(createError(400, "Captain must be among starting players"));
    if (viceCaptain && !startingSet.has(String(viceCaptain))) return next(createError(400, "Vice-captain must be among starting players"));

    // determine target GW / default
    let targetGw = null;
    let isDefault = false;
    if (typeof target !== "undefined" && target !== null) {
      if (String(target).toLowerCase() === "default") {
        isDefault = true;
      } else {
        const n = Number(target);
        if (Number.isFinite(n) && n > 0) targetGw = Math.floor(n);
        else return next(createError(400, "target must be 'default' or a valid gameweek number"));
      }
    } else {
      // pick upcoming gameweek by default
      const upcoming = await getUpcomingGameweek(team.competitionId);
      if (!upcoming || !upcoming.number) return next(createError(400, "No active gameweek"));
      targetGw = upcoming.number;
    }

    // if target is upcoming GW, check deadline guard
      const upcomingGW = await getUpcomingGameweek(team.competitionId);
    if (targetGw && upcomingGW && targetGw === upcomingGW.number) {
      if (!upcomingGW.deadline) return next(createError(400, "No active gameweek deadline"));
      const now = new Date();
      if (now >= new Date(upcomingGW.deadline)) return next(createError(403, "Cannot set lineup after deadline for upcoming gameweek"));
    }

    const powerupGw = targetGw || upcomingGW?.number || null;
    const selectedPowerups = parsePowerupSelection(powerups);
    for (const key of parsePowerupSelection(powerup)) selectedPowerups.add(key);
    if (selectedPowerups.size > 0) {
      if (!powerupGw) return next(createError(400, "No valid gameweek found for powerup activation"));
      ensurePowerupsShape(team);
      assertPowerupSelectionAllowed(team, selectedPowerups, powerupGw);
      for (const key of selectedPowerups) {
        activatePowerupForGw(team, key, powerupGw);
      }
      team.markModified("powerups");
    }

    // Build map playerId -> position (use position saved on team.players)
    const posMap = {};
    (team.players || []).forEach((p) => {
      const pid = p && p.player && (typeof p.player === "object" ? String(p.player._id ?? p.player) : String(p.player));
      if (pid) posMap[String(pid)] = (p.position || (p.player && p.player.position) || null);
    });

    // formation validation
    const counts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const sid of startingPlayerIds) {
      const pos = posMap[String(sid)];
      const cat = normalizePositionCategory(pos);
      counts[cat] = (counts[cat] || 0) + 1;
    }
    if (counts.GK !== 1) return next(createError(400, "Starting XI must include exactly 1 GK"));
    if (counts.DEF < 3 || counts.DEF > 5) return next(createError(400, "DEF must be between 3 and 5"));
    if (counts.MID < 3 || counts.MID > 5) return next(createError(400, "MID must be between 3 and 5"));
    if (counts.FWD < 1 || counts.FWD > 3) return next(createError(400, "FWD must be between 1 and 3"));

    // create snapshot
    const snapshot = buildLineupSnapshot(team, startingPlayerIds, captain, viceCaptain, isDefault);

    if (isDefault) {
      team.lineupSnapshots = setMapValue(team.lineupSnapshots, "default", snapshot);
    } else {
      saveSnapshotForGw(team, targetGw, snapshot);
    }
    if (typeof team.markModified === "function") team.markModified("lineupSnapshots");

    // update root-level captain/vice for convenience
    team.captain = String(captain);
    team.viceCaptain = viceCaptain ? String(viceCaptain) : null;

    // update players[].isStarting according to snapshot (bench = not in starting)
    const startingIdsSet = new Set(snapshot.starting.map(String));
    if (Array.isArray(team.players)) {
      team.players.forEach((entry) => {
        const pid = entry && entry.player && (typeof entry.player === "object" ? String(entry.player._id ?? entry.player) : String(entry.player));
        entry.isStarting = pid ? startingIdsSet.has(String(pid)) : false;
      });
    }

    // optionally set effectiveGameweek if it's the upcoming gw
    if (targetGw && (!team.effectiveGameweek || Number(team.effectiveGameweek) !== Number(targetGw))) {
      team.effectiveGameweek = Number(targetGw);
    }

    // persist
    await team.save();

    // return populated team (players.player and nested team populated)
    // adjust fields selected as you wish
    const populated = await FantasyTeam.findById(team._id)
      .populate({
        path: "players.player",
        select: "name position price fantasyStats team teamLogo playerPic",
        populate: { path: "team", select: "name _id" },
      })
      .populate({ path: "user", select: "username email _id" })
      .lean();

    return res.status(200).json({ success: true, data: populated });
  } catch (err) {
    console.error("[setLineup] error:", err);
    return next(err);
  }
}


 
/**
 * Get all fantasy teams (optionally filter by competition or user)
 * Query params: userId?, competitionId?
 */
export const getAllFantasyTeams = async (req, res, next) => {
  try {
    const { userId, competitionId } = req.query;
    // Public fantasy lists default to the active season. Without this, callers
    // that omit competitionId accidentally merge old-season teams and points.
    const selectedCompetitionId = competitionId || (await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).select("_id").lean().exec())?._id;
    if (!selectedCompetitionId) return res.status(200).json({ success: true, data: [] });
    const filter = { competitionId: selectedCompetitionId };
    if (userId) filter.user = userId;
    const teams = await FantasyTeam.find(filter).populate("user", "username email").populate("players.player", "name position team price playerPic").exec();
    // MongoDB does not cascade user deletion into fantasy teams. Exclude
    // orphaned team documents so removed accounts do not remain on standings.
    const visibleTeams = teams.filter((team) => !!team.user);
    visibleTeams.forEach((team) => ensurePowerupsShape(team));
    return res.status(200).json({ success: true, data: visibleTeams });
  } catch (err) {
    console.error("[getAllFantasyTeams] error:", err);
    next(err);
  }
};

/**
 * Get single fantasy team
 */
export const getFantasyTeamById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const team = await FantasyTeam.findById(id).populate("user", "username email").populate("players.player", "name position team price playerPic").exec();
    if (!team || !team.user) return next(createError(404, "Fantasy team not found"));
    ensurePowerupsShape(team);
    return res.status(200).json({ success: true, data: team });
  } catch (err) {
    console.error("[getFantasyTeamById] error:", err);
    next(err);
  }
};
export const getFantasyTeamByLoggedId = async (req, res, next) => {
  try {
    const user = req.user.id
    const competitionId = req.query.competitionId || (await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).lean())?._id;
    let team = await FantasyTeam.findOne({ user, ...(competitionId ? { competitionId } : {}) }).exec();
    // Backfill returning managers when this active season was created before rollover support.
    if (!team && competitionId) {
      const targetCompetition = await Competition.findById(competitionId).select("createdAt").lean().exec();
      const previousCompetition = targetCompetition
        ? await Competition.findOne({ _id: { $ne: competitionId }, createdAt: { $lt: targetCompetition.createdAt } }).sort({ createdAt: -1 }).select("_id").lean().exec()
        : null;
      const previousTeam = previousCompetition
        ? await FantasyTeam.findOne({ user, competitionId: previousCompetition._id }).lean().exec()
        : null;
      if (previousTeam) {
        team = await FantasyTeam.create({
          user, teamName: previousTeam.teamName, teamLogo: previousTeam.teamLogo,
          players: [], budget: 150, points: 0, competitionId,
          captain: null, viceCaptain: null,
          effectiveGameweek: 1,
          transfers: { lastResetGw: 1, freeTransfersUsedInGw: MAX_FREE_TRANSFERS_PER_GW, openingTransfersRemaining: 0, openingTransferWindow: false },
          powerups: { wildcard: { available: true }, benchBoost: { available: true }, tripleCaptain: { available: true } },
          gameweekPoints: {}, matchPoints: {},
          lineupSnapshots: { default: { squad: [], starting: [], captain: null, viceCaptain: null, isDefault: true, setAt: new Date() } },
          lastLineupSetAt: null, createdAt: new Date(),
        });
      }
    }
    if (!team) return next(createError(404, "Fantasy team not found"));
    await team.populate("user", "username email");
    await team.populate("players.player", "name position team price playerPic");
    ensurePowerupsShape(team);
    return res.status(200).json({ success: true, data: team });
  } catch (err) {
    console.error("[getFantasyTeamById] error:", err);
    next(err);
  }
};

/* -----------------------
   Points calculation helpers
   ----------------------- */

/**
 * Calculate points for a single player's performance in a match.
 * Match scoring: starter +2, substitute appearance +1; goals +6/+5/+4
 * by goalkeeper/defender, midfielder, forward; assist +3; MOTM +3;
 * yellow -1, red -3; clean sheet +4 for GK/DEF and +1 for MID.
 * Played players also receive +3 for a win, +2 for a draw, or +1 for a loss.
 * Fantasy team selection applies captain/triple-captain multipliers and
 * controls bench eligibility separately.
 */

/**
 * calculatePlayerMatchPoints
 *
 * - perf: object containing goals, assists, cards, manOfTheMatch, started, subOn
 * - posCategory: "GK"|"DEF"|"MID"|"FWD"
 * - concededGoals: number (uses the established zero default when team data is missing)
 * - started: boolean
 * - subOn: boolean
 * - teamOutcome: "win" | "draw" | "loss" | null (applies only if player played)
 *
 * Returns integer points (rounded)
 */
export function calculatePlayerMatchPoints(perf = {}, posCategory = "MID", concededGoals = 0, started = false, subOn = false, teamOutcome = null) {
  // A player with no recorded start or substitute appearance must score zero,
  // even if an inconsistent match event references them.
  if (!started && !subOn) return 0;

  let pts = 0;

  // Appearance bonus: starter 2, sub-on 1
  if (started) pts += 2;
  else if (subOn) pts += 1;

  // Preserve the established result bonus for every player who appeared.
  if (teamOutcome === "win") pts += 3;
  else if (teamOutcome === "draw") pts += 2;
  else if (teamOutcome === "loss") pts += 1;

  // Goals
  const goals = Number(perf.goals || 0);
  if (goals > 0) {
    if (posCategory === "GK" || posCategory === "DEF") pts += 6 * goals;
    else if (posCategory === "MID") pts += 5 * goals;
    else pts += 4 * goals; // FWD
  }

  // Assists
  pts += 3 * Number(perf.assists || 0);

  // Man of the match
  if (perf.manOfTheMatch) pts += 3;

  // Cards
  pts -= Number(perf.yellowCards || 0);
  if (perf.redCard) pts -= 3;

  // Clean sheet
  if ((started || subOn) && (posCategory === "GK" || posCategory === "DEF") && Number(concededGoals || 0) === 0) pts += 4;
  if ((started || subOn) && posCategory === "MID" && Number(concededGoals || 0) === 0) pts += 1;

  return Math.round(pts);
}

function positionForPlayer(player) {
  const pos = String(player?.position || "").toUpperCase();
  if (pos === "GK") return "GK";
  return normalizePositionCategory(pos);
}

export async function invalidateFantasyGameweekAutoSubs(competitionId, gameweekNumber) {
  if (!competitionId || !gameweekNumber) return false;
  const gameweek = await Gameweek.findOne({ competitionId, number: gameweekNumber }).select("_id").lean().exec();
  if (!gameweek) return false;
  const snapshotPath = `lineupSnapshots.${String(gameweekNumber)}`;
  await Gameweek.updateOne({ _id: gameweek._id }, { $set: { fantasyAutoSubsProcessedAt: null } }).exec();
  await FantasyTeam.updateMany(
    { competitionId },
    { $unset: {
      [`${snapshotPath}.resolvedStarting`]: 1,
      [`${snapshotPath}.resolvedCaptain`]: 1,
      [`${snapshotPath}.resolvedVice`]: 1,
    } },
  ).exec();
  return true;
}

async function applyAutomaticBenchSubs(competitionId, gameweekNumber, session) {
  if (!gameweekNumber) return;
  const gameweek = await bindSession(Gameweek.findOne({ competitionId, number: gameweekNumber }), session).lean().exec();
  if (!gameweek) return;
  const fixtures = await bindSession(Fixture.find({ _id: { $in: gameweek.fixtures } }), session).lean().exec();
  const fixtureSetComplete = fixtures.length === (gameweek.fixtures || []).length && fixtures.every((fixture) => !!fixture.match);
  const matchIds = fixtures.map((f) => f.match).filter(Boolean);
  if (!matchIds.length) {
    if (!fixtureSetComplete) await invalidateFantasyGameweekAutoSubs(competitionId, gameweekNumber);
    return false;
  }
  const matches = await bindSession(Match.find({ _id: { $in: matchIds } }), session).lean().exec();
  if (!fixtureSetComplete || matches.length !== matchIds.length || matches.some((m) => !m.fulltime)) {
    // A reverted or rescheduled fixture makes the gameweek provisional again.
    // Remove its old resolution so it cannot be shown as a final auto-sub XI.
    if (session) {
      const snapshotPath = `lineupSnapshots.${String(gameweekNumber)}`;
      await bindSession(Gameweek.updateOne(
        { _id: gameweek._id },
        { $set: { fantasyAutoSubsProcessedAt: null } },
      ), session).exec();
      await bindSession(FantasyTeam.updateMany(
        { competitionId },
        { $unset: {
          [`${snapshotPath}.resolvedStarting`]: 1,
          [`${snapshotPath}.resolvedCaptain`]: 1,
          [`${snapshotPath}.resolvedVice`]: 1,
        } },
      ), session).exec();
    } else {
      await invalidateFantasyGameweekAutoSubs(competitionId, gameweekNumber);
    }
    return false;
  }

  const played = new Set();
  const markPlayed = (value) => {
    if (value) played.add(String(value?._id || value));
  };
  for (const match of matches) {
    for (const id of [...(match.lineups?.home || []), ...(match.lineups?.away || [])]) markPlayed(id);
    for (const sub of match.substitutions || []) {
      markPlayed(sub.playerIn);
    }
    for (const goal of match.goals || []) for (const id of [goal.scorer, goal.assist, goal.ownBy]) markPlayed(id);
    for (const card of match.cards || []) markPlayed(card.player);
    markPlayed(match.manOftheMatch);
  }
  const stats = await bindSession(Player.find({ "fantasyStats.match": { $in: matchIds } }), session).select("position fantasyStats").lean().exec();
  const playerById = new Map(stats.map((p) => [String(p._id), p]));
  const pointsByMatch = new Map();
  const matchIdSet = new Set(matchIds.map(String));
  for (const p of stats) for (const stat of p.fantasyStats || []) {
    if (!matchIdSet.has(String(stat.match))) continue;
    if (stat.competitionId && String(stat.competitionId) !== String(competitionId)) continue;
    if (stat.gameweek != null && Number(stat.gameweek) !== Number(gameweekNumber)) continue;
    const matchKey = String(stat.match);
    if (!pointsByMatch.has(matchKey)) pointsByMatch.set(matchKey, new Map());
    pointsByMatch.get(matchKey).set(String(p._id), Number(stat.points || 0));
  }

  const fantasyTeams = await bindSession(FantasyTeam.find({ competitionId }), session).exec();
  const fantasyTeamBulkOps = [];
  const matchPointBulkOps = new Map(matches.map((match) => [String(match._id), []]));
  const allSquadIds = fantasyTeams.flatMap((team) => getFantasyTeamGwSnapshot(team, gameweekNumber).squad.map(String));
  const allPlayerDocs = await bindSession(Player.find({ _id: { $in: allSquadIds } }), session).select("position").lean().exec();
  for (const player of allPlayerDocs) if (!playerById.has(String(player._id))) playerById.set(String(player._id), player);
  for (const team of fantasyTeams) {
    if (team.effectiveGameweek && team.effectiveGameweek > gameweekNumber) continue;
    const rawStoredSnapshot = getStoredSnapshotForGw(team, gameweekNumber);
    const storedSnapshot = rawStoredSnapshot?.toObject ? rawStoredSnapshot.toObject() : rawStoredSnapshot;
    const snapshot = getFantasyTeamGwSnapshot(team, gameweekNumber);
    if (snapshot.starting.length !== 11 || snapshot.squad.length !== 15) continue;
    const squad = snapshot.squad.map(String);
    const starters = (storedSnapshot.starting?.length ? storedSnapshot.starting : snapshot.starting).map(String);
    const bench = squad.filter((id) => !starters.includes(id));
    const position = (id) => positionForPlayer(playerById.get(id));
    const counts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
    for (const id of starters) counts[position(id)]++;
    const replacements = new Map();

    for (const outId of starters) {
      if (played.has(outId) || replacements.size >= 4) continue;
      const outCategory = position(outId);
      const candidates = bench.filter((id) => played.has(id) && ![...replacements.values()].includes(id));
      candidates.sort((a, b) => Number(position(b) === outCategory) - Number(position(a) === outCategory));
      const replacement = candidates.find((inId) => {
        const inCategory = position(inId);
        if (outCategory === "GK" || inCategory === "GK") return outCategory === "GK" && inCategory === "GK";
        const next = { ...counts };
        next[outCategory]--;
        next[inCategory]++;
        return next.DEF >= 3 && next.DEF <= 5 && next.MID >= 3 && next.MID <= 5 && next.FWD >= 1 && next.FWD <= 3;
      });
      if (!replacement) continue;
      counts[outCategory]--;
      counts[position(replacement)]++;
      replacements.set(outId, replacement);
    }

    const resolvedStarting = starters.map((id) => replacements.get(id) || id);
    const startingSet = new Set(resolvedStarting);
    const activeSquad = isPowerupActiveForGw(team, "benchBoost", gameweekNumber) ? new Set(squad) : startingSet;
    const originalCaptain = storedSnapshot.captain ? String(storedSnapshot.captain) : snapshot.captain;
    const originalVice = storedSnapshot.viceCaptain ? String(storedSnapshot.viceCaptain) : snapshot.viceCaptain;
    // Keep captaincy roles on the deadline snapshot, but resolve a non-playing
    // captain/vice onto the playing bench player who replaced them. If the
    // captain has no eligible replacement, the vice-captain (or their
    // replacement) inherits the multiplier.
    const resolvedCaptain = originalCaptain && played.has(originalCaptain)
      ? originalCaptain
      : (replacements.get(String(originalCaptain || ""))
        || (originalVice && played.has(originalVice) ? originalVice : null)
        || replacements.get(String(originalVice || ""))
        || originalCaptain);
    const resolvedVice = originalVice && played.has(originalVice)
      ? originalVice
      : (replacements.get(String(originalVice || "")) || originalVice);
    const effectiveCaptain = resolvedCaptain;
    const triple = isPowerupActiveForGw(team, "tripleCaptain", gameweekNumber);
    const matchPoints = typeof team.matchPoints?.entries === "function" ? Object.fromEntries(team.matchPoints.entries()) : { ...(team.matchPoints || {}) };

    for (const match of matches) {
      const contributions = [];
      let total = 0;
      const playerPoints = pointsByMatch.get(String(match._id)) || new Map();
      for (const [playerId, points] of playerPoints) {
        if (!activeSquad.has(playerId)) continue;
        const isCaptain = String(effectiveCaptain || "") === playerId;
        const countedPoints = points * (isCaptain ? (triple ? 3 : 2) : 1);
        total += countedPoints;
        contributions.push({ playerId, points, countedPoints, isStarting: startingSet.has(playerId), isCaptain, isVice: String(resolvedVice || "") === playerId });
      }
      matchPoints[String(match._id)] = { points: total, gameweek: gameweekNumber, contributors: contributions };
      matchPointBulkOps.get(String(match._id)).push({
        updateOne: {
          filter: { _id: match._id },
          update: { $set: { [`fantasyTeamPoints.${String(team._id)}`]: total } },
        },
      });
    }

    team.matchPoints = matchPoints;
    rebuildFantasyTeamTotals(team);
    team.lineupSnapshots = setMapValue(team.lineupSnapshots, gameweekNumber, {
      ...storedSnapshot, squad, resolvedStarting,
      resolvedCaptain: effectiveCaptain ? String(effectiveCaptain) : null,
      resolvedVice: resolvedVice ? String(resolvedVice) : null,
      setAt: new Date(), isDefault: false,
    });
    fantasyTeamBulkOps.push({
      updateOne: {
        filter: { _id: team._id },
        update: {
          $set: {
            matchPoints: mapToPlainObject(team.matchPoints),
            gameweekPoints: mapToPlainObject(team.gameweekPoints),
            points: Number(team.points || 0),
            lineupSnapshots: mapToPlainObject(team.lineupSnapshots),
          },
        },
      },
    });
  }

  const bulkOptions = session ? { session, ordered: true } : { ordered: true };
  if (fantasyTeamBulkOps.length) await FantasyTeam.bulkWrite(fantasyTeamBulkOps, bulkOptions);
  for (const match of matches) {
    const matchOps = matchPointBulkOps.get(String(match._id));
    if (matchOps?.length) await Match.bulkWrite(matchOps, bulkOptions);
  }
  await bindSession(Gameweek.updateOne(
    { _id: gameweek._id },
    { $set: { fantasyAutoSubsProcessedAt: new Date() } },
  ), session).exec();
  return true;
}

// Recovery sweep used by cron: only gameweeks without a completion marker in
// the active competition are considered. Recompute their finished matches,
// then resolve one final time from each deadline snapshot.
export async function reconcilePendingFantasyGameweeks() {
  const activeCompetition = await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).select("_id").lean().exec();
  if (!activeCompetition) return { competitionId: null, gameweeksChecked: 0, gameweeksFinalized: 0, failed: 0 };

  const pendingGameweeks = await Gameweek.find({
    competitionId: activeCompetition._id,
    fantasyAutoSubsProcessedAt: null,
  }).sort({ number: 1 }).lean().exec();
  let gameweeksFinalized = 0;
  let failed = 0;

  for (const gameweek of pendingGameweeks) {
    try {
      const fixtureIds = (gameweek.fixtures || []).map(String);
      if (!fixtureIds.length) continue;
      const fixtures = await Fixture.find({ _id: { $in: fixtureIds } }).select("match").lean().exec();
      if (fixtures.length !== fixtureIds.length || fixtures.some((fixture) => !fixture.match)) continue;
      const matchIds = fixtures.map((fixture) => fixture.match);
      const matches = await Match.find({ _id: { $in: matchIds } }).select("_id fulltime").lean().exec();
      if (matches.length !== matchIds.length || matches.some((match) => !match.fulltime)) continue;

      for (const match of matches) {
        await computePointsForMatch(match._id, { deferAutoSubs: true });
      }
      const finalized = await applyAutomaticBenchSubs(activeCompetition._id, gameweek.number);
      if (finalized) gameweeksFinalized++;
    } catch (error) {
      failed++;
      console.error(`[fantasyAutoSubs] Recovery failed for GW ${gameweek.number}:`, error?.message || error);
    }
  }

  return {
    competitionId: String(activeCompetition._id),
    gameweeksChecked: pendingGameweeks.length,
    gameweeksFinalized,
    failed,
  };
}

/**
 * computePointsForMatch
 *
 * Main job:
 * - compute points for players involved in a Match,
 * - update Player.fantasyStats and Player.totalFantasyPoints,
 * - update FantasyTeam.matchPoints and gameweek totals and overall points,
 * - store lineup snapshot if needed.
 *
 * Returns an object with summary info on success.
 */
export async function computePointsForMatch(matchId, { deferAutoSubs = false } = {}) {
  if (!matchId) throw new Error("matchId required");

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    // Load match (lean) and minimal team population
    const match = await Match.findById(matchId)
      .populate("homeTeam", "_id")
      .populate("awayTeam", "_id")
      .lean()
      .exec();

    if (!match) throw new Error("Match not found: " + matchId);

    // Ensure home/away score are present (your pre-save should compute this)
    const homeScore = Number(match.homeScore ?? 0);
    const awayScore = Number(match.awayScore ?? 0);

    const homeTeamId = match.homeTeam ? String(match.homeTeam._id) : null;
    const awayTeamId = match.awayTeam ? String(match.awayTeam._id) : null;

    // Attribute performance to the club that actually played this fixture.
    // A player's current club can change later, so it must not rewrite the
    // result or clean-sheet points for an earlier match.
    const matchTeamByPlayer = new Map();
    const markMatchTeam = (playerId, teamId) => {
      const playerKey = playerId ? String(playerId?._id || playerId) : null;
      const teamKey = teamId ? String(teamId?._id || teamId) : null;
      if (playerKey && !matchTeamByPlayer.has(playerKey) && (teamKey === homeTeamId || teamKey === awayTeamId)) {
        matchTeamByPlayer.set(playerKey, teamKey);
      }
    };
    for (const playerId of match.lineups?.home || []) markMatchTeam(playerId, homeTeamId);
    for (const playerId of match.lineups?.away || []) markMatchTeam(playerId, awayTeamId);
    for (const sub of match.substitutions || []) {
      markMatchTeam(sub.playerIn, sub.team);
      markMatchTeam(sub.playerOut, sub.team);
    }
    for (const goal of match.goals || []) {
      const goalTeamId = goal.team ? String(goal.team?._id || goal.team) : null;
      markMatchTeam(goal.scorer, goalTeamId);
      markMatchTeam(goal.assist, goalTeamId);
      const ownGoalTeamId = goalTeamId === homeTeamId ? awayTeamId : goalTeamId === awayTeamId ? homeTeamId : null;
      markMatchTeam(goal.ownBy, ownGoalTeamId);
    }
    for (const card of match.cards || []) markMatchTeam(card.player, card.team);

    // Build per-player perf map from match events
    const perfByPlayer = {};
    (match.goals || []).forEach((g) => {
      if (g.scorer) {
        const sid = String(g.scorer);
        perfByPlayer[sid] = perfByPlayer[sid] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
        perfByPlayer[sid].goals += 1;
      }
      if (g.assist) {
        const aid = String(g.assist);
        perfByPlayer[aid] = perfByPlayer[aid] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
        perfByPlayer[aid].assists += 1;
      }
      // ownGoal handling: ownGoal may be recorded using ownBy — leave as is (not credited to scorer)
      if (g.ownBy) {
        const oid = String(g.ownBy);
        perfByPlayer[oid] = perfByPlayer[oid] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
        // own goals are typically penalized or treated specially — we won't add positive goals
      }
    });

    (match.cards || []).forEach((c) => {
      if (!c.player) return;
      const pid = String(c.player);
      perfByPlayer[pid] = perfByPlayer[pid] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      if (String(c.type || "").toLowerCase().includes("yellow")) perfByPlayer[pid].yellowCards += 1;
      if (String(c.type || "").toLowerCase().includes("red")) perfByPlayer[pid].redCard = true;
    });

    if (match.manOftheMatch) {
      const motm = String(match.manOftheMatch);
      perfByPlayer[motm] = perfByPlayer[motm] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      perfByPlayer[motm].manOfTheMatch = true;
    }

    (match.lineups?.home || []).forEach((p) => {
      const id = String(p);
      perfByPlayer[id] = perfByPlayer[id] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      perfByPlayer[id].started = true;
    });
    (match.lineups?.away || []).forEach((p) => {
      const id = String(p);
      perfByPlayer[id] = perfByPlayer[id] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      perfByPlayer[id].started = true;
    });

    (match.substitutions || []).forEach((s) => {
      if (s.playerIn) {
        const id = String(s.playerIn);
        perfByPlayer[id] = perfByPlayer[id] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
        perfByPlayer[id].subOn = true;
      }
      // A playerOut is not proof of appearance by itself: malformed match data
      // can name someone who never started and never came on. A true starter
      // is already marked above, and a substitute who later goes off is already
      // recorded as playerIn earlier in the substitution list.
      if (s.playerOut) {
        const id = String(s.playerOut);
        perfByPlayer[id] = perfByPlayer[id] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      }
    });

    // Recorded match actions prove that a player took part. If an admin forgot
    // to save the lineup/substitution list, do not erase a scorer's or carded
    // player's fantasy contribution by treating that player as a non-appearance.
    for (const perf of Object.values(perfByPlayer)) {
      if (!perf.started && !perf.subOn && (perf.goals || perf.assists || perf.yellowCards || perf.redCard || perf.manOfTheMatch)) {
        perf.subOn = true;
      }
    }

    // Include players scored previously for this match so removed/corrected
    // events are recalculated back to zero rather than left in season totals.
    const previouslyScored = await Player.find({ "fantasyStats.match": match._id }).session(session).select("_id").lean().exec();
    for (const player of previouslyScored) {
      const id = String(player._id);
      perfByPlayer[id] = perfByPlayer[id] || { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
    }
    const playerIds = Object.keys(perfByPlayer);
    // Determine gameweekNumber
    let gameweekNumber = null;
    const fixture = await Fixture.findOne({ match: match._id }).populate("gameweek").lean().exec();
    let fixtureCompetitionId = fixture?.competitionId ? String(fixture.competitionId) : null;
    if (!fixtureCompetitionId && homeTeamId) {
      const homeTeam = await Team.findById(homeTeamId).session(session).select("competitionId").lean().exec();
      fixtureCompetitionId = homeTeam?.competitionId ? String(homeTeam.competitionId) : null;
    }
    if (fixture) {
      if (fixture.gameweek && typeof fixture.gameweek === "object" && fixture.gameweek.number != null) {
        gameweekNumber = Number(fixture.gameweek.number);
      } else if (fixture.gameweek && typeof fixture.gameweek === "string") {
        const gw = await Gameweek.findById(fixture.gameweek).lean().exec();
        if (gw) gameweekNumber = gw.number;
      }
    }
    if (gameweekNumber == null && match.gameweek != null) {
      gameweekNumber = Number(match.gameweek);
    }
    if (gameweekNumber == null) {
      const gwDoc = await Gameweek.findOne({ fixtures: match._id }).lean().exec();
      if (gwDoc) gameweekNumber = gwDoc.number;
    }
    if (gameweekNumber == null && match.date && fixtureCompetitionId) {
      const gwByDate = await Gameweek.findOne({ competitionId: fixtureCompetitionId, deadline: { $gt: new Date(match.date) } }).sort({ number: 1 }).session(session).lean().exec();
      if (gwByDate) gameweekNumber = gwByDate.number;
    }

    // if no players in perf map: update match.gameweek if known and return early
    if (playerIds.length === 0) {
      if (gameweekNumber != null) {
        await Match.updateOne({ _id: match._id }, { $set: { gameweek: gameweekNumber, fantasyProcessed: true } }).session(session).exec();
      }
      await session.commitTransaction();
      session.endSession();
      if (!deferAutoSubs) await applyAutomaticBenchSubs(fixtureCompetitionId, gameweekNumber);
      return { success: true, players: 0, gameweekNumber };
    }

    // load player docs for metadata (position, team)
    const players = await Player.find({ _id: { $in: playerIds } }).populate("team").lean().exec();
    const playerMap = {};
    players.forEach((p) => { playerMap[String(p._id)] = p; });

    // Preserve the established team result points: win +3, draw +2, loss +1.
    const outcomeByTeam = {};
    if (homeTeamId) outcomeByTeam[homeTeamId] = homeScore > awayScore ? "win" : homeScore === awayScore ? "draw" : "loss";
    if (awayTeamId) outcomeByTeam[awayTeamId] = awayScore > homeScore ? "win" : awayScore === homeScore ? "draw" : "loss";

    // compute points per player
    const playerPoints = {};
    for (const pid of playerIds) {
      const perf = perfByPlayer[pid] || {};
      const p = playerMap[pid];
      if (!p) continue;

      // derive position category
      let posCat = "MID";
      const pos = String(p.position || "").toUpperCase();
      if (pos === "GK") posCat = "GK";
      else if (["CB", "LB", "RB", "LWB", "RWB"].some(x => pos.includes(x))) posCat = "DEF";
      else if (["CM", "DM", "AM", "LM", "RM"].some(x => pos.includes(x))) posCat = "MID";
      else if (["ST", "CF", "FW", "LW", "RW"].some(x => pos.includes(x))) posCat = "FWD";

      // conceded goals relative to player's team
      const currentTeamId = p.team ? String(p.team._id ?? p.team) : null;
      const playerTeamId = matchTeamByPlayer.get(pid)
        || (currentTeamId === homeTeamId || currentTeamId === awayTeamId ? currentTeamId : null);
      let conceded = 0;
      if (playerTeamId) {
        if (playerTeamId === homeTeamId) conceded = awayScore;
        else if (playerTeamId === awayTeamId) conceded = homeScore;
      }

      const teamOutcome = playerTeamId ? outcomeByTeam[playerTeamId] ?? null : null;
      const pts = calculatePlayerMatchPoints(perf, posCat, conceded, perf.started, perf.subOn, teamOutcome);
      playerPoints[pid] = pts;
    }

    // Replace this match's prior player score when an official corrects a
    // completed match. Keeping the update idempotent prevents duplicate stats
    // and adjusts season totals by only the score difference.
    const playerBulkOps = [];
    for (const [pid, pts] of Object.entries(playerPoints)) {
      const player = playerMap[pid];
      const previous = (player?.fantasyStats || []).find((stat) => String(stat.match?._id || stat.match) === String(match._id));
      const delta = Number(pts) - Number(previous?.points || 0);
      const update = previous ? {
        $set: {
          "fantasyStats.$.points": Number(pts),
          "fantasyStats.$.gameweek": gameweekNumber,
          "fantasyStats.$.competitionId": fixtureCompetitionId,
        },
        $inc: {
          totalFantasyPoints: delta,
          ...(fixtureCompetitionId ? { [`competitionFantasyPoints.${fixtureCompetitionId}`]: delta } : {}),
        },
      } : {
        $push: { fantasyStats: { match: match._id, gameweek: gameweekNumber, competitionId: fixtureCompetitionId, points: Number(pts) } },
        $inc: {
          totalFantasyPoints: Number(pts),
          ...(fixtureCompetitionId ? { [`competitionFantasyPoints.${fixtureCompetitionId}`]: Number(pts) } : {}),
        },
      };
      playerBulkOps.push({ updateOne: { filter: { _id: new mongoose.Types.ObjectId(pid), ...(previous ? { "fantasyStats.match": match._id } : { "fantasyStats.match": { $ne: match._id } }) }, update } });
    }
    if (playerBulkOps.length > 0) {
      await Player.bulkWrite(playerBulkOps, { session });
    }

    // Load teams broadly because historical gameweek snapshots may include players
    // who are no longer in the team's current roster after later transfers.
    const fTeams = await FantasyTeam.find(fixtureCompetitionId ? { competitionId: fixtureCompetitionId } : { competitionId: null }).session(session).exec();
    const matchFantasyTeamPoints = {};
    const fantasyTeamBulkOps = [];

    for (const ft of fTeams) {
      // skip teams not active for that GW
      if (ft.effectiveGameweek && gameweekNumber && ft.effectiveGameweek > gameweekNumber) continue;
      ensurePowerupsShape(ft);
      const benchBoostActive = isPowerupActiveForGw(ft, "benchBoost", gameweekNumber);
      const tripleCaptainActive = isPowerupActiveForGw(ft, "tripleCaptain", gameweekNumber);

      const gwSnapshot = getFantasyTeamGwSnapshot(ft, gameweekNumber);
      const squadSet = new Set(gwSnapshot.squad.map(String));
      const startingSet = new Set(gwSnapshot.starting.map(String));
      const eligibleSet = benchBoostActive ? squadSet : startingSet;

      const contributors = [];
      let teamTotalForMatch = 0;

      for (const pid of Object.keys(playerPoints)) {
        if (!eligibleSet.has(pid)) continue;

        let pPts = Number(playerPoints[pid] || 0);
        const isCaptain = gwSnapshot.captain && String(gwSnapshot.captain) === pid;
        const isVice = gwSnapshot.viceCaptain && String(gwSnapshot.viceCaptain) === pid;
        if (isCaptain) pPts = pPts * (tripleCaptainActive ? 3 : 2);
        teamTotalForMatch += pPts;
        contributors.push({
          playerId: pid,
          points: Number(playerPoints[pid] || 0),
          countedPoints: pPts,
          isStarting: startingSet.has(pid),
          isCaptain: !!isCaptain,
          isVice: !!isVice,
          benchBoostActive,
          tripleCaptainActive,
        });
      }

      // Save matchPoints entry keyed by match._id
      const matchKey = String(match._id);
      const matchPointEntry = { points: teamTotalForMatch, gameweek: gameweekNumber, contributors };

      if (!ft.matchPoints) ft.matchPoints = {};
      if (typeof ft.matchPoints.set === "function") {
        ft.matchPoints.set(matchKey, matchPointEntry);
      } else {
        ft.matchPoints[matchKey] = matchPointEntry;
      }

      rebuildFantasyTeamTotals(ft);

      // create lineup snapshot for this gameweek if not present and if current starting XI has 11 players
      try {
        if (gameweekNumber != null) {
          const gwKey = String(gameweekNumber);
          const hasSnapshot = (typeof ft.lineupSnapshots?.get === "function")
            ? ft.lineupSnapshots.has(gwKey)
            : (ft.lineupSnapshots && Object.prototype.hasOwnProperty.call(ft.lineupSnapshots, gwKey));

          const currentStarting = getCurrentStartingIds(ft);
          if (!hasSnapshot && currentStarting.length === 11) {
            const snapshot = buildLineupSnapshot(ft, currentStarting, ft.captain, ft.viceCaptain, false);

            if (!ft.lineupSnapshots) ft.lineupSnapshots = {};
            if (typeof ft.lineupSnapshots.set === "function") {
              ft.lineupSnapshots.set(gwKey, snapshot);
            } else {
              ft.lineupSnapshots[gwKey] = snapshot;
            }
          }
        }
      } catch (snapErr) {
        console.warn("snapshot write issue (non-fatal):", snapErr);
      }

      fantasyTeamBulkOps.push({
        updateOne: {
          filter: { _id: ft._id },
          update: {
            $set: {
              matchPoints: mapToPlainObject(ft.matchPoints),
              gameweekPoints: mapToPlainObject(ft.gameweekPoints),
              points: Number(ft.points || 0),
              lineupSnapshots: mapToPlainObject(ft.lineupSnapshots),
            },
          },
        },
      });
      matchFantasyTeamPoints[String(ft._id)] = Number(teamTotalForMatch || 0);
    }
    if (fantasyTeamBulkOps.length) {
      await FantasyTeam.bulkWrite(fantasyTeamBulkOps, { session, ordered: true });
    }

    // Update match doc with fantasy processing info
    const matchUpdate = { fantasyProcessed: true };
    if (gameweekNumber != null) matchUpdate.gameweek = gameweekNumber;
    if (Object.keys(matchFantasyTeamPoints).length > 0) matchUpdate.fantasyTeamPoints = matchFantasyTeamPoints;
    await Match.updateOne({ _id: match._id }, { $set: matchUpdate }).session(session).exec();

    await session.commitTransaction();
    session.endSession();

    // Automatic substitutions touch every completed match and fantasy team in
    // this gameweek. Run them after the match scoring transaction commits so a
    // large gameweek cannot abort the core player/team points transaction.
    if (!deferAutoSubs) await applyAutomaticBenchSubs(fixtureCompetitionId, gameweekNumber);

    return { success: true, playerPointsCount: Object.keys(playerPoints).length, matchFantasyTeamPoints, gameweekNumber };
  } catch (err) {
    try {
      await session.abortTransaction();
      session.endSession();
    } catch (e) {
      // ignore
    }
    console.error("[computePointsForMatch] failed:", err);
    throw err;
  }
}





  export const deleteTeam = async (req, res, next) => {
    try {
      const userId = req.user.id;
      const competitionId = req.query.competitionId || (await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).lean())?._id;
      const deleted = await FantasyTeam.findOneAndDelete({ user: userId, ...(competitionId ? { competitionId } : {}) });
      if (!deleted) return next(createError(404, "Fantasy team not found for this competition"));
      return res.status(200).json({ success: true, message: "Fantasy team deleted" });
    } catch (err) {
      return next(err);
    }
  }
/* -----------------------
   Hook into match update flow
   ----------------------- */

/**
 * Export a helper to be called after match update if fulltime: compute points
 * Use in your existing updateMatch controller: after you set match.fulltime true and save, call:
 *
 *   await computePointsForMatch(match._id)
 *
 * I will not modify your entire updateMatch here, but add the call example in comments.
 */
// controllers/fantasyController.js

/**
 * Helper: normalize position to GK/DEF/MID/FWD
 */

/**
 * Count categories of a players array (expects objects of the playerEntrySchema)
 * returns { GK, DEF, MID, FWD }
 */
 function normalizePosition(pos) {
      const p = (pos || "").toUpperCase();
      if (p === "GK") return "GK";
      if (["CB", "LB", "RB", "LWB", "RWB"].includes(p)) return "DEF";
      if (["CM", "DM", "AM", "LM", "RM"].includes(p)) return "MID";
      if (["ST", "CF", "LW", "RW", "FW"].includes(p)) return "FWD";
      return "MID";
    }
   
function countByCategory(players = []) {
  const counts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  for (const p of players || []) {
    const pos = p.position || (p.player && p.player.position) || "";
    const cat = normalizePosition(pos);
    if (p.isStarting) counts[cat] = (counts[cat] || 0) + 1;
  }
  return counts;
}

/**
 * Validate lineup counts and return error message if invalid, else null
 */
function validateLineupCounts(players) {
  const starting = players.filter((p) => p.isStarting);
  if (starting.length !== 11) return "Starting XI must have exactly 11 players.";
  const counts = countByCategory(players);
  if (counts.GK !== 1) return "Starting XI must have exactly 1 goalkeeper.";
  if (counts.DEF < 3 || counts.DEF > 5) return "Defenders must be between 3 and 5.";
  if (counts.MID < 3 || counts.MID > 5) return "Midfielders must be between 3 and 5.";
  if (counts.FWD < 1 || counts.FWD > 3) return "Forwards must be between 1 and 3.";
  return null;
}

/**
 * POST /api/fantasy/substitute
 * body: { fantasyTeamId, out: <playerIdOut>, in: <playerIdIn> }
 * Auth: req.user.id must be owner of the team
 */
export const substitutePlayers = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { fantasyTeamId, out: outId, in: inId } = req.body;
    if (!fantasyTeamId || !outId || !inId) return res.status(400).json({ message: "fantasyTeamId, out and in are required" });

    // Basic ObjectId validation
    if (!Types.ObjectId.isValid(fantasyTeamId) || !Types.ObjectId.isValid(outId) || !Types.ObjectId.isValid(inId)) {
      return res.status(400).json({ message: "Invalid id(s) provided" });
    }

    const team = await FantasyTeam.findById(fantasyTeamId).exec();
    if (!team) return res.status(404).json({ message: "Fantasy team not found" });

    // Auth: only owner can substitute
    if (!userId || String(team.user) !== String(userId)) {
      return res.status(403).json({ message: "Forbidden: not team owner" });
    }

    // Ensure both players exist in roster
    const outEntry = team.players.find((p) => String(p.player) === String(outId));
    const inEntry = team.players.find((p) => String(p.player) === String(inId));
    if (!outEntry) return res.status(400).json({ message: "Player to remove (out) not found in this team's roster" });
    if (!inEntry) return res.status(400).json({ message: "Player to add (in) not found in this team's roster" });

    // If swapping between an external player (not on roster) you'd handle differently,
    // but per your schema substitution is between roster entries (starter vs bench).

    // Position categories
    const outPos = normalizePosition(outEntry.position || (outEntry.player && outEntry.player.position));
    const inPos = normalizePosition(inEntry.position || (inEntry.player && inEntry.player.position));

    // GK rule: GK can only be swapped with GK
    if (outPos === "GK" || inPos === "GK") {
      if (!(outPos === "GK" && inPos === "GK")) {
        return res.status(400).json({ message: "Goalkeeper may only be substituted with another goalkeeper." });
      }
    }

    // Perform the swap: swap isStarting flags (so we keep roster order/ids intact)
    // If you want to truly swap player docs (IDs) in roster slots instead, change accordingly.
    const newPlayers = team.players.map((p) => {
      const pid = String(p.player);
      if (pid === String(outId)) return { ...p.toObject(), isStarting: false };
      if (pid === String(inId)) return { ...p.toObject(), isStarting: true };
      return p.toObject ? p.toObject() : p;
    });

    // Validate counts after swap
    const vErr = validateLineupCounts(newPlayers);
    if (vErr) return res.status(400).json({ message: vErr });

    // Save results to DB: update players array and lineup snapshot + lastLineupSetAt
    team.players = newPlayers;
    team.lastLineupSetAt = new Date();

    // create a lineup snapshot under "default" — you can change key to a GW number if desired
    const startingIds = newPlayers.filter((p) => p.isStarting).map((p) => String(p.player));
    const snapshot = buildLineupSnapshot(team, startingIds, team.captain, team.viceCaptain, true);
    if (!team.lineupSnapshots) team.lineupSnapshots = new Map();
    team.lineupSnapshots = setMapValue(team.lineupSnapshots, "default", snapshot);
    const upcomingGW = await getUpcomingGameweek(team.competitionId);
    if (upcomingGW?.number) {
      saveSnapshotForGw(team, upcomingGW.number, { ...snapshot, isDefault: false });
    }
    if (typeof team.markModified === "function") team.markModified("lineupSnapshots");

    await team.save();

    // return updated team (lean on client to re-populate player docs if needed)
    return res.json({ message: "Substitution applied", data: team });
  } catch (err) {
    console.error("substitutePlayers error", err);
    return res.status(500).json({ message: "Internal server error" });
  }
};


/**
 * POST /api/fantasy/set-captain
 * body: { fantasyTeamId, captain?: playerId, viceCaptain?: playerId }
 * Auth: req.user.id must be owner
 */
export const setCaptainVice = async (req, res, next) => {
  try {
    const userId = req.user?.id;
    let targetGw = null;
    const { fantasyTeamId, captain, viceCaptain, powerup, powerups } = req.body;
    if (!fantasyTeamId) return res.status(400).json({ message: "fantasyTeamId is required" });
    if (!Types.ObjectId.isValid(fantasyTeamId)) return res.status(400).json({ message: "Invalid team id" });

    const team = await FantasyTeam.findById(fantasyTeamId).exec();
    if (!team) return res.status(404).json({ message: "Fantasy team not found" });

    // Auth
    if (!userId || String(team.user) !== String(userId)) {
      return res.status(403).json({ message: "Forbidden: not team owner" });
    }
    const upcomingGW = await getUpcomingGameweek(team.competitionId);
    if (!upcomingGW || !upcomingGW.number) return next(createError(400, "No active gameweek"));
    targetGw = upcomingGW.number;
    
    

    // if target is upcoming GW, check deadline guard
    if (targetGw && upcomingGW && targetGw === upcomingGW.number) {
      if (!upcomingGW.deadline) return next(createError(400, "No active gameweek deadline"));
      const now = new Date();
      if (now >= new Date(upcomingGW.deadline))  return res.status(400).json({ message: "Cannot Captain after deadline" });
    }

    const selectedPowerups = parsePowerupSelection(powerups);
    for (const key of parsePowerupSelection(powerup)) selectedPowerups.add(key);
    if (selectedPowerups.size > 0) {
      ensurePowerupsShape(team);
      assertPowerupSelectionAllowed(team, selectedPowerups, targetGw);
      for (const key of selectedPowerups) {
        activatePowerupForGw(team, key, targetGw);
      }
      team.markModified("powerups");
    }
    // Collect starting players ids
    const startingIds = team.players.filter((p) => p.isStarting).map((p) => String(p.player));

    // If captain provided -> validate is in starting XI
    if (captain) {
      if (!Types.ObjectId.isValid(captain)) return res.status(400).json({ message: "Invalid captain id" });
      if (!startingIds.includes(String(captain))) {
        return res.status(400).json({ message: "Captain must be one of the starting XI." });
      }
      team.captain = captain;
    }

    if (viceCaptain) {
      if (!Types.ObjectId.isValid(viceCaptain)) return res.status(400).json({ message: "Invalid viceCaptain id" });
      if (!startingIds.includes(String(viceCaptain))) {
        return res.status(400).json({ message: "Vice-captain must be one of the starting XI." });
      }
      team.viceCaptain = viceCaptain;
    }

    team.lastLineupSetAt = new Date();

    // also write snapshots so scoring uses the captain/vice selected for this gameweek
    const snapshot = buildLineupSnapshot(team, startingIds, team.captain, team.viceCaptain, false);
    saveSnapshotForGw(team, targetGw, snapshot);
    team.lineupSnapshots = setMapValue(team.lineupSnapshots, "default", { ...snapshot, isDefault: true });
    if (typeof team.markModified === "function") team.markModified("lineupSnapshots");

    await team.save();

    return res.json({ message: "Captain/vice updated", data: team });
  } catch (err) {
    console.error("setCaptainVice error", err);
    return res.status(500).json({ message: "Internal server error" });
  }
};

export default {
  createFantasyTeam,
  editFantasyTeam,
  makeTransfers,
  setLineup,
  getAllFantasyTeams,
  getFantasyTeamById,
  computePointsForMatch,
};
