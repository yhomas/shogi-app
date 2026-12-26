// 各マスに、先手／後手の駒がそれぞれ何個利いているかを数える。
//
// ここでいう「利き」は「そのマスに動ける（そのマスを守れる・取れる）駒の数」。
// 将棋の利きと同じで、次の2点をこのアプリの約束とする（仕様 4.2 の決定事項）。
//   - 自駒がいるマスにも数える（そのマスを守っている駒として意味があるため）
//   - 飛び駒は最初に当たった駒のマスまで数えて、そこで止まる
//
// 段の向きに注意: このアプリでは段番号は 1（後手の後ろ段）から 9（先手の後ろ段）へ増える。
// 先手の「前」は段番号が減る向き、後手の「前」は増える向き。方向表は先手の向きで書き、
// 後手のときは段の成分の符号を反転する。

import { boardIndex } from "./state.js";

const STEP = 1;
const SLIDE = Infinity;

// [段の増分, 列の増分, 最大歩数]。段の増分は先手から見た向き。
const GOLD_DIRECTIONS = [
  [-1, -1, STEP], [-1, 0, STEP], [-1, 1, STEP],
  [0, -1, STEP], [0, 1, STEP],
  [1, 0, STEP],
];

const KING_DIRECTIONS = [
  [-1, -1, STEP], [-1, 0, STEP], [-1, 1, STEP],
  [0, -1, STEP], [0, 1, STEP],
  [1, -1, STEP], [1, 0, STEP], [1, 1, STEP],
];

const DIAGONALS = [[-1, -1, SLIDE], [-1, 1, SLIDE], [1, -1, SLIDE], [1, 1, SLIDE]];
const ORTHOGONALS = [[-1, 0, SLIDE], [1, 0, SLIDE], [0, -1, SLIDE], [0, 1, SLIDE]];
const ORTHOGONAL_STEPS = ORTHOGONALS.map(([dRank, dColumn]) => [dRank, dColumn, STEP]);
const DIAGONAL_STEPS = DIAGONALS.map(([dRank, dColumn]) => [dRank, dColumn, STEP]);

const SILVER_DIRECTIONS = [
  [-1, -1, STEP], [-1, 0, STEP], [-1, 1, STEP],
  [1, -1, STEP], [1, 1, STEP],
];

const BEFORE_PROMOTION = {
  P: [[-1, 0, STEP]],            // 歩: 前に1マス
  L: [[-1, 0, SLIDE]],           // 香: 前に何マスでも
  N: [[-2, -1, STEP], [-2, 1, STEP]], // 桂: 前に2マス＋左右1マス
  S: SILVER_DIRECTIONS,
  G: GOLD_DIRECTIONS,
  K: KING_DIRECTIONS,
  B: DIAGONALS,
  R: ORTHOGONALS,
};

/**
 * その駒が利く方向の一覧。
 * @param {{type: string, owner: string, promoted: boolean}} piece
 * @returns {number[][]} [段の増分, 列の増分, 最大歩数] の配列（段は先手から見た向き）
 */
function movementOf(piece) {
  if (piece.promoted) {
    switch (piece.type) {
      // と・成香・成桂・成銀は金と同じ
      case "P": case "L": case "N": case "S":
        return GOLD_DIRECTIONS;
      // 馬は角に加えて縦横に1マス
      case "B":
        return [...DIAGONALS, ...ORTHOGONAL_STEPS];
      // 龍は飛に加えて斜めに1マス
      case "R":
        return [...ORTHOGONALS, ...DIAGONAL_STEPS];
      default:
        // 金と玉は成れない
        break;
    }
  }
  const directions = BEFORE_PROMOTION[piece.type];
  if (!directions) {
    throw new Error(`知らない駒の種類です: ${JSON.stringify(piece.type)}`);
  }
  return directions;
}

/**
 * その駒が、この向きに進めるとしたら最大何マスか。
 *
 *   0        … この向きには進めない（桂、横向きの歩、縦横の向きの角など）
 *   1        … 1マスだけ進める（歩・金・銀・玉など）
 *   SLIDE    … 何マスでも進める（香・飛・角、龍の縦横、馬の斜め）
 *
 * @param {{type: string, owner: string, promoted: boolean}} piece
 * @param {number} dRank 段の増分（先手から見た向き）
 * @param {number} dColumn 列の増分
 * @param {number} forward その駒の向き（先手 1 / 後手 -1）
 * @returns {number}
 */
function stepsInDirection(piece, dRank, dColumn, forward) {
  const stepRank = dRank * forward;
  const pieceForward = piece.owner === "w" ? 1 : -1;
  for (const [mRank, mColumn, maxSteps] of movementOf(piece)) {
    if (mRank * pieceForward === stepRank && mColumn === dColumn) return maxSteps;
  }
  return 0;
}

/**
 * from の駒が to へ動けるか。利きの計算と同じ規則を使う。
 * kif で移動元が省略されているときに、盤面から駒を特定するために使う（仕様4.3.4）。
 * @param {object} position
 * @param {number} fromColumn
 * @param {number} fromRank
 * @param {number} toColumn
 * @param {number} toRank
 * @returns {boolean}
 */
export function canMoveTo(position, fromColumn, fromRank, toColumn, toRank) {
  const piece = position.board[boardIndex(fromColumn, fromRank)];
  if (!piece) return false;

  const forward = piece.owner === "w" ? 1 : -1;
  for (const [dRank, dColumn, maxSteps] of movementOf(piece)) {
    const stepRank = dRank * forward;
    let r = fromRank + stepRank;
    let c = fromColumn + dColumn;
    let steps = 0;

    while (steps < maxSteps && r >= 1 && r <= 9 && c >= 1 && c <= 9) {
      if (r === toRank && c === toColumn) return true;
      if (position.board[boardIndex(c, r)]) break;
      r += stepRank;
      c += dColumn;
      steps += 1;
    }
  }
  return false;
}

/**
 * 各マスに、どの駒が利いているかを調べる。
 * @param {{board: (object|null)[], hands: object, turn: string}} position
 * @returns {{w: number[][], b: number[][]}} マスごとの、利いている駒のマス（添字は boardIndex と同じ）
 */
export function attackSources(position) {
  const empty = () => Array.from({ length: 81 }, () => []);
  const sources = { w: empty(), b: empty() };
  forEachAttack(position, (owner, from, to) => sources[owner][to].push(from));
  return sources;
}

/**
 * 各マスの利き数を数える。
 * @param {{board: (object|null)[], hands: object, turn: string}} position
 * @returns {{w: Int16Array, b: Int16Array}} 添字は boardIndex と同じ
 */
export function countAttacks(position) {
  const counts = { w: new Int16Array(81), b: new Int16Array(81) };
  forEachAttack(position, (owner, from, to) => {
    counts[owner][to] += 1;
  });
  return counts;
}

/** すべての利きを1つずつ visit(持ち主, 利かせている駒のマス, 利いているマス) に渡す。 */
function forEachAttack(position, visit) {
  for (let index = 0; index < 81; index += 1) {
    const piece = position.board[index];
    if (!piece) continue;

    // 方向表は先手の向き（段番号が減る向きが前）で書いてあるので、
    // 後手のときは段の成分の符号を反転する。
    const forward = piece.owner === "w" ? 1 : -1;
    const rank = Math.floor(index / 9) + 1;
    const column = 9 - (index % 9);

    for (const [dRank, dColumn, maxSteps] of movementOf(piece)) {
      const stepRank = dRank * forward;
      const isSlider = maxSteps === SLIDE;
      const maxLength = isSlider ? 9 : maxSteps;

      // その線上を手前からたどる。
      // 「味方で、同じ向きに進める駒」は越えられ、それ以外の駒に当たった所で止まる。
      const line = [];
      let lastMover = -1;
      let stopAt = -1;
      let r = rank + stepRank;
      let c = column + dColumn;

      for (let i = 0; i < maxLength && r >= 1 && r <= 9 && c >= 1 && c <= 9; i += 1) {
        const target = boardIndex(c, r);
        line.push(target);
        const other = position.board[target];
        if (other) {
          const sameDirection =
            isSlider &&
            other.owner === piece.owner &&
            stepsInDirection(other, dRank, dColumn, forward) > 0;
          if (sameDirection) {
            lastMover = i;
          } else {
            stopAt = i;
            break;
          }
        }
        r += stepRank;
        c += dColumn;
      }

      // 数える範囲: 越えられる最後の味方がいれば、その次の1マスまで。
      // いなければ、止まる駒のマスまで（駒が無ければ端まで）。
      let limit;
      const endOfLine = stopAt >= 0 ? stopAt : line.length - 1;
      if (lastMover >= 0) limit = Math.min(lastMover + 1, endOfLine);
      else limit = endOfLine;

      for (let k = 0; k <= limit; k += 1) visit(piece.owner, index, line[k]);
    }
  }
}
