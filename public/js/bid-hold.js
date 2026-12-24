// При удержании число меняется локально. Сервер получает только итоговую ставку.
let active = null;

export function holdingBid(state) {
  if (!active) return false;
  const item = state.items.find(candidate => candidate.id === active.id);
  if (state.me.ready || state.me.isSpectator || !item || item.myPoints !== active.initial ||
      state.roundId !== active.roundId || JSON.stringify(state.settings) !== active.rules) {
    active.cancel();
    return false;
  }
  return true;
}

export function bindBidHold(button, state, item, step, commit, refresh, viewport = window) {
  let suppressClick = false;
  button.addEventListener('pointerdown', event => {
    suppressClick = false;
    if (active || !event.isPrimary || event.button !== 0 || !viewport.matchMedia('(max-width: 640px)').matches) return;
    button.setPointerCapture(event.pointerId);
    let repeats = 0;
    let timer = setTimeout(repeat, 400);
    function repeat() {
      repeats++;
      step();
      timer = setTimeout(repeat, repeats < 8 ? 125 : 55);
    }
    function cancel() {
      clearTimeout(timer);
      active = null;
      button.removeEventListener('pointerup', release);
      button.removeEventListener('lostpointercapture', abort);
      button.removeEventListener('pointercancel', abort);
      viewport.removeEventListener('blur', abort);
    }
    function release() {
      cancel();
      if (repeats) {
        suppressClick = true;
        commit();
      }
    }
    function abort() {
      cancel();
      refresh();
    }
    active = { id: item.id, initial: item.myPoints, roundId: state.roundId, rules: JSON.stringify(state.settings), cancel };
    button.addEventListener('pointerup', release);
    button.addEventListener('lostpointercapture', abort);
    button.addEventListener('pointercancel', abort);
    viewport.addEventListener('blur', abort);
  });
  button.addEventListener('click', event => {
    if (suppressClick && event.detail) event.stopImmediatePropagation();
    suppressClick = false;
  });
}
