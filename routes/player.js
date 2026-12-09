import express from "express";
import { createPlayer,getAllPlayers,getPlayer,getPlayersByTeam,tempcreatePlayer,deletePlayer, updatePlayer} from "../controllers/player.js";
import { verifyToken } from "../verifyToken.js";

const router = express.Router();

// create
router.post("/", verifyToken, createPlayer);
router.post("/temp", tempcreatePlayer);
//get
router.get("/team/:teamId", getPlayersByTeam);
router.get("/", getAllPlayers);
router.get("/:id", getPlayer);
router.delete("/:id",deletePlayer)
router.put("/:playerId",verifyToken,updatePlayer)

export default router;
