// 対局の流れ。画面とエンジンをつなぐ。
//
// 状態は phase で表す。
//   idle      … 起動中
//   human     … 自分の手番。駒を選んで指せる
//   thinking  … AIの手番。利きの表示は消す（盤面が読みにくくなるため）
//   over      … 終局。詰み、またはエンジンが指せなかった
//
// 自分の手番の流れ:
//   駒（または持ち駒）をタップ → 行き先を点滅表示 → タップで確定
//   → applyMove → 合法手を引き直す → AIの手番ならエンジンに指させる

import { createInitialPosition, boardIndex } from "./state.js";
import { boardToSfen, engineToSquare, squareToEngine } from "./coords.js";
import { attackSources, countAttacks } from "./attack-map.js";
import { GUIDE_TYPES } from "./drill.js";
import { createDrill } from "./drill-view.js";
import { renderBoard } from "./board.js";
import { lastMoveMark } from "./last-move.js";
import { describeScore, formatPv, squareToJapanese } from "./pv-text.js";
import { nameOf, shogiMoveText, shogiPvText } from "./move-text.js";
import { createEngine, guardCrossOriginIsolation } from "./usi-engine.js";
import { applyMove, destinationsFrom, enumerateLegalMoves, replayMoves, resolveMove } from "./moves.js";
import { parseKif } from "./kif-parser.js";
import { decodeKif } from "./kif-text.js";
import { evaluate, loadItems, saveItems } from "./checklist.js";
import { loadStrengthSettings, normalizeStrengthSettings, saveStrengthSettings } from "./settings.js";
import { applyTransferText, toTransferText, transferFileName } from "./transfer.js";
import { hasProgress, loadGame, saveGame } from "./game-store.js";

const HAND_LABELS = { P: "歩", L: "香", N: "桂", S: "銀", G: "金", B: "角", R: "飛" };
const HAND_ORDER = ["R", "B", "G", "S", "N", "L", "P"];

// チェック項目の条件。仕様 4.4 の表と同じ。
const CONDITION_TYPES = [
  ["always", "いつも"],
  ["opponentMovedPiece", "相手が指定の駒を動かした"],
  ["opponentCapturedPiece", "相手が指定の駒を取った（直前の手で）"],
  ["opponentHandHasPiece", "相手が指定の駒を持っている"],
  ["opponentInCheck", "相手に王手をかけている"],
  ["myKingThreatened", "自分の玉が相手の利きに入っている"],
  ["myCapturedPiece", "自分が指定の駒を取った（直前の手で）"],
  ["handHasPiece", "自分の指定の駒が持ち駒にある"],
];

const ui = {
  board: document.getElementById("board"),
  depth: document.getElementById("depth"),
  handMine: document.getElementById("hand-mine"),
  handOpp: document.getElementById("hand-opp"),
  undo: document.getElementById("undo"),
  redo: document.getElementById("redo"),
  mode: document.getElementById("attack-mode"),
  showMine: document.getElementById("show-mine"),
  showOpp: document.getElementById("show-opp"),
  message: document.getElementById("message"),
  kifFile: document.getElementById("kif-file"),
  kifUpto: document.getElementById("kif-upto"),
  kifUptoLabel: document.getElementById("kif-upto-label"),
  kifApply: document.getElementById("kif-apply"),
  previewBar: document.getElementById("preview-bar"),
  previewStart: document.getElementById("preview-start"),
  previewBack: document.getElementById("preview-back"),
  kifStatus: document.getElementById("kif-status"),
  kifClipboard: document.getElementById("kif-clipboard"),
  kifPasteWrap: document.getElementById("kif-paste-wrap"),
  kifPaste: document.getElementById("kif-paste"),
  kifPasteLoad: document.getElementById("kif-paste-load"),
  mySide: document.getElementById("my-side"),
  checkPanel: document.getElementById("check-panel"),
  checkList: document.getElementById("check-list"),
  checkMove: document.getElementById("check-move"),
  checkClose: document.getElementById("check-close"),
  itemText: document.getElementById("item-text"),
  itemGroup: document.getElementById("item-group"),
  itemCondition: document.getElementById("item-condition"),
  itemHint: document.getElementById("item-hint"),
  itemPiece: document.getElementById("item-piece"),
  itemGuide: document.getElementById("item-guide"),
  itemPriority: document.getElementById("item-priority"),
  itemAdd: document.getElementById("item-add"),
  itemList: document.getElementById("item-list"),
  itemStatus: document.getElementById("item-status"),
  modeDepth: document.getElementById("mode-depth"),
  modeElo: document.getElementById("mode-elo"),
  skill: document.getElementById("skill"),
  elo: document.getElementById("elo"),
  threads: document.getElementById("threads"),
  hashMb: document.getElementById("hash-mb"),
  multiPv: document.getElementById("multi-pv"),
  playMode: document.getElementById("play-mode"),
  settingsSave: document.getElementById("settings-save"),
  settingsStatus: document.getElementById("settings-status"),
  settingsExport: document.getElementById("settings-export"),
  settingsImport: document.getElementById("settings-import"),
  settingsFile: document.getElementById("settings-file"),
  settingsText: document.getElementById("settings-text"),
  settingsTransferStatus: document.getElementById("settings-transfer-status"),
  strengthHint: document.getElementById("strength-hint"),
  analysisPanel: document.getElementById("analysis-panel"),
  analysisNote: document.getElementById("analysis-note"),
  analysisSummary: document.getElementById("analysis-summary"),
  pvList: document.getElementById("pv-list"),
  drillGroup: document.getElementById("drill-group"),
  drillStart: document.getElementById("drill-start"),
  drillStop: document.getElementById("drill-stop"),
  drillStatus: document.getElementById("drill-status"),
};

let position = createInitialPosition();
let legalMoves = [];
let history = [];
let phase = "idle";
let selectedSquare = null;
let selectedHand = null;
let destinations = [];
let mySide = "w";
let engine = null;
let parsedKif = null;
let checkItems = [];
let editingItem = null; // 文章を直している最中の項目（一覧の行を入力欄にする）
let redoStack = [];
let lastMoveInfo = null;
let plyCount = 0;
let settings = null;
let studyMode = false;
let analysisToken = 0;
let ended = null; // 終局の知らせ（対局中は null）。保存して、読み直しても終局のままにする
// 対局の流れの番号。指す・戻す・投了・新対局などで進める。
// エンジンの返事を待っている間に番号が進んでいたら、その返事はもう今の局面のものではないので捨てる。
let gameToken = 0;
// 棋譜の局面を表示している間、元の対局をここに控えておく（表示していなければ null）
let previewBackup = null;

const opponentOf = (side) => (side === "w" ? "b" : "w");
const sideName = (side) => (side === "w" ? "先手" : "後手");

// 盤の下に出す、伝えるべき文言（エラー・終局の知らせなど）。
// 空のときは、手番の様子（AIが考えています… など）を出す。
let messageOverride = "";
let messageIsState = true; // 赤くしない知らせ（手番の様子と同じ色）かどうか
let noticeTimer = null; // 一時的な知らせを消すタイマー
let noticeShowing = false; // いま出しているのが一時的な知らせかどうか

function setMessage(text) {
  stopNoticeTimer();
  noticeShowing = false;
  messageOverride = text;
  messageIsState = false;
  renderMessage();
}

function stopNoticeTimer() {
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
}

/**
 * 一時的な知らせを出す（盤面の復元など）。手番の様子と同じ色で出し、しばらくしたら戻す。
 * @param {string} text
 * @param {number} [ms]
 */
function showNotice(text, ms = 10000) {
  stopNoticeTimer();
  noticeShowing = true;
  messageOverride = text;
  messageIsState = true;
  renderMessage();
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    noticeShowing = false;
    messageOverride = "";
    renderMessage();
  }, ms);
}

/** 一時的な知らせだけを消す（盤を触ったときなど）。エラーや終局の文言は消さない。 */
function clearNotice() {
  if (!noticeShowing) return;
  stopNoticeTimer();
  noticeShowing = false;
  messageOverride = "";
  renderMessage();
}

/** 手番の様子。画面の上に手番の行を置かなくなったので、ここに出す。 */
function stateMessage() {
  const side = sideName(position.turn);
  if (previewBackup) return `棋譜の${plyCount}手目を表示しています（対局はまだ始まっていません）`;
  if (phase === "thinking") return `${side}　AIが考えています…`;
  if (phase === "human") {
    return position.turn === mySide ? `${side}　あなたの手番です` : `${side}　AIの手番です（「待った」か「進む」で移動できます）`;
  }
  if (phase === "over") return "終局";
  return "準備中";
}

/** 盤の下の表示。伝えるべき文言があればそれを、無ければ手番の様子を出す。 */
function renderMessage() {
  ui.message.textContent = messageOverride || stateMessage();
  // 手番の様子や一時的な知らせは、赤いエラー表示と区別できる色にする
  ui.message.classList.toggle("state", messageOverride === "" || messageIsState);
}

function clearSelection() {
  selectedSquare = null;
  selectedHand = null;
  destinations = [];
}

function destinationIndexes() {
  return destinations.map((square) => {
    const { column, rank } = engineToSquare(square);
    return boardIndex(column, rank);
  });
}

function selectedIndex() {
  if (!selectedSquare) return null;
  const { column, rank } = engineToSquare(selectedSquare);
  return boardIndex(column, rank);
}

/**
 * 最新の手の移動元・移動先（盤面のインデックス）。自分・相手を問わず、常に1手だけ。
 */
function lastMoveIndex() {
  const mark = lastMoveMark(lastMoveInfo);
  if (!mark) return null;
  const toIndex = (square) => {
    if (!square) return null;
    const { column, rank } = engineToSquare(square);
    return boardIndex(column, rank);
  };
  return { from: toIndex(mark.from), to: toIndex(mark.to), mine: mark.owner === mySide };
}

function render() {
  syncAttackToggles();
  updateStrengthFields();
  // AIの手番中は利きの表示を消す
  // 鍛錬ガイドの間は、ガイドの局面と印を重ねる（取り合いの手順を盤で見せることがある）
  const guide = drill.view();
  const shown = guide?.position ?? position;
  const mode = phase === "thinking" || guide?.hideNumbers ? "none" : attackMode();
  renderBoard(ui.board, shown, {
    attacks: countAttacks(shown),
    mode,
    mySide,
    selected: selectedIndex(),
    destinations: destinationIndexes(),
    // 取り合いや詰みの手順を盤で進めている間は、実際の局面ではないので付けない
    lastMove: shown === position ? lastMoveIndex() : null,
    marks: guide?.marks ?? null,
    arrows: guide?.arrows ?? [],
  });
  renderHands(shown.hands);
  syncControlStates();
  renderMessage();
  updateAnalysisPanelState();
  syncResignButton();
  ui.previewBar.hidden = previewBackup === null;
  syncBoardFlip(); // 自分の側に合わせて盤を反転（読み込み直したときもここでそろう）
  scheduleSaveGame(); // 盤面が変わったので、続きを復元できるように保存しておく
}

/** 戻る・進むを押せるかどうかを整える（画面の上に手番の文字は出さない）。 */
function syncControlStates() {
  ui.undo.disabled = history.length === 0 || phase === "thinking" || phase === "idle";
  ui.redo.disabled = redoStack.length === 0 || phase === "thinking" || phase === "idle";
}

function renderHands(hands) {
  renderHand(ui.handMine, hands[mySide], !drill.active);
  renderHand(ui.handOpp, hands[opponentOf(mySide)], false);
}

function renderHand(host, hand, clickable) {
  host.textContent = "";
  let any = false;
  for (const type of HAND_ORDER) {
    const count = hand[type] ?? 0;
    if (count === 0) continue;
    any = true;
    // 駒と枚数を、1つの入れ物（.hand-item）にまとめる。
    // 枚数を駒の中に入れると、駒の字が数の分だけ押されて中央からずれるため、
    // 枚数は駒の外（右横）に別の要素として出す。
    const item = document.createElement("span");
    item.className = "hand-item";
    const el = document.createElement("button");
    el.type = "button";
    el.className = "hand-piece";
    // 盤上の駒と同じ大きさになるよう、種類ごとの比率を持たせる
    const HAND_SCALE = { K: 1.0, R: 0.92, B: 0.92, G: 0.85, S: 0.85, N: 0.78, L: 0.78, P: 0.72 };
    el.style.setProperty("--piece-scale", String(HAND_SCALE[type] ?? 0.85));
    if (clickable && phase === "human" && position.turn === mySide) {
      el.classList.add("clickable");
      if (selectedHand === type) el.classList.add("selected");
      el.addEventListener("click", () => onHandClick(type));
    } else {
      el.disabled = true;
    }
    el.textContent = HAND_LABELS[type];
    // 画面には枚数を別に出しているので、読み上げ用の名前にも枚数を持たせる
    el.setAttribute("aria-label", count > 1 ? `${HAND_LABELS[type]} ${count}枚` : HAND_LABELS[type]);
    item.appendChild(el);
    if (count > 1) {
      const countEl = document.createElement("span");
      countEl.className = "hand-count";
      countEl.textContent = `×${count}`;
      item.appendChild(countEl);
    }
    host.appendChild(item);
  }
  if (!any) host.textContent = "持ち駒なし";
}

function onHandClick(type) {
  if (phase !== "human" || position.turn !== mySide || drill.active) return;
  const from = `${type}@`;
  const dests = destinationsFrom(legalMoves, from);
  if (dests.length === 0) return;
  selectedHand = type;
  selectedSquare = null;
  destinations = dests;
  render();
}

function onSquareClick(column, rank) {
  if (phase !== "human" || position.turn !== mySide) return;
  if (drill.active) return; // ガイドの間は指せない
  const square = squareToEngine(column, rank);

  // 点滅している行き先をタップした → 指す
  if (destinations.includes(square) && (selectedSquare || selectedHand)) {
    playHumanMove(selectedSquare ?? `${selectedHand}@`, square);
    return;
  }

  // 自分の駒をタップした → 選ぶ。同じ駒をもう一度タップしたら選択を解除する
  const piece = position.board[boardIndex(column, rank)];
  if (piece && piece.owner === mySide) {
    if (selectedSquare === square) {
      clearSelection();
      render();
      return;
    }
    const dests = destinationsFrom(legalMoves, square);
    if (dests.length === 0) {
      clearSelection();
      render();
      return;
    }
    selectedSquare = square;
    selectedHand = null;
    destinations = dests;
    render();
    return;
  }

  clearSelection();
  render();
}

function playHumanMove(from, to) {
  const choice = resolveMove(legalMoves, from, to);
  if (!choice) {
    clearSelection();
    render();
    return;
  }
  let move = choice.move;
  if (choice.needsPromotionChoice) {
    // 成るか成らないかを本人に選んでもらう
    move = window.confirm("成りますか？") ? choice.promoted : choice.plain;
  }
  // 検討（go depth）が走っていると bestmove の受け取りが混ざるので止める
  cancelAnalysis();
  commitMove(move);
}

// ---- 指す前のチェック ----

function squareIndexOf(engineSquare) {
  const { column, rank } = engineToSquare(engineSquare);
  return boardIndex(column, rank);
}

/** 手を適用する前に作る、その手の情報。動かした駒の種類はこの時点でしか分からない。 */
function moveInfoFrom(move, beforePosition) {
  if (move.includes("@")) {
    const [letter, to] = move.split("@");
    // 打つ手は動かした駒が盤上に無いので、持ち主は「その時点の手番」から決める。
    // ここが抜けていると owner が undefined になり、最後の手の表示（lastMoveMark）と
    // チェック項目の「相手が指定の駒を動かした」が、打ち手だけ働かなくなる。
    return {
      raw: move,
      from: null,
      to,
      isDrop: true,
      type: letter.toUpperCase(),
      owner: beforePosition.turn,
      promoted: false,
    };
  }
  const from = move.slice(0, 2);
  const to = move.slice(2, 4);
  const piece = beforePosition.board[squareIndexOf(from)] ?? null;
  return {
    raw: move,
    from,
    to,
    isDrop: false,
    type: piece ? piece.type : null,
    owner: piece ? piece.owner : null,
    promoted: piece ? piece.promoted : false,
  };
}

/**
 * その手（info）で取った駒。取っていなければ null。
 * 取った駒はもう盤上に無いので、指す前の局面（beforePosition）から読む。
 */
function capturedPiece(info, beforePosition) {
  if (!info || info.isDrop || !info.to || !beforePosition) return null;
  return beforePosition.board[squareIndexOf(info.to)] ?? null;
}

function buildContext() {
  // 履歴の最後の1件は「直前の手を指す前の局面」を持っている
  const beforeOpponent = history[history.length - 1];
  const beforeMine = history[history.length - 2];
  return {
    position,
    lastMove: lastMoveInfo ? lastMoveInfo.raw : null,
    lastMoveInfo,
    // 直前の手で取った駒（相手の手は最後の履歴、自分の手はその1つ前の履歴から見る）
    opponentCaptured: capturedPiece(lastMoveInfo, beforeOpponent?.position),
    myCaptured: capturedPiece(beforeOpponent?.lastMoveInfo, beforeMine?.position),
    mySide,
  };
}

function closeCheckPanel() {
  ui.checkPanel.hidden = true;
  ui.checkList.textContent = "";
  ui.checkMove.textContent = "";
  drill.stop(); // 局面が変わるので、ガイドも終える
}

/** 最後の手を、いまの盤にある駒から書く。「右」「直」などの区別は付かない。 */
function lastMoveFromBoard() {
  const dropped = lastMoveInfo.raw.includes("@");
  const to = dropped ? lastMoveInfo.raw.split("@")[1] : lastMoveInfo.raw.slice(2, 4);
  const { column, rank } = engineToSquare(to);
  const piece = position.board[boardIndex(column, rank)];
  if (!piece) return "";
  const name = lastMoveInfo.raw.endsWith("+") ? `${nameOf({ ...piece, promoted: false })}成` : nameOf(piece);
  return `${piece.owner === "w" ? "▲" : "△"}${squareToJapanese(to)}${name}${dropped ? "打" : ""}`;
}

/** 相手の直前の手を、棋譜と同じ書き方（△３四歩）で示す。無ければ空文字。 */
function describeLastMove() {
  if (!lastMoveInfo) return "";
  // 直前の局面は、履歴の最後の1件（手を指す直前に控えた局面）
  const before = history[history.length - 1];
  if (!before) return lastMoveFromBoard(); // 棋譜の途中から始めた直後は、履歴がまだ無い
  try {
    return shogiMoveText(lastMoveInfo.raw, before.position, before.legalMoves);
  } catch (error) {
    return "";
  }
}

/** チェック1件分の行（確かめた印と文章）。 */
function checkListItem(item) {
  const li = document.createElement("li");
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  const text = document.createElement("span");
  text.textContent = item.text;
  if (item.priority === "high") text.classList.add("high");
  label.append(box, text);
  li.appendChild(label);
  return li;
}

/** グループの見出し。ここで、そのグループを出す／出さないを切り替える。 */
function checkGroupItem(name) {
  const li = document.createElement("li");
  li.className = "check-group";
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.checked = shownGroups.has(name);
  box.addEventListener("change", () => {
    setGroupShown(name, box.checked);
    showTurnChecks(); // その場で出し直す
  });
  const text = document.createElement("span");
  text.textContent = name;
  label.append(box, text);
  li.appendChild(label);
  return li;
}

/**
 * この手番で確かめることを出す。
 *
 * 以前は「手を選んだ後の確認」だったが、自分の手番が来た時点（指す前）に見せる。
 * グループに入れた項目は既定では出さない（見出しのチェックで出す）。
 * グループに入れていない項目は、罫線で囲んで「グループなし」と分かるようにする。
 */
function openCheckPanel(items) {
  const last = describeLastMove();
  ui.checkMove.textContent = last ? `相手の直前の手: ${last}` : "あなたの手番です。";
  ui.checkList.textContent = "";

  const ungrouped = [];
  const groups = [];
  for (const item of items) {
    const name = itemGroupName(item);
    if (name === "") {
      ungrouped.push(item);
      continue;
    }
    let group = groups.find((entry) => entry.name === name);
    if (!group) {
      group = { name, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }

  // グループに入れていない項目（先頭）。グループがあるときだけ罫線で囲む
  ungrouped.forEach((item, index) => {
    const li = checkListItem(item);
    if (groups.length > 0) {
      li.classList.add("check-ungrouped");
      if (index === 0) li.classList.add("first");
      if (index === ungrouped.length - 1) li.classList.add("last");
    }
    ui.checkList.appendChild(li);
  });

  // グループ。既定では中身を出さず、見出しのチェックで出す
  for (const group of groups) {
    ui.checkList.appendChild(checkGroupItem(group.name));
    if (!shownGroups.has(group.name)) continue;
    for (const item of group.items) ui.checkList.appendChild(checkListItem(item));
  }

  ui.checkPanel.hidden = false;
  ui.checkPanel.scrollIntoView({ block: "nearest" });
}

/**
 * 自分の手番になったら、いまの局面で当てはまる項目を出す。
 * 当てはまる項目が無いとき、自分の手番でないときは隠す。
 */
function showTurnChecks() {
  if (phase !== "human" || position.turn !== mySide) {
    closeCheckPanel();
    return;
  }
  const items = evaluate(checkItems, buildContext());
  const guided = drillItems(items);
  if (guided.length > 0 && legalMoves.length > 0) {
    closeCheckPanel();
    clearSelection();
    clearAnalysis(); // 候補手が見えると練習にならないので、ガイドが終わってから出す
    cancelAnalysis();
    drill.start({ items: guided, position, side: mySide, lastMove: describeLastMove(), sources: attackSources(position) });
    return;
  }
  if (items.length === 0) {
    closeCheckPanel();
    return;
  }
  drill.stop();
  openCheckPanel(items);
}

// ---- 鍛錬ガイド ----

const DRILL_KEY = "shogi-app.drill.v1";
const ALL_GROUPS = "*"; // 「すべての項目」。グループに入れていない項目だけなら空文字

function loadDrillConfig() {
  const fallback = { on: false, group: null };
  try {
    const saved = JSON.parse(localStorage.getItem(DRILL_KEY) ?? "null");
    if (!saved || typeof saved !== "object") return fallback;
    return {
      on: saved.on === true,
      group: typeof saved.group === "string" ? saved.group : null,
    };
  } catch (error) {
    return fallback;
  }
}

let drillConfig = loadDrillConfig();

/** 設定を変える。端末に残せたら true。 */
function setDrillConfig(changes) {
  drillConfig = { ...drillConfig, ...changes };
  try {
    localStorage.setItem(DRILL_KEY, JSON.stringify(drillConfig));
    return true;
  } catch (error) {
    return false;
  }
}

const inDrillGroup = (item, group) => group === ALL_GROUPS || itemGroupName(item) === group;

/** ガイドで確かめる項目。登録の一覧と同じ順に並べる。使わない設定なら空。 */
function drillItems(items) {
  if (!drillConfig.on || drillConfig.group === null) return [];
  return checkItems.filter((item) => items.includes(item) && inDrillGroup(item, drillConfig.group));
}

const drill = createDrill({
  elements: {
    panel: document.getElementById("drill-panel"),
    progress: document.getElementById("drill-progress"),
    lastMove: document.getElementById("drill-last-move"),
    title: document.getElementById("drill-title"),
    result: document.getElementById("drill-result"),
    next: document.getElementById("drill-next"),
    skip: document.getElementById("drill-skip"),
  },
  render,
  onFinish() {
    render();
    maybeAnalyze();
  },
  findMate,
});

const MATE_SEARCH_MS = 3000;

/**
 * その局面の手番側から詰むかを、エンジンに調べさせる（強さの設定によらず全力で読む）。
 * @returns {Promise<{pv: string[]}|null|undefined>} 詰まなければ null、調べられなければ undefined
 */
async function findMate(target) {
  if (!engine) return undefined;
  const token = (analysisToken += 1);
  let mate = null;
  const unsubscribe = engine.subscribe((line) => {
    if (!line.startsWith("info ") || !/\bpv /.test(line) || token !== analysisToken) return;
    if (/\b(lowerbound|upperbound)\b/.test(line)) return;
    const moves = Number(line.match(/\bscore mate (-?\d+)/)?.[1] ?? 0);
    mate = moves > 0 ? { pv: line.match(/\bpv (.+)$/)[1].trim().split(/\s+/) } : null;
  });
  try {
    await stopRunningSearch();
    if (token !== analysisToken) return undefined;
    applyStrengthSettings();
    engine.setOption("MultiPV", 1);
    engine.setOption("UCI_LimitStrength", "false");
    engine.setOption("Skill Level", 20);
    engine.setPositionSfen(boardToSfen(target));
    await runSearch(() => engine.goMovetime(MATE_SEARCH_MS), unsubscribe);
    return token === analysisToken ? mate : undefined;
  } catch (error) {
    return undefined;
  } finally {
    unsubscribe();
  }
}

/** ダイアログの選択肢を、いまの項目とグループに合わせる。 */
function openDrillDialog() {
  const groups = [...knownGroupNames()];
  const choices = groups.map((name) => [name, `グループ「${name}」`]);
  if (checkItems.some((item) => itemGroupName(item) === "")) choices.push(["", "グループに入れていない項目"]);
  if (checkItems.length > 0) choices.push([ALL_GROUPS, "すべての項目"]);

  ui.drillGroup.textContent = "";
  for (const [value, label] of choices) {
    const count = checkItems.filter((item) => item.enabled !== false && inDrillGroup(item, value)).length;
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `${label}（${count}件）`;
    ui.drillGroup.appendChild(option);
  }
  const preferred = drillConfig.group ?? (groups.includes("終盤") ? "終盤" : null);
  if (choices.some(([value]) => value === preferred)) ui.drillGroup.value = preferred;
  ui.drillStart.disabled = choices.length === 0;
  ui.drillStop.hidden = !drillConfig.on;
  ui.drillStart.textContent = drillConfig.on ? "この内容で始め直す" : "ガイドを始める";
  if (choices.length === 0) ui.drillStatus.textContent = "先に「思考チェック編集」で項目を登録してください。";
  else ui.drillStatus.textContent = drillConfig.on ? "いまガイドを使っています。" : "";
  document.getElementById("dlg-drill").showModal();
}

document.getElementById("open-drill").addEventListener("click", openDrillDialog);

ui.drillStart.addEventListener("click", () => {
  const group = ui.drillGroup.value;
  if (!checkItems.some((item) => item.enabled !== false && inDrillGroup(item, group))) {
    ui.drillStatus.textContent = "有効な項目がありません。「思考チェック編集」で有効にしてください。";
    return;
  }
  const saved = setDrillConfig({ on: true, group });
  document.getElementById("dlg-drill").close();
  showTurnChecks(); // 自分の手番なら、いまの局面から始まる
  render();
  if (!saved) showNotice("ガイドの設定を保存できませんでした（閉じるまでは有効です）。");
  else if (!drill.active) {
    showNotice(
      phase === "human" && position.turn === mySide
        ? "いまの局面で条件に当てはまる項目がありません。当てはまる手番でガイドが出ます。"
        : "次の自分の手番から、ガイドが出ます。",
    );
  }
});

ui.drillStop.addEventListener("click", () => {
  setDrillConfig({ on: false });
  document.getElementById("dlg-drill").close();
  drill.stop();
  showTurnChecks();
  render();
  maybeAnalyze();
});

/** 進行中の検討を打ち切る。エンジンは1つなので、着手の前に必ず止める。 */
function cancelAnalysis() {
  analysisToken += 1; // 進行中の検討結果を捨てる
  if (engine) engine.stop();
}

// ---- チェック項目の登録 ----

/** その項目のグループ名（未設定なら空文字）。 */
function itemGroupName(item) {
  return String(item?.group ?? "").trim();
}

// ---- グループ名の候補（登録済みから選べるようにする） ----

/** 今までに使ったグループ名（重複なし・登録順）。 */
function knownGroupNames() {
  return [...new Set(checkItems.map(itemGroupName).filter(Boolean))];
}

/** 候補。入力した文字を含むものを、先頭が一致する順に並べる（空なら全部）。 */
function groupChoices(query) {
  const q = query.trim().toLowerCase();
  const names = knownGroupNames();
  if (q === "") return names;
  const starts = names.filter((name) => name.toLowerCase().startsWith(q));
  const rest = names.filter((name) => !name.toLowerCase().startsWith(q) && name.toLowerCase().includes(q));
  return [...starts, ...rest];
}

// 候補の箱は、ダイアログの中に置く（ダイアログより手前に出るように）
const groupMenu = document.createElement("div");
groupMenu.className = "combo-menu";
groupMenu.hidden = true;
document.getElementById("dlg-check").appendChild(groupMenu);

let comboInput = null; // 候補を出している入力欄
let comboChoices = []; // 出している候補
let comboIndex = -1; // 選んでいる候補

/** 候補を出し直す。出すものがなければ閉じる。 */
function refreshGroupMenu() {
  if (!comboInput) return;
  comboChoices = groupChoices(comboInput.value);
  groupMenu.textContent = "";
  if (comboChoices.length === 0) {
    closeGroupMenu();
    return;
  }
  if (comboIndex >= comboChoices.length || comboIndex < 0) comboIndex = 0;
  comboChoices.forEach((name, index) => {
    const row = document.createElement("div");
    row.className = `combo-item${index === comboIndex ? " active" : ""}`;
    row.textContent = name;
    // mousedown で受ける（押した拍子に閉じてしまわないように）
    row.addEventListener("mousedown", (event) => {
      event.preventDefault();
      pickGroupChoice(name);
    });
    groupMenu.appendChild(row);
  });
  const rect = comboInput.getBoundingClientRect();
  groupMenu.style.left = `${Math.round(rect.left)}px`;
  groupMenu.style.top = `${Math.round(rect.bottom + 2)}px`;
  groupMenu.style.minWidth = `${Math.round(rect.width)}px`;
  groupMenu.hidden = false;
}

function openGroupMenu(input) {
  comboInput = input;
  comboIndex = 0; // 先頭を選んでおく（Enterですぐ選べる）
  refreshGroupMenu();
}

function closeGroupMenu() {
  groupMenu.hidden = true;
  groupMenu.textContent = "";
  comboInput = null;
  comboChoices = [];
  comboIndex = -1;
}

/** 候補を選んだとき。入力欄にそのグループ名を入れる。 */
function pickGroupChoice(name) {
  if (!comboInput) return;
  const input = comboInput;
  input.value = name;
  closeGroupMenu();
  input.focus();
}

/**
 * 入力欄に「登録済みのグループから選ぶ」動きを付ける。
 * 文字を打つと、その文字を含むグループだけが候補に出る（そのまま打ち込んで新しい名前も作れる）。
 */
function attachGroupCombo(input) {
  input.addEventListener("focus", () => openGroupMenu(input));
  input.addEventListener("input", () => openGroupMenu(input));
  input.addEventListener("blur", () => {
    if (comboInput === input) closeGroupMenu();
  });
  input.addEventListener("keydown", (event) => {
    const mine = !groupMenu.hidden && comboInput === input;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!comboInput) {
        openGroupMenu(input);
        event.preventDefault();
        return;
      }
      if (comboChoices.length === 0) return;
      event.preventDefault();
      comboIndex = event.key === "ArrowDown"
        ? (comboIndex + 1) % comboChoices.length
        : (comboIndex - 1 + comboChoices.length) % comboChoices.length;
      refreshGroupMenu();
      return;
    }
    if (event.key === "Enter" && mine) {
      // 候補を選ぶのに使う（登録や保存には回さない）
      event.preventDefault();
      event.stopImmediatePropagation();
      pickGroupChoice(comboChoices[comboIndex]);
      return;
    }
    if (event.key === "Escape" && mine) {
      // まず候補を閉じる（保存のやめるには回さない）
      event.preventDefault();
      event.stopImmediatePropagation();
      closeGroupMenu();
    }
  });
}

// 画面が動くと候補の位置がずれるので閉じる
window.addEventListener("scroll", () => closeGroupMenu(), true);
window.addEventListener("resize", () => closeGroupMenu());

const SHOWN_GROUPS_KEY = "shogi-app.checklist.shown-groups.v1";

/**
 * 「出す」にしているグループ名を読む。
 * 既定は空＝グループに入れたチェックは出さない（見出しのチェックで出す）。
 */
function loadShownGroups() {
  try {
    const raw = localStorage.getItem(SHOWN_GROUPS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((name) => typeof name === "string") : []);
  } catch (error) {
    return new Set();
  }
}

let shownGroups = loadShownGroups();

/** グループを出す／出さないを切り替えて覚えておく。 */
function setGroupShown(name, shown) {
  if (shown) shownGroups.add(name);
  else shownGroups.delete(name);
  try {
    localStorage.setItem(SHOWN_GROUPS_KEY, JSON.stringify([...shownGroups]));
  } catch (error) {
    // 保存できなくても続ける
  }
}

function setItemStatus(text) {
  ui.itemStatus.textContent = text;
}

function renderItemList() {
  ui.itemList.textContent = "";

  // 候補を出している最中なら、新しいグループ名をすぐ候補に入れる
  if (!groupMenu.hidden) refreshGroupMenu();

  if (checkItems.length === 0) {
    const li = document.createElement("li");
    li.textContent = "まだ登録されていません。";
    ui.itemList.appendChild(li);
    return;
  }

  checkItems.forEach((item, index) => {
    const li = document.createElement("li");

    // 有効／無効の切り替え。何の切り替えか分かるように文字を添える
    const enabledLabel = document.createElement("label");
    enabledLabel.className = "item-enabled";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = item.enabled !== false;
    enabled.addEventListener("change", () => {
      item.enabled = enabled.checked;
      reportItems(enabled.checked ? "有効にしました。" : "無効にしました。", persistItems());
    });
    enabledLabel.append(enabled, document.createTextNode(" 有効"));
    li.appendChild(enabledLabel);

    // 文章を直している最中は、その行を入力欄に差し替える（グループもここで直せる）
    if (editingItem === item) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "item-text";
      input.size = 30;
      input.value = item.text;
      input.placeholder = "確認する内容";

      const groupInput = document.createElement("input");
      groupInput.type = "text";
      groupInput.className = "item-group-input";
      groupInput.size = 8;
      groupInput.value = itemGroupName(item);
      groupInput.placeholder = "グループ";
      attachGroupCombo(groupInput);

      const guideSelect = document.createElement("select");
      guideSelect.setAttribute("aria-label", "盤上のガイド");
      fillGuideSelect(guideSelect);
      guideSelect.value = item.guide ?? "auto";

      const save = document.createElement("button");
      save.type = "button";
      save.textContent = "保存";
      save.addEventListener("click", () => saveItemText(item, input.value, groupInput.value, guideSelect.value));

      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "やめる";
      cancel.addEventListener("click", () => {
        editingItem = null;
        renderItemList();
      });

      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") saveItemText(item, input.value, groupInput.value, guideSelect.value);
        if (event.key === "Escape") {
          editingItem = null;
          renderItemList();
        }
      });

      li.append(input, groupInput, guideSelect, save, cancel);
      ui.itemList.appendChild(li);
      return;
    }

    const text = document.createElement("span");
    text.className = "item-text";
    const priorityLabel = { high: "高", normal: "中", low: "低" }[item.priority ?? "normal"] ?? "中";
    const group = itemGroupName(item);
    text.textContent = `${group ? `[${group}] ` : ""}${item.text}（${conditionLabel(item.condition)}／優先度 ${priorityLabel}）`;
    if (item.priority === "high") text.classList.add("high");

    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "編集";
    edit.addEventListener("click", () => {
      editingItem = item;
      renderItemList();
      ui.itemList.querySelector("input[type=text]")?.focus();
    });

    const up = document.createElement("button");
    up.type = "button";
    up.textContent = "↑";
    up.title = "上へ動かす";
    up.setAttribute("aria-label", "上へ動かす");
    up.disabled = index === 0;
    up.addEventListener("click", () => moveItem(index, -1));

    const down = document.createElement("button");
    down.type = "button";
    down.textContent = "↓";
    down.title = "下へ動かす";
    down.setAttribute("aria-label", "下へ動かす");
    down.disabled = index === checkItems.length - 1;
    down.addEventListener("click", () => moveItem(index, 1));

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "削除";
    remove.addEventListener("click", () => {
      if (editingItem === item) editingItem = null;
      checkItems = checkItems.filter((entry) => entry !== item);
      const saved = persistItems();
      renderItemList();
      reportItems("削除しました。", saved);
    });

    li.append(text, edit, up, down, remove);
    ui.itemList.appendChild(li);
  });
}

/** 盤上のガイドの選択肢を並べる。 */
function fillGuideSelect(select) {
  for (const [value, label] of GUIDE_TYPES) select.appendChild(new Option(label, value));
}
fillGuideSelect(ui.itemGuide);

/** 登録した文章・グループ・盤上のガイドを直す。文章は空にできない。 */
function saveItemText(item, value, groupValue, guide) {
  const text = String(value ?? "").trim();
  if (text === "") {
    setItemStatus("確認する内容を入れてください。");
    return;
  }
  item.text = text;
  const group = String(groupValue ?? "").trim();
  if (group) item.group = group;
  else delete item.group;
  if (guide && guide !== "auto") item.guide = guide;
  else delete item.guide;
  editingItem = null;
  const saved = persistItems();
  renderItemList();
  reportItems("直しました。", saved);
}

/** 一覧の並びを1つ動かす。この並び順が、チェックを出すときの順になる。 */
function moveItem(index, delta) {
  const to = index + delta;
  if (to < 0 || to >= checkItems.length) return;
  const [item] = checkItems.splice(index, 1);
  checkItems.splice(to, 0, item);
  const saved = persistItems();
  renderItemList();
  reportItems("並び順を変えました。", saved);
}

function conditionLabel(condition) {
  const found = CONDITION_TYPES.find(([type]) => type === condition.type);
  const base = found ? found[1] : condition.type;
  const extras = [];
  // マス・持ち駒の数・手数は、以前の版で登録した項目にだけ付いている（今は登録できない）
  if (condition.piece) extras.push(`駒: ${pieceLabel(condition.piece)}`);
  if (condition.squares?.length) extras.push(`マス: ${condition.squares.join(" ")}`);
  if (condition.count !== undefined) extras.push(`持ち駒: ${condition.count}以下`);
  if (condition.ply !== undefined) extras.push(`手数: ${condition.ply}以上`);
  return extras.length ? `${base}（${extras.join(" / ")}）` : base;
}

function persistItems() {
  const saved = saveItems(checkItems);
  // 追加・編集・並び替え・有効/無効・削除を、いま出ているチェックにもすぐ反映する
  showTurnChecks();
  return saved;
}

/** 項目を変えた結果を知らせる。端末に残せなかったときは、そのことも伝える。 */
function reportItems(text, saved) {
  setItemStatus(saved ? text : `${text}（この端末に保存できませんでした。閉じると消えます）`);
}

const PIECE_LABELS = {
  pawn: "歩", lance: "香", knight: "桂", silver: "銀",
  gold: "金", bishop: "角", rook: "飛車", king: "玉",
};

/** 「rook,bishop」→「飛車と角」 */
function pieceLabel(spec) {
  return String(spec ?? "")
    .split(/[_,、\s]+/)
    .filter(Boolean)
    .map((name) => PIECE_LABELS[name] ?? name)
    .join("と");
}

// 条件ごとに、使う入力欄と説明。関係ない欄は隠して、何を入れればよいか分かるようにする。
const CONDITION_FIELDS = {
  always: { fields: [], hint: "いつも出します（指定は不要です）。" },
  opponentMovedPiece: { fields: ["piece"], hint: "相手が動かした駒が「駒」に一致するときに出します。" },
  opponentCapturedPiece: { fields: ["piece"], hint: "相手が直前の手で取った駒が「駒」に一致するときに出します。" },
  opponentHandHasPiece: { fields: ["piece"], hint: "相手の持ち駒に「駒」があるときに出します（打ち込まれる前に確かめる用）。" },
  opponentInCheck: { fields: [], hint: "自分が相手に王手をかけているときに出します（指定は不要です）。" },
  myKingThreatened: { fields: [], hint: "自分の玉が相手の利きに入っているときに出します（指定は不要です）。" },
  myCapturedPiece: { fields: ["piece"], hint: "自分が直前の手で取った駒が「駒」に一致するときに出します。" },
  handHasPiece: { fields: ["piece"], hint: "自分の持ち駒に「駒」があるときに出します。" },
};

/** 条件に合わせて入力欄を出し分ける。 */
function updateConditionFields() {
  const found = CONDITION_FIELDS[ui.itemCondition.value];
  const fields = found ? found.fields : ["piece"];
  for (const el of document.querySelectorAll("[data-field]")) {
    el.hidden = !fields.includes(el.dataset.field);
  }
  ui.itemHint.textContent = found ? found.hint : "";
}

ui.itemCondition.addEventListener("change", updateConditionFields);
// 登録の条件は起動時に並べられるので、ダイアログを開いた時点でも出し分けをやり直す
{
  const openButton = document.getElementById("open-check");
  if (openButton) openButton.addEventListener("click", () => setTimeout(updateConditionFields, 0));
}

// ---- 棋譜の読み込み（ファイル・クリップボード・貼り付け） ----

/** 読み込んだ棋譜のテキストを、ファイルと同じ道に流す。 */
function loadKifText(text, source) {
  const trimmed = String(text ?? "").trim();
  if (trimmed === "") {
    ui.kifStatus.textContent = `${source}に棋譜のテキストがありませんでした。`;
    return;
  }
  ui.kifStatus.textContent = `${source}から読み込んでいます…`;
  loadKif(trimmed);
}

/** クリップボードを直接読めないとき、貼り付け欄を出す。 */
function revealPaste(message) {
  if (ui.kifPasteWrap) {
    ui.kifPasteWrap.hidden = false;
    ui.kifPasteWrap.open = true;
  }
  ui.kifStatus.textContent = message;
}

if (ui.kifClipboard) {
  ui.kifClipboard.addEventListener("click", async () => {
    if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
      revealPaste("このブラウザではクリップボードを直接読めません。下の欄に貼り付けてください。");
      return;
    }
    try {
      const text = await navigator.clipboard.readText();
      loadKifText(text, "クリップボード");
    } catch (error) {
      revealPaste("クリップボードを読めませんでした。ブラウザの許可が必要です。下の欄に貼り付けてください。");
    }
  });
}

if (ui.kifPasteLoad) {
  ui.kifPasteLoad.addEventListener("click", () => {
    loadKifText(ui.kifPaste.value, "貼り付けた内容");
  });
}

// ---- 利きの表示の切り替え ----
//
// 自分の利きは自分の持ち駒の近く、相手の利きは相手の持ち駒の近くのチェックボックスで
// 切り替える。1回の操作で済むようにするため。

/** チェックボックスの状態から、表示モードを決める。 */
function attackMode() {
  const mine = Boolean(ui.showMine && ui.showMine.checked);
  const opp = Boolean(ui.showOpp && ui.showOpp.checked);
  if (mine && opp) return "both";
  if (mine) return "mine";
  if (opp) return "opp";
  return "none";
}

// 設定の読み込みなどで select の値が変わったとき、チェックボックス側へ反映する。
// 自分で触ったときは select の方を合わせるので、ここで上書きされることはない。
let lastModeValue = null;

function syncAttackToggles() {
  if (!ui.mode) return;
  if (ui.mode.value === lastModeValue) return;
  lastModeValue = ui.mode.value;
  if (ui.showMine) ui.showMine.checked = lastModeValue === "both" || lastModeValue === "mine";
  if (ui.showOpp) ui.showOpp.checked = lastModeValue === "both" || lastModeValue === "opp";
}

/** チェックボックスを触ったら、すぐ画面に反映し、設定にも書く。 */
function onAttackToggle() {
  if (ui.mode) {
    ui.mode.value = attackMode();
    lastModeValue = ui.mode.value;
    ui.mode.dispatchEvent(new Event("change"));
  }
  render();
}

if (ui.showMine) ui.showMine.addEventListener("change", onAttackToggle);
if (ui.showOpp) ui.showOpp.addEventListener("change", onAttackToggle);

// ---- 強さの設定の出し分け ----
//
// 使わない欄は隠し、いま何を決めているのかを1行で説明する。

const STRENGTH_HINTS = {
  depth: "「読みの深さ」を大きくすると強くなります。「手加減」は 20 で全力、小さくすると弱くなります。",
  elo: "「相手の強さ」をレーティングで指定します。数字が大きいほど強くなります（目安: 初級 900／中級 1300／上級 1800 前後）。この指定では読みの深さは使いません。",
};

/** 強さの決め方に合わせて、使う欄と説明を出し分ける。 */
function updateStrengthFields() {
  const elo = Boolean(ui.modeElo && ui.modeElo.checked);
  for (const el of document.querySelectorAll("[data-strength]")) {
    el.hidden = (el.dataset.strength === "elo") !== elo;
  }
  if (ui.strengthHint) ui.strengthHint.textContent = STRENGTH_HINTS[elo ? "elo" : "depth"];
}

if (ui.modeDepth) ui.modeDepth.addEventListener("change", updateStrengthFields);
if (ui.modeElo) ui.modeElo.addEventListener("change", updateStrengthFields);
{
  const host = ui.modeDepth ? ui.modeDepth.closest("details") : null;
  if (host) host.addEventListener("toggle", updateStrengthFields);
}
// パネルは最初から開いているので toggle が来ない。起動時にも一度そろえる。
updateStrengthFields();

function addItem() {
  const text = ui.itemText.value.trim();
  if (text === "") {
    setItemStatus("確認する内容を入力してください。");
    return;
  }
  const condition = { type: ui.itemCondition.value };
  if (ui.itemPiece.value.trim()) condition.piece = ui.itemPiece.value.trim();

  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text,
    condition,
    enabled: true,
    priority: ui.itemPriority.value,
  };
  if (ui.itemGuide.value !== "auto") item.guide = ui.itemGuide.value;
  // グループは任意。入っていれば、チェックを出すときにグループ単位でまとめる
  const group = ui.itemGroup.value.trim();
  if (group) item.group = group;
  checkItems.push(item);
  const saved = persistItems();
  renderItemList();

  ui.itemText.value = "";
  ui.itemPiece.value = "";
  ui.itemGroup.value = "";
  ui.itemGuide.value = "auto";
  closeGroupMenu();
  reportItems(`追加しました: ${text}`, saved);
}

/**
 * エンジンがまだ使える状態かを確かめる。使えないときは理由を盤の下に出して false。
 *
 * 起動直後はエンジンの読み込みが終わっていない（engine が null）。
 * その間にボタンを押されても例外で落ちないよう、エンジンを使う入口で必ず通す。
 * @returns {boolean} 使えるなら true
 */
function needEngine() {
  if (engine) return true;
  // 読み込みの途中（phase が idle）のときだけ、待つように知らせる。
  // 読み込みに失敗したときは phase が "over" で、boot が理由を出しているので消さない。
  if (phase !== "over") {
    setMessage("エンジンを読み込んでいます。読み込みが終わってから操作してください。");
  }
  render();
  return false;
}

async function refreshLegalMoves() {
  // 合法手の取得（perft）もエンジンを使う。読みが走ったままだと結果が混ざるので、先に止めて待つ
  await stopRunningSearch();
  const target = position;
  const moves = await withPerft(() => enumerateLegalMoves(engine, target));
  // 待っている間に局面が変わっていたら、別の局面の合法手になるので使わない
  if (position === target) legalMoves = moves;
}

// 合法手の数え上げ（perft）は1つずつ順番に行う。重なると、互いの局面の手が混ざる。
let perftChain = Promise.resolve();

function withPerft(run) {
  const result = perftChain.then(run);
  perftChain = result.catch(() => {});
  return result;
}

/** 終局にする。知らせは盤の下とダイアログの両方に出す。 */
function endGame(text) {
  phase = "over";
  ended = text;
  closeCheckPanel();
  clearSelection();
  setMessage(text);
  showResult(text);
  render();
}

async function commitMove(move) {
  clearNotice(); // 盤を触ったら、一時的な知らせ（復元しました など）は消す
  const token = (gameToken += 1);
  const info = moveInfoFrom(move, position);
  redoStack = []; // 新しく指したら、進める先は消える
  history.push({ position, legalMoves, lastMoveInfo, plyCount });
  lastMoveInfo = info;
  position = applyMove(position, move);
  plyCount += 1;
  closeCheckPanel();
  clearSelection();
  // 指したら相手の番。合法手を調べている間に「待った」などが割り込まないよう、すぐに切り替える
  phase = "thinking";
  render();
  try {
    await refreshLegalMoves();
  } catch (error) {
    if (token !== gameToken) return;
    phase = "over";
    setMessage(`合法手の取得で問題が起きました: ${error.message}`);
    render();
    return;
  }
  if (token !== gameToken) return; // 待っている間に、投了や新対局があった
  afterMove();
}

function afterMove() {
  if (legalMoves.length === 0) {
    finishWithMate();
    return;
  }
  if (position.turn === mySide) {
    phase = "human";
    render();
    showTurnChecks(); // 自分の手番になったので、確かめることを出す
    maybeAnalyze();
    return;
  }
  runEngineTurn();
}

function finishWithMate() {
  endGame(position.turn === mySide ? "詰みました。あなたの負けです。" : "詰みました。あなたの勝ちです。");
}

async function runEngineTurn() {
  if (!needEngine()) return;
  const token = (gameToken += 1);
  analysisToken += 1; // 始まりかけの検討があれば、AIの読みと重ならないように取り消す
  phase = "thinking";
  render();
  // 前の局面の候補手は、盤と合わせられないので消す（自分の手番に戻ったら出し直す）
  clearAnalysis();
  try {
    // 検討の読みが残っていたら、止めて終わるのを待ってからAIに読ませる
    await stopRunningSearch();
    if (token !== gameToken) return;
    applyStrengthSettings();
    engine.setPositionSfen(boardToSfen(position));
    const bestmove = await runSearch(() => searchBestMove());
    // 考えている間に投了や新対局があったら、この手は今の局面のものではない
    if (token !== gameToken) return;
    // 合法手が無い局面ではエンジンは「(none)」を返す（実測で確認）
    if (!bestmove || bestmove === "(none)") {
      endGame("AIに指せる手がありません。あなたの勝ちです。");
      return;
    }
    const before = position;
    const info = moveInfoFrom(bestmove, before);
    redoStack = []; // 新しく指したら、進める先は消える
    history.push({ position: before, legalMoves, lastMoveInfo, plyCount });
    lastMoveInfo = info;
    position = applyMove(before, bestmove);
    plyCount += 1;
    await refreshLegalMoves();
    if (token !== gameToken) return;
    afterMove();
  } catch (error) {
    if (token !== gameToken) return;
    phase = "over";
    setMessage(`エンジンで問題が起きました: ${error.message}`);
    render();
  }
}

ui.redo.addEventListener("click", redo);

function undo() {
  if (history.length === 0) return;
  gameToken += 1;
  ended = null;
  // いま見ている局面を控えておく（「進む」で戻ってくる先）
  redoStack.unshift({ position, legalMoves, lastMoveInfo, plyCount });
  // 1回で1手だけ戻す（進むと対になる）
  const snapshot = history.pop();
  position = snapshot.position;
  legalMoves = snapshot.legalMoves;
  lastMoveInfo = snapshot.lastMoveInfo ?? null;
  plyCount = snapshot.plyCount ?? 0;
  // 戻すと、出ている項目が前の局面のものになるので、いったん閉じる
  // （戻した先が自分の手番なら、showTurnChecks が今の局面で出し直す）
  closeCheckPanel();
  clearSelection();
  setMessage("");
  // 戻した局面では、AIに指させない（履歴をなぞるだけ）
  phase = "human";
  render();
  showTurnChecks();
  // 検討の評価値・候補手も、戻した局面に合わせて読み直す
  maybeAnalyze();
}

/**
 * 「進む」。待ったで戻した分を、押すたびに1手ずつ進める。
 */
function redo() {
  if (redoStack.length === 0) return;
  gameToken += 1;
  // 進む前の局面を控えておく（「待った」で戻ってくる先。指したときの履歴と同じ形）
  history.push({ position, legalMoves, lastMoveInfo, plyCount });
  const snapshot = redoStack.shift();
  position = snapshot.position;
  legalMoves = snapshot.legalMoves;
  lastMoveInfo = snapshot.lastMoveInfo ?? null;
  plyCount = snapshot.plyCount ?? 0;
  closeCheckPanel();
  clearSelection();
  setMessage("");
  // 進める先が残っている間は、AIに指させない（過去の手をなぞるだけ）
  const atLiveEnd = redoStack.length === 0;
  if (atLiveEnd && legalMoves.length === 0) {
    finishWithMate(); // 詰みの局面まで進めた
    return;
  }
  phase = atLiveEnd && position.turn !== mySide ? "thinking" : "human";
  render();
  if (phase === "human") showTurnChecks();
  maybeAnalyze();
  if (atLiveEnd && position.turn !== mySide) runEngineTurn();
}

async function newGame() {
  if (!needEngine()) return;
  const token = (gameToken += 1);
  ended = null;
  previewBackup = null;
  phase = "thinking"; // 合法手がそろうまでは触れない
  position = createInitialPosition();
  history = [];
  redoStack = [];
  plyCount = 0;
  lastMoveInfo = null;
  clearSelection();
  closeCheckPanel();
  clearAnalysis(); // 前の対局の検討を残さない
  setMessage("");
  await refreshLegalMoves();
  if (token !== gameToken) return;
  afterMove();
}

ui.board.addEventListener("click", (event) => {
  const squareEl = event.target.closest(".sq");
  if (!squareEl) return;
  const index = Number(squareEl.dataset.index);
  onSquareClick(9 - (index % 9), Math.floor(index / 9) + 1);
});

// ---- 強さの設定と検討モード ----

const ELO_MOVETIME_MS = 1000;
const STUDY_MULTI_PV = 5;

function setSettingsStatus(text) {
  ui.settingsStatus.textContent = text;
}

/** 画面の入力から設定を読む。空の欄は今の設定のまま、範囲の外の値は範囲に収める。 */
function readSettings() {
  const number = (input, current) => (input.value.trim() === "" ? current : Number(input.value));
  return normalizeStrengthSettings(
    {
      mode: ui.modeElo.checked ? "elo" : "depth",
      depth: number(ui.depth, settings.depth),
      skill: number(ui.skill, settings.skill),
      elo: number(ui.elo, settings.elo),
      threads: number(ui.threads, settings.threads),
      hashMb: number(ui.hashMb, settings.hashMb),
      multiPv: number(ui.multiPv, settings.multiPv),
    },
    settings,
  );
}

/** 設定の入力欄を、保存されている設定の状態にする（保存していない編集は捨てる）。 */
function resetSettingsForm() {
  ui.modeDepth.checked = settings.mode === "depth";
  ui.modeElo.checked = settings.mode === "elo";
  ui.depth.value = String(settings.depth);
  ui.skill.value = String(settings.skill);
  ui.elo.value = String(settings.elo);
  ui.threads.value = String(settings.threads);
  ui.hashMb.value = String(settings.hashMb);
  ui.multiPv.value = String(settings.multiPv);
  ui.playMode.value = studyMode ? "study" : "practice";
  updateStrengthFields();
}

/** 設定を画面に反映する。 */
function writeSettings() {
  resetSettingsForm();
  ui.pvList.textContent = "";
  ui.analysisPanel.hidden = !studyMode;
  if (!studyMode) ui.analysisSummary.textContent = "";
  updateAnalysisPanelState();
}

/** エンジンに強さの設定を送る。深さ指定と Elo 指定は同時に有効にしない。 */
function applyStrengthSettings() {
  if (!engine || !settings) return;
  engine.setOption("Threads", settings.threads);
  engine.setOption("Hash", settings.hashMb);
  engine.setOption("MultiPV", studyMode ? STUDY_MULTI_PV : settings.multiPv);
  if (settings.mode === "elo") {
    engine.setOption("UCI_LimitStrength", "true");
    engine.setOption("UCI_Elo", settings.elo);
  } else {
    engine.setOption("UCI_LimitStrength", "false");
    engine.setOption("Skill Level", settings.skill);
  }
}

/** AI に指させる。深さ指定なら go depth、Elo 指定なら時間制限つき。 */
async function searchBestMove() {
  if (settings.mode === "elo") return engine.goMovetime(ELO_MOVETIME_MS);
  return engine.goDepth(settings.depth);
}

// ---- エンジンの読みは、一度に1つだけ走らせる ----
// 前の読みを走らせたまま次を頼むと、前の局面の info 行が新しい読みに混ざる。
// そうすると別の局面の候補手が「d3e2 L@e6」のような生の記法で出たり、表示が前の局面のまま固まる。
let runningSearch = null; // { unsubscribe: Function, pending: Promise }

/**
 * 読みを1つに保つ。走っている読みがあれば止めて、bestmove が返るまで待つ。
 * エンジンを使う処理（検討・AIの手・合法手の取得）の前に必ず通す。
 */
async function stopRunningSearch() {
  const running = runningSearch;
  if (!running) {
    await perftChain; // 合法手の数え上げが残っていれば、終わるのを待つ
    return;
  }
  runningSearch = null;
  running.unsubscribe(); // 前の読みの info 行はもう受け取らない
  try {
    if (engine) engine.stop(); // bestmove が返り、下の await が解ける
  } catch (error) {
    // 止められなくても、下の await で拾える
  }
  try {
    await running.pending;
  } catch (error) {
    // 失敗しても、次の読みは始める
  }
  await perftChain;
}

/**
 * 読みを1つだけ走らせて、その結果を待つ。
 * 走っている読みとして登録するので、次に読むときに止められる。
 */
async function runSearch(start, unsubscribe = () => {}) {
  const search = { unsubscribe, pending: null };
  runningSearch = search;
  const pending = start();
  search.pending = pending;
  try {
    return await pending;
  } finally {
    if (runningSearch === search) runningSearch = null;
  }
}

/** 評価値を「点」で出す（1歩 = 100点。将棋ウォーズやぴよ将棋と同じ単位）。 */
function formatScore(cp, sign) {
  const value = Math.round((cp * sign) / 10) * 10; // 10点単位に丸める
  return `${value > 0 ? "+" : ""}${value}`;
}

/**
 * 検討の箱に出すものが無いときは class="empty" を付ける。
 * 見出しだけの細い帯にして、無駄な縦の余白を残さない。
 *
 * まだ対局が始まっていないときは、見出しの横に「対局開始後、内容が表示されます」と添える。
 */
function updateAnalysisPanelState() {
  const empty = ui.pvList.children.length === 0 && ui.analysisSummary.textContent.trim() === "";
  ui.analysisPanel.classList.toggle("empty", empty);

  const beforeGame = empty && history.length === 0 && plyCount === 0 && phase !== "over";
  ui.analysisPanel.classList.toggle("before-game", beforeGame);
  ui.analysisNote.textContent = beforeGame ? "（対局開始後、内容が表示されます）" : "";
}

/** 検討の表示を空に戻す（新しい対局を始めるときなど）。 */
function clearAnalysis() {
  ui.pvList.textContent = "";
  ui.analysisSummary.textContent = "";
  updateAnalysisPanelState();
}

/**
 * 出せる候補手。いまの局面の合法手で始まらない読み筋は捨てる。
 * 前の局面の読みが混ざったときに、あり得ない手を出さないための歯止め。
 */
function usableEntries(found) {
  const entries = [...found.values()].sort((a, b) => a.multipv - b.multipv).slice(0, STUDY_MULTI_PV);
  const legal = Array.isArray(legalMoves) ? legalMoves : [];
  if (legal.length === 0) return entries;
  const known = new Set(legal);
  return entries.filter((entry) => entry.pv.length > 0 && known.has(entry.pv[0]));
}

function renderAnalysis(found, maxDepth) {
  const entries = usableEntries(found);
  ui.pvList.textContent = "";

  if (entries.length === 0) {
    ui.analysisSummary.textContent = "候補手を取得できませんでした。";
    updateAnalysisPanelState();
    return;
  }

  // エンジンは手番側から見た値を返すので、先手から見た値に直して出す
  const sign = position.turn === "w" ? 1 : -1;
  ui.analysisSummary.textContent = `読みの深さ ${maxDepth}／評価値は先手から見た値（＋で先手有利）`;

  for (const entry of entries) {
    const li = document.createElement("li");
    let score;
    if (entry.mate !== null && entry.mate !== undefined) {
      const mate = entry.mate * sign;
      score = mate > 0 ? `詰み${mate}手` : `詰まされる（${Math.abs(mate)}手）`;
    } else if (entry.cp === null) {
      score = "—";
    } else {
      score = formatScore(entry.cp, sign);
      const word = describeScore(entry.cp * sign);
      if (word) score = `${score}（${word}）`;
    }
    // 候補手もその続きも、棋譜の書き方（▲７八金）で出す
    let pvText;
    try {
      pvText = shogiPvText(entry.pv.slice(0, 8), position, legalMoves);
    } catch (error) {
      pvText = formatPv(entry.pv);
    }
    li.textContent = `${score}：${pvText}`;
    ui.pvList.appendChild(li);
  }
  updateAnalysisPanelState();
}

/** 検討モードのときだけ、今の局面を読ませて評価値と候補手を出す。 */
async function analyze() {
  if (!studyMode || !engine || !settings) return;
  const token = (analysisToken += 1);
  // 前の読みが走っていたら、止めて終わるのを待つ（別の局面の読み筋が混ざらないように）
  await stopRunningSearch();
  if (token !== analysisToken) return; // 待っている間に、新しい頼みが来た
  const found = new Map();
  const progress = { depth: 0 }; // いま読めている深さ

  // 読んでいる途中でも出す。ただし行きすぎないよう、少し間引いて出し直す
  let lastRender = 0;
  const showProgress = () => {
    const now = performance.now();
    if (now - lastRender < 80) return;
    lastRender = now;
    if (token !== analysisToken) return;
    // 出せるものが1つも無いうちは、前の表示をそのまま残す
    if (usableEntries(found).length === 0) return;
    renderAnalysis(found, progress.depth);
  };

  const unsubscribe = engine.subscribe((line) => {
    if (!line.startsWith("info ")) return;
    const pvMatch = line.match(/\bpv (.+)$/);
    if (!pvMatch) return;
    const multipv = Number(line.match(/\bmultipv (\d+)/)?.[1] ?? 1);
    const depth = Number(line.match(/\bdepth (\d+)/)?.[1] ?? 0);
    const cpMatch = line.match(/\bscore cp (-?\d+)/);
    const mateMatch = line.match(/\bscore mate (-?\d+)/);
    progress.depth = Math.max(progress.depth, depth);
    found.set(multipv, {
      multipv,
      cp: cpMatch ? Number(cpMatch[1]) : null,
      mate: mateMatch ? Number(mateMatch[1]) : null,
      pv: pvMatch[1].trim().split(/\s+/),
    });
    // 読み終わるのを待たず、1本目が届いた時点で出す
    showProgress();
  });

  applyStrengthSettings();
  engine.setPositionSfen(boardToSfen(position));
  try {
    // 読みは1つだけ走らせる（前の読みは runSearch の前に止めている）
    await runSearch(() => engine.goDepth(settings.depth), unsubscribe);
  } catch (error) {
    unsubscribe();
    if (token !== analysisToken) return;
    ui.pvList.textContent = ""; // 前の局面の候補手を残さない
    ui.analysisSummary.textContent = `検討できませんでした: ${error.message}`;
    updateAnalysisPanelState();
    return;
  }
  unsubscribe();

  // 新しい検討が始まっていたら、古い結果は捨てる
  if (token !== analysisToken) return;
  // 読み終わりに、そろえて出す（途中で出したものと同じ内容なら見た目は変わらない）
  renderAnalysis(found, progress.depth);
}

function maybeAnalyze() {
  if (studyMode && phase !== "thinking" && phase !== "idle" && !drill.active) analyze();
}

// ---- 棋譜（kif）の読み込み ----

function setKifStatus(text) {
  ui.kifStatus.textContent = text;
}

function updateKifLabel() {
  ui.kifUptoLabel.textContent = `${ui.kifUpto.value}手目`;
}

function loadKif(text) {
  parsedKif = parseKif(text);
  ui.kifUpto.max = String(parsedKif.moves.length);
  ui.kifUpto.value = String(parsedKif.moves.length);
  updateKifLabel();

  const parts = [`棋譜を読みました: ${parsedKif.moves.length}手`];
  if (parsedKif.result) parts.push(`終局: ${parsedKif.result}`);
  if (parsedKif.errors.length > 0) {
    const first = parsedKif.errors[0];
    parts.push(
      `読めない行が${parsedKif.errors.length}件あります（${first.line}行目: ${first.reason}）`,
    );
  }
  setKifStatus(parts.join("／"));
  // 読み込んだら、その局面をすぐ盤面に出す（対局はまだ始めない）
  previewKif(true);
}

/**
 * 読み込んだ棋譜の局面を、いまの開始手数で盤面に出す。対局はまだ始めない。
 *
 * 対局前なので phase は "idle"（盤面は触れない）。元の対局は控えておき、「対局に戻る」で戻せる。
 * 「この局面から対局」を押すと、この局面から対局が始まる。
 * @param {boolean} [followTurn] 「自分が指す側」を、その局面の手番の側に合わせ直すか
 */
function previewKif(followTurn = false) {
  if (!parsedKif) return;
  if (!engine) {
    setKifStatus("エンジンを読み込んでいます。少し待ってから、もう一度読み込んでください。");
    return;
  }
  const upto = Number(ui.kifUpto.value);
  const total = parsedKif.moves.length;

  // 表示だけなので、エンジンを使わず純粋に並べ直す（速く、ぶれない）
  let replayed = parsedKif.startPosition;
  try {
    for (let i = 0; i < upto; i += 1) replayed = applyMove(replayed, parsedKif.moves[i]);
  } catch (error) {
    setKifStatus("局面を再現できませんでした。");
    return;
  }

  if (!previewBackup) {
    saveGameNow(); // 表示している間は保存しないので、ここまでの対局を残しておく
    previewBackup = { ...gameSnapshot(), phase };
  }
  gameToken += 1; // AIが考えていたら、その手は使わない
  cancelAnalysis();
  clearAnalysis();

  if (followTurn) ui.mySide.value = replayed.turn;
  mySide = ui.mySide.value === "b" ? "b" : "w";
  position = replayed;
  legalMoves = [];
  history = [];
  redoStack = [];
  lastMoveInfo = null;
  plyCount = upto;
  clearSelection();
  closeCheckPanel();
  phase = "idle"; // 対局前（盤面は触れない）
  setMessage("");
  render();

  const parts = [`${upto}手目（全${total}手）の局面を表示しています`];
  if (parsedKif.errors.length > 0) {
    const first = parsedKif.errors[0];
    parts.push(`読めない行が${parsedKif.errors.length}件（${first.line}行目: ${first.reason}）`);
  }
  if (parsedKif.result) parts.push(`終局: ${parsedKif.result}`);
  parts.push("「この局面から対局」でこの局面から始めます");
  setKifStatus(parts.join("／"));
}

/** 棋譜の表示をやめて、控えておいた対局に戻る。 */
async function leavePreview() {
  if (!previewBackup) return;
  const game = previewBackup;
  previewBackup = null;
  const token = (gameToken += 1);
  ({ mySide, plyCount, position, legalMoves, lastMoveInfo, history, redoStack, ended } = game);
  ui.mySide.value = mySide;
  phase = "thinking"; // 合法手がそろうまでは触れない
  setMessage("");
  render();
  if (game.phase === "over") {
    phase = "over";
    setMessage(ended ?? "");
    render();
    return;
  }
  await refreshLegalMoves();
  if (token !== gameToken) return;
  resumeGame();
}

/** 控えや保存から戻した対局を、続きから動かす。 */
function resumeGame() {
  // 「待った」で戻している途中なら、AIに指させない（「進む」の先を残す）
  if (position.turn !== mySide && redoStack.length > 0 && legalMoves.length > 0) {
    phase = "human";
    render();
    maybeAnalyze();
    return;
  }
  afterMove();
}

/** 2手先までのノード数。局面が本当に読めているかの確認に使う。 */
async function perftNodes(target, depth = 2) {
  try {
    return await withPerft(() => {
      engine.setPositionSfen(boardToSfen(target));
      return engine.goPerft(depth);
    });
  } catch (error) {
    return null;
  }
}

async function startFromKif() {
  if (!parsedKif) {
    setKifStatus("先に棋譜ファイルを選んでください。");
    return;
  }
  if (!needEngine()) return;
  if (parsedKif.startUnknown) {
    setKifStatus(`${parsedKif.errors[0].reason}。別の局面で始めないよう、ここで中止します。`);
    return;
  }

  // 先に盤面へ出しておく（元の対局を控え、AIの読みも止まる）
  previewKif();
  const token = (gameToken += 1);
  await stopRunningSearch();
  const upto = Number(ui.kifUpto.value);
  const kif = parsedKif;
  const replayed = await withPerft(() => replayMoves(engine, kif.startPosition, kif.moves, upto));
  if (token !== gameToken) return; // 待っている間に、手数を変えたり対局に戻ったりした
  if (replayed.invalidAtIndex !== -1) {
    setKifStatus(
      `${replayed.invalidAtIndex + 1}手目（${replayed.move}）がその局面の合法手にありません。棋譜を確認してください。`,
    );
    return;
  }

  // 局面が読めているかを確かめる。0 や取れない場合は始めない。
  const nodes = await perftNodes(replayed.position);
  if (token !== gameToken) return;
  if (nodes === null || nodes === 0) {
    setKifStatus(
      "この局面の2手先までのノード数が取れませんでした。別の局面で始めないよう、ここで中止します。",
    );
    return;
  }

  previewBackup = null;
  ended = null;
  phase = "thinking"; // 合法手がそろうまでは触れない
  position = replayed.position;
  history = [];
  redoStack = [];
  plyCount = upto;
  lastMoveInfo = upto > 0 ? moveInfoFrom(kif.moves[upto - 1], replayed.previousPosition) : null;
  clearSelection();
  closeCheckPanel();
  clearAnalysis(); // 前の局面の検討を残さない
  mySide = ui.mySide.value;
  setMessage("");
  await refreshLegalMoves();
  if (token !== gameToken) return;

  const sideText = mySide === "w" ? "先手" : "後手";
  setKifStatus(
    `${upto}手目から対局します（あなたは${sideText}／2手先までのノード数: ${nodes}）。`,
  );

  // 対局が始まったので、棋譜のダイアログは閉じる。
  // （棋譜が読めなかったときは理由を #kif-status に出しているので、開いたままにする）
  document.getElementById("dlg-kif")?.close();

  afterMove();
}

ui.mode.addEventListener("change", render);
ui.undo.addEventListener("click", undo);

ui.kifFile.addEventListener("change", async () => {
  const file = ui.kifFile.files?.[0];
  if (!file) return;
  try {
    loadKif(decodeKif(await file.arrayBuffer()));
  } catch (error) {
    setKifStatus(`棋譜を読めませんでした: ${error.message}`);
  }
});

ui.kifUpto.addEventListener("input", updateKifLabel);
ui.kifUpto.addEventListener("change", () => previewKif(true));

ui.mySide.addEventListener("change", () => {
  // 棋譜を読み込んでいるときは、これから始める対局の側。表示の向きだけ変える
  if (parsedKif) {
    previewKif();
    return;
  }
  if (phase !== "human") {
    ui.mySide.value = mySide; // いまは替えられないので、表示を戻す
    return;
  }
  // 棋譜が無ければ、いまの対局の側を切り替える
  mySide = ui.mySide.value;
  clearSelection();
  closeCheckPanel();
  afterMove();
});

ui.kifApply.addEventListener("click", startFromKif);
ui.previewStart.addEventListener("click", async () => {
  await startFromKif();
  // 始められなかったときは、理由をダイアログに出しているので開く
  const dialog = document.getElementById("dlg-kif");
  if (previewBackup && dialog && !dialog.open) dialog.showModal();
});
ui.previewBack.addEventListener("click", leavePreview);

ui.checkClose.addEventListener("click", () => {
  closeCheckPanel();
  clearSelection();
  render();
});

ui.itemAdd.addEventListener("click", addItem);
// グループ名は、登録済みの名前から選べるようにする
attachGroupCombo(ui.itemGroup);

const STUDY_MODE_KEY = "shogi-app.study-mode";

function loadStudyMode() {
  try {
    return localStorage.getItem(STUDY_MODE_KEY) === "1";
  } catch (error) {
    return false;
  }
}

function saveStudyMode() {
  try {
    localStorage.setItem(STUDY_MODE_KEY, studyMode ? "1" : "0");
    return true;
  } catch (error) {
    return false; // 保存できなくても続ける
  }
}

ui.settingsSave.addEventListener("click", () => {
  // 画面で直した内容は、このボタンを押したときにまとめて反映する
  settings = readSettings();
  const saved = saveStrengthSettings(settings);
  studyMode = ui.playMode.value === "study";
  const savedMode = saveStudyMode();
  writeSettings();
  setSettingsStatus(
    saved && savedMode ? "設定を保存しました。" : "この端末に保存できませんでした（閉じるまでは有効です）。",
  );
  // エンジンへは、次に読ませるときに送る（読んでいる最中には変えない）
  if (studyMode) {
    maybeAnalyze();
  } else if (phase !== "thinking") {
    // 練習モードにしたら、走っている検討の読みは止める
    stopRunningSearch();
  }
});

// ---- 設定の持ち出し・読み込み（他の端末へ） ----

function setTransferStatus(text) {
  ui.settingsTransferStatus.textContent = text;
}

/** 今の設定を、文字とファイルの両方で書き出す。 */
function exportSettings() {
  const text = toTransferText(localStorage);
  ui.settingsText.value = text;
  const name = transferFileName();
  try {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setTransferStatus(`書き出しました（${name}）。下の文字をとっておけば、貼り付けるだけでも読み込めます。`);
  } catch (error) {
    // ファイルに保存できなくても、文字は出してあるので持ち出せる
    setTransferStatus("書き出しました。ファイルに保存できなかったので、下の文字をコピーして持って行ってください。");
  }
}

/** 読み込んで、画面を読み直す（設定は起動時に読むので、読み直しが確実）。 */
function importSettings(text) {
  const result = applyTransferText(localStorage, text);
  if (!result.ok) {
    setTransferStatus(result.message);
    return;
  }
  setTransferStatus(`読み込みました（${result.keys.length}件）。画面を読み直します。`);
  location.reload();
}

/** 読み込む前に、今の設定が入れ替わることを確かめる。 */
function confirmImport() {
  return window.confirm("今の設定を、読み込んだ内容で置き換えますか？（対局は、いまの続きから再開します）");
}

ui.settingsExport.addEventListener("click", exportSettings);

ui.settingsImport.addEventListener("click", () => {
  const text = ui.settingsText.value.trim();
  if (text === "") {
    setTransferStatus("読み込む内容がありません。「書き出す」を押すか、他の端末で書き出した内容を貼り付けてください。");
    return;
  }
  if (!confirmImport()) {
    setTransferStatus("読み込むのをやめました。");
    return;
  }
  importSettings(text);
});

ui.settingsFile.addEventListener("change", async () => {
  const file = ui.settingsFile.files?.[0];
  if (!file) return;
  let text = "";
  try {
    text = await file.text();
  } catch (error) {
    setTransferStatus("ファイルを読めませんでした。");
    return;
  }
  ui.settingsText.value = text;
  ui.settingsFile.value = ""; // 同じファイルをもう一度選んでも読み込めるように
  if (!confirmImport()) {
    setTransferStatus("読み込むのをやめました。");
    return;
  }
  importSettings(text);
});

// 表示モードは、選んだだけでは反映しない。「設定を保存」を押したときに、まとめて反映する

function fillConditionSelect() {
  for (const [value, label] of CONDITION_TYPES) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    ui.itemCondition.appendChild(option);
  }
}

// ---- 盤面の保存と復元 ----
// 閉じてしまったり読み直しても続きから始められるように、盤面と履歴を保存しておく。

let gameReady = false; // 復元（または新しい対局）が済むまでは保存しない
let saveGameTimer = null;
let saveFailureShown = false;

function gameSnapshot() {
  return { mySide, plyCount, position, legalMoves, lastMoveInfo, history, redoStack, ended };
}

function stopSaveGameTimer() {
  if (saveGameTimer !== null) {
    clearTimeout(saveGameTimer);
    saveGameTimer = null;
  }
}

/** いますぐ保存する（閉じるときなど）。 */
function saveGameNow() {
  stopSaveGameTimer();
  // 棋譜の局面を表示しているだけの間は保存しない（元の対局の続きを上書きしないように）
  if (!gameReady || previewBackup) return;
  const saved = saveGame(localStorage, gameSnapshot());
  if (!saved && !saveFailureShown) {
    saveFailureShown = true; // 指すたびに出さないよう、知らせるのは1回だけ
    showNotice("この端末に盤面を保存できませんでした。閉じると、続きから再開できません。");
  }
}

/** 盤面が変わったら保存する。続けて変わるので、少し待ってからまとめて書く。 */
function scheduleSaveGame() {
  if (!gameReady || saveGameTimer !== null) return;
  saveGameTimer = setTimeout(() => {
    saveGameTimer = null;
    saveGameNow();
  }, 300);
}

/** 保存されている盤面を読み込んで、続きから始める。保存が無ければ false。 */
async function restoreGame() {
  const game = loadGame(localStorage);
  if (!game) return false;
  mySide = game.mySide;
  plyCount = game.plyCount;
  position = game.position;
  legalMoves = game.legalMoves;
  lastMoveInfo = game.lastMoveInfo;
  history = game.history;
  redoStack = game.redoStack;
  clearSelection();
  ui.mySide.value = mySide; // 「棋譜読込」の「自分が指す側」も合わせる
  ended = game.ended;
  if (ended) {
    phase = "over";
    setMessage(ended);
    render();
    return true;
  }
  phase = "thinking"; // 合法手がそろうまでは触れない
  render();
  const token = (gameToken += 1);
  await refreshLegalMoves(); // 保存した合法手は使わず、いまの局面で調べ直す
  if (token !== gameToken) return true; // 待っている間に、別の操作があった
  resumeGame();
  if (hasProgress(game) && phase !== "over") showNotice("前回利用した時の盤面を復元しました。");
  return true;
}

// 閉じる・隠れるときは、待たずにすぐ保存する
window.addEventListener("pagehide", saveGameNow);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveGameNow();
});

async function boot() {
  fillConditionSelect();
  checkItems = loadItems();
  renderItemList();

  settings = loadStrengthSettings();
  studyMode = loadStudyMode();
  writeSettings();
  setSettingsStatus("");

  const guard = guardCrossOriginIsolation();
  if (!guard.ok) {
    phase = "over";
    setMessage(guard.message);
    render();
    return;
  }
  try {
    engine = await createEngine({ threads: settings.threads, hashMb: settings.hashMb });
  } catch (error) {
    phase = "over";
    setMessage(
      `${error.message} 直らないときは、public/engine/ に stockfish.js・stockfish.wasm・stockfish.worker.js の3つが揃っているかを確認してください。`,
    );
    render();
    return;
  }
  // 前回の続きがあれば、それを復元して始める（無ければ新しい対局）
  const restored = await restoreGame();
  if (!restored) await newGame();
  gameReady = true;
}

boot();
// ブラウザでの動作確認用
window.__app = {
  get phase() { return phase; },
  get position() { return position; },
  get legalMoves() { return legalMoves; },
  get history() { return history; },
  get destinations() { return destinations; },
  onSquareClick,
  onHandClick,
  undo,
  newGame,
  loadKif,
  startFromKif,
  get parsedKif() { return parsedKif; },
  get mySide() { return mySide; },
  get checkItems() { return checkItems; },
  get lastMoveInfo() { return lastMoveInfo; },
  get settings() { return settings; },
  get drillActive() { return drill.active; },
  get studyMode() { return studyMode; },
  get analysisSummary() { return ui.analysisSummary.textContent; },
  analyze,
  addItem,
  renderItemList,
};


// ---- 設定はボタンを押すとダイアログで開く ----
for (const id of ["open-strength", "open-check", "open-kif"]) { // open-drill は openDrillDialog が開く
  const button = document.getElementById(id);
  const dialog = document.getElementById(id.replace("open-", "dlg-"));
  if (!button || !dialog) continue;
  button.addEventListener("click", () => dialog.showModal());
  // ダイアログの外側（背景）をクリックしても閉じる。Esc でも閉じる
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}
// 設定を開いたときは、保存されている状態から見せる（保存していない編集は捨てる）
document.getElementById("open-strength").addEventListener("click", () => {
  resetSettingsForm();
  setSettingsStatus("");
});
document.querySelectorAll("[data-close]").forEach((button) => {
  button.addEventListener("click", () => {
    document.getElementById(button.dataset.close)?.close();
  });
});


// ---- 持ち駒の欄を、将棋盤と必ず同じ幅にする ----
// CSS でも同じ式（9マス×--sq＋枠）にしているが、盤の実測幅に合わせて実行時にも合わせる
// （丸めや折り返しで数pxずれるのを防ぐ）
{
  const boardEl = document.getElementById("board");
  const syncHandWidth = () => {
    if (!boardEl) return;
    const width = `${boardEl.getBoundingClientRect().width}px`;
    for (const hand of document.querySelectorAll("#hand-mine, #hand-opp")) {
      hand.style.width = width;
    }
  };
  if (boardEl && typeof ResizeObserver !== "undefined") {
    // 盤の大きさが変わったら（画面幅の変化など）そのたびに合わせ直す
    new ResizeObserver(syncHandWidth).observe(boardEl);
  }
  window.addEventListener("resize", syncHandWidth);
  syncHandWidth();
}


// ---- 「新対局」は先手／後手を選ぶダイアログを開く ----
{
  const button = document.getElementById("new-game");
  const dialog = document.getElementById("dlg-newgame");
  const startButton = document.getElementById("newgame-start");
  if (button && dialog && startButton) {
    button.addEventListener("click", () => dialog.showModal());
    startButton.addEventListener("click", () => {
      const chosen = dialog.querySelector('input[name="newgame-side"]:checked');
      mySide = chosen && chosen.value === "b" ? "b" : "w";
      dialog.close();
      newGame();
    });
  }
}


// ---- 後手のときは盤を180度反転する（自分の駒を下側にする）----
function syncBoardFlip() {
  const boardEl = document.getElementById("board");
  if (boardEl) boardEl.classList.toggle("flipped", mySide === "b");
}


// ---- 投了ボタンと、終局を知らせるダイアログ ----

/** 対局の結果をダイアログで知らせる。 */
function showResult(text) {
  const dialog = document.getElementById("dlg-result");
  const body = document.getElementById("result-text");
  if (!dialog || !body) return;
  body.textContent = text;
  if (!dialog.open) dialog.showModal();
}

/** 対局中だけ「投了」を出す。 */
function syncResignButton() {
  const button = document.getElementById("resign");
  if (button) button.hidden = !(phase === "human" || phase === "thinking");
}

{
  const resign = document.getElementById("resign");
  if (resign) {
    resign.addEventListener("click", () => {
      if (phase !== "human" && phase !== "thinking") return;
      gameToken += 1; // AIが考えていたら、その手は使わない
      cancelAnalysis();
      endGame("あなたが投了しました。相手の勝ちです。");
    });
  }
  const again = document.getElementById("result-newgame");
  if (again) again.addEventListener("click", () => {
    document.getElementById("dlg-result")?.close();
    document.getElementById("new-game")?.click();
  });
}
