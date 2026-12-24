import { reportWheelPresentation } from './wheel-presentation.js';
import { store, writeSetting, removeSetting } from './store.js';
import { dom } from './dom.js';
import { renderAllItemsModal, closeAllItemsModal, closeHelpModal, renderHelpModal, showToast, renderSidebar, renderMainArea, updateJoinPresetVisibility } from './ui-render.js';
import { playWinnerFanfare, playUiClickSound } from './audio.js';
import { resetClientVisualState, renderWheelLegend, resizeWheelCanvas, drawWheel, handleWheelSpin } from './wheel-player.js';
import { createPoolTimerDisplay } from './pool-timer.js';

export const socket = window.io();
store.socket = socket;

export function initSocketClient() {
const updatePoolTimer = createPoolTimerDisplay(dom.poolTimer);
let replaced = false;
let bannerTimer;
function lockConnection() {
  clearTimeout(bannerTimer);
  dom.screenApp.inert = true;
  dom.screenJoin.inert = true;
  dom.unusedDialog.close();
  store.autoSpinActive = false;
  clearTimeout(store.autoSpinTimer);
  dom.connectionBanner.hidden = false;
  dom.connectionBanner.classList.remove('restored');
  dom.connectionBanner.textContent = replaced
    ? 'Игра открыта в другой вкладке. Эта вкладка неактивна.'
    : 'Соединение потеряно. Переподключение…';
}

socket.on('notice', showToast);
socket.on('session_replaced', () => {
  replaced = true;
  lockConnection();
  socket.disconnect();
});
socket.on('disconnect', lockConnection);
socket.on('connect_error', lockConnection);
socket.on('connect', () => {
  if (store.myToken && store.myName) {
    socket.emit('join', { token: store.myToken, name: store.myName, isSpectator: store.isSpectator });
  }
});

socket.on('joined', ({ token }) => {
  store.myToken = token;
  writeSetting('auction_token', token);
  dom.screenJoin.classList.add('hidden');
  dom.screenApp.classList.remove('hidden');
  dom.myProfileChip.classList.remove('hidden');
  dom.btnAllItems.classList.remove('hidden');
});

socket.on('toast_error', (msg) => {
  showToast(msg);
});

socket.on('item_added', () => {
  playUiClickSound();
});

socket.on('kicked', ({ reason }) => {
  updatePoolTimer(null);
  resetClientVisualState();
  closeAllItemsModal();
  dom.unusedDialog.close();
  store.appState = null;
  store.myToken = null;
  removeSetting('auction_token');
  dom.screenApp.classList.add('hidden');
  dom.screenJoin.classList.remove('hidden');
  dom.myProfileChip.classList.add('hidden');
  dom.btnAllItems.classList.add('hidden');
  dom.btnHelp.classList.add('hidden');
  closeHelpModal();
  dom.phaseBadge.textContent = 'УДАЛЕН ИЗ ЛОББИ';
  showToast(reason || 'Хост удалил вас из лобби.');
});

socket.on('auction_hard_reset', () => {
  dom.initialTitle.value = '';
  dom.roomTitleInput.value = '';
  updatePoolTimer(null);
  dom.setPoolTimerDuration.value = dom.setPoolTimerDuration.defaultValue;
  resetClientVisualState();
  closeAllItemsModal();
  dom.unusedDialog.close();
  store.appState = null;
  store.myToken = null;
  removeSetting('auction_token');
  dom.screenApp.classList.add('hidden');
  dom.screenJoin.classList.remove('hidden');
  dom.myProfileChip.classList.add('hidden');
  dom.btnAllItems.classList.add('hidden');
  dom.btnHelp.classList.add('hidden');
  closeHelpModal();
  dom.phaseBadge.textContent = 'КОМНАТА ОЧИЩЕНА';
  showToast('Комната полностью очищена. Войдите заново, сервер продолжает работать.');
});

// 7. ПОЛУЧЕНИЕ ОБНОВЛЕНИЯ СОСТОЯНИЯ ОТ СЕРВЕРА
socket.on('state_update', (state) => {
  if (replaced) return;
  if (dom.screenApp.inert && (state.me || !store.myToken || !store.myName)) {
    dom.screenApp.inert = false;
    dom.screenJoin.inert = false;
    dom.connectionBanner.textContent = 'Соединение восстановлено';
    dom.connectionBanner.classList.add('restored');
    bannerTimer = setTimeout(() => { dom.connectionBanner.hidden = true; }, 2500);
  }
  if (store.appState?.roundId !== state.roundId) {
    store.poolAuthorSlots.clear();
    store.nextPoolAuthorSlot = 1;
  }
  if (!state.me?.isHost) {
    store.autoSpinActive = false;
    clearTimeout(store.autoSpinTimer);
  }
  const prevPhase = store.appState ? store.appState.phase : null;
  const timer = state.poolTimer;
  if (timer && timer.duration !== store.appState?.poolTimer?.duration) {
    dom.setPoolTimerDuration.value = timer.duration;
  }
  updatePoolTimer(timer);
  store.appState = state;
  document.dispatchEvent(new Event('auction:state-update'));
  if (Array.isArray(state.presetCatalog) && Array.isArray(state.presetGroups)) {
    document.dispatchEvent(new CustomEvent('auction:preset-catalog', {
      detail: { catalog: state.presetCatalog, groups: state.presetGroups }
    }));
  }
  updateJoinPresetVisibility(state);

  if (!state.me) return;
  dom.btnHelp.classList.remove('hidden');
  if (!dom.modalHelp.classList.contains('hidden')) renderHelpModal(state);

  // Обновляем шапку
  dom.myNameDisplay.textContent = state.me.name;
  dom.myHostBadge.classList.toggle('hidden', !state.me.isHost);
  dom.allItemsCountEl.textContent = String((state.allItems || []).length);

  if (!dom.modalAllItems.classList.contains('hidden')) {
    renderAllItemsModal(state);
  }

  const isWheelPhase = state.phase === 'REVEAL' || state.phase === 'FINISHED';
  if (state.phase === 'POOL' && (prevPhase === 'REVEAL' || prevPhase === 'FINISHED')) resetClientVisualState();
  document.body.classList.toggle('is-wheel-phase', isWheelPhase);

  if (state.phase === 'POOL') {
    dom.phaseBadge.textContent = 'ЭТАП 1: ТАЙНЫЙ ПУЛ';
    store.autoSpinActive = false;
  } else if (state.phase === 'REVEAL') {
    dom.phaseBadge.textContent = 'ЭТАП 2: КОЛЕСО НА ВЫБЫВАНИЕ';
  } else if (state.phase === 'FINISHED') {
    dom.phaseBadge.textContent = 'ФИНАЛ: ПОБЕДИТЕЛЬ ОПРЕДЕЛЕН';
    store.autoSpinActive = false;
    if (prevPhase !== 'FINISHED') playWinnerFanfare();
  }

  renderSidebar(state);
  renderMainArea(state);

  if (!store.activeElimination) renderWheelLegend();
  if (!store.isAnimatingWheel && !store.activeElimination) {
    resizeWheelCanvas();
    drawWheel();
  }

  // Если включена авто-крутка до победителя (у Хоста)
  if (
    store.autoSpinActive &&
    state.me.isHost &&
    state.phase === 'REVEAL' &&
    !state.wheel.isSpinning &&
    !store.isAnimatingWheel && !store.activeElimination
  ) {
    const aliveCount = state.items.filter((i) => !i.eliminated).length;
    if (aliveCount > 1) {
      clearTimeout(store.autoSpinTimer);
      reportWheelPresentation(2400);
      store.autoSpinTimer = setTimeout(() => {
        store.autoSpinTimer = null;
        if (store.autoSpinActive && store.appState && store.appState.phase === 'REVEAL' && !store.appState.wheel.isSpinning && !store.isAnimatingWheel && !store.activeElimination) {
          socket.emit('spin_wheel');
        }
      }, 2400);
    } else {
      store.autoSpinActive = false;
    }
  }
});

  socket.on('wheel_spin', handleWheelSpin);
}
