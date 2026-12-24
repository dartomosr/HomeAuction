import { updateOfflineTimes } from './offline-time.js';
import { printLotColor, PAGE_DURATION, REVEAL_TIMING, CURTAIN_REVEAL_TIMING, stageLotColor, revealLayout, riskLabel, rankStageItems, stageCapacity, stageChanges, advanceCarousel } from './stage-model.js';
import { StageSound } from './stage-audio.js';
import { StageWheel } from './stage-wheel.js';
import { StageFinale } from './stage-finale.js';
import { createPoolTimerDisplay } from './pool-timer.js';

import { updateShowHost } from './stage-show.js';
import { createPoolShow } from './stage-pool-show.js';

const socket = window.io({ auth: { role: 'stage' } });
const byId = id => document.getElementById(id);
const lotGrid = byId('lot-grid');
const poolScene = byId('pool-scene');
const revealCurtains = byId('reveal-curtains');
const revealRig = byId('reveal-rig');
const updatePoolTimer = createPoolTimerDisplay(byId('stage-pool-timer'));
const playersNode = byId('players');
const number = new Intl.NumberFormat('ru-RU');
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
const sound = new StageSound();
const poolShow = createPoolShow();
const spring = 'cubic-bezier(.34, 1.56, .64, 1)';
const lotNodes = new Map();
const playerNodes = new Map();
const motions = new WeakMap();
let snapshot = null;
let baseline = null;
let hasLiveSnapshot = false;
let capacity = stageCapacity(innerWidth, innerHeight);
let itemPage = 0;
let playerPage = 0;
let elapsed = 0;
let lastAddress = '';
let embeddedActive = true;
let connected = false;
let transition = 0;
let changingPage = false;
let displayedBank = 0;
let bankTarget = 0;
let bankFrame = 0;
let activityTimer;
let previousTime = performance.now();
const active = () => embeddedActive && !document.hidden;
const animate = () => active() && !motionPreference.matches;
const wheelScene = byId('wheel-scene');
const finale = new StageFinale();
const wheel = new StageWheel({
  sound, active, reduced: () => motionPreference.matches,
  onSettled: () => { if (snapshot?.phase === 'FINISHED') render(); }
});
let wheelFade = null;
let finaleFade = null;
let revealGeneration = 0;
let revealing = false;
let revealState = null;
let revealLead = null;
let openingCurtains = false;
const revealAnimations = new Set();

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function move(node, keyframes, options = {}) {
  motions.get(node)?.cancel();
  if (!animate()) return null;
  const animation = node.animate(keyframes, { duration: 720, easing: spring, ...options });
  motions.set(node, animation);
  return animation;
}

function pulse(node, className) {
  if (!animate()) return;
  node.classList.remove(className);
  void node.offsetWidth;
  node.classList.add(className);
}

function announce(text) {
  clearTimeout(activityTimer);
  byId('activity').textContent = text;
  pulse(byId('activity'), 'activity-pop');
  activityTimer = setTimeout(() => { byId('activity').textContent = 'Ваши телефоны решают'; }, 6500);
}

function createLot(id) {
  const card = element('article', 'lot');
  card.dataset.id = id;
  const surface = element('div', 'lot-surface glass');
  const top = element('div', 'lot-top');
  top.append(element('span', 'lot-kicker', 'ВАРИАНТ'), element('span', 'leader-badge', 'Фаворит'));
  const meta = element('div', 'lot-meta');
  const revealDetails = byId('reveal-card-details').content.cloneNode(true);
  const reactions = element('div', 'reactions');
  for (const [name, symbol] of [['upvotes', '▲'], ['downvotes', '▼']]) {
    const chip = element('span', `reaction ${name}`);
    chip.append(element('span', 'reaction-icon', symbol), element('span', 'reaction-value', '0'));
    reactions.append(chip);
  }
  meta.append(reactions, element('span', 'secret-chip', 'Ставки скрыты'));
  surface.append(element('span', 'lot-number'), top, element('h3', ''), revealDetails, meta);
  card.append(surface);
  return card;
}

function renderLots({ pageChange = false, reactions = [], reveal = false } = {}) {
  const sourceItems = (reveal ? revealState : snapshot)?.items || [];
  const colors = new Map(sourceItems.map((item, index) => [item.id, stageLotColor(item, index)]));
  const items = rankStageItems(sourceItems);
  const layout = reveal ? revealLayout(items.length, lotGrid.clientWidth, lotGrid.clientHeight) : capacity;
  const pageSize = reveal ? items.length : capacity.items;
  const pages = reveal ? 1 : Math.max(1, Math.ceil(items.length / pageSize));
  itemPage %= pages;
  lotGrid.style.setProperty('--columns', layout.columns);
  lotGrid.style.setProperty('--rows', layout.rows);
  if (reveal) {
    const gridStyle = getComputedStyle(lotGrid);
    const columnGap = Number.parseFloat(gridStyle.columnGap) || 0;
    const rowGap = Number.parseFloat(gridStyle.rowGap) || 0;
    const usableHeight = lotGrid.clientHeight - Number.parseFloat(gridStyle.paddingTop) - Number.parseFloat(gridStyle.paddingBottom);
    const availableWidth = (lotGrid.clientWidth - columnGap * (layout.columns - 1)) / layout.columns;
    const availableHeight = (usableHeight - rowGap * (layout.rows - 1)) / layout.rows;
    const cardWidth = revealCurtains.hidden
      ? Math.min(420, innerWidth * .4, availableWidth)
      : Math.min(innerWidth * .44, availableWidth);
    const cardHeight = revealCurtains.hidden
      ? Math.min(520, innerHeight * .6 / layout.rows, availableHeight)
      : Math.min(cardWidth * 1.05, availableHeight);
    lotGrid.style.setProperty('--reveal-card-width', `${Math.max(1, Math.floor(cardWidth))}px`);
    lotGrid.style.setProperty('--reveal-card-height', `${Math.max(1, Math.floor(cardHeight))}px`);
  } else {
    lotGrid.style.removeProperty('--reveal-card-width');
    lotGrid.style.removeProperty('--reveal-card-height');
  }
  const first = new Map([...lotGrid.children].map(node => [node, node.getBoundingClientRect()]));
  for (const node of lotGrid.children) motions.get(node)?.cancel();
  const desired = [];
  const visible = reveal ? items : items.slice(itemPage * pageSize, (itemPage + 1) * pageSize);
  visible.forEach((item, index) => {
    let card = lotNodes.get(item.id);
    if (!card) { card = createLot(item.id); lotNodes.set(item.id, card); }
    card.style.setProperty('--lot-color', colors.get(item.id));
    card.style.setProperty('--print-color', printLotColor(colors.get(item.id)));
    const rank = itemPage * capacity.items + index;
    card.style.setProperty('--slot', index);
    card.classList.toggle('leader', rank === 0 && item.upvotes > item.downvotes);
    card.querySelector('.lot-number').textContent = String(rank + 1).padStart(2, '0');
    card.querySelector('h3').textContent = item.title;
    card.querySelector('h3').title = item.title;
    if (!reveal) card.querySelector('.secret-chip').textContent = 'Ставки скрыты';
    for (const name of ['upvotes', 'downvotes']) card.querySelector(`.${name} .reaction-value`).textContent = number.format(item[name] || 0);
    desired.push(card);
  });
  for (let index = visible.length; index < (reveal ? visible.length : capacity.items); index++) {
    const placeholder = lotGrid.querySelector(`[data-placeholder="${index}"]`) || element('div', 'lot placeholder');
    placeholder.dataset.placeholder = index;
    if (!placeholder.firstChild) {
      const surface = element('div', 'lot-surface');
      const orbit = element('div', 'placeholder-orbit');
      orbit.append(element('i', ''), element('i', ''));
      surface.append(orbit, element('p', '', 'Здесь может быть ваша идея'), element('small', '', 'Добавьте вариант с телефона'));
      placeholder.append(surface);
    }
    desired.push(placeholder);
  }
  for (const child of [...lotGrid.children]) if (!desired.includes(child)) child.remove();
  desired.forEach((node, index) => {
    if (lotGrid.children[index] !== node) lotGrid.insertBefore(node, lotGrid.children[index] || null);
  });
  // FLIP: capture First before reordering and Last after layout. The inner
  // surface floats independently, so its transform cannot fight this movement.
  const last = new Map(desired.map(node => [node, node.getBoundingClientRect()]));
  desired.forEach((node, index) => {
    if (reveal) return;
    const before = first.get(node);
    const after = last.get(node);
    if (before && !pageChange) {
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) + Math.abs(dy) > 1) move(node, [
        { transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }
      ]);
    } else {
      move(node, [{ opacity: 0, transform: 'translateY(28px) scale(.92)' }, { opacity: 1, transform: 'translateY(0) scale(1)' }],
        { delay: index * 48, fill: 'backwards' });
    }
  });
  for (const change of reactions) {
    const card = lotNodes.get(change.id);
    if (!card?.isConnected) continue;
    const surface = card.querySelector('.lot-surface');
    surface.classList.remove('reaction-up', 'reaction-down');
    pulse(surface, change.down > 0 ? 'reaction-down' : 'reaction-up');
    for (const [delta, selector] of [[change.up, '.upvotes'], [change.down, '.downvotes']]) {
      if (delta) move(card.querySelector(`${selector} .reaction-value`), [
        { transform: 'translateY(3px) scale(.75)' }, { transform: 'translateY(-4px) scale(1.3)', offset: .45 }, { transform: 'translateY(0) scale(1)' }
      ], { duration: 520 });
    }
  }
  const ids = new Set(items.map(item => item.id));
  for (const id of lotNodes.keys()) if (!ids.has(id)) lotNodes.delete(id);
  byId('item-count').textContent = `Вариантов: ${items.length}`;
  byId('page-label').textContent = pages > 1 ? `${String(itemPage + 1).padStart(2, '0')} / ${String(pages).padStart(2, '0')}` : 'ПУЛ ВАРИАНТОВ';
  const pagination = byId('pagination');
  const signature = `${pages}:${itemPage}`;
  if (pagination.dataset.signature !== signature) {
    pagination.dataset.signature = signature;
    pagination.replaceChildren();
    const firstPage = Math.max(0, Math.min(itemPage - 3, pages - 7));
    if (pages > 1) for (let page = firstPage; page < Math.min(pages, firstPage + 7); page++) {
      const pill = element('span', `page-pill${page === itemPage ? ' current' : ''}`);
      pill.setAttribute('aria-label', `Страница ${page + 1}${page === itemPage ? ', текущая' : ''}`);
      if (page === itemPage) pill.setAttribute('aria-current', 'page');
      pill.append(element('i', ''));
      pagination.append(pill);
    }
  }
}

setInterval(() => updateOfflineTimes(document), 1000);

function renderPlayers(changes) {
  const players = snapshot?.players || [];
  const pages = Math.max(1, Math.ceil(players.length / capacity.players));
  playerPage %= pages;
  const visible = document.body.classList.contains('cardboard') ? players : players.slice(playerPage * capacity.players, (playerPage + 1) * capacity.players);
  const desired = visible.map((player, index) => {
    let card = playerNodes.get(player.id);
    const fresh = !card?.isConnected;
    if (!card) {
      card = element('div', 'player');
      card.dataset.id = player.id;
      const info = element('div', 'player-info');
      info.append(element('strong', ''), element('span', 'player-badge'));
      card.append(element('span', 'player-avatar'), info);
      playerNodes.set(player.id, card);
    }
    card.classList.toggle('ready', Boolean(player.online && player.ready));
    card.classList.toggle('offline', !player.online);
    card.querySelector('strong').textContent = player.name;
    card.querySelector('strong').title = player.name;
    card.querySelector('.player-avatar').textContent = Array.from(player.name)[0]?.toUpperCase() || '';
    card.style.setProperty('--avatar-hue', [...player.id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360);
    const badge = card.querySelector('.player-badge');
    if (player.online) {
      delete badge.dataset.offlineSince;
      badge.textContent = player.ready ? 'Готов' : 'Выбирает';
    } else {
      badge.dataset.offlineSince = player.offlineSince;
      updateOfflineTimes(card);
    }
    if (fresh) move(card, [{ opacity: 0, transform: 'translateY(16px) scale(.85)' }, { opacity: 1, transform: 'translateY(0) scale(1)' }], { delay: index * 40 });
    if (changes?.ready.some(ready => ready.id === player.id)) {
      pulse(card, 'ready-bloom');
      move(card.querySelector('.player-avatar'), [{ transform: 'scale(.8) rotate(-12deg)' }, { transform: 'scale(1) rotate(0)' }]);
    }
    return card;
  });
  if (!desired.length) desired.push(element('p', 'empty-players', 'Вечер начинается с вас. Подключайтесь по QR-коду.'));
  for (const child of [...playersNode.children]) if (!desired.includes(child)) child.remove();
  desired.forEach((node, index) => {
    if (playersNode.children[index] !== node) playersNode.insertBefore(node, playersNode.children[index] || null);
  });
  const ids = new Set(players.map(player => player.id));
  for (const id of playerNodes.keys()) if (!ids.has(id)) playerNodes.delete(id);
  playersNode.style.setProperty('--player-columns', Math.min(capacity.players, Math.max(1, desired.length)));
  byId('players-page').textContent = pages > 1 ? `Участники ${playerPage + 1} / ${pages}` : '';
  byId('player-count').textContent = `${players.length} в комнате`;
}

function updateBank(target) {
  if (target === bankTarget && animate()) return;
  cancelAnimationFrame(bankFrame);
  bankTarget = target;
  byId('bank-accessible').setAttribute('aria-label', `${target} очков`);
  byId('bank-card').style.setProperty('--bank-tempo', `${Math.max(2.5, 7 - Math.log1p(target) / 2)}s`);
  if (target === displayedBank) return;
  const start = displayedBank;
  if (target > start && baseline && animate()) pulse(byId('bank-card'), 'bank-surge');
  if (!animate()) { displayedBank = target; byId('bank-value').textContent = number.format(target); return; }
  const began = performance.now();
  const tick = now => {
    const progress = Math.min(1, (now - began) / 800);
    displayedBank = start + (target - start) * (1 - (1 - progress) ** 3);
    byId('bank-value').textContent = number.format(Math.round(displayedBank));
    if (progress < 1) bankFrame = requestAnimationFrame(tick);
    else displayedBank = target;
  };
  bankFrame = requestAnimationFrame(tick);
}

function renderScenes(state, pool) {
  const showFinale = state.phase === 'FINISHED' && Boolean(state.wheel?.winner)
    && (!animate() || (!wheel.spin && !wheel.elimination));
  const wasFinale = !finale.scene.hidden && !finale.scene.inert;
  const enterFromWheel = showFinale && !wasFinale && animate() && baseline && !wheelScene.hidden;
  if (!showFinale || !animate()) {
    wheelFade?.cancel();
    wheelFade = null;
  }
  if (showFinale || !animate()) {
    finaleFade?.cancel();
    finaleFade = null;
  }

  poolScene.hidden = !pool && !revealing;
  wheelScene.hidden = pool || (revealing && !openingCurtains) || (showFinale && !enterFromWheel && !wheelFade);
  wheelScene.inert = showFinale;
  finale.scene.inert = !showFinale;
  document.body.classList.toggle('wheel-mode', !pool);
  if (showFinale) {
    finale.scene.hidden = false;
    if (!wasFinale) finale.reset();
    finale.render(state);
    if (enterFromWheel) {
      const arena = byId('wheel-arena').getBoundingClientRect();
      const hero = finale.hero.getBoundingClientRect();
      const offset = arena.top + arena.height / 2 - hero.top - hero.height / 2;
      const cardboard = document.body.classList.contains('cardboard');
      const lift = cardboard ? [
        { opacity: 0, clipPath: 'polygon(50% 50%, 90% 5%, 100% 12%, 100% 88%)',
          transform: `translate(${arena.left + arena.width / 2 - hero.left - hero.width / 2}px, ${offset}px) perspective(900px) rotateY(-76deg) scale(.45)` },
        { opacity: 1, clipPath: 'polygon(0 0, 100% 0, 100% 100%, 0 100%)', transform: 'none' }
      ] : [
        { opacity: 0, transform: `translateY(${offset}px) scale(.72)` },
        { opacity: 1, transform: 'none' }
      ];
      move(finale.hero, lift, { duration: cardboard ? 1200 : 960, easing: 'cubic-bezier(.19,1,.28,1)' });
      move(finale.scene.querySelector('.finale-light'), [{ opacity: 0 }, { opacity: 1 }], { duration: 1050 });
      wheelFade = move(wheelScene, [
        { opacity: 1, transform: 'none' },
        { opacity: 0, transform: 'scale(.94)' }
      ], { duration: 780, easing: 'cubic-bezier(.5,0,.25,1)', fill: 'forwards' });
      wheelFade.finished.then(() => {
        wheelScene.hidden = true;
        wheelFade.cancel();
        wheelFade = null;
      }, () => {});
      move(finale.scene.querySelector('.finale-hall-heading'), [{ opacity: 0 }, { opacity: 1 }],
        { duration: 500, delay: 320, fill: 'backwards' });
      [...finale.list.children].forEach((card, index, cards) => {
        move(card, [
          { opacity: 0, transform: 'translateY(26px) scale(.98)' },
          { opacity: 1, transform: 'none' }
        ], { duration: 660, delay: 390 + index * 420 / Math.max(1, cards.length - 1), fill: 'backwards' });
      });
    }
  } else if (wasFinale && animate()) {
    finaleFade = move(finale.scene, [
      { opacity: 1, transform: 'none' },
      { opacity: 0, transform: 'translateY(-16px) scale(.985)' }
    ], { duration: 420, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'forwards' });
    finaleFade.finished.then(() => {
      finale.scene.hidden = true;
      finaleFade.cancel();
      finaleFade = null;
    }, () => {});
  } else if (!finaleFade) finale.scene.hidden = true;
}

function updatePoolShowActivity(now) {
  poolShow.setRunning(active() && connected && hasLiveSnapshot && document.body.classList.contains('cardboard'), now);
}

function refreshHost() {
  const now = performance.now();
  updatePoolShowActivity(now);
  updateShowHost(snapshot, {
    revealing: revealing && !openingCurtains, finale: !finale.scene.hidden && !finale.scene.inert,
    spinning: Boolean(wheel.spin), elimination: Boolean(wheel.elimination),
    duel: document.body.classList.contains('final-duel'), revealLead,
    poolLine: poolShow.tick(now, { slots: capacity.items, hasQr: Boolean(lastAddress) })
  });
}

function render(changes) {
  const state = snapshot || { phase: 'POOL', players: [], items: [], totalBank: 0 };
  const ready = state.players.filter(player => player.ready).length;
  byId('room-name').textContent = state.roomName || 'HomeAuction';
  updateBank(state.totalBank || 0);
  byId('ready-label').textContent = `Готовы: ${ready} из ${state.players.length}`;
  const progress = state.players.length ? Math.round(ready / state.players.length * 100) : 0;
  byId('ready-progress').setAttribute('aria-valuenow', String(progress));
  byId('ready-progress').firstElementChild.style.width = `${progress}%`;
  document.body.classList.toggle('all-ready', progress === 100);
  const pool = state.phase === 'POOL';
  byId('bank-card').hidden = !pool;
  byId('round-status').hidden = pool;
  renderScenes(state, pool);
  if (pool && !changingPage) renderLots({ reactions: changes?.reactions });
  renderPlayers(changes);
  refreshHost();
}

async function turnPage() {
  if (!snapshot || snapshot.phase !== 'POOL' || changingPage) return;
  playerPage++;
  renderPlayers();
  if (snapshot.items.length <= capacity.items) return;
  changingPage = true;
  const generation = ++transition;
  const exits = [...lotGrid.children].map((node, index) => move(node,
    [{ opacity: 1, transform: 'translateX(0) scale(1)' }, { opacity: 0, transform: 'translateX(-24px) scale(.96)' }],
    { duration: 220, delay: index * 25, easing: 'ease-in', fill: 'forwards' }));
  sound.play('page');
  await Promise.allSettled(exits.filter(Boolean).map(animation => animation.finished));
  if (generation !== transition) return;
  // Cancel exit fills before reusing cached cards on another page.
  exits.forEach(animation => animation?.cancel());
  itemPage++;
  changingPage = false;
  renderLots({ pageChange: true });
  elapsed = 0;
}

function cancelPageTurn() {
  transition++;
  changingPage = false;
  for (const node of lotGrid.children) motions.get(node)?.cancel();
}

function cancelReveal() {
  revealGeneration++;
  revealing = false;
  revealState = null;
  revealLead = null;
  openingCurtains = false;
  for (const animation of revealAnimations) animation.cancel();
  revealAnimations.clear();
  document.body.classList.remove('reveal-mode', 'curtain-reveal');
  lotGrid.classList.remove('reveal-face-up');
  poolScene.style.removeProperty('--reveal-clip-top');
  revealCurtains.hidden = true;
  revealRig.hidden = true;
  revealRig.replaceChildren();
}

function renderRevealRopes() {
  const columns = Number(lotGrid.style.getPropertyValue('--columns'));
  if (!columns) return;
  const scene = poolScene.getBoundingClientRect();
  const grid = lotGrid.getBoundingClientRect();
  const trim = getComputedStyle(revealCurtains.firstElementChild, '::after');
  const cordAnchor = revealCurtains.getBoundingClientRect().top + Number.parseFloat(trim.height) - scene.top;
  poolScene.style.setProperty('--reveal-clip-top', cordAnchor + 'px');
  const cards = [...lotGrid.children].map(card => card.getBoundingClientRect());
  const ropes = [];
  for (let index = 0; index < cards.length; index += columns) {
    const first = cards[index];
    const last = cards[Math.min(index + columns, cards.length) - 1];
    const rope = element('span', 'reveal-cord');
    const top = first.top - grid.top + lotGrid.offsetTop - 5;
    rope.style.left = (first.left - scene.left - 14) + 'px';
    rope.style.width = (last.right - first.left + 28) + 'px';
    rope.style.top = top + 'px';
    rope.style.setProperty('--cord-drop', Math.max(0, top - cordAnchor) + 'px');
    ropes.push(rope);
  }
  revealRig.replaceChildren(...ropes);
}

function moveCurtains(run, opening) {
  return run([...revealCurtains.children], (_, index) => {
    const open = { transform: index === 0 ? 'translateX(-100%)' : 'translateX(100%)' };
    const closed = { transform: 'translateX(0)' };
    return opening ? [closed, { ...closed, offset: .20 }, open] : [open, closed];
  }, opening ? CURTAIN_REVEAL_TIMING.open : CURTAIN_REVEAL_TIMING.close,
  { easing: 'cubic-bezier(.65,0,.35,1)' });
}

async function revealPool(state) {
  cancelReveal();
  const generation = revealGeneration;
  revealing = true;
  revealState = state;
  const curtain = document.body.classList.contains('cardboard');
  const timing = curtain ? CURTAIN_REVEAL_TIMING : REVEAL_TIMING;
  if (curtain) {
    revealLead = poolShow.reveal(state.revealReason);
    document.body.classList.add('curtain-reveal');
    revealCurtains.hidden = false;
    revealRig.hidden = false;
  }
  const first = curtain ? null : new Map([...lotGrid.children].map(card => [card.dataset.id, card.getBoundingClientRect()]));
  document.body.classList.add('reveal-mode');
  render();
  renderLots({ reveal: true });
  byId('round-title').textContent = 'РАСКРЫТИЕ СТАВОК';
  byId('round-kicker').textContent = 'ВСЕ СТАВКИ НА СТОЛЕ';
  const run = async (nodes, keyframes, duration, { easing = 'cubic-bezier(.16,1,.3,1)', hold = false } = {}) => {
    if (motionPreference.matches && !hold) return generation === revealGeneration;
    const animations = nodes.map((node, index) =>
      node.animate(typeof keyframes === 'function' ? keyframes(node, index) : keyframes, { duration, easing, fill: 'backwards' }));
    animations.forEach(animation => revealAnimations.add(animation));
    await Promise.allSettled(animations.map(animation => animation.finished));
    animations.forEach(animation => { revealAnimations.delete(animation); animation.cancel(); });
    return generation === revealGeneration;
  };
  const cards = [...lotGrid.children];
  if (curtain) {
    renderRevealRopes();
    const lower = run([lotGrid, revealRig], [
      { transform: 'translateY(calc(-100% - 16vh))' },
      { transform: 'translateY(.7vh)', offset: .85 },
      { transform: 'translateY(0)' }
    ], timing.close);
    const closed = await Promise.all([lower, moveCurtains(run, false)]);
    if (!closed.every(Boolean)) return;
  } else if (!await run(cards, card => {
    const before = first.get(card.dataset.id);
    const after = card.getBoundingClientRect();
    return [{ opacity: before ? 1 : 0, transformOrigin: 'top left', transform: before ? `translate(${before.left - after.left}px, ${before.top - after.top}px) scale(${before.width / after.width}, ${before.height / after.height})` : 'scale(1.15)' }, { opacity: 1, transform: 'none' }];
  }, timing.compact)) return;
  const surfaces = cards.map(card => card.querySelector('.lot-surface'));
  if (!await run(surfaces, [{ transform: 'perspective(1000px) rotateY(0)' }, { transform: 'perspective(1000px) rotateY(90deg)' }], timing.flip / 2)) return;
  revealLead = null;
  refreshHost();
  cards.forEach(card => {
    const item = state.items.find(item => item.id === card.dataset.id);
    const points = card.querySelector('.reveal-points');
    const score = number.format(item.totalPoints);
    points.textContent = score;
    points.style.setProperty('--score-length', Math.max(3, score.length));
    card.querySelector('.reveal-risk b').textContent = riskLabel(item.roundElimShare);
    const investors = card.querySelector('.investor-chips');
    const contributors = item.contributors || [];
    investors.replaceChildren();
    contributors.slice(0, 3).forEach(person => {
      const chip = element('span', '');
      chip.append(element('span', 'investor-name', person.name), element('b', '', number.format(person.points)));
      chip.title = `${person.name}: ${number.format(person.points)} очк.`;
      investors.append(chip);
    });
    if (contributors.length > 3) investors.append(element('span', '', `+${contributors.length - 3}`));
    if (!contributors.length) investors.append(element('span', '', 'Нет ставок'));
  });
  lotGrid.classList.add('reveal-face-up');
  if (!await run(surfaces, [{ transform: 'perspective(1000px) rotateY(-90deg)' }, { transform: 'perspective(1000px) rotateY(0)' }], timing.flip / 2)) return;
  if (!await run([lotGrid], [{ opacity: 1 }, { opacity: 1 }], timing.hold, { hold: true })) return;
  if (curtain) {
    openingCurtains = true;
    render();
    wheel.renderLists();
    wheel.draw();
    await Promise.all([
      run([lotGrid, revealRig], [{ transform: 'translateY(0)' }, { transform: 'translateY(calc(-100% - 16vh))' }], timing.open),
      moveCurtains(run, true)
    ]);
  } else {
    wheelScene.hidden = false;
    wheel.draw();
    const grow = run([document.querySelector('.wheel-center')], [{ transform: 'scale(.3)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }], timing.collapse, { easing: spring });
    const sides = [...document.querySelectorAll('.wheel-column')].map((column, i) => run([column], [
      { transform: `translateX(${i ? 28 : -28}px)`, opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }
    ], timing.collapse));
    await Promise.all([grow, ...sides, run([poolScene], [{ transform: 'scale(1)', opacity: 1 }, { transform: 'scale(.2)', opacity: 0 }], timing.collapse)]);
  }
  if (generation !== revealGeneration) return;
  cancelReveal();
  render();
  wheel.renderLists();
  if (!curtain) wheel.impact();
}

function renderJoinAddress(address) {
  if (address === lastAddress) return;
  const image = byId('join-qr');
  const hint = byId('join-hint');
  try {
    const url = new URL(address);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported address');
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(window.HomeAuctionQR.makeQrSvg(url.href))}`;
    image.hidden = false;
    byId('join-address').textContent = url.host;
    hint.hidden = url.protocol !== 'http:';
    lastAddress = address;
  } catch {
    image.hidden = true;
    hint.hidden = true;
    lastAddress = '';
    byId('join-address').textContent = 'Ожидание ссылки подключения';
  }
}

function updateActivity() {
  previousTime = performance.now();
  updatePoolShowActivity(previousTime);
  document.body.dataset.paused = String(!active());
  sound.setActive(active() && connected);
  if (!active()) wheel.clearMotion();
  if (!active()) { cancelPageTurn(); if (snapshot) render(); }
  if (!active() && revealing) { cancelReveal(); render(); wheel.draw(); }
}

const defaultPoolTitle = byId('pool-title-default');
const customPoolTitle = byId('pool-title-custom');
const poolTitle = byId('pool-title');
const editPoolTitle = element('button', 'pool-title-edit');
editPoolTitle.type = 'button';
editPoolTitle.title = 'Изменить заголовок';
const poolTitleEditor = byId('pool-title-editor');
const poolTitleInput = byId('pool-title-input');

function renderPoolTitle(title) {
  customPoolTitle.textContent = title;
  customPoolTitle.title = title;
  customPoolTitle.hidden = !title;
  defaultPoolTitle.hidden = Boolean(title);
}

function finishPoolTitleEdit() {
  poolTitleEditor.hidden = true;
  poolTitle.hidden = false;
  editPoolTitle.focus();
}

editPoolTitle.addEventListener('click', () => {
  poolTitleInput.value = customPoolTitle.textContent || defaultPoolTitle.textContent;
  poolTitle.hidden = true;
  poolTitleEditor.hidden = false;
  poolTitleInput.focus();
  poolTitleInput.select();
});

// The stage iframe's sandbox disables form submission.
function applyPoolTitle() {
  const title = poolTitleInput.value.trim();
  renderPoolTitle(title);
  finishPoolTitleEdit();
  // The file:// launcher has an opaque origin. It checks the iframe and origin on receipt.
  window.parent.postMessage({ type: 'homeauction:stage-title', title }, '*');
}

byId('pool-title-apply').addEventListener('click', applyPoolTitle);
poolTitleInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  applyPoolTitle();
});
byId('pool-title-cancel').addEventListener('click', finishPoolTitleEdit);

window.addEventListener('message', event => {
  if (window.parent === window || event.source !== window.parent || event.origin !== 'null') return;
  if (event.data?.type === 'homeauction:cardboard-show') {
    const enabled = event.data.enabled === true;
    if (document.body.classList.contains('cardboard') !== enabled) {
      if (revealing) cancelReveal();
      document.body.classList.toggle('cardboard', enabled);
      render();
      wheel.draw();
    }
  }
  if (event.data?.type === 'homeauction:stage-connection') renderJoinAddress(event.data.address);
  if (event.data?.type === 'homeauction:stage-visibility') { embeddedActive = Boolean(event.data.active); updateActivity(); }
  if (event.data?.type === 'homeauction:stage-window-controls' && Number.isFinite(event.data.bottom)) {
    const clearance = event.data.bottom > 0 ? event.data.bottom + 8 : 0;
    document.body.style.setProperty('--window-controls-clearance', `${clearance}px`);
  }
  if (event.data?.type === 'homeauction:stage-title' && typeof event.data.title === 'string') {
    if (!editPoolTitle.isConnected) {
      editPoolTitle.append(defaultPoolTitle, customPoolTitle);
      poolTitle.append(editPoolTitle);
    }
    renderPoolTitle(event.data.title);
  }
});
document.addEventListener('visibilitychange', updateActivity);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)) renderJoinAddress(location.origin);

const muteButton = byId('sound-toggle');
sound.onChange = () => {
  const enabled = !sound.muted && sound.context?.state === 'running';
  muteButton.dataset.enabled = String(enabled);
  muteButton.setAttribute('aria-pressed', String(sound.muted));
  const label = enabled ? 'Выключить звук' : 'Включить звук';
  muteButton.title = label;
  muteButton.setAttribute('aria-label', label);
};
muteButton.addEventListener('click', () => {
  if (sound.muted) sound.setMuted(false);
  else if (sound.context?.state !== 'running') void sound.unlock();
  else sound.setMuted(true);
});
document.addEventListener('pointerdown', event => {
  if (!muteButton.contains(event.target) && !sound.muted) void sound.unlock();
}, { once: true });
sound.onChange();
void sound.unlock();

socket.on('state_update', state => {
  for (const player of state.players) {
    if (!player.online) player.offlineSince = Date.now() - (player.offlineMs || 0);
  }
  updatePoolTimer(state.poolTimer);
  const previousLiveState = baseline?.roundId === state.roundId ? baseline : null;
  const changes = stageChanges(previousLiveState, state);
  if (snapshot?.phase !== state.phase) { cancelPageTurn(); elapsed = 0; }
  snapshot = state;
  hasLiveSnapshot = true;
  const now = performance.now();
  updatePoolShowActivity(now);
  poolShow.receive(previousLiveState, state, changes, now, capacity.items);
  if (state.phase === 'POOL' || state.wheel?.isSpinning || state.phase === 'FINISHED') cancelReveal();
  wheel.update(state, { silent: !previousLiveState });
  if (previousLiveState?.phase === 'POOL' && state.phase === 'REVEAL' && !state.wheel?.isSpinning
    && (animate() || (active() && document.body.classList.contains('cardboard')))) void revealPool(state);
  render(changes);
  baseline = state;
  if (!active()) return;
  if (previousLiveState?.phase === 'POOL' && state.phase === 'REVEAL' && state.revealReason === 'ready') {
    sound.play('all-ready');
    announce('Комната готова. Начинаем!');
  } else if (changes.ready.length && !changes.allReady) { sound.play('ready'); announce(`${changes.ready[0].name} · готовность подтверждена`); }
  else if (changes.added.length) { sound.play('lot'); announce('Новая идея в игре'); }
  else if (changes.reactions.some(change => change.up > 0)) { sound.play('up'); announce('У кого-то появился фаворит'); }
  else if (changes.reactions.some(change => change.down > 0)) { sound.play('down'); announce('Мнения разделились'); }
  else if (changes.joined.length) announce(`${changes.joined[0].name} теперь с нами`);
});
socket.on('wheel_spin', data => {
  if (!snapshot || snapshot.phase === 'POOL') return;
  cancelReveal(); render(); wheel.start(data);
});
socket.on('wheel_presentation', data => wheel.setPresentation(data));

function connectionStatus(value) {
  connected = value;
  hasLiveSnapshot = false;
  baseline = null;
  if (!value) { cancelReveal(); wheel.suspend(); render(); }
  byId('connection-status').textContent = value ? 'ПРЯМОЙ ЭФИР' : 'Переподключение...';
  byId('connection-status').classList.toggle('connected', value);
  updateActivity();
}
socket.on('connect', () => connectionStatus(true));
socket.on('disconnect', () => connectionStatus(false));
socket.on('connect_error', () => connectionStatus(false));
socket.on('auction_hard_reset', () => {
  hasLiveSnapshot = false;
  updatePoolShowActivity(performance.now());
  cancelReveal(); wheel.reset();
  cancelPageTurn(); itemPage = 0; playerPage = 0; elapsed = 0; baseline = null;
  clearTimeout(activityTimer); byId('activity').textContent = 'Начинаем новый вечер';
});

let resizeFrame;
window.addEventListener('resize', () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    if (revealing && revealCurtains.hidden) cancelReveal();
    const next = stageCapacity(innerWidth, innerHeight);
    if (next.items !== capacity.items || next.players !== capacity.players) {
      capacity = next; itemPage = 0; playerPage = 0; elapsed = 0; cancelPageTurn();
    }
    render();
    if (revealing && !revealCurtains.hidden) {
      renderLots({ reveal: true });
      renderRevealRopes();
      if (openingCurtains) wheel.draw();
    }
  });
});
motionPreference.addEventListener('change', () => { cancelPageTurn(); cancelReveal(); wheel.clearMotion(); render(); wheel.draw(); });
let rosterPosition = 0;
let rosterDirection = 1;
let rosterHoldUntil = 0;
function scrollRoster(now, delta) {
  const limit = playersNode.scrollWidth - playersNode.clientWidth;
  if (limit <= 0) {
    rosterPosition = 0;
    rosterDirection = 1;
    rosterHoldUntil = now + 1200;
    return;
  }
  if (now < rosterHoldUntil || playersNode.matches(':hover, :focus-within')) {
    rosterPosition = playersNode.scrollLeft;
    return;
  }
  rosterPosition = Math.min(limit, Math.max(0, rosterPosition + rosterDirection * Math.min(delta, 80) * .035));
  playersNode.scrollLeft = rosterPosition;
  if (rosterPosition === limit || rosterPosition === 0) {
    rosterDirection = rosterPosition === limit ? -1 : 1;
    rosterHoldUntil = now + 1500;
  }
}
let nextHostUpdate = 0;
function clock(now) {
  wheel.tickBackdrop(now);
  const running = active() && connected && snapshot?.phase === 'POOL' && !changingPage;
  const step = advanceCarousel(elapsed, now - previousTime, running);
  if (active() && document.body.classList.contains('cardboard')) {
    if (snapshot?.phase === 'POOL' && !motionPreference.matches) scrollRoster(now, now - previousTime);
    if (now >= nextHostUpdate) {
      refreshHost();
      nextHostUpdate = now + 200;
    }
  }
  if (document.body.classList.contains('cardboard')) {
    finale.scroll(now, now - previousTime, active());
  }
  previousTime = now;
  elapsed = step.elapsed;
  byId('pagination').style.setProperty('--page-progress', elapsed / PAGE_DURATION);
  if (snapshot?.phase !== 'POOL' && !revealing && !wheelScene.hidden && !wheelScene.inert) wheel.browseLists(now);
  if (step.advance) void turnPage();
  requestAnimationFrame(clock);
}
requestAnimationFrame(clock);
render();
