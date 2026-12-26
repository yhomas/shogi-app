import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeKif } from "../public/js/kif-text.js";
import { parseKif } from "../public/js/kif-parser.js";

const LINE = "1 ７六歩(77)";

test("UTF-8 の棋譜を読む（BOM 付きも）", () => {
  assert.equal(decodeKif(new TextEncoder().encode(LINE)), LINE);
  assert.equal(decodeKif(new TextEncoder().encode(`\ufeff${LINE}`)), LINE);
});

test("Shift_JIS の棋譜を読む", () => {
  // 「1 ７六歩(77)」を Shift_JIS にしたもの
  const bytes = Uint8Array.from([0x31, 0x20, 0x82, 0x56, 0x98, 0x5a, 0x95, 0xe0, 0x28, 0x37, 0x37, 0x29]);
  assert.equal(decodeKif(bytes), LINE);
  assert.deepEqual(parseKif(decodeKif(bytes)).moves, ["c3c4"]);
});
