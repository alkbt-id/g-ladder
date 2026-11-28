/**
 * The bot on three boards: which KataGo profile plays a rank, the handicap below the weakest bot, how the bot picks
 * a move, the KataGo client. Every board keeps its own scale and its own rank: the same profile plays a different
 * game on 9 × 9 than on 19 × 19.
 */
import { isLegal } from './rules.mjs';

export const sizes = [9, 13, 19];
export const evenKomi = 6.5;
/** Ranks are kept as kyu; 0 and below are dan: 0 is 1 dan, -8 is 9 dan. */
export const rankText = (kyu) => (kyu >= 1 ? `${kyu} кю` : `${1 - kyu} дан`);
/** Without saved games every board's rank starts at 30 kyu. */
export const startKyu = 30;

/** The scale of OGS: rating = 525·e^(rank/23.15), where rank 0 is 30 kyu; win odds by Elo. */
export const eloOfKyu = (kyu) => 525 * Math.exp((30 - kyu) / 23.15);
export const kyuOfElo = (elo) => 30 - 23.15 * Math.log(elo / 525);
const profileName = (kyu) => (kyu < 1 ? `rank_${1 - kyu}d` : `rank_${kyu}k`);

/**
 * A scale measured by the bots against each other (scripts/calibrate.mjs, fitted by scripts/fit.mjs into
 * calibration/<size>/fit.json): Elo over rank_20k at knots every few ranks, keyed by the profile's rank. The fixed
 * point is KataGo's 5 kyu bot, which is 5 kyu here, where the human model has plenty of games to learn from; every
 * other rank is placed from it by the OGS scale, so steps are even. This is a choice: the bots were never measured
 * against people, and their own scale is the truth here.
 */
function measuredScale({ measuredElo, strongestProfile, topKyu = -Infinity }) {
  const measuredKyus = Object.keys(measuredElo).map(Number).sort((a, b) => b - a);
  /** Elo of a profile, on straight lines between the fitted knots. */
  const profileElo = (kyu) => {
    const upper = measuredKyus.findLast((measured) => measured >= kyu);
    const lower = measuredKyus.find((measured) => measured <= kyu);
    if (upper === lower) return measuredElo[upper];
    return measuredElo[upper] + (measuredElo[lower] - measuredElo[upper]) * (upper - kyu) / (upper - lower);
  };
  const anchorKyu = 5;
  /** A profile's rating on the OGS scale. */
  const profileRating = (kyu) => eloOfKyu(anchorKyu) + profileElo(kyu) - profileElo(anchorKyu);
  const profiles = Array.from({ length: 21 - strongestProfile }, (_, index) => 20 - index);
  const botFloorKyu = Math.round(kyuOfElo(profileRating(profiles[0])));
  // One more step up, and the strongest profile would fall short by over half a step.
  const top = profileRating(profiles.at(-1));
  let strongestKyu = botFloorKyu;
  while (strongestKyu > topKyu && eloOfKyu(strongestKyu - 1) - top <= (eloOfKyu(strongestKyu - 1) - eloOfKyu(strongestKyu)) / 2) strongestKyu--;
  return {
    profileElo,
    botFloorKyu,
    strongestKyu,
    /** The weakest bot's rating, for a handicap measured in rating. */
    floorRating: profileRating(profiles[0]),
    /** The profile whose measured strength is closest to the rank on the OGS scale; the weakest bot below it. */
    botFor(kyu) {
      const target = eloOfKyu(Math.min(kyu, botFloorKyu));
      let best = profiles[0];
      for (const profile of profiles) {
        if (Math.abs(profileRating(profile) - target) < Math.abs(profileRating(best) - target)) best = profile;
      }
      return profileName(best);
    },
  };
}

const columns = 'ABCDEFGHJKLMNOPQRST';
export const gtpOf = (point, size) => (point === null ? 'pass' : columns[point % size] + (size - Math.floor(point / size)));
const pointOf = (gtp, size) => (size - Number(gtp.slice(1))) * size + columns.indexOf(gtp[0]);
const halfPoint = (value) => Math.round(value - 0.5) + 0.5;
/** How far a komi is from the usual 0.5 to 6.5. */
const unusual = (komi) => Math.max(0, 0.5 - komi, komi - evenKomi);
/** Stones and komi worth `points` for black over the even game, from KataGo's lead for black with each stone count. */
const handicapByLead = (points, stoneLead, stoneCounts) => {
  if (!points) return { stones: 0, komi: evenKomi };
  const options = stoneCounts.map((stones) => ({ stones, komi: halfPoint(stoneLead[stones] - stoneLead[0] + evenKomi - points) }));
  return options.reduce((best, option) => (unusual(option.komi) < unusual(best.komi) ? option : best));
};
/**
 * The usual handicap ladder below the weakest bot, a stone for every rank: one rank weaker is black with komi 0.5,
 * two ranks two stones, up to nine stones with komi 0.5; past nine stones each rank is a stone's worth more komi.
 */
const stoneLadder = (botFloorKyu, stonePoints) => (kyu) => {
  const ranks = kyu - botFloorKyu;
  if (ranks <= 0) return { stones: 0, komi: evenKomi };
  const stones = ranks === 1 ? 0 : Math.min(9, ranks);
  return { stones, komi: 0.5 - Math.max(0, ranks - 9) * stonePoints };
};
/** Handicap stones as they are usually set: the corners first, the center on odd counts from five, the middles of the sides from six. */
const handicapSets = (corners, sides, middle) => ({
  2: corners.slice(0, 2),
  3: corners.slice(0, 3),
  4: corners,
  5: [...corners, middle],
  6: [...corners, ...sides.slice(0, 2)],
  7: [...corners, ...sides.slice(0, 2), middle],
  8: [...corners, ...sides],
  9: [...corners, ...sides, middle],
});

/**
 * 9 × 9: the profiles sit closer together than their names, so the ranks follow the measured scale; the weakest
 * profile rank_20k stands at 15 kyu, the strongest rank_9d gives 4 dan. The rank goes from 30 kyu to 4 dan.
 * Below 15 kyu black gets the rating the player lacks against the weakest bot in points, 7 for every 100 Elo
 * (from handicap games between profiles, calibration/9/check*.json): two stones when that leaves the komi closer to
 * the usual 0.5 to 6.5, and komi for the rest, down to reverse komi. A third stone gave the weaker bot far less than
 * KataGo's lead says (calibration/9/check-3stones.json), so there are at most two.
 */
const nine = (() => {
  const size = 9;
  const scale = measuredScale({ measuredElo: { 20: 0, 15: 109, 10: 279, 5: 541, 0: 917, [-4]: 1115, [-8]: 1201 }, strongestProfile: -8 });
  const handicapPerElo = 0.0702;
  /** KataGo's lead for black with that many stones, no komi, white to move; 0 is the even game (calibration/9/stones.json). */
  const stoneLead = { 0: 6.1, 2: 16.3 };
  const handicapOf = (points) => handicapByLead(points, stoneLead, [0, 2]);
  const lowestKyu = 30;
  const order = ['G7', 'C3', 'G3', 'C7', 'E5'];
  return {
    size,
    ...scale,
    lowestKyu,
    maxHandicap: order.length,
    handicapStones: (count) => (count < 2 ? [] : order.slice(0, count).map((gtp) => pointOf(gtp, size))),
    handicapFor: (kyu) => (kyu <= scale.botFloorKyu ? handicapOf(0) : handicapOf((scale.floorRating - eloOfKyu(kyu)) * handicapPerElo)),
    handicapOf,
    /** What the gap between two profiles is worth in margin points, by the measurements. */
    profileGapPoints: (weak, strong) => (scale.profileElo(strong) - scale.profileElo(weak)) * handicapPerElo,
    /** A win takes the rank one step up, a loss one step down, from 30 kyu to the strongest. */
    nextKyu: (kyu, won) => Math.min(lowestKyu, Math.max(scale.strongestKyu, kyu + (won ? -1 : 1))),
  };
})();

/**
 * 13 × 13: up to 5 kyu the profiles are close to their names, the weakest rank_20k is 20 kyu; above they are
 * stretched, rank_1d plays about 2–3 dan, so 1 dan, the strongest rank here, gets rank_1k. Below 20 kyu the usual
 * handicap ladder, a stone worth about 12 points (KataGo's lead from 2 to 9 stones, calibration/13/stones.json);
 * down there the rank has no floor.
 */
const thirteen = (() => {
  const size = 13;
  const scale = measuredScale({ measuredElo: { 20: 0, 15: 172, 10: 435, 5: 751, 0: 1262, [-2]: 1351 }, strongestProfile: -2, topKyu: 0 });
  const handicapPerElo = 0.0903;
  /**
   * KataGo's lead for black with that many stones, no komi, white to move (calibration/13/stones.json). Between bots
   * two and three stones hold up; a fourth gave the weaker bot far less than KataGo's lead says
   * (calibration/13/check-20-12-*.json), so bot-against-bot checks use at most three.
   */
  const stoneLead = { 0: 6.4, 2: 19.1, 3: 31.4, 4: 47.1, 5: 57.5, 6: 72.1, 7: 81.7, 8: 94.9, 9: 102.4 };
  const sets = handicapSets(['K10', 'D4', 'K4', 'D10'], ['D7', 'K7', 'G10', 'G4'], 'G7');
  return {
    size,
    ...scale,
    lowestKyu: Infinity,
    maxHandicap: 9,
    handicapStones: (count) => (sets[count] ?? []).map((gtp) => pointOf(gtp, size)),
    handicapFor: stoneLadder(scale.botFloorKyu, 12),
    /** Stones and komi worth `points` for black over the even game, as bot-against-bot checks give it. */
    handicapOf: (points) => handicapByLead(points, stoneLead, [0, 2, 3]),
    profileGapPoints: (weak, strong) => (scale.profileElo(strong) - scale.profileElo(weak)) * handicapPerElo,
    nextKyu: (kyu, won) => Math.max(scale.strongestKyu, kyu + (won ? -1 : 1)),
  };
})();

/**
 * 19 × 19: the human model learned from people's games on this board, the one its profiles are named for, so a
 * rank gets the profile of its own name, from rank_20k to rank_9d. The bots were never measured against people or
 * each other here; their names are the scale. Below 20 kyu the usual handicap ladder, a stone worth about 13 points
 * (KataGo's lead goes from 20 to 110.7 from 2 to 9 stones, calibration/19/stones.json); the rank has no floor.
 */
const nineteen = (() => {
  const size = 19;
  const botFloorKyu = 20;
  const strongestKyu = -8;
  const sets = handicapSets(['Q16', 'D4', 'Q4', 'D16'], ['D10', 'Q10', 'K16', 'K4'], 'K10');
  return {
    size,
    botFloorKyu,
    strongestKyu,
    lowestKyu: Infinity,
    maxHandicap: 9,
    botFor: (kyu) => profileName(Math.max(strongestKyu, Math.min(kyu, botFloorKyu))),
    handicapStones: (count) => (sets[count] ?? []).map((gtp) => pointOf(gtp, size)),
    handicapFor: stoneLadder(botFloorKyu, 13),
    nextKyu: (kyu, won) => Math.max(strongestKyu, kyu + (won ? -1 : 1)),
  };
})();

/** Each board's scale, rank limits and handicap, by its size. */
export const boards = { 9: nine, 13: thirteen, 19: nineteen };

/** The game as KataGo's analysis engine reads it: board size, handicap stones, komi, every move including passes. */
export function enginePosition({ size, stones = [], komi, moves }) {
  const first = stones.length ? 1 : 0;
  return {
    rules: 'japanese',
    komi,
    boardXSize: size,
    boardYSize: size,
    initialStones: stones.map((point) => ['B', gtpOf(point, size)]),
    initialPlayer: first ? 'W' : 'B',
    moves: moves.map((point, index) => [(index + first) % 2 ? 'W' : 'B', gtpOf(point, size)]),
  };
}

/** Sample a legal point from the human policy by its probabilities. */
export function pickHumanMove(policy, position, random = Math.random) {
  const { size } = position;
  const legal = [];
  for (let point = 0; point < size * size; point++) {
    if (policy[point] > 0 && isLegal(position, point)) legal.push(point);
  }
  if (!legal.length) return null;
  let left = random() * legal.reduce((sum, point) => sum + policy[point], 0);
  for (const point of legal) {
    left -= policy[point];
    if (left <= 0) return point;
  }
  return legal.at(-1);
}

/** The bot's move, `null` for a pass: it plays like a person of `profile` and passes when KataGo itself would. */
export async function chooseBotMove(engine, game, position, profile) {
  const answer = await engine.query({
    ...enginePosition(game),
    maxVisits: 64,
    includePolicy: true,
    overrideSettings: { humanSLProfile: profile, ignorePreRootHistory: false },
  });
  if (answer.moveInfos?.[0]?.move === 'pass') return null;
  return pickHumanMove(answer.humanPolicy, position);
}

/** Who owns each point at the end, from -1 (white) to 1 (black), after a search deep enough to settle dead stones. */
export async function finalOwnership(engine, game) {
  const answer = await engine.query({ ...enginePosition(game), maxVisits: 400, includeOwnership: true });
  return answer.ownership;
}

/** KataGo's analysis engine over the backend: one JSON line out, one JSON line back per query. */
export class KataGo {
  #pending = new Map();
  #next = 0;
  constructor(backend) {
    this.backend = backend;
    backend.onEngineLine((line) => this.#receive(line));
    backend.onEngineStop((message) => this.#fail(message));
  }
  #fail(message) {
    for (const entry of this.#pending.values()) entry.reject(new Error(message));
    this.#pending.clear();
  }
  #receive(line) {
    let value;
    try { value = JSON.parse(line); } catch { return; }
    const entry = this.#pending.get(value.id);
    if (!entry || value.warning) return;
    this.#pending.delete(value.id);
    if (value.error) entry.reject(new Error(`KataGo: ${value.error}`));
    else entry.resolve(value);
  }
  query(fields) {
    const id = `q${++this.#next}`;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.backend.sendToEngine(JSON.stringify({ id, ...fields })).catch((error) => {
        this.#pending.delete(id);
        reject(error);
      });
    });
  }
}
