import dotenv from "dotenv";
import mongoose from "mongoose";
import Competition from "../models/Competition.js";
import FantasyTeam from "../models/Felteam.js";

dotenv.config();

function argumentValue(prefix) {
  const entry = process.argv.find((arg) => arg.startsWith(`${prefix}=`));
  return entry ? entry.slice(prefix.length + 1) : null;
}

function entriesOf(value) {
  if (!value) return [];
  if (typeof value.entries === "function") return Array.from(value.entries());
  return Object.entries(value);
}

async function main() {
  const requestedCompetitionId = argumentValue("--competition-id");
  if (!process.env.DB_CONNECTION) throw new Error("DB_CONNECTION is missing from the environment.");

  await mongoose.connect(process.env.DB_CONNECTION);
  try {
    const competition = requestedCompetitionId
      ? await Competition.findById(requestedCompetitionId).lean().exec()
      : await Competition.findOne({ isActive: true }).sort({ createdAt: -1 }).lean().exec();
    if (!competition || competition.isActive !== true) {
      throw new Error("A matching active competition is required; historical competitions are not modified.");
    }

    const teams = await FantasyTeam.find({ competitionId: competition._id }).exec();
    const updates = [];
    for (const team of teams) {
      const gameweeks = {};
      for (const [, entry] of entriesOf(team.matchPoints)) {
        const gameweek = Number(entry?.gameweek);
        const points = Number(entry?.points);
        if (!Number.isInteger(gameweek) || gameweek < 1 || !Number.isFinite(points)) continue;
        gameweeks[String(gameweek)] = (gameweeks[String(gameweek)] || 0) + points;
      }
      const total = Object.values(gameweeks).reduce((sum, points) => sum + points, 0);
      const currentGameweeks = Object.fromEntries(entriesOf(team.gameweekPoints));
      const sameGameweeks = JSON.stringify(Object.fromEntries(Object.entries(currentGameweeks).sort(([a], [b]) => Number(a) - Number(b))))
        === JSON.stringify(Object.fromEntries(Object.entries(gameweeks).sort(([a], [b]) => Number(a) - Number(b))));
      if (sameGameweeks && Number(team.points || 0) === total) continue;
      updates.push({
        updateOne: {
          filter: { _id: team._id, competitionId: competition._id },
          update: { $set: { gameweekPoints: gameweeks, points: total } },
        },
      });
    }

    if (updates.length) await FantasyTeam.bulkWrite(updates, { ordered: true });
    console.log(JSON.stringify({
      success: true,
      competition: { id: String(competition._id), name: competition.name },
      teamsScanned: teams.length,
      teamsUpdated: updates.length,
      source: "stored matchPoints entries",
    }, null, 2));
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(async (error) => {
  console.error("[rebuildFantasyCompetitionTotals] failed:", error?.message || error);
  try { await mongoose.disconnect(); } catch {}
  process.exitCode = 1;
});
