import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseKif } from "../public/js/kif-parser.js";

test("基本の指し手がエンジン記法になる", () => {
  const r = parseKif("   1 ７六歩(77)\n   2 ３四歩(33)\n   3 投了\n");
  assert.deepEqual(r.moves, ["c3c4", "g7g6"]);
  assert.equal(r.result, "投了");
});

test("同 は直前の移動先を使う", () => {
  const r = parseKif("   1 ２二角成(88)\n   2 同　銀(31)\n   3 投了\n");
  // 1手目 8八→2二（b2h8）で成る。2手目の移動先は 2二 と同じ。
  assert.equal(r.moves[0], "b2h8+");
  assert.ok(r.moves[1].endsWith("h8"), r.moves[1]);
});

test("駒打ちは @ 記法になる", () => {
  const r = parseKif("   1 ５五銀打\n   2 投了\n");
  assert.deepEqual(r.moves, ["S@e5"]);
});

test("不成 は + を付けない", () => {
  const r = parseKif("   1 ２二角不成(88)\n   2 投了\n");
  assert.equal(r.moves[0], "b2h8");
});

test("変化 以降は読み飛ばす", () => {
  const r = parseKif("   1 ７六歩(77)\n変化：3手\n   1 ２六歩(27)\n   2 投了\n");
  assert.deepEqual(r.moves, ["c3c4"]);
});

test("解釈できない行はエラーとして記録し、処理は続く", () => {
  const r = parseKif("   1 ７六歩(77)\n   2 ？？？\n   3 ３四歩(33)\n   4 投了\n");
  assert.deepEqual(r.moves, ["c3c4", "g7g6"]);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 2);
});

test("実ファイルを読める", () => {
  const text = readFileSync(new URL("./fixtures/sample.kif", import.meta.url), "utf8");
  const r = parseKif(text);
  assert.ok(r.moves.length > 0);
  assert.equal(r.errors.length, 0);
  assert.equal(r.result, "投了");
});

test("持ち駒の行から開始局面の持ち駒を取る", () => {
  const r = parseKif("後手の持駒：なし\n先手の持駒：金　歩三\n   1 投了\n");
  assert.equal(r.startPosition.hands.w.G, 1);
  assert.equal(r.startPosition.hands.w.P, 3);
  assert.equal(r.startPosition.hands.b.P, 0);
});

test("開始局面の盤面は平手初期局面", () => {
  const r = parseKif("   1 投了\n");
  assert.equal(r.startPosition.board.filter(Boolean).length, 40);
  assert.equal(r.startPosition.turn, "w");
});

test("持ち駒行の『駒名 空白 枚数』形式を読める（仕様4.3の例）", () => {
  const r = parseKif("後手の持駒：桂馬 二 銀 一\n先手の持駒：なし\n   1 投了\n");
  assert.equal(r.startPosition.hands.b.N, 2);
  assert.equal(r.startPosition.hands.b.S, 1);
  assert.equal(r.startPosition.hands.w.P, 0);
});

test("移動元が省略されていても盤面から特定する（仕様4.3.4）", () => {
  const r = parseKif("   1 ７六歩\n   2 ３四歩\n   3 投了\n");
  assert.deepEqual(r.moves, ["c3c4", "g7g6"]);
  assert.equal(r.errors.length, 0);
});

test("盤面図の行はエラーにせず読み飛ばす（仕様4.3.3）", () => {
  const kif = [
    "後手の持駒：なし",
    "  ９ ８ ７ ６ ５ ４ ３ ２ １",
    "+---------------------------+",
    "|v香v桂v銀v金v玉v金v銀v桂v香|一",
    "   1 ７六歩(77)",
    "   2 投了",
    "",
  ].join("\n");
  const r = parseKif(kif);
  assert.deepEqual(r.moves, ["c3c4"]);
  assert.equal(r.errors.length, 0);
  assert.equal(r.result, "投了");
});

test("終局の表記を仕様の一覧どおりに読む（仕様4.3.6）", () => {
  assert.equal(parseKif("   1 ７六歩(77)\n   2 投了\n").result, "投了");
  assert.equal(parseKif("   1 ７六歩(77)\n   2 切れ負け\n").result, "切れ負け");
  assert.equal(parseKif("   1 ７六歩(77)\n   2 宣言勝ち\n").result, "宣言勝ち");
});

test("成っている駒の移動には + を付けない", () => {
  const r = parseKif("1 ７六歩(77)\n2 ３四歩(33)\n3 ２二角成(88)\n4 ５二金(61)\n5 １一馬(22)\n");
  assert.deepEqual(r.moves, ["c3c4", "g7g6", "b2h8+", "d9e8", "h8i9"]);
});

test("その手で成った駒を「馬」と書く棋譜は、成りとして読む", () => {
  const r = parseKif("1 ７六歩(77)\n2 ３四歩(33)\n3 ２二馬(88)\n");
  assert.equal(r.moves[2], "b2h8+");
});

test("棋戦名や対局者名に終局の言葉が入っていても、指し手を読む", () => {
  const r = parseKif("棋戦：中断局の研究\n先手：詰み太郎\n1 ７六歩(77)\n2 投了\n");
  assert.deepEqual(r.moves, ["c3c4"]);
  assert.equal(r.result, "投了");
  assert.equal(parseKif("1 ７六歩(77)\nまで1手で中断\n").result, "中断");
});
