import { test } from "node:test";
import assert from "node:assert/strict";
import { handicapName, handicapPosition } from "../public/js/handicap.js";
import { parseKif } from "../public/js/kif-parser.js";

const at = (position, file, rank) => position.board[(rank - 1) * 9 + (9 - file)];

test("手合割の行を読む", () => {
  assert.equal(handicapName("# x\r\n手合割：二枚落ち　　\r\n先手：a"), "二枚落ち");
  assert.equal(handicapName("先手：a"), "");
});

test("駒落ちは上手の駒が減り、上手から指す", () => {
  const counts = {
    香落ち: 39, 右香落ち: 39, 角落ち: 39, 飛車落ち: 39, 飛香落ち: 38,
    二枚落ち: 38, 四枚落ち: 36, 六枚落ち: 34, 八枚落ち: 32, 十枚落ち: 30,
  };
  for (const [name, count] of Object.entries(counts)) {
    const position = handicapPosition(name);
    assert.equal(position.board.filter(Boolean).length, count, name);
    assert.equal(position.board.filter((p) => p?.owner === "w").length, 20, name);
    assert.equal(position.turn, "b", name);
  }
  assert.equal(at(handicapPosition("飛車落ち"), 8, 2), null);
  assert.equal(at(handicapPosition("角落ち"), 2, 2), null);
  assert.equal(at(handicapPosition("香落ち"), 1, 1), null);
});

test("平手と、知らない手合割", () => {
  assert.equal(handicapPosition("平手").turn, "w");
  assert.equal(handicapPosition("平手").board.filter(Boolean).length, 40);
  assert.equal(handicapPosition("その他"), null);
  assert.equal(handicapPosition("toString"), null);
});

test("駒落ちの棋譜は1手目が上手になる（移動元の省略も後手として探す）", () => {
  const r = parseKif("手合割：角落ち\n1 ３四歩\n2 ７六歩\n");
  assert.deepEqual(r.errors, []);
  assert.equal(r.startPosition.turn, "b");
  assert.deepEqual(r.moves, ["g7g6", "c3c4"]);
});

test("知らない手合割は、平手として読まずに知らせる", () => {
  const r = parseKif("手合割：その他\n1 ７六歩(77)\n");
  assert.equal(r.startUnknown, true);
  assert.deepEqual(r.moves, []);
  assert.equal(r.errors[0].line, 1);
  assert.equal(parseKif("1 ７六歩(77)\n").startUnknown, false);
});
