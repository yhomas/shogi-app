// 鍛錬ガイドの画面。思考チェックの項目を順番に、盤に印を出しながら確かめさせる。
//
// 1つの項目は、1枚以上の「札」（card）に分かれる。札の形:
//   { title, question, kind, answer, marks(), numbers, reveal() }
//   kind … "info"（読んで次へ） / "counts"（利きの数を答える） / "choice"（選ぶ） / "squares"（盤のマスを選ぶ）
//   marks() … 答える前に盤に付ける印
//   reveal() … 答えの表示 { lines, marks, line }。line があれば盤で1手ずつ進められる
//
// 盤の描画と指し手は main.js が受け持つ。ここは「いま盤に何を重ねるか」を view() で返すだけ。

import { countAttacks } from "./attack-map.js";
import {
  exchangeOn, guideOf, kingSquare, knightThreat, matingLine, neighborReports, overloadedPieces, pinnedSquares,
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

  function overloadCards(title, position, reports) {
    const pieces = overloadedPieces(reports, position, run.side);
    if (pieces.length === 0) {
      return [infoCard(title, "相手の利きがあるマスを、1枚で2つ以上受けている駒はありません。", () => badgeMarks(reports))];
    }
    return pieces.map((piece) => ({
      title,
      kind: "choice",
      question: `${pieceAt(position, piece.index)} は ${names(piece.squares)} を1枚で受けています。どこか1つで使っても、ほかのマスは守りきれますか？`,
      choices: ["守りきれる", "足りなくなる"],
      answer: isShort(piece) ? 1 : 0,
      marks: () => overloadMarks(piece),
      reveal() {
        const map = overloadMarks(piece);
        for (const report of reports) {
          if (!piece.squares.includes(report.index)) continue;
          map.get(report.index).badge = { text: signed(report.diff), tone: toneOf(report.diff) };
        }
        return {
          lines: [
            isShort(piece)
              ? `足りなくなります。ほかで使うと利きが負けるマス: ${names(piece.broken)}`
              : "この駒を1つのマスで使っても、ほかのマスの利きは負けに変わりません。",
          ],
          marks: map,
        };
      },
    }));
  }

  // broken のマス自身で使うぶんには足りている。「ほかのマスで使ったとき」に負けるマスがあれば足りない
  function isShort(piece) {
    return piece.broken.length > 0;
  }

  function overloadMarks(piece) {
    const map = new Map();
    for (const square of piece.squares) mark(map, square, "drill-focus");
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
      const result = exchangeOn(position, report.index);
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

  function buildCards(items, position) {
    const reports = neighborReports(position, run.side);
    const pinned = pinnedSquares(position, run.side);
    return items.flatMap((item) => {
      switch (guideOf(item)) {
        case "count": return countCards(item.text, position, reports, pinned);
        case "overload": return overloadCards(item.text, position, reports);
        case "exchange": return exchangeCards(item.text, position, reports);
        case "losing": return losingCards(item.text, reports);
        case "knight": return knightCards(item.text, position);
        default: return [infoCard(item.text, "盤を見て確かめたら「次へ」を押してください。")];
      }
    });
  }

  // ---- 進行 ----

  /**
   * ガイドを始める。
   * @param {{items: object[], position: object, side: "w"|"b", style: "answer"|"show", sources: object}} options
   */
  function start({ items, position, side, style, sources }) {
    run = {
      position, side, style, cards: [], at: 0, step: null, correct: 0, asked: 0, startedAt: Date.now(),
      rawSources: (from, to) => sources[side][to].includes(from),
    };
    run.cards = buildCards(items, position);
    showCard();
  }

  function stop() {
    if (!run) return;
    run = null;
    ui.panel.hidden = true;
  }

  function showCard() {
    const card = run.cards[run.at];
    run.step = { card, shown: null, picked: new Set(), counts: { mine: null, opp: null }, verdict: null, lineAt: 0, busy: false };
    if (card.kind === "info" || run.style === "show") reveal(null);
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
    if (!step || step.shown || step.card.kind !== "squares" || !step.card.candidates.includes(index)) return;
    if (!step.picked.delete(index)) step.picked.add(index);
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
    return [bar(button("答え合わせ", () => reveal([...step.picked])))];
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
      ui.progress.textContent = `${run.at + 1}/${run.cards.length}`;
      ui.title.textContent = step.card.title;
      ui.question.textContent = step.card.question;
      ui.answer.append(...answerControls(step));
      if (step.shown) {
        if (step.verdict !== null) ui.result.append(line(step.verdict ? "○ 正解" : "× ちがいます", step.verdict ? "ok" : "ng"));
        ui.result.append(...step.shown.lines.map((text) => line(text)), ...lineControls(step));
      }
      ui.next.textContent = run.at === run.cards.length - 1 && run.asked === 0 ? "盤に戻って指す" : "次へ";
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
    const marks = step.shown ? step.shown.marks : step.card.marks();
    if (!step.shown) for (const square of step.picked) marks.set(square, { classes: ["drill-picked"] });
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
