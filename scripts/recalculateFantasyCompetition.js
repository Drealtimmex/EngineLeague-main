import dotenv from "dotenv";
import mongoose from "mongoose";
import Competition from "../models/Competition.js";
import Fixture from "../models/Fixtures.js";
import Match from "../models/Match.js";
import { computePointsForMatch } from "../controllers/fantasy.js";

dotenv.config();

function argumentValue(prefix) {
  const entry = process.argv.find((arg) => arg.startsWith(`${prefix}=`));
  return entry ? entry.slice(prefix.length + 1) : null;
}

function idOf(value) {
  if (!value) return null;
  return String(value?._id || value);
}

async function main() {
  const apply = process.argv.includes("--apply");
  const requestedCompetitionId = argumentValue("--competition-id");
  const connectionString = process.env.DB_CONNECTION;
  if (!connectionString) throw new Error("DB_CONNECTION is missing from the environment.");

  await mongoose.connect(connectionString);
  try {
    const competition = requestedCompetitionId
      ? await Competition.findById(requestedCompetitionId).lean().exec()
      : await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).lean().exec();
    if (!competition) throw new Error("No matching active competition was found.");
    if (!requestedCompetitionId && competition.isActive !== true) {
      throw new Error("The selected competition is not active; no matches were changed.");
    }
    if (requestedCompetitionId && competition.isActive !== true) {
      throw new Error("The requested competition is not active; refusing to recalculate historical seasons.");
    }

    const fixtures = await Fixture.find({
      competitionId: competition._id,
      bye: { $ne: true },
      match: { $ne: null },
    })
      .populate({ path: "gameweek", select: "number" })
      .lean()
      .exec();
    const matchIds = [...new Set(fixtures.map((fixture) => idOf(fixture.match)).filter(Boolean))];
    const matches = matchIds.length
      ? await Match.find({ _id: { $in: matchIds } }).select("_id fulltime date gameweek").lean().exec()
      : [];
    const matchById = new Map(matches.map((match) => [String(match._id), match]));
    const rows = fixtures
      .map((fixture) => ({ fixture, match: matchById.get(idOf(fixture.match)) }))
      .filter((row) => row.match)
      .sort((a, b) => {
        const gwA = Number(a.fixture.gameweek?.number ?? a.match.gameweek ?? Number.MAX_SAFE_INTEGER);
        const gwB = Number(b.fixture.gameweek?.number ?? b.match.gameweek ?? Number.MAX_SAFE_INTEGER);
        return gwA - gwB || new Date(a.match.date || 0) - new Date(b.match.date || 0);
      });

    const uniqueRows = [...new Map(rows.map((row) => [String(row.match._id), row])).values()];
    const completedRows = uniqueRows.filter(({ match }) => match.fulltime === true);
    const pendingRows = uniqueRows.filter(({ match }) => match.fulltime !== true);
    const gameweekCounts = {};
    for (const { fixture, match } of completedRows) {
      const number = fixture.gameweek?.number ?? match.gameweek ?? "unassigned";
      gameweekCounts[number] = (gameweekCounts[number] || 0) + 1;
    }

    console.log(JSON.stringify({
      mode: apply ? "apply" : "preview",
      competition: { id: String(competition._id), name: competition.name, season: competition.season },
      fixturesFound: uniqueRows.length,
      fulltimeMatchesToRecalculate: completedRows.length,
      notFulltimeSkipped: pendingRows.length,
      fulltimeMatchesByGameweek: gameweekCounts,
    }, null, 2));

    if (!apply) {
      console.log("Preview only. Re-run with --apply to recalculate these full-time matches.");
      return;
    }

    let succeeded = 0;
    let skippedAfterPreview = 0;
    const failures = [];
    for (const { match: previewMatch } of completedRows) {
      const match = await Match.findById(previewMatch._id).select("_id fulltime").lean().exec();
      if (!match || match.fulltime !== true) {
        skippedAfterPreview++;
        continue;
      }
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await computePointsForMatch(match._id);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const transient = error?.code === 251
            || error?.errorLabels?.includes?.("TransientTransactionError")
            || error?.hasErrorLabel?.("TransientTransactionError");
          if (!transient || attempt === 3) break;
          const delayMs = attempt * 750;
          console.warn(`Transient transaction error for ${match._id}; retry ${attempt + 1}/3 in ${delayMs}ms.`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
      if (lastError) {
        failures.push({ matchId: String(match._id), error: lastError?.message || String(lastError) });
        console.error(`Failed ${match._id}: ${lastError?.message || lastError}`);
      } else {
        succeeded++;
        console.log(`Recalculated ${match._id}`);
      }
    }

    console.log(JSON.stringify({
      result: failures.length ? "completed-with-errors" : "completed",
      competitionId: String(competition._id),
      recalculated: succeeded,
      skippedAfterPreview,
      failed: failures.length,
      failures,
    }, null, 2));
    if (failures.length) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(async (error) => {
  console.error("[recalculateFantasyCompetition] failed:", error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exitCode = 1;
});
