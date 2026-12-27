// 鍛錬ガイドの計算。自玉のまわりの利き・受けの重なり・取り合い・桂打ちの条件を調べる。
//
// 数え方の約束:
//   - 利きは盤に出している数字と同じ数え方（attack-map.js）。玉の利きも1つと数える。
//   - マスに駒があれば、その駒の側に 0.5 を足す。
//   - 1枚の駒が2つのマスに「同時に利かせられる」のは、どちらへ動いた後も、もう片方に利きが残るとき。
//     例: 金の「前」と「左前」は同時に利く。「左」と「右」は、片方へ動くともう片方の利きが外れる。
//   - 相手の飛び駒と自玉の間に1枚だけある自駒は動けないので、その駒の利きは数えない。
//
// DOM もエンジンも使わない。画面は drill-view.js が受け持つ。

import { attackSources, canMoveTo } from "./attack-map.js";
import { squareToEngine } from "./coords.js";
import { shogiMoveText } from "./move-text.js";
import { applyMove } from "./moves.js";
import { boardIndex } from "./state.js";

/** 盤上のガイドの種類。[値, 画面に出す名前] */
export const GUIDE_TYPES = [
  ["auto", "文章から自動で選ぶ"],
  ["none", "なし（文章だけ）"],
  ["count", "玉のまわりの利きを数える"],
  ["overload", "各駒が同時に利かせられるマス"],
  ["exchange", "0.5差で勝つマスの取り合い"],
  ["losing", "利きで負けているマス"],
  ["knight", "桂打ちから詰むか"],
];

const GUIDE_NAMES = new Set(GUIDE_TYPES.map(([type]) => type));

/**
 * 項目に使う盤上のガイド。選んでいなければ文章から決める。
 * @param {{text: string, guide?: string}} item
 * @returns {"none"|"count"|"overload"|"exchange"|"losing"|"knight"}
 */
export function guideOf(item) {
  const chosen = item?.guide;
  if (chosen && chosen !== "auto" && GUIDE_NAMES.has(chosen)) return chosen;
  const text = String(item?.text ?? "");
  if (/桂/.test(text) && /詰/.test(text)) return "knight";
  if (!/利き/.test(text)) return "none";
  if (/清算|取り合い/.test(text)) return "exchange";
  if (/同時/.test(text)) return "overload";
  if (/負け/.test(text)) return "losing";
  if (/数え/.test(text) && /隣接|まわり|周り/.test(text)) return "count";
  return "none";
}

const opponentOf = (side) => (side === "w" ? "b" : "w");
const columnOf = (index) => 9 - (index % 9);
const rankOf = (index) => Math.floor(index / 9) + 1;
const engineSquare = (index) => squareToEngine(columnOf(index), rankOf(index));
const canReach = (position, from, to) =>
  canMoveTo(position, columnOf(from), rankOf(from), columnOf(to), rankOf(to));

function squaresOf(position, side) {
  const found = [];
  position.board.forEach((piece, index) => {
    if (piece && piece.owner === side) found.push(index);
  });
  return found;
}

/** 自玉のマス。無ければ -1。 */
export function kingSquare(position, side) {
  return position.board.findIndex((piece) => piece && piece.type === "K" && piece.owner === side);
}

/** 玉に隣り合うマス（盤の中だけ）。左上から順に並べる。 */
export function neighborSquares(index) {
  const found = [];
  for (let rank = rankOf(index) - 1; rank <= rankOf(index) + 1; rank += 1) {
    for (let column = columnOf(index) + 1; column >= columnOf(index) - 1; column -= 1) {
      if (rank < 1 || rank > 9 || column < 1 || column > 9) continue;
      const square = boardIndex(column, rank);
      if (square !== index) found.push(square);
    }
  }
  return found;
}

/** 相手の飛び駒と自玉の間に1枚だけあって、動けない自駒。 */
export function pinnedSquares(position, side) {
  const king = kingSquare(position, side);
  if (king === -1) return [];
  const sliders = squaresOf(position, opponentOf(side)).filter((index) =>
    ["R", "B", "L"].includes(position.board[index].type),
  );
  return squaresOf(position, side).filter((index) => {
    if (index === king) return false;
    // その駒を外すと玉に利きが通るなら、その駒が1枚で止めている
    const board = position.board.slice();
    board[index] = null;
    const without = { ...position, board };
    return sliders.some((from) => !canReach(position, from, king) && canReach(without, from, king));
  });
}

/**
 * 自玉のまわりの各マスについて、互いの利きを数える。
 * @returns {{index: number, mine: number[], opp: number[], piece: object|null,
 *   mineScore: number, oppScore: number, diff: number}[]}
 *   mine / opp は利かせている駒のマス。diff が正なら自分の勝ち
 */
export function neighborReports(position, side) {
  const king = kingSquare(position, side);
  if (king === -1) return [];
  const sources = attackSources(position);
  const pinned = new Set(pinnedSquares(position, side));
  return neighborSquares(king).map((index) => {
    const mine = sources[side][index].filter((from) => !pinned.has(from));
    const opp = sources[opponentOf(side)][index];
    const piece = position.board[index];
    const mineScore = mine.length + (piece?.owner === side ? 0.5 : 0);
    const oppScore = opp.length + (piece && piece.owner !== side ? 0.5 : 0);
    return { index, mine, opp, piece, mineScore, oppScore, diff: mineScore - oppScore };
  });
}

/** from の駒が a へ動いた後も、b に利いているか。 */
function stillCovers(position, from, a, b) {
  const board = position.board.slice();
  board[a] = board[from];
  board[from] = null;
  return attackSources({ ...position, board })[position.board[from].owner][b].includes(a);
}

/**
 * 選んだマスのうち、1枚の駒では同時に利かせられない組。
 * @returns {{moved: number, lost: number}[]} moved へ動くと lost の利きが外れる
 */
export function coverConflicts(position, from, squares) {
  const conflicts = [];
  for (const moved of squares) {
    for (const lost of squares) {
      if (moved !== lost && !stillCovers(position, from, moved, lost)) conflicts.push({ moved, lost });
    }
  }
  return conflicts;
}

/** 同時に利かせられるマスの組（これ以上マスを足せないものだけ。多い順）。 */
export function coverSets(position, from, squares) {
  const conflicts = coverConflicts(position, from, squares);
  const clash = (a, b) =>
    conflicts.some(({ moved, lost }) => (moved === a && lost === b) || (moved === b && lost === a));
  let sets = [[]];
  for (const square of squares) {
    sets = sets.concat(sets.filter((set) => !set.some((other) => clash(other, square))).map((set) => [...set, square]));
  }
  return sets
    .filter((set) => set.length > 0)
    .filter((set) => !squares.some((square) => !set.includes(square) && !set.some((other) => clash(other, square))))
    .sort((a, b) => b.length - a.length);
}

/**
 * 相手の利きがあるマスに利いている自駒（玉は除く）と、同時に利かせられるマスの組。
 * sets が2つ以上なら、どの組に利かせる前提にするかを決める必要がある。
 * @returns {{index: number, squares: number[], sets: number[][]}[]}
 */
export function coveringPieces(reports, position, side) {
  const contested = reports.filter((report) => report.opp.length > 0);
  return squaresOf(position, side)
    .filter((index) => position.board[index].type !== "K")
    .map((index) => {
      const squares = contested.filter((report) => report.mine.includes(index)).map((report) => report.index);
      return { index, squares, sets: coverSets(position, index, squares) };
    })
    .filter(({ squares }) => squares.length > 0);
}

/**
 * 決める必要のある駒に、負けるマスが少なくなる組を割り当てる。
 * 1枚ずつ、ほかの駒をそのままにして一番よい組へ替えていく（変わらなくなるまで）。
 * @returns {Map<number, number[]>} 駒のマス → 利かせるマス
 */
export function defaultAssignments(reports, pieces) {
  const choosing = pieces.filter(({ sets }) => sets.length > 1);
  const assigned = new Map(choosing.map(({ index, sets }) => [index, sets[0]]));
  // 負けるマスの数を最優先に、次に負けの幅、同数のマスの数で比べる
  const cost = (candidate) =>
    withAssignments(reports, candidate).reduce(
      (sum, { diff }) => sum + (diff < 0 ? 100 - diff : diff === 0 ? 0.1 : 0),
      0,
    );
  for (let changed = true; changed; ) {
    changed = false;
    for (const { index, sets } of choosing) {
      for (const set of sets) {
        if (cost(new Map([...assigned, [index, set]])) < cost(assigned) - 1e-6) {
          assigned.set(index, set);
          changed = true;
        }
      }
    }
  }
  return assigned;
}

/**
 * 「この駒はこのマスに利かせる」という前提で、利きを数え直す。
 * 相手の利きが無いマスは、前提を決める対象ではないのでそのまま数える。
 * @param {Map<number, number[]>} assigned 駒のマス → 利かせるマス
 */
export function withAssignments(reports, assigned) {
  return reports.map((report) => {
    if (report.opp.length === 0) return report;
    const mine = report.mine.filter((from) => !assigned.has(from) || assigned.get(from).includes(report.index));
    const mineScore = report.mineScore - (report.mine.length - mine.length);
    return { ...report, mine, mineScore, diff: mineScore - report.oppScore };
  });
}

const VALUE = { P: 1, L: 2, N: 3, S: 4, G: 5, B: 7, R: 8, K: 100 };

function pieceValue(piece) {
  if (piece.promoted && !["B", "R"].includes(piece.type)) return 1.5; // 取られても元の駒に戻るので安い
  return VALUE[piece.type] + (piece.promoted ? 1 : 0);
}

/** 取り合いで次に使う駒。安い駒から使い、玉は取り返されないときだけ使う。 */
function nextCapturer(position, target, king, unused) {
  const side = position.turn;
  const pinned = new Set(pinnedSquares(position, side));
  const candidates = squaresOf(position, side)
    .filter((from) => !pinned.has(from) && !unused.includes(from) && canReach(position, from, target))
    .sort((a, b) => pieceValue(position.board[a]) - pieceValue(position.board[b]));
  for (const from of candidates) {
    if (from !== king[side]) return from;
    const after = applyMove(position, engineSquare(from) + engineSquare(target));
    const guarded = squaresOf(after, opponentOf(side)).some((index) => canReach(after, index, target));
    if (!guarded) return from;
  }
  return -1;
}

/** 敵陣に入る・出る手で成れるか。銀は成らないほうがよいことも多いので成らせない。 */
function promotes(piece, from, target) {
  if (piece.promoted || !["P", "L", "N", "B", "R"].includes(piece.type)) return false;
  const inZone = (index) => (piece.owner === "w" ? rankOf(index) <= 3 : rankOf(index) >= 7);
  return inZone(from) || inZone(target);
}

/**
 * 1つのマスで、取れるだけ取り合うとどうなるかを並べる（安い駒から使う）。
 * そのマスに駒がある側の、相手から取り始める。
 * unused は使わない駒のマス（ほかのマスに利かせる前提にした駒）。
 * @returns {{positions: object[], texts: string[], gained: {w: string[], b: string[]}, holder: string}|null}
 *   positions[0] は取り合う前。holder は最後にそのマスに残った駒の持ち主。取り合いにならなければ null
 */
export function exchangeOn(position, target, unused = []) {
  const occupant = position.board[target];
  if (!occupant || occupant.type === "K") return null;
  const king = {};
  let current = { ...position, turn: opponentOf(occupant.owner) };
  const positions = [current];
  const texts = [];
  const gained = { w: [], b: [] };

  for (;;) {
    king.w = kingSquare(current, "w");
    king.b = kingSquare(current, "b");
    const from = nextCapturer(current, target, king, unused);
    if (from === -1) break;
    const piece = current.board[from];
    const move = `${engineSquare(from)}${engineSquare(target)}${promotes(piece, from, target) ? "+" : ""}`;
    texts.push(shogiMoveText(move, current));
    gained[current.turn].push(current.board[target].type);
    current = applyMove(current, move);
    positions.push(current);
  }
  if (texts.length === 0) return null;
  return { positions, texts, gained, holder: current.board[target].owner };
}

/**
 * 「自玉のマスに自分の利きが無く、相手が桂を打って王手できる」か。
 * @returns {{kingBare: boolean, hasKnight: boolean, squares: number[], met: boolean}}
 *   squares は桂を打って王手になる空きマス
 */
export function knightThreat(position, side) {
  const king = kingSquare(position, side);
  if (king === -1) return { kingBare: false, hasKnight: false, squares: [], met: false };
  const pinned = new Set(pinnedSquares(position, side));
  const kingBare = attackSources(position)[side][king].filter((from) => !pinned.has(from)).length === 0;
  const hasKnight = (position.hands[opponentOf(side)].N ?? 0) > 0;
  // 相手の桂は、玉から見て2つ前の段の左右から利く
  const rank = rankOf(king) + (side === "w" ? -2 : 2);
  const squares = [columnOf(king) + 1, columnOf(king) - 1]
    .filter((column) => column >= 1 && column <= 9 && rank >= 1 && rank <= 9)
    .map((column) => boardIndex(column, rank))
    .filter((index) => !position.board[index]);
  return { kingBare, hasKnight, squares, met: kingBare && hasKnight && squares.length > 0 };
}

/**
 * 詰みの読み筋を、盤で1手ずつ見られる形にする。
 * @param {object} start 相手の手番にした局面
 * @param {string[]} pv
 * @param {"w"|"b"} side 詰まされる側
 * @returns {{positions: object[], texts: string[], allChecks: boolean}}
 *   allChecks は、相手の手がすべて王手か
 */
export function matingLine(start, pv, side) {
  const positions = [start];
  const texts = [];
  let allChecks = true;
  let current = start;
  for (const move of pv) {
    texts.push(shogiMoveText(move, current));
    const attackerMoved = current.turn !== side;
    current = applyMove(current, move);
    positions.push(current);
    if (attackerMoved) {
      const king = kingSquare(current, side);
      if (!squaresOf(current, opponentOf(side)).some((from) => canReach(current, from, king))) allChecks = false;
    }
  }
  return { positions, texts, allChecks };
}
