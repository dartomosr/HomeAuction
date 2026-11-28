const statusElements = {
  server: document.getElementById('server-status'),
  tunnel: document.getElementById('tunnel-status'),
  chip: document.getElementById('server-chip')
};
const localAddress = document.getElementById('local-address');
const publicAddress = document.getElementById('public-address');
const healthBadge = document.getElementById('external-health');
const logElement = document.getElementById('log');
const tunnelDiagnostic = document.getElementById('tunnel-diagnostic');
const toastElement = document.getElementById('toast');
let toastTimer;
let latestState = null;
let qrSource = 'wifi';
let renderedQrAddress = '';
let qrCopyTimer;
let selectedTab = 'management';
let fullscreen = false;
let immersiveDelayTimer = null;
let windowedImmersive = false;
let stageTitle = '';
const stageFrame = document.getElementById('stage-frame');
const topbar = document.querySelector('.topbar');
const showOption = document.getElementById('cardboard-show');
const immersiveShowOption = document.getElementById('immersive-cardboard-show');
const immersiveExit = document.getElementById('immersive-exit');
const WINDOWED_IMMERSIVE_DELAY_MS = 2500;

const clearImmersiveDelay = () => {
  if (immersiveDelayTimer !== null) {
    clearTimeout(immersiveDelayTimer);
    immersiveDelayTimer = null;
  }
};

function postToStage(message) {
  if (!stageFrame.getAttribute('src')) return;
  stageFrame.contentWindow.postMessage(message, new URL(stageFrame.src).origin);
}

function publishStageVisibility() {
  postToStage({ type: 'homeauction:stage-visibility', active: selectedTab === 'game' && !document.hidden });
}

function publishStageWindowControls() {
  const overlay = navigator.windowControlsOverlay;
  const bottom = document.body.classList.contains('windowed-immersive') && overlay?.visible
    ? overlay.getTitlebarAreaRect().bottom : 0;
  postToStage({ type: 'homeauction:stage-window-controls', bottom });
}

function renderWindowMode(mode = {}) {
  fullscreen = Boolean(mode.fullscreen);
  if (fullscreen) clearImmersiveDelay();
  const immersive = selectedTab === 'game' && (fullscreen || windowedImmersive);
  const focusedShowOption = immersive && document.activeElement === showOption;
  const focusedTopbar = immersive && topbar.contains(document.activeElement);
  if (focusedTopbar) document.activeElement.blur();
  document.body.classList.toggle('immersive', immersive);
  document.body.classList.toggle('windowed-immersive', immersive && !fullscreen);
  topbar.inert = immersive;
  document.getElementById('immersive-controls').hidden = !immersive;
  if (focusedShowOption) {
    document.querySelector('.edge-trigger').focus();
    immersiveShowOption.focus();
  }
  const exitLabel = fullscreen ? 'Выйти из полного экрана' : 'Обычный вид';
  immersiveExit.setAttribute('aria-label', exitLabel);
  document.getElementById('immersive-exit-label').textContent = exitLabel;
  const button = document.getElementById('fullscreen-button');
  button.setAttribute('aria-label', fullscreen ? 'Выйти из полного экрана' : 'Полный экран');
  button.title = fullscreen ? 'Выйти из полного экрана · F11 / Esc' : 'Полный экран · F11';
  button.setAttribute('aria-pressed', String(fullscreen));
  publishStageWindowControls();
}

function scheduleWindowedImmersion() {
  clearImmersiveDelay();
  windowedImmersive = false;
  if (fullscreen || selectedTab !== 'game') return;
  immersiveDelayTimer = setTimeout(() => {
    immersiveDelayTimer = null;
    if (fullscreen || selectedTab !== 'game') return;
    windowedImmersive = true;
    renderWindowMode({ fullscreen });
  }, WINDOWED_IMMERSIVE_DELAY_MS);
}

function publishStageAddress() {
  if (!latestState || !stageFrame.getAttribute('src')) return;
  const address = latestState.tunnel === 'Подключён' && latestState.publicAddress
    ? latestState.publicAddress : latestState.wifiAddress;
  postToStage({ type: 'homeauction:stage-connection', address: address || '' });
}

function renderStage(state) {
  const available = state.server === 'Запущен' && Boolean(state.serverAddress);
  document.getElementById('stage-waiting').hidden = Boolean(available);
  stageFrame.hidden = !available;
  if (!available) {
    stageFrame.removeAttribute('src');
    return;
  }
  const currentSource = stageFrame.getAttribute('src');
  if (selectedTab !== 'game' && !currentSource) return;
  const url = new URL('/?mode=stage', state.serverAddress);
  // Keep the loaded frame when the graphics setting changes through postMessage.
  if (currentSource && new URL(currentSource).origin === url.origin) {
    publishStageAddress();
    return;
  }
  if (showOption.checked) url.searchParams.set('cardboard', '1');
  stageFrame.src = url.href;
}

function selectTab(tab) {
  selectedTab = tab;
  if (tab === 'game') scheduleWindowedImmersion();
  else {
    clearImmersiveDelay();
    windowedImmersive = false;
  }
  for (const name of ['management', 'game']) {
    const selected = name === tab;
    const button = document.getElementById(`tab-${name}`);
    button.classList.toggle('active', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
    document.getElementById(`${name}-panel`).hidden = !selected;
  }
  if (latestState) renderStage(latestState);
  renderWindowMode({ fullscreen });
  publishStageVisibility();
}

for (const name of ['management', 'game']) {
  const button = document.getElementById(`tab-${name}`);
  button.addEventListener('click', () => selectTab(name));
  button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'management' : event.key === 'End' ? 'game'
      : selectedTab === 'game' ? 'management' : 'game';
    selectTab(next);
    document.getElementById(`tab-${next}`).focus();
  });
}
function selectStageStyle(enabled) {
  for (const option of [showOption, immersiveShowOption]) {
    const group = option.closest('.show-option');
    group.querySelector(enabled ? '[value="cardboard"]' : '[value="classic"]').checked = true;
  }
}
selectStageStyle(localStorage.getItem('homeauction.cardboardShow') === 'true');
function publishShowOption() {
  postToStage({ type: 'homeauction:cardboard-show', enabled: showOption.checked });
}
for (const option of document.querySelectorAll('.show-option input')) {
  option.addEventListener('change', () => {
    const enabled = option.value === 'cardboard';
    selectStageStyle(enabled);
    localStorage.setItem('homeauction.cardboardShow', String(enabled));
    publishShowOption();
  });
}

stageFrame.addEventListener('load', () => {
  publishShowOption();
  publishStageAddress();
  publishStageVisibility();
  publishStageWindowControls();
  postToStage({ type: 'homeauction:stage-title', title: stageTitle });
});
navigator.windowControlsOverlay?.addEventListener('geometrychange', publishStageWindowControls);
window.addEventListener('message', event => {
  if (event.source !== stageFrame.contentWindow || !stageFrame.getAttribute('src')) return;
  if (event.origin !== new URL(stageFrame.src).origin || event.data?.type !== 'homeauction:stage-title') return;
  if (typeof event.data.title === 'string') stageTitle = event.data.title.trim().slice(0, 120);
});
document.addEventListener('visibilitychange', publishStageVisibility);
document.getElementById('fullscreen-button').addEventListener('click', () => runAction(() => window.homeAuction.toggleFullscreen()));
immersiveExit.addEventListener('click', () => {
  if (fullscreen) {
    runAction(() => window.homeAuction.exitFullscreen());
    return;
  }
  windowedImmersive = false;
  renderWindowMode({ fullscreen });
  document.getElementById('tab-game').focus();
});
document.getElementById('immersive-management').addEventListener('click', () => {
  selectTab('management');
  document.getElementById('tab-management').focus();
});
if (window.homeAuction?.onWindowMode) {
  window.homeAuction.onWindowMode(renderWindowMode);
  window.homeAuction.getWindowMode().then(renderWindowMode).catch(error => showToast(error.message));
}

function renderConnectionQr(state, animate = false) {
  const wifiAddress = state.wifiAddress || '';
  const cloudAddress = state.tunnel === 'Подключён' ? (state.publicAddress || '') : '';
  const cloudTab = document.getElementById('qr-source-cloud');
  cloudTab.disabled = !cloudAddress;
  if (!cloudAddress && qrSource === 'cloud') qrSource = 'wifi';

  const isCloud = qrSource === 'cloud';
  const address = isCloud ? cloudAddress : wifiAddress;
  for (const [id, selected] of [['qr-source-wifi', !isCloud], ['qr-source-cloud', isCloud]]) {
    const tab = document.getElementById(id);
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
  }

  const image = document.getElementById('connection-qr');
  const placeholder = document.getElementById('qr-placeholder');
  image.classList.toggle('hidden', !address);
  placeholder.classList.toggle('hidden', Boolean(address));
  placeholder.textContent = isCloud
    ? 'Публичная ссылка появится после подключения туннеля'
    : 'Локальный адрес появится после запуска сервера';
  if (address && address !== renderedQrAddress) {
    try {
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(window.HomeAuctionQR.makeQrSvg(address))}`;
      renderedQrAddress = address;
      animate = true;
    } catch {
      image.classList.add('hidden');
      placeholder.classList.remove('hidden');
      placeholder.textContent = 'Используйте ссылку под кодом';
    }
  }
  if (address && animate) {
    image.classList.remove('qr-refresh');
    void image.offsetWidth;
    image.classList.add('qr-refresh');
  }

  document.getElementById('qr-instructions').textContent = isCloud
    ? 'Для игры через интернет с любых устройств'
    : 'Отсканируйте камерой телефона в одной сети Wi-Fi';
  document.getElementById('qr-address').textContent = address || 'Ожидание адреса…';
  const qrHealth = document.getElementById('qr-health');
  qrHealth.className = 'qr-health';
  qrHealth.title = '';
  qrHealth.textContent = '';
  if (isCloud) {
    qrHealth.textContent = state.externalHealth === 'available'
      ? '✓ Публичный адрес отвечает'
      : state.externalHealth === 'warning'
        ? 'Проверка не подтвердила ответ'
        : 'Проверка публичного адреса…';
    qrHealth.classList.toggle('health-available', state.externalHealth === 'available');
    qrHealth.classList.toggle('health-warning', state.externalHealth === 'warning');
    if (state.externalHealth === 'warning') {
      qrHealth.title = 'Лаунчер проверяет /healthz через публичный адрес с этого компьютера. Сбой не обязательно означает, что ссылка недоступна с устройств игроков; подробность есть в журнале.';
    }
  }
}

function showToast(message) {
  toastElement.textContent = message;
  toastElement.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastElement.classList.remove('visible'), 2200);
}

function setStatus(element, label, value) {
  element.textContent = label;
  element.className = `status-text ${value}`;
}

function render(state) {
  renderStage(state);
  statusElements.server.textContent = state.server;
  statusElements.server.className = `status-text ${
    state.server === 'Запущен' ? 'status-running' :
      state.server === 'Ошибка' ? 'status-error' :
        state.server === 'Остановлен' ? 'status-stopped' : ''
  }`;
  statusElements.chip.textContent = state.server;
  statusElements.chip.className = `status-chip ${
    state.server === 'Запущен' ? 'status-running' :
      state.server === 'Ошибка' ? 'status-error' :
        state.server === 'Остановлен' ? 'status-stopped' : 'status-starting'
  }`;

  const tunnelClass = state.tunnelState === 'reconnecting' ? 'status-reconnecting' :
    state.tunnel === 'Подключён' ? 'status-connected' :
    ['Ошибка', 'Ошибка подключения'].includes(state.tunnel) ? 'status-error' :
      state.tunnel === 'Недоступна сеть' ? 'status-network' :
        state.tunnel === 'Остановлен' ? 'status-stopped' : '';
  setStatus(statusElements.tunnel, state.tunnel, tunnelClass);

  localAddress.textContent = state.wifiAddress || state.serverAddress || 'Ожидание свободного порта…';
  publicAddress.textContent = state.publicAddress || 'Адрес появится после подключения';
  document.getElementById('open-local').disabled = !state.serverAddress || state.server !== 'Запущен';
  document.getElementById('copy-local').disabled = !state.serverAddress;
  const publicAddressReady = Boolean(state.publicAddress) && state.tunnel === 'Подключён';
  document.getElementById('open-public').disabled = !publicAddressReady;
  document.getElementById('copy-public').disabled = !publicAddressReady;
  healthBadge.className = `health-badge ${state.externalHealth === 'available' ? 'health-available' : 'health-warning'}`;
  healthBadge.classList.toggle('hidden', !['available', 'warning'].includes(state.externalHealth));
  healthBadge.textContent = state.externalHealth === 'available'
    ? '✓ Публичный адрес отвечает'
    : 'Проверка не подтвердила ответ';
  healthBadge.title = state.externalHealth === 'warning'
    ? 'Лаунчер проверяет /healthz через публичный адрес с этого компьютера. Сбой не обязательно означает, что ссылка недоступна с устройств игроков; подробность есть в журнале.'
    : 'Публичный адрес вернул успешный ответ на /healthz с этого компьютера.';
  document.getElementById('start-tunnel').disabled =
    !state.serverAddress || state.server !== 'Запущен' ||
    state.tunnel === 'Подключён' || state.tunnel === 'Запускается' || state.tunnelState === 'reconnecting';
  document.getElementById('stop-tunnel').disabled =
    state.tunnel === 'Остановлен' || !['Подключён', 'Запускается', 'Переподключение…', 'Ошибка', 'Ошибка подключения', 'Недоступна сеть'].includes(state.tunnel);
  renderConnectionQr(state);

  tunnelDiagnostic.textContent = state.tunnelDiagnostic ||
    (['Ошибка', 'Ошибка подключения'].includes(state.tunnel)
      ? 'Публичный доступ недоступен. Локальная игра продолжает работать.'
      : '');
  tunnelDiagnostic.classList.toggle('warning', (state.tunnelDiagnostic || '').startsWith('Предупреждение:'));
  tunnelDiagnostic.classList.toggle('reconnecting', state.tunnelState === 'reconnecting');
  tunnelDiagnostic.classList.toggle('hidden', !tunnelDiagnostic.textContent);
  logElement.replaceChildren();
  const entries = (state.log || []).slice(-200);
  if (entries.length === 0) logElement.textContent = 'Журнал пока пуст.';
  entries.forEach((entry, index) => {
    if (index > 0) logElement.append(document.createTextNode('\n'));
    const line = document.createElement('span');
    line.textContent = entry;
    if (/Автопереключение|Обход сетевых ограничений|Обход ограничений|HTTP\/2, IPv4|localhost\.run/i.test(entry)) {
      line.className = 'log-line-fallback';
    }
    logElement.append(line);
  });
  logElement.scrollTop = logElement.scrollHeight;
}

async function runAction(action, successMessage) {
  try {
    await action();
    if (successMessage) showToast(successMessage);
  } catch (error) {
    showToast(error.message || String(error));
  }
}

document.getElementById('open-local').addEventListener('click', () =>
  runAction(() => window.homeAuction.openAddress('local')));
document.getElementById('copy-local').addEventListener('click', () =>
  runAction(() => window.homeAuction.copyAddress('local'), 'Локальный адрес скопирован'));
document.getElementById('qr-source-wifi').addEventListener('click', () => {
  qrSource = 'wifi';
  if (latestState) renderConnectionQr(latestState, true);
});
document.getElementById('qr-source-cloud').addEventListener('click', () => {
  if (!latestState?.publicAddress || latestState.tunnel !== 'Подключён') return;
  qrSource = 'cloud';
  renderConnectionQr(latestState, true);
});
const qrFrame = document.getElementById('qr-frame');
async function copyQrAddress() {
  const address = qrSource === 'cloud'
    ? (latestState?.tunnel === 'Подключён' ? latestState.publicAddress : '')
    : latestState?.wifiAddress;
  if (!address) return;
  try {
    await window.homeAuction.copyAddress(qrSource === 'cloud' ? 'public' : 'local');
    const feedback = document.getElementById('qr-copy-feedback');
    feedback.textContent = '✓ Ссылка скопирована!';
    feedback.classList.add('visible');
    clearTimeout(qrCopyTimer);
    qrCopyTimer = setTimeout(() => {
      feedback.classList.remove('visible');
      feedback.textContent = '';
    }, 1500);
  } catch (error) {
    showToast(error.message || String(error));
  }
}
qrFrame.addEventListener('click', copyQrAddress);
qrFrame.addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    copyQrAddress();
  }
});
document.getElementById('open-public').addEventListener('click', () =>
  runAction(() => window.homeAuction.openAddress('public')));
document.getElementById('copy-public').addEventListener('click', () =>
  runAction(() => window.homeAuction.copyAddress('public'), 'Публичный адрес скопирован'));
document.getElementById('start-tunnel').addEventListener('click', () =>
  runAction(() => window.homeAuction.startTunnel()));
document.getElementById('stop-tunnel').addEventListener('click', () =>
  runAction(() => window.homeAuction.stopTunnel()));
document.getElementById('minimize').addEventListener('click', () =>
  runAction(() => window.homeAuction.minimize()));
document.getElementById('quit').addEventListener('click', () =>
  runAction(() => window.homeAuction.quit()));
if (window.homeAuction) {
  window.homeAuction.onState(state => { latestState = state; render(state); });
  window.homeAuction.getState().then(state => { latestState = state; render(state); }).catch((error) => showToast(error.message));
} else {
  latestState = {
    server: 'Запускается',
    serverAddress: '',
    wifiAddress: '',
    tunnel: 'Остановлен',
    publicAddress: '',
    externalHealth: 'idle',
    log: []
  };
  render(latestState);
}
