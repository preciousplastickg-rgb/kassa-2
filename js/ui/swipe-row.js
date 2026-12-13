// One swipe row of a record list (stage-3 plan 4.11, playbook gestures.md «Строка
// «Удалить»», SPEC §6.3): left reveals «Удалить», right «Повторить». The row follows the
// finger 1:1; on release beyond 45 % of the width the action runs at once, beyond 44 px
// its 88 px button stays open, else the row goes back. One row open at a time; a tap
// elsewhere, a scroll or another swipe closes it. A touch that starts within 24 px of the
// left edge is not taken (it is the screen's back / tab swipe, js/ui/swipe.js), neither
// is a gesture that starts vertical (scroll first), nor a swipe of a closed row the way it
// has no action (playbook ux.md: that is the screen's swipe). Touch events like js/ui/swipe.js:
// touchstart passive, touchmove { passive: false } with preventDefault only after capture.
import { el } from './dom.js';

const CAPTURE_PX = 8;
const EDGE_PX = 24;
const ACTION_PX = 88;
const OPEN_PX = 44;
const FULL_SHARE = 0.45;
const SWALLOW_MS = 300;
const SETTLE_MS = 180;

const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

let openRow = null; // { row, close } of the row that is open now
let installed = false;

// Closes the open row (a re-render, a tap elsewhere, a scroll).
export function closeSwipeRows() {
  const current = openRow;
  openRow = null;
  current?.close({ animate: false });
}

// The tap that closes an open row does only that (as in iOS lists): its click on another
// record of the screen is swallowed, so «tap elsewhere to close» never opens a card.
let swallowClick = false;

function closeByTap(event) {
  const closing = Boolean(openRow && !openRow.row.contains(event.target));
  swallowClick = closing && Boolean(event.target?.closest?.('#view'));
  if (closing) closeSwipeRows();
}

function install() {
  if (installed) return;
  installed = true;
  document.addEventListener('touchstart', closeByTap, { capture: true, passive: true });
  document.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse') closeByTap(event);
  }, true);
  document.addEventListener('click', (event) => {
    if (!swallowClick) return;
    swallowClick = false;
    if (!event.target?.closest?.('#view')) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  // scroll does not bubble: catch the one of #view on the way down.
  document.addEventListener('scroll', (event) => {
    if (openRow && event.target?.id === 'view') closeSwipeRows();
  }, true);
}

// The button fills the row behind the record, so its colour follows the finger to the
// edge; the label sits in the 88 px at its side.
function actionButton(spec, side) {
  return el('button', {
    class: `swipe-action swipe-at-${side} swipe-${spec.tone ?? 'accent'}`,
    type: 'button',
    'data-action': spec.action,
    hidden: true,
    tabindex: '-1',
  }, el('span', { class: 'swipe-label' }, spec.label));
}

// row: the div that holds the record row button (its first child). left / right:
// { label, action /* data-action */, tone: 'danger' | 'accent' | 'warn', run } or null — no
// action that way: the row does not move that way, and data-swipe-row ('left' | 'right' |
// 'both') tells js/ui/swipe.js to leave that way to the screen (back, the next tab).
// full: false (stage-6 plan §5.3, Q14 — «Пропустить» of «К оплате») keeps the row open at
// the action width past 45 % instead of running the action: it runs only on a tap of the
// action, and that tap slides the row out like a full swipe — the action running at once,
// not after the slide. → { close() }
export function attachSwipeRow(row, { left = null, right = null, full = true } = {}) {
  install();
  if (openRow && !openRow.row.isConnected) openRow = null;
  const front = row.firstElementChild;
  row.classList.add('swipe-row');
  row.setAttribute('data-swipe-row', left && right ? 'both' : left ? 'left' : right ? 'right' : 'none');
  const leftButton = left && actionButton(left, 'right');
  const rightButton = right && actionButton(right, 'left');
  row.append(...[leftButton, rightButton].filter(Boolean));

  let offset = 0;
  let frame = 0;
  let gesture = null;
  // No swipe yet: performance.now() starts at 0 with the page, so 0 here would swallow
  // a tap made in the first SWALLOW_MS after a load.
  let lastSwipe = -Infinity;
  let busy = false;

  function paint(x) {
    offset = x;
    if (leftButton) leftButton.hidden = !(x < 0);
    if (rightButton) rightButton.hidden = !(x > 0);
    row.classList.toggle('open', x !== 0);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      front.style.transform = offset ? `translateX(${offset}px)` : '';
    });
  }

  function settle(to, { animate = true } = {}) {
    const from = offset;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    offset = to;
    if (leftButton) leftButton.hidden = !(to < 0 || (from < 0 && animate));
    if (rightButton) rightButton.hidden = !(to > 0 || (from > 0 && animate));
    row.classList.toggle('open', to !== 0);
    front.style.transform = to ? `translateX(${to}px)` : '';
    const done = () => {
      if (offset !== to) return;
      if (leftButton) leftButton.hidden = !(to < 0);
      if (rightButton) rightButton.hidden = !(to > 0);
    };
    if (!animate || reducedMotion.matches || from === to || typeof front.animate !== 'function') {
      done();
      return Promise.resolve();
    }
    const animation = front.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], {
      duration: SETTLE_MS, easing: 'cubic-bezier(.2, .8, .2, 1)',
    });
    return animation.finished.then(done, done);
  }

  const handle = {
    row,
    close: ({ animate = true } = {}) => {
      if (openRow === handle) openRow = null;
      if (offset !== 0) settle(0, { animate });
    },
  };

  function markOpen() {
    if (openRow && openRow !== handle) closeSwipeRows();
    openRow = handle;
  }

  async function runAction(spec, side) {
    if (busy) return;
    busy = true;
    const width = row.clientWidth || 360;
    if (side === 'left') await settle(-width);
    // A tap of a full: false action: the row slides out while the action runs, so the list
    // can redraw without it before the slide ends (stage-6 plan §6: skip → row gone < 200 ms).
    else if (side === 'out') settle(-width);
    else settle(0, { animate: false });
    if (openRow === handle) openRow = null;
    let failed = true;
    try {
      // run() says a failure itself (a toast) and returns false.
      failed = (await spec.run()) === false;
    } catch (error) {
      console.error(error);
    }
    busy = false;
    // A failed action brings the row back at once; a done one leaves it out until the
    // list re-renders without it — or comes back if the list keeps it.
    const back = () => {
      if (row.isConnected && offset !== 0) settle(0);
    };
    if (failed) back();
    else setTimeout(back, 1000);
  }

  row.addEventListener('touchstart', (event) => {
    gesture = null;
    if (busy || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (touch.clientX <= EDGE_PX) return;
    if (openRow && openRow !== handle) closeSwipeRows();
    gesture = {
      x: touch.clientX, y: touch.clientY, base: offset, state: 'pending', width: row.clientWidth || 360,
    };
  }, { passive: true });

  row.addEventListener('touchmove', (event) => {
    if (!gesture || gesture.state === 'off' || gesture.state === 'scroll') return;
    if (event.touches.length !== 1) {
      gesture = null;
      return;
    }
    const touch = event.touches[0];
    const dx = touch.clientX - gesture.x;
    const dy = touch.clientY - gesture.y;
    if (gesture.state === 'pending') {
      if (Math.abs(dx) < CAPTURE_PX && Math.abs(dy) < CAPTURE_PX) return;
      if (Math.abs(dx) <= Math.abs(dy)) {
        gesture.state = 'scroll';
        return;
      }
      // A closed row moves only the way it has an action.
      if (gesture.base === 0 && ((dx > 0 && !right) || (dx < 0 && !left))) {
        gesture.state = 'off';
        return;
      }
      gesture.state = 'drag';
      gesture.x = touch.clientX; // follow 1:1 from here: no jump by the capture distance
      row.classList.add('dragging');
      document.activeElement?.blur?.();
    }
    // Chrome makes a touchmove uncancelable while a fling of the list is still running.
    if (event.cancelable) event.preventDefault();
    let x = gesture.base + (touch.clientX - gesture.x);
    if (!right) x = Math.min(0, x);
    if (!left) x = Math.max(0, x);
    x = Math.max(-gesture.width, Math.min(gesture.width, x));
    paint(x);
  }, { passive: false });

  function release(cancelled) {
    const current = gesture;
    gesture = null;
    if (current?.state !== 'drag') return;
    row.classList.remove('dragging');
    lastSwipe = performance.now();
    const x = offset;
    const fullAt = full ? current.width * FULL_SHARE : Infinity;
    if (!cancelled && x < 0 && left && -x > fullAt) {
      runAction(left, 'left');
    } else if (!cancelled && x > 0 && right && x > fullAt) {
      runAction(right, 'right');
    } else if (!cancelled && x < 0 && left && -x > OPEN_PX) {
      markOpen();
      settle(-ACTION_PX);
    } else if (!cancelled && x > 0 && right && x > OPEN_PX) {
      markOpen();
      settle(ACTION_PX);
    } else {
      if (openRow === handle) openRow = null;
      settle(0);
    }
  }

  row.addEventListener('touchend', () => release(false));
  row.addEventListener('touchcancel', () => release(true));

  // A click right after a swipe is the end of that swipe, not a tap; a tap on the
  // record of an open row closes the row instead of opening the record.
  row.addEventListener('click', (event) => {
    const swallow = performance.now() - lastSwipe < SWALLOW_MS;
    if (!swallow && event.target.closest?.('.swipe-action')) return;
    if (swallow || offset !== 0) {
      event.preventDefault();
      event.stopPropagation();
      if (!swallow) handle.close();
    }
  }, true);

  leftButton?.addEventListener('click', () => runAction(left, full ? 'tap' : 'out'));
  rightButton?.addEventListener('click', () => runAction(right, 'tap'));

  return { close: () => handle.close() };
}
