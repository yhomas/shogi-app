// 盤面の描画。駒と、各マスの利き数を出す。
//
// 表示の約束（仕様 4.2）:
//   - 自分の利き数はマスの右下に青、相手の利き数は左上に赤
//   - マスの色付けはしない（利きは数字だけで示す）
//   - 相手の駒は180度回転して置く
//
// DOM の組み立てだけを行い、状態は持たない。呼ばれるたびに rootEl を作り直す。

import { countAttacks } from "./attack-map.js";
import { boardIndex } from "./state.js";

const PIECE_GLYPH = { P: "歩", L: "香", N: "桂", S: "銀", G: "金", B: "角", R: "飛", K: "玉" };
const PROMOTED_GLYPH = { P: "と", L: "杏", N: "圭", S: "全", B: "馬", R: "龍" };

// 駒の大きさの比率（王将を 1.0 とした）。実物の駒の大きさに合わせている。
const PIECE_SCALE = { K: 1.0, R: 0.92, B: 0.92, G: 0.85, S: 0.85, N: 0.78, L: 0.78, P: 0.72 };

function pieceGlyph(piece) {
  if (piece.promoted) return PROMOTED_GLYPH[piece.type] ?? PIECE_GLYPH[piece.type];
  return PIECE_GLYPH[piece.type];
}

/**
 * 盤面を描く。
 * @param {Element} rootEl 盤面を入れる要素（中身は作り直す）
 * @param {{board: (object|null)[], hands: object, turn: string}} position
 * @param {{
 *   attacks?: {w: Int16Array|number[], b: Int16Array|number[]},
 *   mode?: "both"|"mine"|"opp"|"none",
 *   mySide?: "w"|"b",
 *   selected?: string|null,
 *   destinations?: string[],
 *   lastMove?: {from: number|null, to: number|null, mine: boolean}|null,
 *   marks?: Map<number, {classes: string[], badge?: {text: string, tone: string}}>|null,
 *   arrows?: {from: number, to: number, used: boolean}[],
 * }} [options] marks と arrows は鍛錬ガイドの印（マスに付けるクラスと小さな札、駒から利かせるマスへの矢印）
 */
export function renderBoard(rootEl, position, options = {}) {
  const {
    attacks = countAttacks(position),
    mode = "both",
    mySide = "w",
    selected = null,
    destinations = [],
    lastMove = null,
    marks = null,
    arrows = [],
  } = options;

  const oppSide = mySide === "w" ? "b" : "w";
  const showMine = mode === "both" || mode === "mine";
  const showOpp = mode === "both" || mode === "opp";
  const destinationSet = new Set(destinations);

  rootEl.innerHTML = "";
  rootEl.dataset.mySide = mySide;

  for (let rank = 1; rank <= 9; rank += 1) {
    for (let column = 9; column >= 1; column -= 1) {
      const index = boardIndex(column, rank);
      const mineCount = showMine ? attacks[mySide][index] : 0;
      const oppCount = showOpp ? attacks[oppSide][index] : 0;

      const square = document.createElement("div");
      square.className = "sq";
      square.dataset.index = String(index);
      square.dataset.column = String(column);
      square.dataset.rank = String(rank);

      const piece = position.board[index];
      if (piece) {
        const el = document.createElement("div");
        // 盤の中の向きは「先手から見た向き」で決める（先手の駒は正立、後手の駒は180度）。
        // 後手のときは盤ごと180度反転するので（#board.flipped）、
        // 自分の駒は 180+180=360 で正立し、相手の駒は180度で向こう向きになる
        el.className = `piece${piece.owner === "w" ? "" : " opposite"}${piece.promoted ? " promoted" : ""}`;
        el.style.setProperty("--piece-scale", String(PIECE_SCALE[piece.type] ?? 0.85));
        el.textContent = pieceGlyph(piece);
        square.appendChild(el);
      }

      // 相手の利きは左上、自分の利きは右下
      if (oppCount > 0) {
        const el = document.createElement("span");
        el.className = "cnt opp";
        el.textContent = String(oppCount);
        square.appendChild(el);
      }
      if (mineCount > 0) {
        const el = document.createElement("span");
        el.className = "cnt mine";
        el.textContent = String(mineCount);
        square.appendChild(el);
      }

      if (String(index) === String(selected)) square.classList.add("selected");
      if (destinationSet.has(String(index)) || destinationSet.has(index)) {
        square.classList.add("dest");
      }

      // 最新の手だけに印を付ける（自分・相手を問わず、常に1手だけ）。
      // 移動元は -from、移動先は -to（駒打ちは移動元が無いので -to だけ）。
      // 色は誰の手かで変える（自分＝青、相手＝赤）。
      if (lastMove) {
        const prefix = lastMove.mine ? "last-mine" : "last-opp";
        if (lastMove.from !== null && lastMove.from !== undefined && String(lastMove.from) === String(index)) {
          square.classList.add(`${prefix}-from`);
        }
        if (lastMove.to !== null && lastMove.to !== undefined && String(lastMove.to) === String(index)) {
          square.classList.add(`${prefix}-to`);
        }
      }

      const mark = marks?.get(index);
      if (mark) {
        square.classList.add(...mark.classes);
        if (mark.badge) {
          const el = document.createElement("span");
          el.className = `drill-badge ${mark.badge.tone}`;
          el.textContent = mark.badge.text;
          square.appendChild(el);
        }
      }

      rootEl.appendChild(square);
    }
  }
  if (arrows.length > 0) rootEl.appendChild(arrowLayer(arrows));
}

const SVG = "http://www.w3.org/2000/svg";

/** 盤に重ねる矢印。1マスを1とした座標で描く。 */
function arrowLayer(arrows) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "drill-arrows");
  svg.setAttribute("viewBox", "0 0 9 9");
  svg.setAttribute("aria-hidden", "true");
  for (const { from, to, used } of arrows) {
    const [x1, y1, x2, y2] = [from, to].flatMap((index) => [(index % 9) + 0.5, Math.floor(index / 9) + 0.5]);
    const length = Math.hypot(x2 - x1, y2 - y1);
    const [dx, dy] = [(x2 - x1) / length, (y2 - y1) / length];
    // 駒の字と、行き先の札に重ならないよう、両端を少し空ける
    const [tipX, tipY] = [x2 - dx * 0.2, y2 - dy * 0.2];
    const line = document.createElementNS(SVG, "line");
    const ends = { x1: x1 + dx * 0.32, y1: y1 + dy * 0.32, x2: tipX - dx * 0.15, y2: tipY - dy * 0.15 };
    for (const [name, value] of Object.entries(ends)) line.setAttribute(name, value.toFixed(3));
    const head = document.createElementNS(SVG, "polygon");
    const side = (sign) => `${(tipX - dx * 0.24 - sign * dy * 0.13).toFixed(3)},${(tipY - dy * 0.24 + sign * dx * 0.13).toFixed(3)}`;
    head.setAttribute("points", `${tipX.toFixed(3)},${tipY.toFixed(3)} ${side(1)} ${side(-1)}`);
    if (!used) for (const el of [line, head]) el.setAttribute("class", "unused");
    svg.append(line, head);
  }
  return svg;
}
