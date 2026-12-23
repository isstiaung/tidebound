import type { Difficulty } from '../engine/ai';
import { ABILITY_TEXT, ABILITY_TIP, BASE_DECK, card, CARDS, type Ability, type Phase } from '../engine/cards';
import {
  applyMove,
  canPlay,
  legalMoves,
  mayFillBeforeTide,
  newGame,
  other,
  previewTotals,
  shrinesWon,
  shrineTotals,
  sideValues,
  SHRINE_NAMES,
  turnsUntilTide,
  type GameEvent,
  type GameState,
  type Move,
  type PlayerId,
} from '../engine/game';
import { thinkMove } from './aiClient';
import { hideTip, pruneTip, showTip, tipCard } from './cardTip';
import { createCard, createCardBack, orientCard } from './cardView';
import { burstAt, flyFrom, initParticles, reducedMotion, shower, startStarfield, sweep } from './fx';
import { ABILITY_ICON, ICON } from './icons';
import { dailySeed, dayKey, dayName, isUnlocked, nextSpirit, shareText, unseenAbilities } from './meta';
import { setAmbience, setMuted, sfx } from './sound';
import { ORACLE, pick, SPIRITS, spiritById, type QuipKind, type Spirit } from './spirits';
import { load, loadRaw, remove, save } from './storage';

type Mode = 'duel' | 'voyage' | 'daily' | 'hotseat';

interface Settings {
  difficulty: Difficulty;
  muted: boolean;
  ambience: boolean;
}
interface WinRecord {
  novice: [number, number];
  oracle: [number, number];
}
interface VoyageProgress {
  beaten: string[];
}
interface DailyResult {
  verdict: 'won' | 'lost' | 'drew';
  share: string;
}
interface SavedGame {
  game: GameState;
  mode: Mode;
  spiritId: string;
  difficulty: Difficulty;
  day: string | null;
  log: string[];
}

const SAVE_KEY = 'tidebound:game:v2';
const SETTINGS_KEY = 'tidebound:settings';
const RECORD_KEY = 'tidebound:record';
const VOYAGE_KEY = 'tidebound:voyage';
const DAILY_KEY = 'tidebound:daily';
const SEEN_KEY = 'tidebound:seen';
const AI_DELAY = 900;
const FLY_MS = 460;
const SETTLE_MS = 380;
/** How long the first of two flips on the same shrine stays up before the second. */
const SECOND_FLIP_MS = 800;

const SPIRIT_ORDER = SPIRITS.map((s) => s.id);

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  title: $('title'),
  voyage: $('voyage'),
  game: $('game'),
  status: $('status'),
  deck: $('deck-count'),
  shrines: $('shrines'),
  hand: $('hand'),
  oppHand: $('opp-hand'),
  detail: $('detail'),
  tideLine: $('tide-line'),
  twist: $('twist'),
  quip: $('quip'),
  log: $('log'),
  nameTop: $('name-top'),
  nameBottom: $('name-bottom'),
  sigilTop: $('sigil-top'),
  pipsTop: $('pips-top'),
  pipsBottom: $('pips-bottom'),
  handoff: $('handoff'),
  endgame: $('endgame'),
  rules: $('rules'),
  intro: $('intro'),
  spirit: $('spirit'),
};

// ---------------------------------------------------------------------------
// State

// Stored values are re-validated: they may come from older versions or be edited by hand.
const isPair = (x: unknown): x is [number, number] => Array.isArray(x) && x.length === 2 && x.every((n) => Number.isFinite(n));
let settings: Settings = load<Settings>(SETTINGS_KEY, { difficulty: 'oracle', muted: false, ambience: true });
if (settings.difficulty !== 'novice' && settings.difficulty !== 'oracle') settings.difficulty = 'oracle';
settings.muted = settings.muted === true;
settings.ambience = settings.ambience !== false;
let record: WinRecord;
let voyage: VoyageProgress;
let daily: Record<string, DailyResult>;
/** Special cards this player has been introduced to, and spirits as "spirit:id". */
let seen: Set<string>;

function loadProgress() {
  const r = load<WinRecord>(RECORD_KEY, { novice: [0, 0], oracle: [0, 0] });
  record = { novice: isPair(r.novice) ? r.novice : [0, 0], oracle: isPair(r.oracle) ? r.oracle : [0, 0] };
  const v = load<VoyageProgress>(VOYAGE_KEY, { beaten: [] });
  voyage = { beaten: Array.isArray(v.beaten) ? v.beaten.filter((x) => typeof x === 'string') : [] };
  const d = loadRaw<Record<string, DailyResult>>(DAILY_KEY);
  daily = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  const s = loadRaw<string[]>(SEEN_KEY);
  seen = new Set(Array.isArray(s) ? s : []);
}
loadProgress();
setMuted(settings.muted);

let game: GameState | null = null;
let mode: Mode = 'duel';
let spirit: Spirit = ORACLE;
let difficulty: Difficulty = settings.difficulty;
let day: string | null = null;
let selected: number | null = null;
let hoverShrine: number | null = null;
let handoff = false;
let busy = false;
let log: string[] = [];
/** Log lines for a move whose effects are still animating; shown once they land. */
let pendingLog: string[] = [];
let lastPlayed: number | null = null;
/** The last move in words, for the hand-off screen. */
let lastMove: string[] = [];
let timers: number[] = [];
let voyageSel = 0;
/** Generation counter so callbacks from an abandoned game do nothing. */
let gen = 0;

/**
 * While a move's consequences play out, the board shows the sky as it was
 * before the move, and new seals stay hidden. Then everything turns at once.
 */
let stage: { before: GameState; hiddenSeals: Set<number> } | null = null;
/** A card in flight from a hand to the board. */
let flight: { id: number; from: DOMRect } | null = null;
const flying = new Set<number>();

const isAI = () => mode !== 'hotseat';
/** In two-player games, whose side faces the screen. Changes only on hand-off. */
let seat: PlayerId = 0;
/** The player whose side is drawn at the bottom and whose hand is shown. */
const viewer = (): PlayerId => (isAI() ? 0 : seat);

function later(fn: () => void, ms: number) {
  const g = gen;
  const id = window.setTimeout(() => {
    timers = timers.filter((t) => t !== id);
    if (g === gen) fn();
  }, ms);
  timers.push(id);
}
function clearTimers() {
  timers.forEach((t) => window.clearTimeout(t));
  timers = [];
}

// ---------------------------------------------------------------------------
// Words

const shrineName = (i: number) => SHRINE_NAMES[i];
const shrineRef = (i: number) => SHRINE_NAMES[i].replace(/^The /, 'the ');

function who(p: PlayerId): string {
  if (isAI()) return p === 0 ? 'You' : spirit.name;
  return `Player ${p + 1}`;
}
function whose(p: PlayerId): string {
  if (isAI()) return p === 0 ? 'your' : `${spirit.ref}'s`;
  return `Player ${p + 1}'s`;
}
const isYou = (p: PlayerId) => isAI() && p === 0;
const verb = (p: PlayerId, base: string, third: string) => (isYou(p) ? base : third);

function describe(e: GameEvent): string | null {
  switch (e.type) {
    case 'play':
      return `${who(e.player)} ${verb(e.player, 'play', 'plays')} ${card(e.cardId).name} to ${shrineRef(e.shrine)}.`;
    case 'pass':
      return `${who(e.player)} can't play and ${verb(e.player, 'pass', 'passes')}.`;
    case 'flip': {
      const sky = e.to === 'sun' ? 'the sun' : 'the moon';
      if (e.cause === 'tide') return `The tide flips ${shrineRef(e.shrine)} to ${sky}.`;
      if (e.cause === 'eclipse') return `Eclipse flips ${shrineRef(e.shrine)} to ${sky}.`;
      return `Tidecaller flips ${shrineRef(e.shrine)} to ${sky}.`;
    }
    case 'held':
      if (e.cause === 'tide') return `${shrineName(e.shrine)} is anchored, so the tide passes it by.`;
      return `${shrineName(e.shrine)} is anchored, so ${e.cause === 'eclipse' ? 'Eclipse' : 'Tidecaller'} can't flip it.`;
    case 'anchor':
      return `${shrineName(e.shrine)} is anchored. Its sky is locked.`;
    case 'undertow':
      return `Undertow pulls ${card(e.cardId).name} back to ${whose(e.player)} hand.`;
    case 'draw':
      return e.extra ? `${who(e.player)} ${verb(e.player, 'draw', 'draws')} an extra card.` : null;
    case 'seal': {
      const [a, b] = e.seal.totals;
      const w = e.seal.winner;
      if (w === null) return `${shrineName(e.shrine)} is tied at ${a} to ${b}. Nobody takes it.`;
      // Winner's total first, so the line reads the same for every player.
      const score = w === 0 ? `${a} to ${b}` : `${b} to ${a}`;
      if (a === b) {
        const side = isYou(w) ? 'your' : 'their';
        return `${who(w)} ${verb(w, 'take', 'takes')} ${shrineRef(e.shrine)} on a tie (${score}) for filling ${side} side first.`;
      }
      return `${who(w)} ${verb(w, 'take', 'takes')} ${shrineRef(e.shrine)} under the ${e.seal.phase}, ${score}.`;
    }
    case 'gameover':
      return null;
  }
}

// ---------------------------------------------------------------------------
// Flow

interface StartOpts {
  spirit?: Spirit;
  difficulty?: Difficulty;
  seed?: number;
  day?: string | null;
}

function startGame(m: Mode, opts: StartOpts = {}) {
  forfeitSavedGame();
  abandon();
  mode = m;
  spirit = opts.spirit ?? ORACLE;
  difficulty = opts.difficulty ?? spirit.difficulty;
  day = opts.day ?? null;
  game = newGame({ seed: opts.seed, rules: isAI() ? spirit.rules : {} });
  log = [
    `${who(game.current)} ${verb(game.current, 'go', 'goes')} first and ${verb(game.current, 'get', 'gets')} an extra card.`,
  ];
  handoff = mode === 'hotseat';
  seat = game.current;
  enterGame();
  persist();
  begin(() => {
    if (isAI()) later(() => quip(spirit.greeting && mode === 'voyage' ? spirit.greeting : pick(spirit.quips.start)), 500);
  });
}

/** Does this game bend a rule the player should know about? */
const hasTwist = () => mode === 'voyage' && !!spirit.tip;
/** What to do when the spirit's introduction closes, while it's holding up the start of a game. */
let onIntroduced: (() => void) | null = null;

/** Set the game going, after introducing the spirit the first time it's faced. */
function begin(greet?: () => void) {
  const start = () => {
    greet?.();
    afterChange(0);
  };
  if (!hasTwist() || seen.has(`spirit:${spirit.id}`)) return start();
  // Hold everything, or a spirit that goes first would play behind the introduction.
  busy = true;
  render();
  onIntroduced = () => {
    seen.add(`spirit:${spirit.id}`);
    save(SEEN_KEY, [...seen]);
    busy = false;
    render();
    start();
  };
  openSpirit();
}

function openSpirit() {
  if (!hasTwist()) return;
  const sigil = $('spirit-sigil');
  sigil.innerHTML = spirit.sigil;
  sigil.style.color = spirit.hue;
  $('spirit-round').textContent = `Round ${SPIRIT_ORDER.indexOf(spirit.id) + 1} of ${SPIRITS.length}`;
  $('spirit-heading').textContent = spirit.name;
  $('spirit-rule').textContent = spirit.twist;
  $('spirit-tip').textContent = spirit.tip;
  $('btn-spirit-ok').textContent = onIntroduced ? 'Start' : 'Back to the game';
  setOverlay(ui.spirit, true);
  $('btn-spirit-ok').focus({ preventScroll: true });
}

function closeSpirit() {
  setOverlay(ui.spirit, false);
  const next = onIntroduced;
  onIntroduced = null;
  if (next) next();
  else introduceCards(); // in case one was due meanwhile
}

/**
 * Abandoning a quick duel you've started counts as a loss, so it can't be
 * dodged. So does abandoning a Daily Tide whose result isn't in yet:
 * otherwise you could peek at the day's deal and restart it.
 */
function forfeits(saved: SavedGame): boolean {
  if (saved.game.turn < 2) return false;
  if (saved.mode === 'duel') return true;
  return saved.mode === 'daily' && !!saved.day && !daily[saved.day];
}

function forfeitSavedGame() {
  const saved = loadRaw<SavedGame>(SAVE_KEY);
  if (!validSave(saved) || !forfeits(saved)) return;
  if (saved.mode === 'daily' && saved.day) {
    daily[saved.day] = { verdict: 'lost', share: shareText(saved.game, saved.day, 0, true) };
    save(DAILY_KEY, daily);
  } else {
    const d: Difficulty = saved.difficulty === 'novice' ? 'novice' : 'oracle';
    record[d][1]++;
    save(RECORD_KEY, record);
  }
  remove(SAVE_KEY);
}

/** Today's Daily Tide, resumed if it's already under way: a restart would deal the same cards again. */
function startDaily() {
  const today = new Date();
  const saved = loadRaw<SavedGame>(SAVE_KEY);
  if (validSave(saved) && saved.mode === 'daily' && saved.day === dayKey(today)) return resumeGame();
  startGame('daily', { seed: dailySeed(today), day: dayKey(today), difficulty: 'oracle' });
}

/** A save we can trust: right shape, unfinished, from this version. */
function validSave(saved: SavedGame | null): saved is SavedGame {
  const g = saved?.game;
  return (
    !!g &&
    typeof g === 'object' &&
    !g.over &&
    !!g.rules &&
    typeof g.rules.tideEvery === 'number' &&
    typeof g.rules.slots === 'number' &&
    Array.isArray(g.deck) &&
    typeof g.turn === 'number' &&
    typeof g.passes === 'number' &&
    Array.isArray(g.shrines) &&
    g.shrines.length === SHRINE_NAMES.length &&
    g.shrines.every((sh) => Array.isArray(sh?.sides) && sh.sides.length === 2 && sh.sides.every(Array.isArray)) &&
    Array.isArray(g.hands) &&
    g.hands.length === 2 &&
    g.hands.every(Array.isArray) &&
    Array.isArray(saved!.log) &&
    ['duel', 'voyage', 'daily', 'hotseat'].includes(saved!.mode)
  );
}

function resumeGame() {
  const saved = loadRaw<SavedGame>(SAVE_KEY);
  if (!validSave(saved)) return;
  abandon();
  mode = saved.mode;
  spirit = spiritById(saved.spiritId);
  difficulty = saved.difficulty === 'novice' ? 'novice' : 'oracle';
  day = saved.day;
  game = saved.game;
  game.rng ??= Math.floor(Math.random() * 2 ** 32); // saves from before fog had randomness
  game.revealed ??= [[], []]; // saves from before the AI remembered Undertowed cards
  log = saved.log;
  handoff = mode === 'hotseat';
  seat = game.current;
  enterGame();
  begin();
}

/** Stop everything belonging to the current game (timers, animations, drags). */
function abandon() {
  // Effects still animating did happen: keep their log lines for the save.
  log.push(...pendingLog);
  pendingLog = [];
  gen++;
  clearTimers();
  cancelDrag();
  toastEl()?.classList.remove('show');
  ui.quip.hidden = true;
  hideTip();
  setOverlay(ui.intro, false);
  onIntroduced = null;
  setOverlay(ui.spirit, false);
  lastMove = [];
  selected = null;
  hoverShrine = null;
  busy = false;
  lastPlayed = null;
  stage = null;
  flight = null;
  flying.clear();
}

function enterGame() {
  showScreen('game');
  setOverlay(ui.endgame, false);
  $('over-bar').hidden = true;
  ui.hand.hidden = false;
  ui.detail.hidden = false;
  ui.quip.hidden = true;
  buildShrines();
  render();
  setAmbience(settings.ambience);
}

function persist() {
  if (!game) return;
  if (game.over) remove(SAVE_KEY);
  else save(SAVE_KEY, { game, mode, spiritId: spirit.id, difficulty, day, log: [...log, ...pendingLog] } satisfies SavedGame);
}

function commit(move: Move, from?: DOMRect) {
  if (!game || game.over) return;
  const mover = game.current;
  const before = game;
  const prevSealed = game.shrines.map((sh) => !!sh.sealed);

  // Where the card starts its flight: the given rect, the hand card, or the
  // opponent's hand.
  if (move.type === 'play') {
    from ??= handCardRect(move.cardId) ?? lastBackRect();
    if (from) flight = { id: move.cardId, from };
  }

  game = applyMove(game, move);
  if (game.over) recordResult(game);
  const events = game.events;
  selected = null;
  hoverShrine = null;
  lastPlayed = move.type === 'play' ? move.cardId : null;
  const lines = events.map(describe).filter(Boolean) as string[];
  log.push(...lines.slice(0, 1));
  pendingLog = lines.slice(1);
  lastMove = lines;
  if (move.type === 'play') sfx.play();

  const motion = !reducedMotion();
  // Two flips on one shrine cancel out, so show the first before the second.
  const flips = events.filter((e) => e.type === 'flip');
  const firstFlips = flips.filter((e, i) => flips.findIndex((f) => f.shrine === e.shrine) === i && flips.some((f, j) => j > i && f.shrine === e.shrine));
  const changed = firstFlips.length > 0 || game.shrines.some((sh, i) => sh.phase !== before.shrines[i].phase || (!!sh.sealed && !prevSealed[i]));
  if (motion && changed) {
    stage = {
      before,
      hiddenSeals: new Set(game.shrines.map((sh, i) => (sh.sealed && !prevSealed[i] ? i : -1)).filter((i) => i >= 0)),
    };
  }
  persist();
  busy = true;
  render();

  const revealAt = motion && move.type === 'play' ? FLY_MS + SETTLE_MS : 0;
  const twice = stage !== null && firstFlips.length > 0;
  if (twice) {
    later(() => {
      const shrines = before.shrines.map((sh, i) => {
        const flip = firstFlips.find((e) => e.shrine === i);
        return flip ? { ...sh, phase: flip.to } : sh;
      });
      stage = { before: { ...before, shrines }, hiddenSeals: stage!.hiddenSeals };
      render();
      showEffects(firstFlips);
    }, revealAt);
  }
  later(() => {
    stage = null;
    busy = false;
    log.push(...pendingLog);
    pendingLog = [];
    persist();
    // Hand the device over only when the other player has a move to make;
    // a forced pass happens on its own without a pointless hand-off screen.
    if (mode === 'hotseat' && !game!.over && game!.current !== seat && canPlay(game!)) handoff = true;
    render();
    revealEvents(events, mover, twice ? firstFlips : []);
    if (game!.over) finishGame();
    else afterChange(AI_DELAY);
  }, revealAt + (twice ? SECOND_FLIP_MS : 0));
}

/** Sweeps, sounds and bursts for what happened on the board. */
function showEffects(events: GameEvent[]) {
  const v = viewer();
  let delay = 0;
  for (const e of events) {
    const el = ui.shrines.children[(e as { shrine?: number }).shrine ?? -1] as HTMLElement | undefined;
    if (e.type === 'flip') {
      if (el) sweep(el, e.cause === 'eclipse' ? 'eclipse' : 'tide');
      later(sfx.flip, (delay += 120));
    } else if (e.type === 'undertow') {
      if (el) sweep(el, 'undertow');
      later(sfx.pull, (delay += 100));
    } else if (e.type === 'anchor' || e.type === 'held') {
      if (el) sweep(el, 'anchor');
    } else if (e.type === 'seal') {
      const mine = e.seal.winner === v;
      const good = mode === 'hotseat' ? true : mine;
      later(() => {
        sfx.seal(good);
        if (el) {
          const colors =
            e.seal.winner === null
              ? ['#8fa3c4', '#e8ecf4']
              : mine
                ? ['#5fc9b5', '#fcefcb', '#f4b942']
                : ['#ee6c8a', '#e8ecf4', '#a9bce0'];
          burstAt(el, colors);
        }
      }, (delay += 260));
    }
  }
}

/** The consequences of a move, shown once the played card has landed. */
function revealEvents(events: GameEvent[], mover: PlayerId, shown: GameEvent[]) {
  showEffects(events.filter((e) => !shown.includes(e)));

  const notable = events
    .filter((e) => e.type !== 'play' && e.type !== 'draw' && e.type !== 'gameover' && !(e.type === 'held' && e.cause === 'tide'))
    .map(describe)
    .filter(Boolean) as string[];
  if (notable.length) toast(notable.join(' '));

  // The spirit reacts.
  if (!isAI() || game?.over) return;
  let kind: QuipKind | null = null;
  for (const e of events) {
    if (e.type === 'seal' && e.seal.winner !== null) kind = e.seal.winner === 1 ? 'takes' : 'loses';
  }
  if (!kind && mover === 1) {
    if (events.some((e) => e.type === 'undertow')) kind = 'undertow';
    else if (events.some((e) => e.type === 'flip' && e.cause === 'eclipse') && Math.random() < 0.6) kind = 'eclipse';
  }
  if (kind) quip(pick(spirit.quips[kind]));
}

/** Schedule whatever happens next: the AI's move, or an automatic pass. */
function afterChange(delay: number) {
  if (!game || game.over || handoff) return;
  const aiTurn = isAI() && game.current === 1;
  if (!aiTurn && canPlay(game)) {
    if (!cardsToIntroduce().length) return;
    // Let the opponent's move finish playing out first, but hold the turn
    // meanwhile, or a quick player would never see the introduction.
    busy = true;
    render();
    later(() => {
      busy = false;
      render();
      introduceCards();
    }, delay ? 1000 : 400);
    return;
  }
  busy = true;
  render();
  // The AI thinks in a worker while the pause plays out; whichever takes
  // longer decides when the move lands. Results for an abandoned game, or a
  // position that has since changed, are dropped.
  const g = gen;
  const position = game;
  const move: Promise<Move> = aiTurn ? thinkMove(game, difficulty) : Promise.resolve({ type: 'pass' });
  const pause = new Promise<void>((resolve) => later(resolve, Math.max(delay, 500)));
  void Promise.all([move, pause]).then(([m]) => {
    if (g !== gen || game !== position || !game || game.over) return;
    commit(m);
  });
}

/**
 * Save the result the moment the game ends, before any animation, so that
 * leaving or reloading during the reveal can't lose a win (or dodge a loss).
 */
/** Whether the game just finished was the first Daily Tide of its day (the one that counts). */
let dailyCounted = false;

function recordResult(g: GameState) {
  if (!isAI()) return;
  const w = g.winner;
  if (mode === 'duel' && w !== null) {
    record[difficulty][w === 0 ? 0 : 1]++;
    save(RECORD_KEY, record);
  }
  if (mode === 'voyage' && w === 0 && !voyage.beaten.includes(spirit.id)) {
    voyage.beaten.push(spirit.id);
    save(VOYAGE_KEY, voyage);
  }
  dailyCounted = false;
  if (mode === 'daily' && day && !daily[day]) {
    daily[day] = { verdict: w === 0 ? 'won' : w === 1 ? 'lost' : 'drew', share: shareText(g, day, 0) };
    save(DAILY_KEY, daily);
    dailyCounted = true;
  }
}

function finishGame() {
  if (!game) return;
  const g = game;
  const w = g.winner;
  const won = shrinesWon(g);
  let title: string;
  let quote = '';
  const sigil = $('end-sigil');
  sigil.innerHTML = isAI() ? spirit.sigil : '';
  sigil.style.color = spirit.hue;
  $('btn-next').hidden = true;
  $('btn-share').hidden = true;
  $('btn-again').textContent = mode !== 'voyage' ? 'New game' : w === 0 ? 'Play again' : 'Try again';
  $('btn-title').hidden = false;
  $('end-record').textContent = '';

  if (isAI()) {
    title = w === 0 ? 'You win' : w === 1 ? `${spirit.name} wins` : "It's a draw";
    quote = w === null ? '' : `“${pick(w === 0 ? spirit.quips.lose : spirit.quips.win)}”`;
    later(() => (w === 0 ? (sfx.win(), shower(['#f4b942', '#fcefcb', '#5fc9b5', '#e8ecf4'])) : w === 1 ? sfx.lose() : undefined), 400);

    if (mode === 'duel' && w !== null) {
      $('end-record').textContent = recordLine(difficulty);
    }
    if (mode === 'voyage' && w === 0) {
      const next = nextSpirit(SPIRIT_ORDER, voyage.beaten);
      const btn = $('btn-next');
      btn.hidden = false;
      btn.textContent = next < SPIRITS.length ? `Sail on to ${SPIRITS[next].ref}` : 'See the Voyage map';
      $('end-record').textContent =
        next < SPIRITS.length ? `${voyage.beaten.length} of ${SPIRITS.length} spirits beaten.` : 'You have crossed the whole sea.';
      voyageSel = Math.min(next, SPIRITS.length - 1);
    }
    if (mode === 'daily' && day) {
      // Only the day's first result counts, so a replay shares that one.
      const share = dailyCounted ? shareText(g, day, 0) : (daily[day]?.share ?? shareText(g, day, 0));
      // The day's deal is done, so a new game means picking another mode.
      $('btn-next').hidden = false;
      $('btn-next').textContent = 'New game';
      $('btn-title').hidden = true;
      $('btn-share').hidden = false;
      $('btn-share').dataset.share = share;
      $('btn-share').textContent = dailyCounted ? 'Copy result' : 'Copy first result';
      // A game can run past midnight UTC, when the next deal is already out.
      const isToday = day === dayKey(new Date());
      $('btn-again').textContent = isToday ? 'Replay' : "Play today's";
      $('end-record').textContent = !dailyCounted
        ? `Only your first game counts: you ${daily[day]?.verdict ?? 'played'}.`
        : isToday
          ? 'A new Daily Tide starts at midnight UTC.'
          : "Today's Daily Tide is ready.";
    }
  } else {
    title = w === null ? 'A draw' : `Player ${w + 1} wins`;
    later(() => (sfx.win(), shower(['#f4b942', '#fcefcb', '#5fc9b5', '#ee6c8a'])), 400);
  }

  const taken = (p: PlayerId) => g.shrines.map((sh, i) => (sh.sealed?.winner === p ? shrineRef(i) : null)).filter(Boolean) as string[];
  let text: string;
  if (w === null) text = 'You took the same number of shrines, and the totals were equal.';
  else if (won[0] === won[1]) text = 'You took the same number of shrines, so the higher total across all three decided it.';
  else text = `${who(w)} took ${listOf(taken(w))}.`;
  $('end-title').textContent = title;
  $('over-title').textContent = title;
  // The way on to the next game is always the one highlighted button.
  $('btn-again').classList.toggle('btn-primary', !!$('btn-next').hidden);
  $('btn-over-next').textContent = nextGameButton().textContent;
  $('end-quote').textContent = quote;
  $('end-quote').hidden = !quote;
  $('end-text').textContent = text;
  later(() => {
    setOverlay(ui.endgame, true);
    focusEndgame();
  }, 1500);
}

const nextGameButton = () => ($('btn-next').hidden ? $('btn-again') : $('btn-next'));
const focusEndgame = () => nextGameButton().focus();

/** Look over the finished board, with the way to a new game still in view. */
function reviewBoard(on: boolean) {
  $('over-bar').hidden = !on;
  ui.hand.hidden = on;
  ui.detail.hidden = on;
  setOverlay(ui.endgame, !on);
  if (on) $('btn-over-next').focus({ preventScroll: true });
  else focusEndgame();
}

function recordLine(d: Difficulty) {
  const [w, l] = record[d];
  if (w + l === 0) return '';
  return `Quick duels on ${d === 'oracle' ? 'Hard' : 'Easy'}: ${w} won, ${l} lost.`;
}

// ---------------------------------------------------------------------------
// Screens

const SCREENS = [ui.title, ui.voyage, ui.game];
/** Bottom to top, in the order they stack. */
const OVERLAYS = [ui.handoff, ui.endgame, ui.intro, ui.spirit, ui.rules];
const focusBefore = new Map<HTMLElement, Element | null>();

/** Open or close an overlay. Only the topmost one can be reached; everything under it is inert. */
function setOverlay(overlay: HTMLElement, open: boolean) {
  if (overlay.hidden === !open) return;
  if (open) {
    focusBefore.set(overlay, document.activeElement);
    hideTip();
  }
  overlay.hidden = !open;
  const top = OVERLAYS.filter((o) => !o.hidden).at(-1);
  SCREENS.forEach((s) => (s.inert = !!top));
  OVERLAYS.forEach((o) => (o.inert = o !== top));
  if (open) return;
  if (top === ui.endgame) focusEndgame();
  else if (top === ui.handoff) $('btn-reveal').focus();
  else if (!top) (focusBefore.get(overlay) as HTMLElement | null)?.focus?.({ preventScroll: true });
}

function showScreen(which: 'title' | 'voyage' | 'game') {
  ui.title.hidden = which !== 'title';
  ui.voyage.hidden = which !== 'voyage';
  ui.game.hidden = which !== 'game';
  if (which !== 'game') toastEl()?.classList.remove('show');
  if (which === 'title') renderTitle();
  if (which === 'voyage') {
    // Open the map on the game in progress, so its Resume button is the first thing there.
    const saved = loadRaw<SavedGame>(SAVE_KEY);
    if (validSave(saved) && saved.mode === 'voyage') {
      const at = SPIRIT_ORDER.indexOf(saved.spiritId);
      if (at >= 0) voyageSel = at;
    }
    renderVoyage();
  }
}

function leaveGame(to: 'title' | 'voyage') {
  abandon();
  persist();
  setOverlay(ui.endgame, false);
  setOverlay(ui.handoff, false);
  setAmbience(false);
  showScreen(to);
}

/** "a", "a and b", "a, b and c". */
function listOf(items: string[]): string {
  return items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** What starting another game would do to the one in progress. */
function replaceNote(saved: SavedGame): string {
  if (forfeits(saved)) {
    return saved.mode === 'daily'
      ? 'You have a Daily Tide in progress. Starting any other game counts it as a loss.'
      : 'You have a quick duel in progress. Starting any new game counts it as a loss.';
  }
  const what = {
    duel: 'a quick duel',
    daily: 'a Daily Tide',
    hotseat: 'a two-player game',
    voyage: `a Voyage game against ${spiritById(saved.spiritId).ref}`,
  }[saved.mode];
  return `You have ${what} in progress. Starting another game replaces it.`;
}

function renderTitle() {
  const saved = loadRaw<SavedGame>(SAVE_KEY);
  const resumable = validSave(saved);
  $('btn-resume').hidden = !resumable;
  const note = $('resume-note');
  note.hidden = !resumable;
  if (resumable) note.textContent = replaceNote(saved);
  document.querySelectorAll<HTMLButtonElement>('[data-diff]').forEach((b) => {
    const on = b.dataset.diff === settings.difficulty;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  });
  const beaten = voyage.beaten.filter((id) => SPIRIT_ORDER.includes(id)).length;
  const next = nextSpirit(SPIRIT_ORDER, voyage.beaten);
  $('voyage-desc').textContent =
    beaten === 0
      ? 'Beat five spirits in a row. Each one changes a rule.'
      : next >= SPIRITS.length
        ? 'All five spirits beaten. Replay any of them.'
        : `${beaten} of ${SPIRITS.length} spirits beaten. Next: ${SPIRITS[next].ref}.`;
  const today = daily[dayKey(new Date())];
  $('daily-desc').textContent = today
    ? `You ${today.verdict} today's. Replay it for fun, or come back after midnight UTC.`
    : 'One deal a day, the same for everyone. Your first game counts.';
  $('record').textContent = [recordLine('novice'), recordLine('oracle')].filter(Boolean).join(' ');
}

function renderVoyage() {
  const route = $('route');
  const beatenCount = voyage.beaten.filter((id) => SPIRIT_ORDER.includes(id)).length;
  $('voyage-progress').textContent =
    beatenCount >= SPIRITS.length ? 'All five spirits beaten.' : `${beatenCount} of ${SPIRITS.length} spirits beaten`;
  const next = nextSpirit(SPIRIT_ORDER, voyage.beaten);
  route.replaceChildren(
    ...SPIRITS.map((sp, i) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      const beaten = voyage.beaten.includes(sp.id);
      const open = isUnlocked(SPIRIT_ORDER, voyage.beaten, i);
      b.className = `stop ${beaten ? 'beaten' : ''} ${i === next ? 'next' : ''} ${open ? '' : 'locked'} ${i === voyageSel ? 'sel' : ''}`;
      b.style.setProperty('--hue', sp.hue);
      b.setAttribute('aria-pressed', String(i === voyageSel));
      b.innerHTML = `<span class="stop-sigil">${sp.sigil}</span><span class="stop-name">${sp.name}</span><span class="stop-state">${
        beaten ? 'Beaten' : open ? 'Ready' : 'Locked'
      }</span>`;
      b.addEventListener('click', () => {
        voyageSel = i;
        renderVoyage();
        // The list was rebuilt, so put keyboard focus back on the same stop.
        route.querySelectorAll('button')[i].focus({ preventScroll: true });
      });
      li.append(b);
      return li;
    }),
  );

  const sp = SPIRITS[voyageSel];
  const open = isUnlocked(SPIRIT_ORDER, voyage.beaten, voyageSel);
  const saved = loadRaw<SavedGame>(SAVE_KEY);
  const inProgress = validSave(saved);
  const mine = inProgress && saved.mode === 'voyage' && saved.spiritId === sp.id;
  const panel = $('spirit-panel');
  panel.style.setProperty('--hue', sp.hue);
  panel.innerHTML = `
    <div class="spirit-sigil">${sp.sigil}</div>
    <div class="spirit-copy">
      <p class="spirit-epithet">${sp.epithet}</p>
      <h3>${sp.name}</h3>
      <blockquote>“${sp.greeting}”</blockquote>
      <p class="spirit-twist">${sp.twist}</p>
      <p class="spirit-strength">${sp.difficulty === 'novice' ? 'Easy opponent.' : 'Hard opponent.'}</p>
      <div class="spirit-actions">
        ${mine ? '<button class="btn btn-primary" id="btn-voyage-resume">Resume game</button>' : ''}
        <button class="btn ${mine ? 'btn-quiet' : 'btn-primary'}" id="btn-challenge" ${open ? '' : 'disabled'}>${
          mine ? 'Start over' : open ? `Challenge ${sp.ref}` : `Beat ${SPIRITS[voyageSel - 1].ref} first`
        }</button>
      </div>
      ${inProgress && !mine && open ? `<p class="spirit-note">${replaceNote(saved)}</p>` : ''}
    </div>`;
  panel.querySelector('#btn-voyage-resume')?.addEventListener('click', resumeGame);
  panel.querySelector('#btn-challenge')?.addEventListener('click', () => startGame('voyage', { spirit: sp }));
}

// ---------------------------------------------------------------------------
// Board rendering

/** Card elements on the board, keyed by card id, reused so flips animate. */
const boardCards = new Map<number, HTMLElement>();

function buildShrines() {
  boardCards.clear();
  ui.shrines.innerHTML = '';
  SHRINE_NAMES.forEach((name, i) => {
    const el = document.createElement('section');
    el.className = 'shrine';
    el.dataset.i = String(i);
    el.innerHTML = `
      <div class="tide-flag" aria-hidden="true">${ICON.wave}</div>
      <div class="side side-top"></div>
      <div class="altar">
        <div class="sky" aria-hidden="true"><div class="sky-face sky-sun">${ICON.sun}</div><div class="sky-face sky-moon">${ICON.moon}</div></div>
        <div class="altar-text">
          <h3 class="altar-name">${name.replace(/^The /, '<span class="the">The </span>')}</h3>
          <p class="altar-sky"></p>
        </div>
        <div class="totals"><span class="total total-top"></span><span class="total total-bottom"></span></div>
      </div>
      <button class="side side-bottom" aria-label="Play to ${name}" aria-disabled="true" tabindex="-1"></button>
      <div class="seal" hidden></div>`;
    el.querySelector<HTMLButtonElement>('.side-bottom')!.addEventListener('click', () => tryPlay(i));
    el.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      hoverShrine = i;
      renderPreview();
    });
    el.addEventListener('pointerleave', () => {
      if (drag) return;
      if (hoverShrine === i) hoverShrine = null;
      renderPreview();
    });
    ui.shrines.append(el);
  });
}

const visualPhase = (i: number): Phase => (stage?.before ?? game!).shrines[i].phase;

/** Why a card on the board counts as it does there, for its tooltip. Empty if it counts as printed. */
function boardNote(id: number): string {
  const g = game!;
  for (let i = 0; i < g.shrines.length; i++) {
    for (const p of [0, 1] as const) {
      const ids = g.shrines[i].sides[p];
      const at = ids.indexOf(id);
      if (at < 0) continue;
      const phase = visualPhase(i);
      const c = card(id);
      const value = sideValues(g, i, p, phase)[at];
      const lanterns = ids.filter((x) => x !== id && card(x).ability === 'lantern').length;
      if (c.ability !== 'echo' && value === (phase === 'sun' ? c.sun : c.moon)) return '';
      return `Counts as ${value} here${lanterns ? `, with +${lanterns} from ${lanterns > 1 ? 'Lanterns' : 'Lantern'}` : ''}.`;
    }
  }
  return '';
}

/** A shrine in one sentence, for screen readers. */
function shrineSummary(g: GameState, i: number, phase: Phase): string {
  const side = (p: PlayerId) => {
    const values = sideValues(g, i, p, phase);
    const cards = g.shrines[i].sides[p].map((id, k) => `${card(id).name} ${values[k]}`).join(', ');
    return `${who(p)}: ${shrineTotals(g, i, phase)[p]}${cards ? ` (${cards})` : ''}.`;
  };
  const v = viewer();
  return `${shrineName(i)}, under the ${phase}${g.shrines[i].anchored ? ', anchored' : ''}. ${side(v)} ${side(other(v))}`;
}

function syncSide(container: HTMLElement, ids: number[], values: number[], phase: Phase, slots: number) {
  const fresh: HTMLElement[] = [];
  const els = ids.map((id) => {
    let el = boardCards.get(id);
    if (!el) {
      el = createCard(id);
      el.classList.add('no-anim');
      if (card(id).ability === 'none') el.addEventListener('pointerenter', () => showDetail(id));
      boardCards.set(id, el);
      fresh.push(el);
    }
    return el;
  });
  const empties = Math.max(0, slots - ids.length);
  const current = Array.from(container.children);
  const cardChildren = current.filter((c) => c.classList.contains('card'));
  const same = cardChildren.length === els.length && cardChildren.every((c, i) => c === els[i]);
  if (!same || current.length !== Math.max(slots, ids.length)) {
    const holes = Array.from({ length: empties }, () => {
      const s = document.createElement('div');
      s.className = 'slot';
      return s;
    });
    container.replaceChildren(...els, ...holes);
  }
  els.forEach((el, i) => {
    const id = Number(el.dataset.id);
    if (fresh.includes(el)) {
      if (flight && flight.id === id) {
        // Arrives upright as it was in the hand, then turns to its sky.
        orientCard(el, 'sun', null);
        flying.add(id);
        const from = flight.from;
        flight = null;
        void el.offsetWidth;
        el.classList.remove('no-anim');
        void flyFrom(el, from, FLY_MS).then(() => {
          flying.delete(id);
          render();
        });
        return;
      }
      orientCard(el, phase, values[i]);
      el.classList.add('landing');
      el.addEventListener('animationend', () => el.classList.remove('landing'), { once: true });
      void el.offsetWidth;
      el.classList.remove('no-anim');
      return;
    }
    if (!flying.has(id)) orientCard(el, phase, values[i]);
    el.classList.toggle('just-played', id === lastPlayed);
  });
}

function render() {
  if (!game) return;
  const g = game;
  const v = viewer();
  const top = other(v);
  const yourTurn = !g.over && !busy && !handoff && g.current === v && canPlay(g);

  ui.game.classList.toggle('your-turn', yourTurn);
  ui.game.classList.toggle('hotseat', mode === 'hotseat');
  ui.game.classList.toggle('fog', g.rules.fog);

  // Status line
  let status: string;
  if (g.over) status = 'Game over';
  else if (handoff) status = `${who(g.current)}, get ready`;
  else if (!canPlay(g)) status = `${who(g.current)} ${verb(g.current, 'have', 'has')} no move`;
  else if (isAI() && g.current === 1) status = `${spirit.name} is thinking…`;
  else if (busy) status = '…';
  else status = isAI() ? 'Your move' : `${who(g.current)}, your move`;
  ui.status.textContent = status;
  ui.deck.textContent = `Deck ${g.deck.length}`;

  // Names, sigil, twist, pips
  const won = shrinesWon(g);
  ui.nameTop.textContent = isAI() ? spirit.name : who(top);
  ui.nameBottom.textContent = isAI() ? 'You' : who(v);
  ui.sigilTop.innerHTML = isAI() ? spirit.sigil : '';
  ui.sigilTop.style.color = spirit.hue;
  ui.sigilTop.hidden = !isAI();
  const about = $<HTMLButtonElement>('btn-spirit');
  about.disabled = !hasTwist();
  about.title = hasTwist() ? "See this round's rule" : '';
  $('spirit-info').hidden = !hasTwist();
  const twist = hasTwist() ? spirit.twist : mode === 'daily' && day ? `Daily Tide for ${dayName(day)}` : '';
  $('btn-menu').title = mode === 'voyage' ? 'Back to the Voyage map' : 'Back to title';
  ui.twist.textContent = twist;
  ui.twist.hidden = !twist;
  ui.pipsTop.innerHTML = pips(won[top]);
  ui.pipsBottom.innerHTML = pips(won[v]);
  ui.pipsTop.setAttribute('aria-label', `${won[top]} of 2 shrines`);
  ui.pipsBottom.setAttribute('aria-label', `${won[v]} of 2 shrines`);
  $('row-top').classList.toggle('active', !g.over && g.current === top);
  $('row-bottom').classList.toggle('active', !g.over && g.current === v);

  // Opponent hand (backs)
  const oppCount = g.hands[top].length;
  if (ui.oppHand.childElementCount !== oppCount) {
    ui.oppHand.replaceChildren(...Array.from({ length: oppCount }, createCardBack));
  }
  ui.oppHand.setAttribute('aria-label', `${oppCount} cards in hand`);

  // Shrines
  const legal =
    yourTurn && selected !== null ? new Set(legalMoves(g).map((m) => (m.type === 'play' ? m.shrine : -1))) : new Set<number>();
  const tide = stage?.before ?? g;
  g.shrines.forEach((sh, i) => {
    const el = ui.shrines.children[i] as HTMLElement;
    const phase = visualPhase(i);
    const sealed = sh.sealed && !stage?.hiddenSeals.has(i) ? sh.sealed : null;
    el.classList.toggle('moon', phase === 'moon');
    el.classList.toggle('anchored', sh.anchored);
    el.classList.toggle('sealed', !!sealed);
    el.classList.toggle('legal', legal.has(i));
    const marked = tide.tideMarker === i && !g.over && !g.rules.fog;
    el.classList.toggle('marked', marked);
    el.classList.toggle('tide-soon', marked && turnsUntilTide(tide) === 1);
    syncSide(el.querySelector('.side-top')!, sh.sides[top], sideValues(g, i, top, phase), phase, g.rules.slots);
    syncSide(el.querySelector('.side-bottom')!, sh.sides[v], sideValues(g, i, v, phase), phase, g.rules.slots);
    const totals = shrineTotals(g, i, phase);
    el.querySelector('.total-top')!.textContent = String(totals[top]);
    el.querySelector('.total-bottom')!.textContent = String(totals[v]);
    el.querySelector('.altar-sky')!.textContent = (phase === 'sun' ? 'Under the sun' : 'Under the moon') + (sh.anchored ? ', anchored' : '');
    // Not `disabled`: the cards inside still need hover and taps for their tooltips.
    const target = el.querySelector<HTMLButtonElement>('.side-bottom')!;
    target.setAttribute('aria-disabled', String(!legal.has(i)));
    target.tabIndex = legal.has(i) ? 0 : -1;
    el.setAttribute('aria-label', shrineSummary(g, i, phase));
    const seal = el.querySelector<HTMLElement>('.seal')!;
    if (sealed) {
      const w = sealed.winner;
      const cls = `seal ${w === null ? 'seal-none' : w === v ? 'seal-mine' : 'seal-theirs'}`;
      if (seal.hidden || seal.className !== cls) {
        seal.className = cls;
        seal.hidden = false;
      }
      seal.textContent = w === null ? 'No one' : isAI() ? (w === 0 ? 'Yours' : spirit.name.replace(/^The /, '')) : `Player ${w + 1}`;
    } else {
      seal.hidden = true;
    }
  });

  // Forget cards that left the board (Undertow), so a replay builds fresh.
  const onBoard = new Set(g.shrines.flatMap((sh) => [...sh.sides[0], ...sh.sides[1]]));
  for (const id of boardCards.keys()) if (!onBoard.has(id)) boardCards.delete(id);
  flight = null;

  if (handoff && !g.over) {
    $('handoff-title').textContent = `${who(g.current)}, your turn`;
    $('handoff-recap').textContent = lastMove.join(' ');
    $('handoff-recap').hidden = !lastMove.length;
  }
  setOverlay(ui.handoff, handoff && !g.over);
  if (handoff && !g.over && document.activeElement !== $('btn-reveal')) later(() => $('btn-reveal').focus(), 0);

  renderTideLine();
  renderHand(yourTurn);
  pruneTip();
  renderPreview();
  renderLog();
}

function pips(n: number) {
  return [0, 1].map((i) => `<span class="pip ${i < n ? 'on' : ''}"></span>`).join('');
}

function renderTideLine() {
  // While a move plays out, keep announcing the flip that's about to be shown.
  const g = game!.over ? game! : (stage?.before ?? game!);
  if (g.over) {
    ui.tideLine.textContent = '';
    return;
  }
  if (g.tideMarker === null) {
    ui.tideLine.textContent = 'Every shrine is decided.';
    return;
  }
  const n = turnsUntilTide(g);
  const mover = n === 1 ? g.current : other(g.current);
  if (g.rules.fog) {
    ui.tideLine.innerHTML = `${ICON.wave}<span>Fog hides the tide. It flips a shrine after ${whose(mover)} move.</span>`;
    return;
  }
  const at = shrineRef(g.tideMarker);
  const text = g.shrines[g.tideMarker].anchored
    ? `The tide reaches ${at} after ${whose(mover)} move, but its sky is anchored.`
    : `The tide flips ${at} after ${whose(mover)} move${mayFillBeforeTide(g) ? ", unless it's full by then" : ''}.`;
  ui.tideLine.innerHTML = `${ICON.wave}<span>${text}</span>`;
}

/** Is the line under the hand on screen? Short screens have no room for it. */
const hasDetail = () => ui.detail.offsetParent !== null;

/** The line under the hand when no card is being looked at. */
function restDetail() {
  if (selected !== null) showDetail(selected);
  else ui.detail.textContent = ui.game.classList.contains('your-turn') ? 'Drag a card to a shrine, or tap a card and then a shrine.' : '';
}

function renderHand(yourTurn: boolean) {
  const g = game!;
  const v = viewer();
  if (handoff || (isAI() && v !== 0)) {
    ui.hand.replaceChildren();
    ui.detail.textContent = ''; // it may describe the other player's card
    return;
  }
  const ids = g.hands[v];
  if (selected !== null && !ids.includes(selected)) selected = null;
  if (drag?.ghost) {
    // Don't rebuild mid-drag: touch pointers are bound to the original element.
    ui.hand.querySelectorAll<HTMLElement>('.hand-card').forEach((b) => {
      const id = Number(b.dataset.id);
      b.classList.toggle('selected', id === selected);
      b.classList.toggle('lifted', id === drag!.id);
    });
    return;
  }
  const buttons = ids.map((id, idx) => {
    const b = document.createElement('button');
    b.className = 'hand-card';
    b.dataset.id = String(id);
    const c = card(id);
    b.setAttribute('aria-label', `${idx + 1}: ${c.name}${c.ability === 'echo' ? '' : `, sun ${c.sun}, moon ${c.moon}`}${c.ability !== 'none' ? '. ' + ABILITY_TEXT[c.ability] : ''}`);
    b.setAttribute('aria-pressed', String(selected === id));
    b.classList.toggle('selected', selected === id);
    b.classList.toggle('lifted', drag?.id === id && !!drag.ghost);
    b.disabled = !yourTurn;
    b.append(createCard(id));
    b.addEventListener('click', () => {
      if (suppressClick) return;
      selectCard(id);
      if (selected === id && touching && !hasDetail() && c.ability !== 'none') showTip(id, ui.hand, { now: true, brief: true, top: true });
    });
    b.addEventListener('pointerenter', (e) => {
      // With a mouse, special cards get a tooltip instead.
      if (c.ability === 'none' || e.pointerType === 'touch') showDetail(id);
    });
    b.addEventListener('focus', () => {
      if (!b.matches(':focus-visible')) return;
      showDetail(id);
      if (c.ability !== 'none') showTip(id, b, { now: true });
    });
    b.addEventListener('blur', () => tipCard() === id && !touching && hideTip());
    b.addEventListener('pointermove', (e) => tilt(b, e));
    b.addEventListener('pointerleave', () => untilt(b));
    b.addEventListener('pointerdown', (e) => beginDrag(e, id, b));
    return b;
  });
  // Keyboard players keep their place: if focus was in the hand, put it back
  // (or wait until the hand is playable again and focus it then).
  const active = document.activeElement as HTMLElement | null;
  const focusedId = active?.closest?.('.hand-card')?.getAttribute('data-id') ?? null;
  if (focusedId !== null) handFocus = true;
  else if (active && active !== document.body && !active.closest('.overlay')) handFocus = false;
  ui.hand.replaceChildren(...buttons);
  if (handFocus) {
    const again = buttons.find((b) => b.dataset.id === focusedId && !b.disabled) ?? buttons.find((b) => !b.disabled);
    again?.focus({ preventScroll: true });
  }
  restDetail();
}

function tilt(b: HTMLElement, e: PointerEvent) {
  if (e.pointerType === 'touch' || reducedMotion()) return;
  const r = b.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width;
  const y = (e.clientY - r.top) / r.height;
  b.style.setProperty('--rx', `${(0.5 - y) * 16}deg`);
  b.style.setProperty('--ry', `${(x - 0.5) * 16}deg`);
  b.style.setProperty('--mx', `${x * 100}%`);
  b.style.setProperty('--my', `${y * 100}%`);
}
function untilt(b: HTMLElement) {
  b.style.removeProperty('--rx');
  b.style.removeProperty('--ry');
  b.style.removeProperty('--mx');
  b.style.removeProperty('--my');
}

function showDetail(id: number) {
  const c = card(id);
  const nums = c.ability === 'echo' ? 'no printed numbers' : `sun ${c.sun}, moon ${c.moon}`;
  const text = c.ability === 'none' ? '' : ` ${ABILITY_TEXT[c.ability]}`;
  ui.detail.innerHTML = `<strong>${c.name}</strong> <span class="detail-nums">${nums}.</span>${text}`;
}

function renderPreview() {
  if (!game) return;
  const g = game;
  const v = viewer();
  const top = other(v);
  ui.shrines.querySelectorAll<HTMLElement>('.shrine').forEach((el, i) => {
    const pv = el.querySelector('.totals')!;
    pv.querySelectorAll('.preview').forEach((p) => p.remove());
    el.classList.remove('previewing');
    if (selected === null || hoverShrine !== i || !el.classList.contains('legal')) return;
    const t = previewTotals(g, selected, i);
    el.classList.add('previewing');
    const mk = (cls: string, val: number) => {
      const s = document.createElement('span');
      s.className = `preview ${cls}`;
      s.textContent = `→ ${val}`;
      return s;
    };
    pv.querySelector('.total-top')!.after(mk('preview-top', t[top]));
    pv.querySelector('.total-bottom')!.after(mk('preview-bottom', t[v]));
  });
}

function renderLog() {
  const items = log.slice(-40).map((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    return li;
  });
  ui.log.replaceChildren(...items);
  ui.log.parentElement!.scrollTop = ui.log.parentElement!.scrollHeight;
}

const toastEl = () => document.querySelector<HTMLElement>('.toast');
let toastTimer: number | undefined;
function toast(text: string) {
  let el = toastEl();
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove('show'), 3400);
}

let quipTimer: number | undefined;
function quip(text: string) {
  if (!isAI() || !text) return;
  ui.quip.textContent = text;
  ui.quip.style.setProperty('--hue', spirit.hue);
  ui.quip.hidden = false;
  ui.quip.classList.remove('pop');
  void ui.quip.offsetWidth;
  ui.quip.classList.add('pop');
  window.clearTimeout(quipTimer);
  quipTimer = window.setTimeout(() => (ui.quip.hidden = true), 3800);
}

function handCardRect(id: number): DOMRect | undefined {
  return ui.hand.querySelector<HTMLElement>(`.hand-card[data-id="${id}"] .card`)?.getBoundingClientRect();
}
function lastBackRect(): DOMRect | undefined {
  return (ui.oppHand.lastElementChild as HTMLElement | null)?.getBoundingClientRect();
}

// ---------------------------------------------------------------------------
// Drag and drop (mouse and touch)

let drag: {
  pointer: number;
  id: number;
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  w: number;
  ghost?: HTMLElement;
} | null = null;
let suppressClick = false;
let handFocus = false;

function beginDrag(e: PointerEvent, id: number, b: HTMLButtonElement) {
  if (b.disabled || e.button !== 0 || drag) return;
  const r = b.getBoundingClientRect();
  drag = { pointer: e.pointerId, id, x0: e.clientX, y0: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width };
  document.addEventListener('pointermove', moveDrag);
  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', cancelDrag);
}

function moveDrag(e: PointerEvent) {
  if (!drag || e.pointerId !== drag.pointer) return;
  if (!drag.ghost) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 8) return;
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.style.width = `${drag.w}px`;
    ghost.append(createCard(drag.id));
    document.body.append(ghost);
    drag.ghost = ghost;
    hideTip();
    if (selected !== drag.id) {
      selected = drag.id;
      sfx.select();
    }
    render();
  }
  e.preventDefault();
  drag.ghost.style.transform = `translate(${e.clientX - drag.dx}px, ${e.clientY - drag.dy}px) rotate(${Math.max(-8, Math.min(8, (e.clientX - drag.x0) / 30))}deg)`;
  const under = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.shrine');
  const i = under ? Number(under.dataset.i) : null;
  if (i !== hoverShrine) {
    hoverShrine = i;
    renderPreview();
  }
}

function endDrag(e: PointerEvent) {
  const d = drag;
  if (!d || e.pointerId !== d.pointer) return;
  const ghost = d.ghost;
  const target = hoverShrine;
  const rect = ghost?.querySelector('.card')?.getBoundingClientRect();
  cancelDrag();
  if (!ghost) return;
  suppressClick = true;
  window.setTimeout(() => (suppressClick = false), 0);
  if (target !== null && game && legalMoves(game).some((m) => m.type === 'play' && m.shrine === target && m.cardId === d.id)) {
    selected = d.id;
    tryPlay(target, rect);
  } else {
    render();
  }
}

function cancelDrag(e?: Event) {
  if (e instanceof PointerEvent && drag && e.pointerId !== drag.pointer) return;
  document.removeEventListener('pointermove', moveDrag);
  document.removeEventListener('pointerup', endDrag);
  document.removeEventListener('pointercancel', cancelDrag);
  drag?.ghost?.remove();
  const had = !!drag?.ghost;
  drag = null;
  // Touch has no hover, so a preview left behind would never go away.
  if (had) hoverShrine = null;
  if (had && game && !ui.game.hidden) render();
}

// ---------------------------------------------------------------------------
// Input

function selectCard(id: number) {
  if (!game || busy || handoff || game.over) return;
  selected = selected === id ? null : id;
  if (selected !== null) sfx.select();
  render();
}

function tryPlay(shrine: number, from?: DOMRect) {
  if (!game || busy || handoff || game.over || selected === null) return;
  const ok = legalMoves(game).some((m) => m.type === 'play' && m.shrine === shrine && m.cardId === selected);
  if (!ok) return;
  commit({ type: 'play', cardId: selected, shrine }, from);
}

function openRules() {
  const round = !ui.game.hidden && hasTwist();
  $('rules-round').hidden = !round;
  if (round) {
    $('rules-round-title').textContent = `This round: ${spirit.name}`;
    $('rules-round-text').textContent = `${spirit.twist} Everything else works as below.`;
  }
  setOverlay(ui.rules, true);
  $('btn-rules-close').focus();
}
function closeRules() {
  setOverlay(ui.rules, false);
  introduceCards(); // in case one was due while the rules were open
}

/** The kinds of card being introduced right now. */
let introducing: Ability[] = [];

/** One card of each special kind, in your hand or on the board, that hasn't been explained yet. */
function cardsToIntroduce(): number[] {
  if (!game) return [];
  return unseenAbilities([...game.hands[viewer()], ...game.shrines.flatMap((sh) => [...sh.sides[0], ...sh.sides[1]])], seen);
}

/** The first time a special card turns up, explain it. */
function introduceCards() {
  if (!game || ui.game.hidden || game.over || busy || handoff || drag || game.current !== viewer()) return;
  if (OVERLAYS.some((o) => !o.hidden)) return;
  const inHand = game.hands[viewer()];
  const fresh = cardsToIntroduce();
  if (!fresh.length) return;
  introducing = fresh.map((id) => card(id).ability);
  $('intro-heading').textContent = fresh.length > 1 ? 'New special cards' : 'New special card';
  const how = window.matchMedia('(hover: hover)').matches ? 'Hover over' : 'Tap';
  const where = fresh.every((id) => inHand.includes(id)) ? 'in your hand' : fresh.some((id) => inHand.includes(id)) ? 'in your hand and on the board' : 'on the board';
  $('intro-lede').textContent = `Just turned up ${where}. ${how} a special card at any time to see what it does.`;
  $('intro-list').replaceChildren(
    ...fresh.map((id) => {
      const c = card(id);
      const li = document.createElement('li');
      li.innerHTML = `<div class="intro-card" aria-hidden="true"></div><div><h3>${c.name}</h3><p>${ABILITY_TEXT[c.ability]}</p><p class="intro-tip">${ABILITY_TIP[c.ability]}</p></div>`;
      li.querySelector('.intro-card')!.append(createCard(id));
      return li;
    }),
  );
  setOverlay(ui.intro, true);
  ui.intro.scrollTop = 0;
  $('btn-intro-ok').focus({ preventScroll: true });
}

function closeIntro(skipRest = false) {
  const all = CARDS.map((c) => c.ability).filter((a) => a !== 'none');
  for (const a of skipRest ? all : introducing) seen.add(a);
  save(SEEN_KEY, [...seen]);
  setOverlay(ui.intro, false);
}

/** The last pointer used was a finger (Safari's click events don't say). */
let touching = false;

function initTips() {
  let openAtPress: number | null = null;
  document.addEventListener(
    'pointerdown',
    (e) => {
      touching = e.pointerType === 'touch';
      openAtPress = tipCard();
      hideTip();
    },
    true,
  );
  window.addEventListener('scroll', hideTip, { passive: true });
  window.addEventListener('resize', hideTip);

  const cardAt = (e: Event) => (e.target as Element).closest<HTMLElement>('.card[data-id]');
  const tipFor = (el: HTMLElement, touch: boolean) => {
    const id = Number(el.dataset.id);
    const inHand = el.closest<HTMLElement>('.hand-card');
    const note = inHand || flying.has(id) ? '' : boardNote(id);
    if (card(id).ability === 'none' && !note) return;
    showTip(id, inHand ?? el, { note, now: touch, brief: touch });
  };
  for (const zone of [ui.shrines, ui.hand]) {
    zone.addEventListener('pointerover', (e) => {
      const el = cardAt(e);
      if (el && e.pointerType !== 'touch' && !drag?.ghost) tipFor(el, false);
    });
    zone.addEventListener('pointerout', (e) => {
      const el = cardAt(e);
      if (!el || e.pointerType === 'touch' || el.contains(e.relatedTarget as Node | null)) return;
      hideTip();
      if (!drag?.ghost) restDetail();
    });
  }
  ui.shrines.addEventListener('click', (e) => {
    const el = cardAt(e);
    if (el?.isConnected && touching && !busy && Number(el.dataset.id) !== openAtPress) tipFor(el, true);
  });
}

function buildRulesAbilities() {
  const seen = new Set<Ability>();
  const dl = $('rules-abilities');
  for (const id of BASE_DECK) {
    const c = card(id);
    if (c.ability === 'none' || seen.has(c.ability)) continue;
    seen.add(c.ability);
    const copies = BASE_DECK.filter((x) => card(x).ability === c.ability).length;
    dl.insertAdjacentHTML(
      'beforeend',
      `<div class="ability"><dt>${ABILITY_ICON[c.ability]}${c.name}<span class="copies">×${copies}</span></dt><dd>${ABILITY_TEXT[c.ability]}</dd></div>`,
    );
  }
}

function buildTitleCard() {
  const holder = document.querySelector<HTMLElement>('.title-card')!;
  const el = createCard(CARDS.find((c) => c.name === 'Spring Tide')!.id);
  holder.append(el);
  holder.addEventListener('pointermove', (e) => tilt(holder, e));
  holder.addEventListener('pointerleave', () => untilt(holder));
  if (reducedMotion()) return;
  let moon = false;
  window.setInterval(() => {
    if (ui.title.hidden) return;
    moon = !moon;
    orientCard(el, moon ? 'moon' : 'sun', null);
  }, 2600);
}

function renderSoundButtons() {
  $('btn-sound').innerHTML = settings.muted ? ICON.mute : ICON.sound;
  $('btn-sound').setAttribute('aria-pressed', String(!settings.muted));
  const ambience = $<HTMLButtonElement>('btn-ambience');
  ambience.innerHTML = ICON.wave;
  ambience.disabled = settings.muted; // nothing to hear, so nothing to switch
  $('btn-ambience').classList.toggle('off', !settings.ambience || settings.muted);
  $('btn-ambience').setAttribute('aria-pressed', String(settings.ambience && !settings.muted));
}

async function copyShare(btn: HTMLElement) {
  const text = btn.dataset.share ?? '';
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied';
  } catch {
    window.prompt('Copy your result:', text);
  }
}

export function initApp() {
  startStarfield($('stars') as HTMLCanvasElement);
  initParticles($('particles') as HTMLCanvasElement);
  buildRulesAbilities();
  buildTitleCard();
  initTips();
  $('btn-rules').innerHTML = ICON.book;
  $('btn-rules-close').innerHTML = ICON.close;
  renderSoundButtons();
  voyageSel = Math.min(nextSpirit(SPIRIT_ORDER, voyage.beaten), SPIRITS.length - 1);

  $('btn-play-ai').addEventListener('click', () => startGame('duel', { difficulty: settings.difficulty }));
  $('btn-play-hotseat').addEventListener('click', () => startGame('hotseat'));
  $('btn-resume').addEventListener('click', resumeGame);
  $('btn-voyage').addEventListener('click', () => showScreen('voyage'));
  $('btn-voyage-back').addEventListener('click', () => showScreen('title'));
  $('btn-daily').addEventListener('click', startDaily);
  document.querySelectorAll<HTMLButtonElement>('[data-diff]').forEach((b) =>
    b.addEventListener('click', () => {
      settings = { ...settings, difficulty: b.dataset.diff as Difficulty };
      save(SETTINGS_KEY, settings);
      renderTitle();
    }),
  );
  document.querySelector('.seg')!.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes((e as KeyboardEvent).key)) return;
    e.preventDefault();
    const next = document.querySelector<HTMLButtonElement>('[data-diff]:not(.on)')!;
    next.click();
    next.focus();
  });
  // Another tab may finish a game too. Pick its progress up, or saving here would undo it.
  window.addEventListener('storage', (e) => {
    if (e.key !== null && ![RECORD_KEY, VOYAGE_KEY, DAILY_KEY, SEEN_KEY, SAVE_KEY].includes(e.key)) return;
    loadProgress();
    if (!ui.title.hidden) renderTitle();
    if (!ui.voyage.hidden) renderVoyage();
  });
  $('spirit-info').innerHTML = ICON.info;
  $('btn-spirit').addEventListener('click', openSpirit);
  $('btn-spirit-ok').addEventListener('click', closeSpirit);
  $('btn-intro-ok').addEventListener('click', () => closeIntro());
  $('btn-intro-skip').addEventListener('click', () => closeIntro(true));
  $('btn-rules-title').addEventListener('click', openRules);
  $('btn-rules').addEventListener('click', openRules);
  $('btn-rules-close').addEventListener('click', closeRules);
  ui.rules.addEventListener('click', (e) => {
    if (e.target === ui.rules) closeRules();
  });
  $('btn-sound').addEventListener('click', () => {
    settings = { ...settings, muted: !settings.muted };
    setMuted(settings.muted);
    save(SETTINGS_KEY, settings);
    if (!settings.muted && !ui.game.hidden) setAmbience(settings.ambience);
    renderSoundButtons();
  });
  $('btn-ambience').addEventListener('click', () => {
    settings = { ...settings, ambience: !settings.ambience };
    save(SETTINGS_KEY, settings);
    setAmbience(settings.ambience);
    renderSoundButtons();
  });
  $('btn-menu').addEventListener('click', () => leaveGame(mode === 'voyage' ? 'voyage' : 'title'));
  $('btn-reveal').addEventListener('click', () => {
    handoff = false;
    if (game) seat = game.current;
    render();
    afterChange(0);
  });
  $('btn-again').addEventListener('click', () => {
    if (mode === 'voyage') startGame('voyage', { spirit });
    else if (mode === 'daily') startDaily();
    else startGame(mode, { difficulty: mode === 'duel' ? settings.difficulty : undefined });
  });
  $('btn-next').addEventListener('click', () => leaveGame(mode === 'voyage' ? 'voyage' : 'title'));
  $('btn-share').addEventListener('click', (e) => void copyShare(e.currentTarget as HTMLElement));
  $('btn-board').addEventListener('click', () => reviewBoard(true));
  $('btn-over-result').addEventListener('click', () => reviewBoard(false));
  $('btn-over-next').addEventListener('click', () => nextGameButton().click());
  $('btn-title').addEventListener('click', () => leaveGame('title'));

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideTip();
      if (!ui.spirit.hidden && ui.rules.hidden) closeSpirit();
      else if (!ui.intro.hidden && ui.rules.hidden) closeIntro();
      else if (!ui.endgame.hidden && ui.rules.hidden) reviewBoard(true);
      else if (drag) {
        cancelDrag();
        selected = null;
        render();
      } else if (!ui.rules.hidden) closeRules();
      else if (selected !== null) {
        selected = null;
        render();
      }
      return;
    }
    if (ui.game.hidden || !game || OVERLAYS.some((o) => !o.hidden) || e.metaKey || e.ctrlKey || e.altKey) return;
    const n = e.key === '0' ? 10 : Number(e.key);
    if (n >= 1 && n <= 10) {
      const id = game.hands[viewer()][n - 1];
      if (id !== undefined) selectCard(id);
    }
    const shrine = ({ q: 0, w: 1, e: 2 } as Record<string, number>)[e.key.toLowerCase()];
    if (shrine !== undefined) tryPlay(shrine);
  });

  showScreen('title');
}
