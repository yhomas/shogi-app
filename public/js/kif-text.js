// 棋譜ファイルの中身（バイト列）を文字にする。
//
// kif ファイルは Shift_JIS のものと UTF-8 のものがある（kif は Shift_JIS が元々の形）。
// UTF-8 として正しく読めなければ Shift_JIS とみなす。Shift_JIS の日本語が
// UTF-8 としても正しい並びになることはまず無いので、これで見分けられる。

/**
 * @param {ArrayBuffer|Uint8Array} bytes
 * @returns {string}
 */
export function decodeKif(bytes) {
  try {
    // 先頭の BOM は TextDecoder が取り除く
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    return new TextDecoder("shift_jis").decode(bytes);
  }
}
