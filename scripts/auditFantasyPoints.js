import dotenv from "dotenv";
import mongoose from "mongoose";
import Match from "../models/Match.js";
import Fixture from "../models/Fixtures.js";
import Gameweek from "../models/Gameweek.js";
import Player from "../models/Player.js";
import FantasyTeam from "../models/Felteam.js";
import Team from "../models/Team.js";
import { calculatePlayerMatchPoints } from "../controllers/fantasy.js";

dotenv.config();

function argValue(name) {
  const arg = process.argv.find((item) => item.startsWith(`${name}=`));
  return arg ? arg.slice(name.length + 1) : null;
}

function toIdString(value) {
  if (!value) return null;
  if (typeof value === "object" && value._id) return String(value._id);
  return String(value);
}

function asNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizePositionCategory(pos) {
  const q = String(pos || "").toUpperCase();
  if (q === "GK") return "GK";
  if (["CB", "LB", "RB", "LWB", "RWB", "DEF", "DF", "WB"].some((x) => q.includes(x))) return "DEF";
  if (["CM", "DM", "AM", "LM", "RM", "MID", "MF"].some((x) => q.includes(x))) return "MID";
  if (["ST", "CF", "LW", "RW", "FW", "FWD", "ATT"].some((x) => q.includes(x))) return "FWD";
  return "MID";
}

// Match the production scorer's original position mapping exactly. Keep the
// broader normalizer above for formation and automatic-substitution rules.
function scoringPositionCategory(pos) {
  let category = "MID";
  const value = String(pos || "").toUpperCase();
  if (value === "GK") category = "GK";
  else if (["CB", "LB", "RB", "LWB", "RWB"].some((item) => value.includes(item))) category = "DEF";
  else if (["CM", "DM", "AM", "LM", "RM"].some((item) => value.includes(item))) category = "MID";
  else if (["ST", "CF", "FW", "LW", "RW"].some((item) => value.includes(item))) category = "FWD";
  return category;
}

function getMapValue(mapLike, key) {
  if (!mapLike) return null;
  if (typeof mapLike.get === "function") return mapLike.get(String(key)) || null;
  return mapLike[String(key)] || null;
}

function mapToObject(mapLike) {
  if (!mapLike) return {};
  if (typeof mapLike.entries === "function") return Object.fromEntries(mapLike.entries());
  return { ...mapLike };
}

function getCurrentSquadIds(teamDoc) {
  return (teamDoc.players || []).map((entry) => toIdString(entry?.player)).filter(Boolean);
}

function getCurrentStartingIds(teamDoc) {
  return (teamDoc.players || [])
    .filter((entry) => !!entry?.isStarting)
    .map((entry) => toIdString(entry?.player))
    .filter(Boolean);
}

function getFantasyTeamGwSnapshot(teamDoc, gameweekNumber) {
  const gwSnapshot = gameweekNumber != null ? getMapValue(teamDoc.lineupSnapshots, String(gameweekNumber)) : null;
  const snapshots = teamDoc.lineupSnapshots && typeof teamDoc.lineupSnapshots.entries === "function"
    ? Array.from(teamDoc.lineupSnapshots.entries())
    : Object.entries(teamDoc.lineupSnapshots || {});
  const previousSnapshot = snapshots
    .filter(([key, value]) => /^\d+$/.test(String(key)) && Number(key) < Number(gameweekNumber) && value)
    .sort(([a], [b]) => Number(b) - Number(a))[0]?.[1];
  const snapshot = gwSnapshot || previousSnapshot || getMapValue(teamDoc.lineupSnapshots, "default") || {};
  const squad = Array.isArray(snapshot.squad) && snapshot.squad.length
    ? snapshot.squad.map(String)
    : getCurrentSquadIds(teamDoc);
  const starting = Array.isArray(snapshot.starting) && snapshot.starting.length
    ? snapshot.starting.map(String)
    : getCurrentStartingIds(teamDoc);

  return {
    squad,
    starting,
    captain: snapshot.captain ? String(snapshot.captain) : (teamDoc.captain ? String(teamDoc.captain) : null),
    viceCaptain: snapshot.viceCaptain ? String(snapshot.viceCaptain) : (teamDoc.viceCaptain ? String(teamDoc.viceCaptain) : null),
  };
}

function isPowerupActiveForGw(teamDoc, powerupKey, gameweekNumber) {
  return Number(teamDoc.powerups?.[powerupKey]?.usedGameweek) === Number(gameweekNumber);
}

function buildPerfByPlayer(match) {
  const blank = () => ({ goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false });
  const perfByPlayer = {};
  const ensure = (id) => {
    const key = String(id);
    perfByPlayer[key] = perfByPlayer[key] || blank();
    return perfByPlayer[key];
  };

  for (const goal of match.goals || []) {
    if (goal.scorer) ensure(goal.scorer).goals += 1;
    if (goal.assist) ensure(goal.assist).assists += 1;
    if (goal.ownBy) ensure(goal.ownBy);
  }
  for (const card of match.cards || []) {
    if (!card.player) continue;
    const perf = ensure(card.player);
    if (String(card.type || "").toLowerCase().includes("yellow")) perf.yellowCards += 1;
    if (String(card.type || "").toLowerCase().includes("red")) perf.redCard = true;
  }
  if (match.manOftheMatch) ensure(match.manOftheMatch).manOfTheMatch = true;
  for (const id of match.lineups?.home || []) ensure(id).started = true;
  for (const id of match.lineups?.away || []) ensure(id).started = true;
  for (const sub of match.substitutions || []) {
    if (sub.playerIn) ensure(sub.playerIn).subOn = true;
  }

  for (const perf of Object.values(perfByPlayer)) {
    if (!perf.started && !perf.subOn && (perf.goals || perf.assists || perf.yellowCards || perf.redCard || perf.manOfTheMatch)) {
      perf.subOn = true;
    }
  }

  return perfByPlayer;
}

async function getMatchContext(match) {
  const fixture = await Fixture.findOne({ match: match._id }).populate("gameweek").lean().exec();
  let gameweek = fixture?.gameweek && typeof fixture.gameweek === "object" ? fixture.gameweek : null;
  if (!gameweek && fixture?.gameweek) gameweek = await Gameweek.findById(fixture.gameweek).lean().exec();
  if (!gameweek && fixture?._id) gameweek = await Gameweek.findOne({ fixtures: fixture._id }).lean().exec();
  let number = gameweek?.number ?? match.gameweek ?? null;
  let competitionId = fixture?.competitionId || gameweek?.competitionId || null;
  const homeTeam = await Team.findById(toIdString(match.homeTeam)).select("competitionId").lean().exec();
  competitionId ||= homeTeam?.competitionId || null;
  if (!gameweek && number != null && competitionId) {
    gameweek = await Gameweek.findOne({ number: Number(number), competitionId }).lean().exec();
  }
  if (number == null && match.date && competitionId) {
    gameweek = await Gameweek.findOne({ competitionId, deadline: { $gt: new Date(match.date) } }).sort({ number: 1 }).lean().exec();
    number = gameweek?.number ?? null;
  }
  return number == null ? null : { number: Number(number), competitionId: competitionId ? String(competitionId) : null, fixture, gameweek };
}

function getSnapshotForGameweek(team, gameweekNumber) {
  const current = getMapValue(team.lineupSnapshots, String(gameweekNumber));
  const all = team.lineupSnapshots && typeof team.lineupSnapshots.entries === "function"
    ? Array.from(team.lineupSnapshots.entries())
    : Object.entries(team.lineupSnapshots || {});
  const previous = all
    .filter(([key, value]) => /^\d+$/.test(String(key)) && Number(key) < Number(gameweekNumber) && value)
    .sort(([a], [b]) => Number(b) - Number(a))[0]?.[1];
  return current || previous || getMapValue(team.lineupSnapshots, "default") || {};
}

function resolveStartingLineup(team, gameweekNumber, played, playerPosition) {
  const stored = getSnapshotForGameweek(team, gameweekNumber);
  const snapshot = getFantasyTeamGwSnapshot(team, gameweekNumber);
  const squad = (stored.squad?.length ? stored.squad : snapshot.squad).map(String);
  const starters = (stored.starting?.length ? stored.starting : snapshot.starting).map(String);
  if (squad.length !== 15 || starters.length !== 11) {
    return {
      squad,
      starters,
      resolvedStarting: starters,
      replacements: new Map(),
      captain: stored.captain ? String(stored.captain) : snapshot.captain,
      viceCaptain: stored.viceCaptain ? String(stored.viceCaptain) : snapshot.viceCaptain,
    };
  }
  const bench = squad.filter((id) => !starters.includes(id));
  const category = (id) => playerPosition.get(id) || "MID";
  const counts = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
  for (const id of starters) counts[category(id)]++;
  const replacements = new Map();
  for (const outId of starters) {
    if (played.has(outId) || replacements.size >= 4) continue;
    const outCategory = category(outId);
    const candidates = bench.filter((id) => played.has(id) && ![...replacements.values()].includes(id));
    candidates.sort((a, b) => Number(category(b) === outCategory) - Number(category(a) === outCategory));
    const replacement = candidates.find((inId) => {
      const inCategory = category(inId);
      if (outCategory === "GK" || inCategory === "GK") return outCategory === "GK" && inCategory === "GK";
      const next = { ...counts };
      next[outCategory]--;
      next[inCategory]++;
      return next.DEF >= 3 && next.DEF <= 5 && next.MID >= 3 && next.MID <= 5 && next.FWD >= 1 && next.FWD <= 3;
    });
    if (!replacement) continue;
    counts[outCategory]--;
    counts[category(replacement)]++;
    replacements.set(outId, replacement);
  }
  const resolvedStarting = starters.map((id) => replacements.get(id) || id);
  const captain = stored.captain ? String(stored.captain) : snapshot.captain;
  const viceCaptain = stored.viceCaptain ? String(stored.viceCaptain) : snapshot.viceCaptain;
  const resolvedCaptain = captain && played.has(captain)
    ? captain
    : (replacements.get(String(captain || ""))
      || (viceCaptain && played.has(viceCaptain) ? viceCaptain : null)
      || replacements.get(String(viceCaptain || ""))
      || captain);
  const resolvedVice = viceCaptain && played.has(viceCaptain)
    ? viceCaptain
    : (replacements.get(String(viceCaptain || "")) || viceCaptain);
  return { squad, starters, resolvedStarting, replacements, captain: resolvedCaptain, viceCaptain: resolvedVice };
}

async function main() {
  const fix = process.argv.includes("--fix");
  const gameweekFilter = argValue("--gameweek");
  const teamFilter = argValue("--team");
  const competitionFilter = argValue("--competition-id");

  await mongoose.connect(process.env.DB_CONNECTION);

  const matchQuery = { fulltime: true };
  if (gameweekFilter) matchQuery.gameweek = Number(gameweekFilter);
  const matches = await Match.find(matchQuery).populate("homeTeam", "_id").populate("awayTeam", "_id").lean().exec();
  const teamQuery = teamFilter ? { _id: teamFilter } : {};
  if (competitionFilter) teamQuery.competitionId = competitionFilter;
  const teams = await FantasyTeam.find(teamQuery).exec();

  const expectedByTeam = new Map();
  const auditedMatchIds = new Set();
  const auditedCompetitionByMatch = new Map();
  const auditedGameweeks = new Set();
  const matchContexts = [];
  const gameweekStateCache = new Map();

  for (const team of teams) {
    expectedByTeam.set(String(team._id), { matchPoints: {}, gameweekPoints: {} });
  }

  for (const match of matches) {
    const context = await getMatchContext(match);
    if (!context || (gameweekFilter && Number(gameweekFilter) !== Number(context.number))) continue;
    if (competitionFilter && String(context.competitionId || "") !== String(competitionFilter)) continue;
    matchContexts.push({ match, ...context });
  }

  const loadGameweekState = async (competitionId, gameweekNumber, knownGameweek) => {
    const cacheKey = `${competitionId || "none"}:${gameweekNumber}`;
    if (gameweekStateCache.has(cacheKey)) return gameweekStateCache.get(cacheKey);
    let gameweek = knownGameweek;
    if (!gameweek && competitionId) gameweek = await Gameweek.findOne({ competitionId, number: gameweekNumber }).lean().exec();
    const fixtureIds = (gameweek?.fixtures || []).map(String);
    const fixtures = fixtureIds.length
      ? await Fixture.find({ _id: { $in: fixtureIds } }).lean().exec()
      : gameweek?._id ? await Fixture.find({ gameweek: gameweek._id }).lean().exec() : [];
    const activeFixtures = fixtures.filter((fixture) => !fixture.bye && fixture.match);
    const matchIds = activeFixtures.map((fixture) => String(fixture.match));
    const gwMatches = matchIds.length ? await Match.find({ _id: { $in: matchIds } }).lean().exec() : [];
    const complete = activeFixtures.length > 0
      && gwMatches.length === activeFixtures.length
      && gwMatches.every((gwMatch) => gwMatch.fulltime);
    const played = new Set();
    const markPlayed = (value) => { if (value) played.add(toIdString(value)); };
    for (const gwMatch of gwMatches) {
      for (const id of [...(gwMatch.lineups?.home || []), ...(gwMatch.lineups?.away || [])]) markPlayed(id);
      for (const sub of gwMatch.substitutions || []) markPlayed(sub.playerIn);
      for (const goal of gwMatch.goals || []) for (const id of [goal.scorer, goal.assist, goal.ownBy]) markPlayed(id);
      for (const card of gwMatch.cards || []) markPlayed(card.player);
      markPlayed(gwMatch.manOftheMatch);
    }
    const state = { complete, played };
    gameweekStateCache.set(cacheKey, state);
    return state;
  };

  const issues = [];
  for (const { match, number: gameweekNumber, competitionId, gameweek } of matchContexts) {
    if (gameweekNumber == null) continue;

    const matchId = String(match._id);
    auditedMatchIds.add(matchId);
    auditedCompetitionByMatch.set(matchId, competitionId);
    const gameweekKey = `${competitionId || "none"}:${gameweekNumber}`;
    auditedGameweeks.add(gameweekKey);

    const homeTeamId = toIdString(match.homeTeam);
    const awayTeamId = toIdString(match.awayTeam);
    const homeScore = asNumber(match.homeScore);
    const awayScore = asNumber(match.awayScore);
    const matchTeamByPlayer = new Map();
    const markMatchTeam = (playerId, teamId) => {
      const playerKey = toIdString(playerId);
      const teamKey = toIdString(teamId);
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
      const goalTeamId = toIdString(goal.team);
      markMatchTeam(goal.scorer, goalTeamId);
      markMatchTeam(goal.assist, goalTeamId);
      const ownGoalTeamId = goalTeamId === homeTeamId ? awayTeamId : goalTeamId === awayTeamId ? homeTeamId : null;
      markMatchTeam(goal.ownBy, ownGoalTeamId);
    }
    for (const card of match.cards || []) markMatchTeam(card.player, card.team);
    const outcomeByTeam = {};
    if (homeTeamId) outcomeByTeam[homeTeamId] = homeScore > awayScore ? "win" : homeScore === awayScore ? "draw" : "loss";
    if (awayTeamId) outcomeByTeam[awayTeamId] = awayScore > homeScore ? "win" : awayScore === homeScore ? "draw" : "loss";

    const perfByPlayer = buildPerfByPlayer(match);
    const playersWithStoredMatchStats = await Player.find({ "fantasyStats.match": match._id })
      .select("name fantasyStats")
      .lean()
      .exec();
    // Production recalculation writes removed/corrected prior stats back to 0.
    // Include those previously-scored players in the replay so zero-valued
    // contributors are compared consistently too.
    for (const player of playersWithStoredMatchStats) {
      const playerId = String(player._id);
      if (!perfByPlayer[playerId]) {
        perfByPlayer[playerId] = { goals: 0, assists: 0, yellowCards: 0, redCard: false, manOfTheMatch: false, started: false, subOn: false };
      }
    }
    const playerIds = Object.keys(perfByPlayer);
    const playerDocs = await Player.find({ _id: { $in: playerIds } }).populate("team").lean().exec();
    const playerMap = Object.fromEntries(playerDocs.map((player) => [String(player._id), player]));
    for (const player of playersWithStoredMatchStats) {
      const matchingStats = (player.fantasyStats || []).filter((stat) => toIdString(stat.match) === matchId);
      const playerId = String(player._id);
      if (matchingStats.length > 1) {
        issues.push({ teamId: null, type: "duplicate-player-match-stat", matchId, playerId, rows: matchingStats.length });
      }
      const performance = perfByPlayer[playerId];
      if (asNumber(matchingStats[0]?.points) !== 0 && !performance?.started && !performance?.subOn) {
        issues.push({ teamId: null, type: "unplayed-player-stat", matchId, playerId, points: asNumber(matchingStats[0]?.points) });
      }
    }

    const playerPoints = {};
    for (const pid of playerIds) {
      const player = playerMap[pid];
      if (!player) continue;
      const perf = perfByPlayer[pid] || {};
      const currentTeamId = toIdString(player.team);
      const playerTeamId = matchTeamByPlayer.get(pid)
        || (currentTeamId === homeTeamId || currentTeamId === awayTeamId ? currentTeamId : null);
      let conceded = 0;
      if (playerTeamId) {
        if (playerTeamId === homeTeamId) conceded = awayScore;
        else if (playerTeamId === awayTeamId) conceded = homeScore;
      }
      const teamOutcome = playerTeamId ? outcomeByTeam[playerTeamId] ?? null : null;
      playerPoints[pid] = calculatePlayerMatchPoints(
        perf,
        scoringPositionCategory(player.position),
        conceded,
        perf.started,
        perf.subOn,
        teamOutcome
      );
    }

    const gameweekState = await loadGameweekState(competitionId, gameweekNumber, gameweek);
    const eligibleTeams = teams.filter((team) => competitionId
      ? toIdString(team.competitionId) === competitionId
      : !team.competitionId);
    const squadPlayerIds = eligibleTeams.flatMap((team) => getSnapshotForGameweek(team, gameweekNumber).squad?.length
      ? getSnapshotForGameweek(team, gameweekNumber).squad.map(String)
      : getFantasyTeamGwSnapshot(team, gameweekNumber).squad);
    const squadPlayers = squadPlayerIds.length ? await Player.find({ _id: { $in: squadPlayerIds } }).select("position").lean().exec() : [];
    const playerPosition = new Map(squadPlayers.map((player) => [String(player._id), normalizePositionCategory(player.position)]));

    for (const team of eligibleTeams) {
      if (team.effectiveGameweek && Number(team.effectiveGameweek) > Number(gameweekNumber)) continue;

      const benchBoostActive = isPowerupActiveForGw(team, "benchBoost", gameweekNumber);
      const tripleCaptainActive = isPowerupActiveForGw(team, "tripleCaptain", gameweekNumber);
      const snapshot = getFantasyTeamGwSnapshot(team, gameweekNumber);
      const stored = getSnapshotForGameweek(team, gameweekNumber);
      const resolved = gameweekState.complete
        ? resolveStartingLineup(team, gameweekNumber, gameweekState.played, playerPosition)
        : {
            squad: snapshot.squad.map(String),
            starters: (stored.starting?.length ? stored.starting : snapshot.starting).map(String),
            resolvedStarting: (stored.starting?.length ? stored.starting : snapshot.starting).map(String),
            captain: stored.captain ? String(stored.captain) : snapshot.captain,
            viceCaptain: stored.viceCaptain ? String(stored.viceCaptain) : snapshot.viceCaptain,
          };
      const startingSet = new Set(resolved.resolvedStarting);
      const eligibleSet = benchBoostActive ? new Set(resolved.squad) : startingSet;

      let total = 0;
      const contributors = [];
      for (const [pid, basePoints] of Object.entries(playerPoints)) {
        if (!eligibleSet.has(pid)) continue;
        const isCaptain = resolved.captain && String(resolved.captain) === pid;
        const isVice = resolved.viceCaptain && String(resolved.viceCaptain) === pid;
        const countedPoints = isCaptain ? asNumber(basePoints) * (tripleCaptainActive ? 3 : 2) : asNumber(basePoints);
        total += countedPoints;
        contributors.push({
          playerId: pid,
          points: asNumber(basePoints),
          countedPoints,
          isStarting: startingSet.has(pid),
          isCaptain: !!isCaptain,
          isVice: !!isVice,
          benchBoostActive,
          tripleCaptainActive,
        });
      }

      const expected = expectedByTeam.get(String(team._id));
      expected.matchPoints[matchId] = { points: total, gameweek: gameweekNumber, contributors };
      const gwPointsKey = gameweekKey;
      expected.gameweekPoints[gwPointsKey] = asNumber(expected.gameweekPoints[gwPointsKey]) + total;
    }
  }

  for (const team of teams) {
    const teamId = String(team._id);
    const expected = expectedByTeam.get(teamId);
    const actualMatchPoints = mapToObject(team.matchPoints);
    const actualGameweekPoints = mapToObject(team.gameweekPoints);

    for (const matchId of auditedMatchIds) {
      const matchCompetitionId = auditedCompetitionByMatch.get(matchId);
      const teamCompetitionId = toIdString(team.competitionId);
      if ((matchCompetitionId && teamCompetitionId !== matchCompetitionId) || (!matchCompetitionId && teamCompetitionId)) continue;
      const actual = actualMatchPoints[matchId]?.points;
      const expectedMatch = expected.matchPoints[matchId]?.points;
      if (asNumber(actual) !== asNumber(expectedMatch)) {
        issues.push({ teamId, type: "match", matchId, actual: asNumber(actual), expected: asNumber(expectedMatch) });
      }
      const actualEntry = actualMatchPoints[matchId];
      if (Array.isArray(actualEntry?.contributors)) {
        const contributionTotal = actualEntry.contributors.reduce((sum, contribution) =>
          sum + asNumber(contribution?.countedPoints ?? contribution?.points), 0);
        if (contributionTotal !== asNumber(actualEntry.points)) {
          issues.push({ teamId, type: "contributor-sum", matchId, storedTotal: asNumber(actualEntry.points), contributionTotal });
        }
        const expectedContributors = new Map((expected.matchPoints[matchId]?.contributors || [])
          .map((contribution) => [toIdString(contribution.playerId), contribution]));
        const actualContributors = new Map(actualEntry.contributors
          .map((contribution) => [toIdString(contribution.playerId), contribution]));
        for (const playerId of new Set([...expectedContributors.keys(), ...actualContributors.keys()])) {
          const expectedPlayer = expectedContributors.get(playerId);
          const actualPlayer = actualContributors.get(playerId);
          if (!expectedPlayer || !actualPlayer
            || asNumber(actualPlayer.countedPoints ?? actualPlayer.points) !== asNumber(expectedPlayer.countedPoints)
            || asNumber(actualPlayer.points) !== asNumber(expectedPlayer.points)) {
            issues.push({
              teamId,
              type: "player-contribution",
              matchId,
              playerId,
              actual: actualPlayer ? { points: asNumber(actualPlayer.points), countedPoints: asNumber(actualPlayer.countedPoints ?? actualPlayer.points) } : null,
              expected: expectedPlayer ? { points: asNumber(expectedPlayer.points), countedPoints: asNumber(expectedPlayer.countedPoints) } : null,
            });
          }
        }
      }
    }

    for (const gwKey of auditedGameweeks) {
      const [competitionKey, gw] = gwKey.split(":");
      const teamCompetitionId = toIdString(team.competitionId);
      if ((competitionKey !== "none" && teamCompetitionId !== competitionKey) || (competitionKey === "none" && teamCompetitionId)) continue;
      const actual = actualGameweekPoints[gw];
      const expectedGw = expected.gameweekPoints[gwKey];
      if (asNumber(actual) !== asNumber(expectedGw)) {
        issues.push({ teamId, type: "gameweek", gameweek: gw, actual: asNumber(actual), expected: asNumber(expectedGw) });
      }
    }

    const matchPointsByGw = {};
    for (const entry of Object.values(actualMatchPoints)) {
      if (entry?.gameweek == null) continue;
      const key = String(entry.gameweek);
      matchPointsByGw[key] = asNumber(matchPointsByGw[key]) + asNumber(entry.points);
    }
    for (const gwKey of auditedGameweeks) {
      const [competitionKey, gw] = gwKey.split(":");
      const teamCompetitionId = toIdString(team.competitionId);
      if ((competitionKey !== "none" && teamCompetitionId !== competitionKey) || (competitionKey === "none" && teamCompetitionId)) continue;
      if (asNumber(actualGameweekPoints[gw]) !== asNumber(matchPointsByGw[gw])) {
        issues.push({ teamId, type: "gameweek-match-sum", gameweek: gw, gameweekTotal: asNumber(actualGameweekPoints[gw]), matchSum: asNumber(matchPointsByGw[gw]) });
      }
    }
    const sumOfGameweeks = Object.values(actualGameweekPoints).reduce((sum, value) => sum + asNumber(value), 0);
    if (asNumber(team.points) !== sumOfGameweeks) {
      issues.push({ teamId, type: "season-total", storedTotal: asNumber(team.points), gameweekSum: sumOfGameweeks });
    }

    if (fix) {
      const nextMatchPoints = { ...actualMatchPoints };
      for (const matchId of auditedMatchIds) {
        const matchCompetitionId = auditedCompetitionByMatch.get(matchId);
        const teamCompetitionId = toIdString(team.competitionId);
        if ((matchCompetitionId && teamCompetitionId !== matchCompetitionId) || (!matchCompetitionId && teamCompetitionId)) continue;
        if (expected.matchPoints[matchId]) nextMatchPoints[matchId] = expected.matchPoints[matchId];
        else delete nextMatchPoints[matchId];
      }

      const nextGameweekPoints = {};
      for (const value of Object.values(nextMatchPoints)) {
        if (value?.gameweek == null) continue;
        const key = String(value.gameweek);
        nextGameweekPoints[key] = asNumber(nextGameweekPoints[key]) + asNumber(value.points);
      }

      team.matchPoints = nextMatchPoints;
      team.gameweekPoints = nextGameweekPoints;
      team.points = Object.values(nextGameweekPoints).reduce((sum, value) => sum + asNumber(value), 0);
      team.markModified("matchPoints");
      team.markModified("gameweekPoints");
      await team.save();
    }
  }

  const issueCountsByType = issues.reduce((counts, issue) => {
    counts[issue.type] = (counts[issue.type] || 0) + 1;
    return counts;
  }, {});
  console.log(JSON.stringify({
    success: true,
    fixed: fix,
    matchesAudited: auditedMatchIds.size,
    teamsAudited: teams.length,
    issueCount: issues.length,
    issueCountsByType,
    issues: issues.slice(0, 50),
    truncated: issues.length > 50,
  }, null, 2));

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error("[auditFantasyPoints] failed:", error);
  try {
    await mongoose.disconnect();
  } catch {}
  process.exit(1);
});
