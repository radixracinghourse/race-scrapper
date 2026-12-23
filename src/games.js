// games.js — how a runner is called in each game.
import { isDog } from "./greyhounds.js";
import { isDerby, coinSymbol } from "./derby.js";

// "№3" for horses, "Trap 3" for greyhounds, "SOL" in the Crypto Derby.
export const runnerLabel = (race, n) =>
  isDog(race) ? `Trap ${n}` : isDerby(race) ? coinSymbol(n) : `№${n}`;
export const gameIcon = (race) => (isDog(race) ? "🐕" : isDerby(race) ? "🪙" : "🏇");
