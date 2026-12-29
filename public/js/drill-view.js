// 鍛錬ガイドの画面。思考チェックの項目を順番に、1項目につき1画面で見せる。
//
// 答えは最初から全部出す。使う人は、盤の印と一覧を見て確かめ、「次へ」を押すだけ。
// 画面（page）の形:
//   { marks: Map, arrows?: {from, to, used}[], content: () => Node[], keepNumbers?: boolean }
//
// 盤の描画と指し手は main.js が受け持つ。ここは「いま盤に何を重ねるか」を view() で返すだけ。

import { countAttacks } from "./attack-map.js";
import {
  coveringPieces, defaultAssignments, exchangeOn, guideOf, kingSquare, knightThreat, matingLine, neighborReports,
  pinnedSquares, withAssignments,
} from "./drill.js";
import { nameOf } from "./move-text.js";
import { squareToJapanese } from "./pv-text.js";
import { squareToEngine } from "./coords.js";

const HAND_NAMES = { P: "歩", L: "香", N: "桂", S: "銀", G: "金", B: "角", R: "飛" };

const squareName = (index) => squareToJapanese(squareToEngine(9 - (index % 9), Math.floor(index / 9) + 1));
const names = (squares) => (squares.length ? squares.map(squareName).join("・") : "なし");
const signed = (value) => (value > 0 ? `+${value}` : value < 0 ? `−${Math.abs(value)}` : "0");
const toneOf = (diff) => (diff > 0 ? "win" : diff < 0 ? "lose" : "even");
const captured = (types) => (types.length ? types.map((type) => HAND_NAMES[type] ?? "玉").join("・") : "なし");

function element(tag, text = "", className = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

const line = (text, className) => element("p", text, className);

function button(text, onClick) {
  const el = element("button", text);
  el.type = "button";
  el.addEventListener("click", onClick);
  return el;
}

function bar(...children) {
  const el = element("div", "", "bar");
  el.append(...children);
  return el;
}

/**
 * @param {{
 *   elements: object,
 *   render: () => void, 盤を描き直す
 *   onFinish: () => void, 終わった・飛ばしたとき
 *   findMate: (position: object) => Promise<{pv: string[]}|null|undefined>,
 *     その局面の手番側から詰むか。詰まなければ null、調べられなければ undefined
 * }} deps
 */
export function createDrill({ elements: ui, render, onFinish, findMate }) {
  let run = null; // 進行中のガイド。無ければ null

  const pieceAt = (index) => `${nameOf(run.position.board[index])}(${squareName(index)})`;

  // ---- 盤の印 ----

  function mark(map, index, ...classes) {
    const entry = map.get(index) ?? { classes: [] };
    entry.classes.push(...classes);
    map.set(index, entry);
    return entry;
  }

  /** 玉のまわりの全部のマスに、札を付ける。 */
  function badgeMarks(reports, textOf = (report) => signed(report.diff)) {
    const map = new Map();
    for (const report of reports) {
      mark(map, report.index, "drill-near").badge = { text: textOf(report), tone: toneOf(report.diff) };
    }
    return map;
  }

  // ---- 一覧 ----

  /** 利きの一覧。数の横に、利かせている駒を並べる。 */
  function reportTable(reports) {
    const table = element("table", "", "drill-table");
    const head = table.createTHead().insertRow();
    for (const text of ["マス", "自分", "相手", "差"]) head.append(element("th", text));
    const body = table.createTBody();
    for (const report of reports) {
      const row = body.insertRow();
      row.append(element("th", squareName(report.index)));
      for (const own of [true, false]) {
        const from = own ? report.mine : report.opp;
        const parts = from.map((index) => nameOf(run.position.board[index]));
        if (report.piece && own === (report.piece.owner === run.side)) parts.push("駒0.5");
        const cell = row.insertCell();
        cell.append(element("b", String(own ? report.mineScore : report.oppScore)), ` ${parts.join("・")}`);
      }
      const verdict = report.diff > 0 ? "勝ち" : report.diff < 0 ? "負け" : "同数";
      row.append(element("td", `${signed(report.diff)} ${verdict}`, `drill-${toneOf(report.diff)}`));
    }
    return table;
  }

  // ---- 項目ごとの画面 ----

  /** 前の項目で決めた前提で数え直した利き。 */
  const currentReports = () => withAssignments(run.reports, run.assigned);

  function countPage() {
    const stuck = pinnedSquares(run.position, run.side).filter((from) =>
      run.reports.some((report) => run.sources[run.side][report.index].includes(from)),
    );
    return {
      marks: badgeMarks(run.reports, (report) => `${report.mineScore}-${report.oppScore}`),
      content: () => [
        line("盤の札は「自分-相手」の利きの数です。"),
        reportTable(run.reports),
        ...(stuck.length ? [line(`${stuck.map(pieceAt).join("・")} は、動くと玉を取られるので数えていません。`)] : []),
      ],
    };
  }

  function overloadPage() {
    const pieces = coveringPieces(run.reports, run.position, run.side);
    if (run.assigned.size === 0) run.assigned = defaultAssignments(run.reports, pieces);

    const reports = currentReports();
    const marks = badgeMarks(reports);
    const arrows = [];
    for (const { index, squares } of pieces) {
      mark(marks, index, "drill-mine");
      const used = run.assigned.get(index) ?? squares;
      for (const to of squares) arrows.push({ from: index, to, used: used.includes(to) });
    }

    const rowOf = ({ index, squares, sets }) => {
      const row = bar(element("span", pieceAt(index), "label"));
      if (sets.length === 1) {
        row.append(element("span", squares.length === 1 ? `${names(squares)} だけ` : `${squares.map(squareName).join("＋")} 同時に利く`));
        return row;
      }
      const current = run.assigned.get(index);
      for (const set of sets) {
        const chosen = set.length === current.length && set.every((square) => current.includes(square));
        const el = button(set.map(squareName).join("＋"), () => {
          run.assigned.set(index, set);
          showPage();
        });
        el.setAttribute("aria-pressed", String(chosen));
        row.append(el);
      }
      return row;
    };

    const choosing = pieces.some(({ sets }) => sets.length > 1);
    return {
      marks,
      arrows,
      content: () => [
        ...(pieces.length === 0 ? [line("相手の利きがあるマスに利いている駒は、玉のほかにありません。")] : []),
        ...(choosing
          ? [line("ボタンのある駒は、色の付いた組に利かせる前提です。ほかの組へは押すと変わります。")]
          : pieces.length > 0
            ? [line("どの駒も、利いているマス全部に同時に利かせられます。")]
            : []),
        ...pieces.map(rowOf),
        ...(choosing ? [line("この前提での利き（次の項目でも使います）:")] : []),
        ...(choosing ? [reportTable(reports.filter((report) => report.opp.length > 0))] : []),
      ],
    };
  }

  function exchangePage() {
    const reports = currentReports();
    const close = reports.filter((report) => report.diff === 0.5);
    const marks = badgeMarks(reports);
    for (const report of close) mark(marks, report.index, "drill-focus");
    const blocks = close.map((report) => {
      // ほかのマスに利かせる前提にした駒は、この取り合いには使わない
      const unused = [...run.assigned]
        .filter(([from, squares]) => from !== report.index && !squares.includes(report.index))
        .map(([from]) => from);
      return { report, unused, result: exchangeOn(run.position, report.index, unused) };
    });
    return {
      marks,
      content: () => {
        if (close.length === 0) return [line("0.5差で勝っているマスはありません。")];
        return [
          line(`0.5差で勝っているマス: ${names(close.map((report) => report.index))}`),
          ...blocks.flatMap(({ report, unused, result }) => {
            if (!result) return [line(`${squareName(report.index)}: 取り合いになりません。`)];
            const kept = result.holder === run.side;
            return [
              line(`${squareName(report.index)}: 最後に${kept ? "自分" : "相手"}の駒が残ります`, kept ? "drill-win" : "drill-lose"),
              line(result.texts.join(" ")),
              line(`自分が取る駒: ${captured(result.gained[run.side])}／相手に渡る駒: ${captured(result.gained[run.side === "w" ? "b" : "w"])}`),
              ...(unused.length ? [line(`使わない前提の駒: ${unused.map(pieceAt).join("・")}`)] : []),
              playControls(result),
            ];
          }),
          line("相手に渡る駒で、次に玉が危なくならないかも確かめてください（安い駒から取り合った場合です）。"),
        ];
      },
    };
  }

  function losingPage() {
    const reports = currentReports();
    const losing = reports.filter((report) => report.diff < 0);
    const marks = badgeMarks(reports);
    for (const report of losing) mark(marks, report.index, "drill-danger");
    return {
      marks,
      content: () =>
        losing.length === 0
          ? [line("利きで負けているマスはありません。", "drill-win")]
          : [
              line(`利きで負けているマス: ${names(losing.map((report) => report.index))}`, "drill-lose"),
              reportTable(losing),
              line("受ける・逃げる・攻めを消すなど、対処を考えてから指しましょう。"),
            ],
    };
  }

  function knightPage() {
    const { position, side } = run;
    const threat = knightThreat(position, side);
    const king = kingSquare(position, side);
    const marks = new Map([[king, { classes: ["drill-mine"] }]]);
    for (const square of threat.squares) mark(marks, square, threat.met ? "drill-danger" : "drill-near");
    const reasons = [
      line(`自玉のマスに自分の利き: ${threat.kingBare ? "なし" : "あり"}`),
      line(`相手の持ち駒の桂: ${threat.hasKnight ? "あり" : "なし"}`),
      line(`桂を打って王手になる空きマス: ${names(threat.squares)}`),
    ];
    if (!threat.met) {
      return { marks, content: () => [line("この条件には当てはまりません。", "drill-win"), ...reasons] };
    }
    const met = line("この条件に当てはまります。", "drill-lose");
    if (countAttacks(position)[side === "w" ? "b" : "w"][king] > 0) {
      return { marks, content: () => [met, ...reasons, line("いま王手をかけられています。まず、どう受けるかを考えてください。")] };
    }

    // 「自分が何もしなかったら詰むか」を、相手の手番にしてエンジンに調べさせる
    const start = { ...position, turn: side === "w" ? "b" : "w" };
    let answer = [line("詰むかどうかを調べています…（3秒ほど）")];
    const page = { marks, content: () => [met, ...reasons, ...answer] };
    findMate(start).then((mate) => {
      if (run?.page !== page) return; // 待っている間に次へ進んだ
      if (mate === undefined) answer = [line("詰みを調べられませんでした。")];
      else if (mate === null) {
        answer = [line("詰みは見つかりませんでした（短い時間の読みなので、絶対ではありません）。", "drill-win")];
      } else {
        const moves = matingLine(start, mate.pv, side);
        page.content = () => [
          met,
          ...reasons,
          line(`このままだと詰みます（${moves.allChecks ? "連続王手" : "王手でない手を含む"}）`, "drill-lose"),
          line(moves.texts.join(" ")),
          playControls(moves),
          line("桂を打たれる・玉に利きが無い、のどちらかを外す手を考えましょう。"),
        ];
      }
      update();
    });
    return page;
  }

  function buildPage(item) {
    switch (guideOf(item)) {
      case "count": return countPage();
      case "overload": return overloadPage();
      case "exchange": return exchangePage();
      case "losing": return losingPage();
      case "knight": return knightPage();
      default: return { marks: new Map(), keepNumbers: true, content: () => [line("盤を見て確かめてください。")] };
    }
  }

  // ---- 手順を盤で見せる ----

  /** @param {{positions: object[], texts: string[]}} moves */
  function playControls(moves) {
    const at = run.playing?.moves === moves ? run.playing.at : 0;
    const last = moves.positions.length - 1;
    const show = (value) => {
      run.playing = value > 0 ? { moves, at: value } : null;
      update();
    };
    const forward = button("1手進める", () => show(at + 1));
    forward.disabled = at >= last;
    const back = button("最初に戻す", () => show(0));
    back.disabled = at === 0;
    return bar(forward, back, line(at === 0 ? "盤で手順を見られます" : `${at}/${last} ${moves.texts[at - 1]}`));
  }

  // ---- 進行 ----

  /**
   * ガイドを始める。
   * @param {{items: object[], position: object, side: "w"|"b", lastMove: string, sources: object}} options
   *   lastMove は最後に指された手の書き方（無ければ空文字）。sources は attackSources の結果
   */
  function start({ items, position, side, lastMove, sources }) {
    run = {
      items, position, side, lastMove, sources, itemAt: 0, page: null, playing: null,
      reports: neighborReports(position, side),
      assigned: new Map(), // 駒のマス → 利かせる前提のマス
    };
    showPage();
  }

  function stop() {
    if (!run) return;
    run = null;
    ui.panel.hidden = true;
  }

  function showPage() {
    run.playing = null;
    run.page = buildPage(run.items[run.itemAt]);
    update();
  }

  function finish() {
    stop();
    onFinish();
  }

  function next() {
    if (!run) return;
    run.itemAt += 1;
    if (run.itemAt < run.items.length) showPage();
    else finish();
  }

  function update() {
    const last = run.itemAt === run.items.length - 1;
    ui.panel.hidden = false;
    ui.progress.textContent = `${run.itemAt + 1}/${run.items.length}`;
    ui.lastMove.textContent = run.lastMove ? `相手の指し手 ${run.lastMove}` : "";
    ui.title.textContent = run.items[run.itemAt].text;
    ui.result.replaceChildren(...run.page.content());
    ui.next.textContent = last ? "確認した（指す）" : "確認した（次へ）";
    ui.skip.hidden = last;
    render();
  }

  /**
   * いま盤に重ねるもの。ガイド中でなければ null。
   * @returns {{position: object, marks: Map, arrows: object[], hideNumbers: boolean}|null}
   */
  function view() {
    if (!run) return null;
    const { page, playing } = run;
    if (playing) return { position: playing.moves.positions[playing.at], marks: new Map(), arrows: [], hideNumbers: true };
    // 盤の隅の数字は札と重なって読みにくいので、札を出す項目では隠す
    return { position: run.position, marks: page.marks, arrows: page.arrows ?? [], hideNumbers: !page.keepNumbers };
  }

  ui.next.addEventListener("click", next);
  ui.skip.addEventListener("click", finish);

  return { start, stop, view, get active() { return run !== null; } };
}
