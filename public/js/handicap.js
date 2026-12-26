// 駒落ち（手合割）の開始局面を作る。
//
// 上手（後手側）の駒を落とし、上手から指し始める。
// 「香落ち」は上手から見て左の香（1一）、「右香落ち」は右の香（9一）を落とす。

import { boardIndex, createInitialPosition } from "./state.js";

const ROOK = [8, 2];
const BISHOP = [2, 2];
const LANCES = [[1, 1], [9, 1]];
const KNIGHTS = [[2, 1], [8, 1]];
const SILVERS = [[3, 1], [7, 1]];
const GOLDS = [[4, 1], [6, 1]];

const FOUR = [ROOK, BISHOP, ...LANCES];
const SIX = [...FOUR, ...KNIGHTS];
const EIGHT = [...SIX, ...SILVERS];

// 落とす駒のマス [筋, 段]
const REMOVED = {
  香落ち: [[1, 1]],
  右香落ち: [[9, 1]],
  角落ち: [BISHOP],
  飛車落ち: [ROOK],
  飛香落ち: [ROOK, [1, 1]],
  二枚落ち: [ROOK, BISHOP],
  四枚落ち: FOUR,
  六枚落ち: SIX,
  八枚落ち: EIGHT,
  十枚落ち: [...EIGHT, ...GOLDS],
};

/** 本文の「手合割：」の値。無ければ空文字。 */
export function handicapName(text) {
  const found = String(text ?? "").match(/^[\s　]*手合割[：:][\s　]*([^\r\n]*)/m);
  return found ? found[1].replace(/[\s　]+$/, "") : "";
}

/**
 * 手合割の名前から開始局面を作る。
 * @param {string} name
 * @returns {object|null} 知らない手合割なら null
 */
export function handicapPosition(name) {
  const position = createInitialPosition();
  if (name === "" || name === "平手") return position;
  const removed = Object.hasOwn(REMOVED, name) ? REMOVED[name] : null;
  if (!removed) return null;
  for (const [column, rank] of removed) position.board[boardIndex(column, rank)] = null;
  position.turn = "b";
  return position;
}
