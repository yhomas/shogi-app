// 鍛錬ガイドの画面。思考チェックの項目を順番に、盤に印を出しながら確かめさせる。
//
// 1つの項目は、1枚以上の「札」（card）に分かれる。札の形:
//   { title, question, kind, answer, marks(), numbers, reveal() }
//   kind … "info"（読んで次へ） / "counts"（利きの数を答える） / "choice"（選ぶ） / "squares"（盤のマスを選ぶ）
//           "assign"（1枚の駒を利かせるマスを決める。決めた前提は、後の項目の数え方に使う）
//   marks() … 答える前に盤に付ける印
//   reveal() … 答えの表示 { lines, marks, line }。line があれば盤で1手ずつ進められる
//
// 盤の描画と指し手は main.js が受け持つ。ここは「いま盤に何を重ねるか」を view() で返すだけ。

import { countAttacks } from "./attack-map.js";
import {
  coverConflicts, coverSets, exchangeOn, guideOf, kingSquare, knightThreat, matingLine, neighborReports,
  piecesToAssign, pinnedSquares, withAssignments,
} from "./drill.js";
import { nameOf } from "./move-text.js";
import { squareToJapanese } from "./pv-text.js";
import { squareToEngine } from "./coords.js";

const MAX_COUNT = 5; // 答えのボタンは 0〜5（5 は「5以上」）
const HAND_NAMES = { P: "歩", L: "香", N: "桂", S: "銀", G: "金", B: "角", R: "飛" };

const squareName = (index) => squareToJapanese(squareToEngine(9 - (index % 9), Math.floor(index / 9) + 1));
const names = (squares) => (squares.length ? squares.map(squareName).join("・") : "なし");
const signed = (value) => (value > 0 ? `+${value}` : value < 0 ? `−${Math.abs(value)}` : "0");
const toneOf = (diff) => (diff > 0 ? "win" : diff < 0 ? "lose" : "even");
const captured = (types) => (types.length ? types.map((type) => HAND_NAMES[type] ?? "玉").join("・") : "なし");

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

  // ---- 札を作る ----

  function pieceAt(position, index) {
    return `${nameOf(position.board[index])}(${squareName(index)})`;
  }

  function mark(map, index, ...classes) {
    const entry = map.get(index) ?? { classes: [] };
    entry.classes.push(...classes);
    map.set(index, entry);
    return entry;
  }

  function nearMarks(reports) {
    const map = new Map();
    for (const report of reports) mark(map, report.index, "drill-near");
    return map;
  }

  function badgeMarks(reports) {
    const map = nearMarks(reports);
    for (const report of reports) {
      map.get(report.index).badge = { text: signed(report.diff), tone: toneOf(report.diff) };
    }
    return map;
  }

  function reportLine(report) {
    const half = (own) => (report.piece && own === (report.piece.owner === run.side) ? "＋0.5" : "");
    const verdict = report.diff > 0 ? "勝ち" : report.diff < 0 ? "負け" : "同数";
    return `${squareName(report.index)}: 自分 ${report.mine.length}${half(true)}／相手 ${report.opp.length}${half(false)} → ${signed(report.diff)}（${verdict}）`;
  }

  function countCards(title, position, reports, pinned) {
    return reports.map((report, at) => ({
      title,
      kind: "counts",
      question: `${squareName(report.index)}（${at + 1}/${reports.length}マス目）に、利きはいくつありますか？（駒の0.5は後で足します）`,
      answer: { mine: Math.min(report.mine.length, MAX_COUNT), opp: Math.min(report.opp.length, MAX_COUNT) },
      marks() {
        const map = nearMarks(reports);
        map.set(report.index, { classes: ["drill-focus"] });
        return map;
      },
      reveal() {
        const map = new Map();
        for (const from of report.mine) mark(map, from, "drill-mine");
        for (const from of report.opp) mark(map, from, "drill-opp");
        const focus = { classes: ["drill-focus"], badge: { text: signed(report.diff), tone: toneOf(report.diff) } };
        map.set(report.index, focus);
        const lines = [
          reportLine(report),
          `自分: ${report.mine.map((from) => pieceAt(position, from)).join("・") || "なし"}`,
          `相手: ${report.opp.map((from) => pieceAt(position, from)).join("・") || "なし"}`,
        ];
        const stuck = pinned.filter((from) => run.rawSources(from, report.index));
        if (stuck.length) {
          lines.push(`${stuck.map((from) => pieceAt(position, from)).join("・")} は、動くと玉を取られるので数えません。`);
        }
        return { lines, marks: map };
      },
    }));
  }

  /** 決めた前提で数え直した利き。 */
  const currentReports = () => withAssignments(run.reports, run.assigned);

  const setNames = (squares) => squares.map(squareName).join("＋");

  function assignCards(title, position) {
    run.assigned.clear();
    const pieces = piecesToAssign(run.reports, position, run.side);
    const cards = pieces.map((piece) => {
      const sets = coverSets(position, piece.index, piece.squares);
      const setsLine = `同時に利かせられる組: ${sets.map(setNames).join(" ／ ")}`;
      return {
        title,
        kind: "assign",
        piece: piece.index,
        candidates: piece.squares,
        question: `${pieceAt(position, piece.index)} は ${names(piece.squares)} に利いています。どのマスに利かせる前提にしますか？ 同時に利かせられるマスは、いくつ選んでもかまいません。`,
        hint: setsLine,
        // 選んだとおりに数え直した差を、選んでいる最中から見せる
        marks: (picked) => assignMarks(piece, picked),
        check: (picked) =>
          coverConflicts(position, piece.index, picked).map(
            ({ moved, lost }) => `${squareName(moved)} へ動くと、${squareName(lost)} の利きが外れます。`,
          ),
        reveal: () => ({
          lines: [
            `${pieceAt(position, piece.index)} は ${names(run.assigned.get(piece.index))} に利かせる前提にします。`,
            setsLine,
          ],
          marks: assignMarks(piece, run.assigned.get(piece.index)),
        }),
      };
    });

    cards.push({
      title,
      kind: "info",
      question: "",
      marks: () => badgeMarks(currentReports()),
      reveal() {
        const reports = currentReports();
        const lines =
          pieces.length === 0
            ? ["相手の利きがあるマスを受けている駒は、どれも全部のマスに同時に利かせられます。選ぶ必要はありません。"]
            : [
                "この前提で数え直しました。この後の項目も、この数で確かめます。",
                ...reports.filter((report) => report.opp.length > 0).map(reportLine),
              ];
        return { lines, marks: badgeMarks(reports) };
      },
    });
    return cards;
  }

  function assignMarks(piece, picked) {
    const reports = withAssignments(run.reports, new Map([...run.assigned, [piece.index, picked]]));
    const map = new Map();
    for (const report of reports) {
      if (!piece.squares.includes(report.index)) continue;
      mark(map, report.index, picked.includes(report.index) ? "drill-picked" : "drill-near").badge = {
        text: signed(report.diff),
        tone: toneOf(report.diff),
      };
    }
    mark(map, piece.index, "drill-mine");
    return map;
  }

  function squaresCard(title, reports, question, test, describe) {
    const answer = reports.filter(test).map((report) => report.index);
    return {
      title,
      kind: "squares",
      question: `${question}（無ければ、そのまま答え合わせ）`,
      candidates: reports.map((report) => report.index),
      answer,
      marks: () => nearMarks(reports),
      reveal() {
        const map = badgeMarks(reports);
        for (const square of answer) mark(map, square, "drill-focus");
        return { lines: [`答え: ${names(answer)}`, ...describe(reports.filter(test))], marks: map };
      },
    };
  }

  function exchangeCards(title, position, reports) {
    const close = (report) => report.diff === 0.5;
    const cards = [
      squaresCard(title, reports, "0.5差で勝っているマスを、盤で選んでください。", close, () => []),
    ];
    for (const report of reports.filter(close)) {
      // ほかのマスに利かせる前提にした駒は、この取り合いには使わない
      const unused = [...run.assigned]
        .filter(([from, squares]) => from !== report.index && !squares.includes(report.index))
        .map(([from]) => from);
      const result = exchangeOn(position, report.index, unused);
      if (!result) continue;
      const own = result.gained[run.side];
      const their = result.gained[run.side === "w" ? "b" : "w"];
      const kept = result.holder === run.side;
      cards.push({
        title,
        kind: "choice",
        question: `${squareName(report.index)} で取れるだけ取り合うと、最後に残るのはどちらの駒ですか？`,
        choices: ["自分の駒", "相手の駒"],
        answer: kept ? 0 : 1,
        marks: () => new Map([[report.index, { classes: ["drill-focus"] }]]),
        reveal: () => ({
          lines: [
            `${kept ? "自分" : "相手"}の駒が残ります。取り合い: ${result.texts.join(" ")}`,
            `自分が取った駒: ${captured(own)}／相手が取った駒: ${captured(their)}`,
            ...(unused.length ? [`使わない前提の駒: ${unused.map((from) => pieceAt(position, from)).join("・")}`] : []),
            "相手に渡る駒で、次に玉が危なくならないかも確かめてください（安い駒から取り合った場合です）。",
          ],
          marks: new Map([[report.index, { classes: ["drill-focus"] }]]),
          line: result,
        }),
      });
    }
    return cards;
  }

  function losingCards(title, reports) {
    return [
      squaresCard(
        title,
        reports,
        "利きで負けているマスを、盤で選んでください（0.5差も含む）。",
        (report) => report.diff < 0,
        (losing) =>
          losing.length
            ? [...losing.map(reportLine), "受ける・逃げる・攻めを消すなど、このマスへの対処を考えてから指しましょう。"]
            : ["負けているマスはありません。"],
      ),
    ];
  }

  function knightCards(title, position) {
    const threat = knightThreat(position, run.side);
    const reason = [
      `自玉のマスに自分の利き: ${threat.kingBare ? "なし" : "あり"}`,
      `相手の持ち駒の桂: ${threat.hasKnight ? "あり" : "なし"}`,
      `桂を打って王手になる空きマス: ${names(threat.squares)}`,
    ];
    const marks = () => {
      const map = new Map([[kingSquare(position, run.side), { classes: ["drill-mine"] }]]);
      for (const square of threat.squares) mark(map, square, "drill-focus");
      return map;
    };
    const cards = [
      {
        title,
        kind: "choice",
        question: "自玉のマスに自分の利きが無く、相手が桂を打って王手できる形ですか？",
        choices: ["はい", "いいえ"],
        answer: threat.met ? 0 : 1,
        marks: () => new Map([[kingSquare(position, run.side), { classes: ["drill-focus"] }]]),
        reveal: () => ({
          lines: [threat.met ? "はい。詰みがないか確かめます。" : "いいえ。この条件には当てはまりません。", ...reason],
          marks: marks(),
        }),
      },
    ];
    if (!threat.met) return cards;

    if (countAttacks(position)[run.side === "w" ? "b" : "w"][kingSquare(position, run.side)] > 0) {
      cards.push(infoCard(title, "いま王手をかけられています。まず、どう受けるかを考えてください。", marks));
      return cards;
    }

    // 「自分が何もしなかったら詰むか」を、相手の手番にしてエンジンに調べさせる
    const start = { ...position, turn: run.side === "w" ? "b" : "w" };
    cards.push({
      title,
      kind: "choice",
      question: "いま相手の手番だとしたら、自玉は詰みますか？ 連続王手を順に読んでください。",
      choices: ["詰む", "詰まない"],
      marks,
      async prepare() {
        const mate = await findMate(start);
        this.answer = mate === undefined ? null : mate ? 0 : 1;
        this.mate = mate;
      },
      reveal() {
        if (this.mate === undefined) return { lines: ["詰みを調べられませんでした。"], marks: marks() };
        if (this.mate === null) {
          return { lines: ["エンジンの読みでは、詰みは見つかりませんでした（短い時間の読みなので、絶対ではありません）。"], marks: marks() };
        }
        const line = matingLine(start, this.mate.pv, run.side);
        return {
          lines: [
            `詰みます（${line.allChecks ? "連続王手" : "王手でない手を含む"}）: ${line.texts.join(" ")}`,
            "桂を打たれる・玉に利きが無い、のどちらかを外す手を考えましょう。",
          ],
          marks: marks(),
          line,
        };
      },
    });
    return cards;
  }

  function infoCard(title, text, marks = () => new Map()) {
    return { title, kind: "info", question: "", marks, reveal: () => ({ lines: text ? [text] : [], marks: marks() }) };
  }

  /** 1つの項目の札を作る。前の項目で決めた前提を使うので、その項目に来てから作る。 */
  function buildCards(item) {
    const { position } = run;
    switch (guideOf(item)) {
      case "count": return countCards(item.text, position, run.reports, pinnedSquares(position, run.side));
      case "overload": return assignCards(item.text, position);
      case "exchange": return exchangeCards(item.text, position, currentReports());
      case "losing": return losingCards(item.text, currentReports());
      case "knight": return knightCards(item.text, position);
      default: return [infoCard(item.text, "盤を見て確かめたら「次へ」を押してください。")];
    }
  }

  // ---- 進行 ----

  /**
   * ガイドを始める。
   * @param {{items: object[], position: object, side: "w"|"b", style: "answer"|"show", sources: object}} options
   */
  function start({ items, position, side, style, sources }) {
    run = {
      position, side, style, items, itemAt: 0, cards: [], at: 0, step: null, correct: 0, asked: 0, startedAt: Date.now(),
      reports: neighborReports(position, side),
      assigned: new Map(), // 駒のマス → 利かせる前提のマス
      rawSources: (from, to) => sources[side][to].includes(from),
    };
    run.cards = buildCards(items[0]);
    showCard();
  }

  function stop() {
    if (!run) return;
    run = null;
    ui.panel.hidden = true;
  }

  function showCard() {
    const card = run.cards[run.at];
    run.step = { card, shown: null, picked: new Set(), counts: { mine: null, opp: null }, verdict: null, lineAt: 0, busy: false, problems: [] };
    if (card.kind === "info" || (run.style === "show" && card.kind !== "assign")) reveal(null);
    else update();
  }

  /** 答え合わせ。given が null なら、答えずに見るだけ。 */
  async function reveal(given) {
    const { step } = run;
    const { card } = step;
    if (step.busy || step.shown) return;
    if (card.prepare) {
      step.busy = true;
      update();
      await card.prepare();
      if (!run || run.step !== step) return; // 待っている間に飛ばした
      step.busy = false;
    }
    if (given !== null && card.answer !== null) {
      step.verdict = isCorrect(card, given);
      run.asked += 1;
      if (step.verdict) run.correct += 1;
    }
    step.shown = card.reveal();
    update();
  }

  /** 選んだマスを、その駒の前提にする。同時に利かせられない組があれば、選び直してもらう。 */
  function assign() {
    const { step } = run;
    const picked = [...step.picked];
    const problems = step.card.check(picked);
    if (step.verdict === null) {
      // 成績は、最初に決めたときに同時に利く組だけを選べていたか
      step.verdict = problems.length === 0;
      run.asked += 1;
      if (step.verdict) run.correct += 1;
    }
    step.problems = problems;
    if (problems.length === 0) {
      run.assigned.set(step.card.piece, picked);
      step.shown = step.card.reveal();
    }
    update();
  }

  function isCorrect(card, given) {
    if (card.kind === "counts") return given.mine === card.answer.mine && given.opp === card.answer.opp;
    if (card.kind === "squares") {
      return given.length === card.answer.length && given.every((square) => card.answer.includes(square));
    }
    return given === card.answer;
  }

  function next() {
    if (!run) return;
    if (run.done || run.step.busy) {
      if (run.done) finish();
      return;
    }
    run.at += 1;
    if (run.at < run.cards.length) {
      showCard();
      return;
    }
    run.itemAt += 1;
    if (run.itemAt < run.items.length) {
      run.cards = buildCards(run.items[run.itemAt]);
      run.at = 0;
      showCard();
      return;
    }
    if (run.asked === 0) {
      finish();
      return;
    }
    // 最後に成績を出す
    const seconds = Math.round((Date.now() - run.startedAt) / 1000);
    run.done = `${run.asked}問中${run.correct}問 正解（${seconds}秒）`;
    run.step = null;
    update();
  }

  function finish() {
    stop();
    onFinish();
  }

  /** 盤のマスが押されたとき。 */
  function onSquare(index) {
    const step = run?.step;
    if (!step || step.shown || !["squares", "assign"].includes(step.card.kind) || !step.card.candidates.includes(index)) return;
    if (!step.picked.delete(index)) step.picked.add(index);
    step.problems = [];
    update();
  }

  // ---- 表示 ----

  function button(text, onClick, chosen = false) {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = text;
    if (chosen) el.classList.add("chosen");
    el.addEventListener("click", onClick);
    return el;
  }

  function bar(...children) {
    const el = document.createElement("div");
    el.className = "bar";
    el.append(...children);
    return el;
  }

  function line(text, className = "") {
    const el = document.createElement("p");
    el.textContent = text;
    el.className = className;
    return el;
  }

  function answerControls(step) {
    const { card } = step;
    if (step.busy) return [line("調べています…")];
    if (step.shown) return [];
    if (card.kind === "counts") {
      return [["mine", "自分の利き"], ["opp", "相手の利き"]].map(([key, label]) => {
        const name = document.createElement("span");
        name.className = "label";
        name.textContent = label;
        const buttons = Array.from({ length: MAX_COUNT + 1 }, (_, count) => {
          const el = button(count === MAX_COUNT ? `${count}+` : String(count), () => {
            step.counts[key] = count;
            if (step.counts.mine !== null && step.counts.opp !== null) reveal(step.counts);
            else update();
          }, step.counts[key] === count);
          el.setAttribute("aria-label", `${label} ${count}`);
          return el;
        });
        const row = bar(name, ...buttons);
        row.classList.add("counts");
        return row;
      });
    }
    if (card.kind === "choice") return [bar(...card.choices.map((text, at) => button(text, () => reveal(at))))];
    if (card.kind === "assign") {
      const text = step.picked.size ? `${names([...step.picked])} に利かせる` : "どのマスにも利かせない";
      return [...(run.style === "show" ? [line(card.hint)] : []), bar(button(text, assign))];
    }
    return [bar(button("答え合わせ", () => reveal([...step.picked])))];
  }

  function verdictLine({ card, verdict }) {
    if (card.kind === "assign") return line(verdict ? "○ 同時に利かせられます" : "選び直して決めました", verdict ? "ok" : "");
    return line(verdict ? "○ 正解" : "× ちがいます", verdict ? "ok" : "ng");
  }

  function lineControls(step) {
    const moves = step.shown?.line;
    if (!moves) return [];
    const last = moves.positions.length - 1;
    const forward = button("1手進める", () => { step.lineAt += 1; update(); });
    forward.disabled = step.lineAt >= last;
    const back = button("最初に戻す", () => { step.lineAt = 0; update(); });
    back.disabled = step.lineAt === 0;
    return [bar(forward, back, line(step.lineAt === 0 ? "盤で手順を見られます" : `${step.lineAt}/${last} ${moves.texts[step.lineAt - 1]}`))];
  }

  function update() {
    ui.panel.hidden = false;
    ui.answer.textContent = "";
    ui.result.textContent = "";
    if (run.done) {
      ui.progress.textContent = "終わり";
      ui.title.textContent = "おつかれさまでした。確かめたことをもとに指しましょう。";
      ui.question.textContent = "";
      ui.result.append(line(run.done, run.correct === run.asked ? "ok" : ""));
      ui.next.textContent = "盤に戻って指す";
      ui.next.hidden = false;
      ui.skip.hidden = true;
    } else {
      const { step } = run;
      ui.progress.textContent = `${run.itemAt + 1}/${run.items.length}項目${run.cards.length > 1 ? `（${run.at + 1}/${run.cards.length}）` : ""}`;
      ui.title.textContent = step.card.title;
      ui.question.textContent = step.card.question;
      ui.answer.append(...answerControls(step));
      if (step.problems.length) {
        ui.result.append(line("× 同時には利かせられません。選び直してください。", "ng"), ...step.problems.map((text) => line(text)));
      }
      if (step.shown) {
        if (step.verdict !== null) ui.result.append(verdictLine(step));
        ui.result.append(...step.shown.lines.map((text) => line(text)), ...lineControls(step));
      }
      ui.next.textContent = run.at === run.cards.length - 1 && run.itemAt === run.items.length - 1 && run.asked === 0 ? "盤に戻って指す" : "次へ";
      ui.next.hidden = !step.shown;
      ui.skip.hidden = false;
    }
    render();
    ui.panel.scrollIntoView({ block: "nearest" }); // 盤のすぐ下のボタンが、画面の外に出ないように
  }

  /**
   * いま盤に重ねるもの。ガイド中でなければ null。
   * @returns {{position: object, marks: Map, hideNumbers: boolean}|null}
   */
  function view() {
    if (!run) return null;
    if (run.done || !run.step) return { position: run.position, marks: new Map(), hideNumbers: false };
    const { step } = run;
    const moves = step.shown?.line;
    const moving = moves && step.lineAt > 0;
    const marks = step.shown ? step.shown.marks : step.card.marks([...step.picked]);
    if (!step.shown && step.card.kind === "squares") for (const square of step.picked) marks.set(square, { classes: ["drill-picked"] });
    return {
      position: moving ? moves.positions[step.lineAt] : run.position,
      marks: moving ? new Map() : marks,
      hideNumbers: !step.shown, // 数字が答えになるので、答えるまでは隠す
    };
  }

  ui.next.addEventListener("click", next);
  ui.skip.addEventListener("click", finish);

  return { start, stop, onSquare, view, get active() { return run !== null; } };
}
