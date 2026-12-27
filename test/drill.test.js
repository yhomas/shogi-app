import { test } from "node:test";
import assert from "node:assert/strict";
import { attackSources, countAttacks } from "../public/js/attack-map.js";
import { boardIndex, createInitialPosition, emptyHands } from "../public/js/state.js";
import {
  coverConflicts, coverSets, exchangeOn, guideOf, kingSquare, knightThreat, matingLine, neighborReports, neighborSquares,
  coveringPieces, defaultAssignments, pinnedSquares, withAssignments,
} from "../public/js/drill.js";

const at = (square) => boardIndex(Number(square[0]), Number(square[1]));

/** 例: board({ 59: "K", 51: "vK", 38: "vP+" })。v は後手、+ は成駒 */
function board(spec, over = {}) {
  const squares = new Array(81).fill(null);
  for (const [square, text] of Object.entries(spec)) {
    squares[at(square)] = {
      type: text.replace(/[v+]/g, ""), owner: text.startsWith("v") ? "b" : "w", promoted: text.endsWith("+"),
    };
  }
  return { board: squares, hands: { w: emptyHands(), b: emptyHands() }, turn: "w", ...over };
}
const report = (position, square, side = "w") =>
  neighborReports(position, side).find((entry) => entry.index === at(square));

test("利きの内訳の数は、利きの数と一致する", () => {
  const position = createInitialPosition();
  const sources = attackSources(position);
  const counts = countAttacks(position);
  for (const side of ["w", "b"]) {
    assert.deepEqual(sources[side].map((list) => list.length), [...counts[side]]);
  }
});

test("玉のまわりのマスは、端では減る", () => {
  assert.equal(neighborSquares(at("55")).length, 8);
  assert.equal(neighborSquares(at("59")).length, 5);
  assert.deepEqual(neighborSquares(at("19")), [at("28"), at("18"), at("29")]);
});

test("駒があるマスは、その駒の側に0.5を足す", () => {
  const position = board({ 59: "K", 58: "G", 49: "G", 51: "vK", 55: "vR" });
  // ５八: 自分は玉と４九金、相手は飛
  assert.equal(report(position, "58").mineScore, 2.5);
  assert.equal(report(position, "58").oppScore, 1);
  const enemy = board({ 59: "K", 48: "vG", 51: "vK" });
  assert.equal(report(enemy, "48").mineScore, 1);
  assert.equal(report(enemy, "48").oppScore, 0.5);
  assert.equal(report(enemy, "48").diff, 0.5);
});

test("相手の飛び駒を1枚で止めている駒は、動けない駒として利きに数えない", () => {
  const position = board({ 59: "K", 57: "S", 51: "vR", 11: "vK" });
  assert.deepEqual(pinnedSquares(position, "w"), [at("57")]);
  assert.deepEqual(report(position, "68").mine, [at("59")]);
  // 2枚で止めていれば、どちらも動ける
  const two = board({ 59: "K", 57: "S", 55: "P", 51: "vR", 11: "vK" });
  assert.deepEqual(pinnedSquares(two, "w"), []);
});

test("後手側から見ても同じように数える", () => {
  const position = board({ 51: "vK", 52: "vG", 55: "R", 59: "K" });
  assert.equal(report(position, "52", "b").mineScore, 1.5);
  assert.equal(report(position, "52", "b").oppScore, 1);
});

test("金は、左と右には同時に利かせられず、前と左前・右前には利かせられる", () => {
  const position = board({ 55: "G", 59: "K", 51: "vK" });
  const conflicts = (...squares) => coverConflicts(position, at("55"), squares.map(at));
  assert.deepEqual(conflicts("65", "45"), [
    { moved: at("65"), lost: at("45") },
    { moved: at("45"), lost: at("65") },
  ]);
  assert.deepEqual(conflicts("54", "64"), []);
  assert.deepEqual(conflicts("54", "44"), []);
  // 前へ動くと左の利きは外れるが、左へ動いても前の利きは残る。片方でも外れるなら同時とはみなさない
  assert.deepEqual(conflicts("54", "65"), [{ moved: at("54"), lost: at("65") }]);
  // 前・左前・右前の3つは、左前へ動くと右前が外れる
  assert.deepEqual(coverSets(position, at("55"), ["64", "54", "44"].map(at)), [
    [at("64"), at("54")],
    [at("54"), at("44")],
  ]);
});

test("飛は同じ筋なら同時に利き、後手の駒は向きを逆に見る", () => {
  const rook = board({ 28: "R", 59: "K", 51: "vK" });
  assert.deepEqual(coverConflicts(rook, at("28"), [at("48"), at("58")]), []);
  const gold = board({ 55: "vG", 59: "K", 51: "vK" });
  assert.deepEqual(coverConflicts(gold, at("55"), [at("56"), at("66")]), []);
  assert.equal(coverConflicts(gold, at("55"), [at("54"), at("56")]).length, 2);
});

test("利かせるマスを決める駒と、決めた前提での数え直し", () => {
  // ５八の金が ６八 と ４八 を受けている。４八は 玉・金 対 と・香
  const position = board({ 59: "K", 58: "G", 67: "vP+", 47: "vP+", 46: "vL", 11: "vK" });
  const reports = neighborReports(position, "w");
  const pieces = coveringPieces(reports, position, "w");
  assert.deepEqual(pieces, [
    { index: at("58"), squares: [at("68"), at("48")], sets: [[at("68")], [at("48")]] },
  ]);
  // ６八 は金が無くても 1対1、４八 は金が無いと負けるので、４八 に利かせるのを選ぶ
  assert.deepEqual([...defaultAssignments(reports, pieces)], [[at("58"), [at("48")]]]);
  const diffs = (assigned) =>
    Object.fromEntries(withAssignments(reports, assigned).map((entry) => [entry.index, entry.diff]));
  const before = diffs(new Map());
  const after = diffs(new Map([[at("58"), [at("68")]]]));
  assert.equal(before[at("48")], 0);
  assert.equal(after[at("48")], -1);
  assert.equal(after[at("68")], before[at("68")]);
  assert.equal(after[at("49")], before[at("49")], "相手の利きが無いマスは変わらない");
  // 相手の利きが1マスだけなら、決める必要は無いが、一覧には出す
  const single = board({ 59: "K", 58: "G", 47: "vP+", 11: "vK" });
  const only = coveringPieces(neighborReports(single, "w"), single, "w");
  assert.deepEqual(only.map(({ sets }) => sets), [[[at("48")]]]);
  assert.equal(defaultAssignments(neighborReports(single, "w"), only).size, 0);
});

test("取り合いは安い駒から使い、玉は最後に取る", () => {
  const position = board({ 59: "K", 58: "G", 69: "S", 57: "vP+", 55: "vR", 11: "vK" });
  const result = exchangeOn(position, at("58"));
  // △同と ▲同銀 △同飛成 ▲同玉
  assert.deepEqual(result.texts.length, 4);
  assert.match(result.texts[0], /^△５八と/);
  assert.match(result.texts[1], /^▲５八銀/);
  assert.match(result.texts[2], /^△５八飛/);
  assert.match(result.texts[3], /^▲５八玉/);
  assert.deepEqual(result.gained, { w: ["P", "R"], b: ["G", "S"] });
  assert.equal(result.holder, "w");
  assert.equal(result.positions.length, 5);
});

test("取り返されるマスには玉で取りに行かない", () => {
  const position = board({ 59: "K", 58: "G", 57: "vP+", 55: "vL", 11: "vK" });
  const result = exchangeOn(position, at("58"));
  assert.equal(result.texts.length, 1);
  assert.equal(result.holder, "b");
  assert.equal(exchangeOn(position, at("48")), null);
});

test("ほかのマスに利かせる前提の駒は、取り合いに使わない", () => {
  const position = board({ 59: "K", 58: "G", 69: "S", 57: "vP+", 55: "vR", 11: "vK" });
  assert.equal(exchangeOn(position, at("58"), [at("69")]).texts.length, 1);
});

test("桂を打たれる条件", () => {
  const hands = { w: emptyHands(), b: { ...emptyHands(), N: 1 } };
  const bare = board({ 59: "K", 51: "vK" }, { hands });
  assert.deepEqual(knightThreat(bare, "w"), {
    kingBare: true, hasKnight: true, squares: [at("67"), at("47")], met: true,
  });
  assert.equal(knightThreat(board({ 59: "K", 49: "G", 51: "vK" }, { hands }), "w").met, false);
  assert.equal(knightThreat(board({ 59: "K", 51: "vK" }), "w").met, false);
  assert.equal(knightThreat(board({ 59: "K", 67: "P", 47: "P", 51: "vK" }, { hands }), "w").met, false);
  const other = board({ 51: "vK", 59: "K" }, { hands: { w: { ...emptyHands(), N: 1 }, b: emptyHands() } });
  assert.deepEqual(knightThreat(other, "b").squares, [at("63"), at("43")]);
});

test("詰みの読み筋が、すべて王手かどうかを見る", () => {
  const hands = { w: emptyHands(), b: { ...emptyHands(), G: 1 } };
  const start = board({ 59: "K", 57: "vP", 11: "vK" }, { hands, turn: "b" });
  const line = matingLine(start, ["G@e2"], "w");
  assert.equal(line.allChecks, true);
  assert.equal(line.texts[0], "△５八金打");
  assert.equal(matingLine(start, ["G@a5"], "w").allChecks, false);
  assert.equal(kingSquare(start, "w"), at("59"));
});

test("文章からガイドを選ぶ。選んであればそれを使う", () => {
  assert.equal(guideOf({ text: "玉の隣接マスの互いの利きを数える" }), "count");
  assert.equal(guideOf({ text: "隣接マスの自分の利きは、本当に同時に利かせられるか" }), "overload");
  assert.equal(guideOf({ text: "利きが0.5差で勝つマスの清算後を確認" }), "exchange");
  assert.equal(guideOf({ text: "利きで負けるマスがないか" }), "losing");
  assert.equal(guideOf({ text: "玉に利きがなく桂を打たれるとき、詰むか確認" }), "knight");
  assert.equal(guideOf({ text: "ただ取りされる駒がないか" }), "none");
  assert.equal(guideOf({ text: "利きがなく、ただ取りされる駒がないか" }), "none");
  assert.equal(guideOf({ text: "なんでも", guide: "count" }), "count");
  assert.equal(guideOf({ text: "互いの利きを数える 隣接", guide: "none" }), "none");
});
