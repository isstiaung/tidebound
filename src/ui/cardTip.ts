// The card tooltip: what a special card does, and why a card on the board
// counts differently from its printed number.

import { ABILITY_TEXT, card } from '../engine/cards';
import { ABILITY_ICON } from './icons';

const SHOW_DELAY = 160;
/** Moving between cards within this time shows the next tooltip at once. */
const WARM_MS = 400;
const TOUCH_MS = 5000;

let el: HTMLElement | null = null;
let anchor: Element | null = null;
let cardId: number | null = null;
let hiddenAt = -Infinity;
let showTimer: number | undefined;
let hideTimer: number | undefined;

export interface TipOptions {
  /** Extra line about the card where it lies, e.g. "Counts as 8 here." */
  note?: string;
  /** Skip the hover delay. */
  now?: boolean;
  /** Dismiss by itself after a while (touch has no "leave"). */
  brief?: boolean;
  /** Sit at the top of the screen, so the shrines stay visible while choosing one. */
  top?: boolean;
}

export const tipCard = () => cardId;

export function hideTip() {
  window.clearTimeout(showTimer);
  window.clearTimeout(hideTimer);
  if (cardId !== null) hiddenAt = performance.now();
  cardId = null;
  anchor = null;
  el?.classList.remove('show');
}

/** Drop the tooltip if the card it points at has been redrawn or removed. */
export function pruneTip() {
  if (anchor && !anchor.isConnected) hideTip();
}

export function showTip(id: number, at: Element, opts: TipOptions = {}) {
  window.clearTimeout(showTimer);
  const warm = cardId !== null || performance.now() - hiddenAt < WARM_MS;
  if (opts.now || warm) open(id, at, opts);
  else showTimer = window.setTimeout(() => at.isConnected && open(id, at, opts), SHOW_DELAY);
}

function open(id: number, at: Element, opts: TipOptions) {
  if (!el) {
    el = document.createElement('div');
    el.className = 'card-tip';
    // Hand cards already carry the same text in their labels.
    el.setAttribute('aria-hidden', 'true');
    document.body.append(el);
  }
  window.clearTimeout(hideTimer);
  const c = card(id);
  const nums = c.ability === 'echo' ? 'No numbers of its own' : `Sun ${c.sun}, moon ${c.moon}`;
  el.innerHTML = `
    <p class="tip-head">${ABILITY_ICON[c.ability]}<span class="tip-name">${c.name}</span><span class="tip-nums">${nums}</span></p>
    ${c.ability === 'none' ? '' : `<p>${ABILITY_TEXT[c.ability]}</p>`}
    ${opts.note ? `<p class="tip-note">${opts.note}</p>` : ''}`;
  cardId = id;
  anchor = at;

  const margin = 8;
  const r = at.getBoundingClientRect();
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const centre = opts.top ? window.innerWidth / 2 : r.left + r.width / 2;
  const x = Math.max(margin, Math.min(window.innerWidth - w - margin, centre - w / 2));
  let y = margin;
  if (!opts.top) {
    const above = r.top - h - 10;
    y = above >= margin ? above : Math.min(r.bottom + 10, window.innerHeight - h - margin);
  }
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.classList.add('show');
  if (opts.brief) hideTimer = window.setTimeout(hideTip, TOUCH_MS);
}
