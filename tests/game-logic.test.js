const assert = require('node:assert/strict');
const { afterEach, beforeEach, describe, test } = require('node:test');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { DEFAULT_SETTINGS, PRESET_CATALOG, PRESET_GROUPS, ROOM_PRESETS } = require(path.join(ROOT, 'src', 'config.js'));
const {
  state,
  getRawPoints,
  getEffectivePoints,
  buildClientState,
  buildStageState,
  addInitialItems,
  importPoolItems,
  getAliveWheelItems,
  calculateRoundAwards
} = require(path.join(ROOT, 'src', 'state.js'));
const {
  pickPredeterminedWinner,
  pickEliminatedItem
} = require(path.join(ROOT, 'src', 'wheel-math.js'));
const { registerSocketHandlers } = require(path.join(ROOT, 'src', 'socket-handlers.js'));

function resetState() {
  state.roomTitle = '';
  state.players = new Map();
  state.hostToken = null;
  state.items = [];
  state.phase = 'POOL';
  state.settings = { ...DEFAULT_SETTINGS };
  state.poolTimer = null;
  state.wheel = {
    predeterminedWinnerId: null,
    isSpinning: false,
    history: [],
    winner: null
  };
}

function createSocketHarness(stageKey) {
  const connected = new Map();
  let connectionHandler;
  const io = {
    sockets: { sockets: connected },
    on(event, handler) {
      if (event === 'connection') connectionHandler = handler;
    },
    emit(event, ...args) {
      for (const socket of connected.values()) socket.emit(event, ...args);
    },
    to(socketId) {
      return {
        emit(event, ...args) {
          const socket = connected.get(socketId);
          if (socket) socket.emit(event, ...args);
        }
      };
    }
  };

  registerSocketHandlers(io, stageKey);

  function connect(id, auth = {}) {
    const handlers = new Map();
    const packetHandlers = [];
    const received = [];
    const socket = {
      id,
      data: {},
      handshake: { auth },
      received,
      emit(event, ...args) {
        received.push({ event, args });
      },
      on(event, handler) {
        handlers.set(event, handler);
      },
      onAny(handler) {
        packetHandlers.push(handler);
      },
      receive(event, ...args) {
        const handler = handlers.get(event);
        assert.ok(handler, `No socket handler registered for ${event}`);
        if (event !== 'disconnect') for (const handlePacket of packetHandlers) handlePacket(event, ...args);
        handler(...args);
      },
      hasHandler(event) {
        return handlers.has(event);
      }
    };
    connected.set(id, socket);
    connectionHandler(socket);
    return socket;
  }

  return { connect };
}

function join(socket, token, name, extra = {}) {
  socket.receive('join', { token, name, ...extra });
}

describe('isolated backend unit checks', () => {
  beforeEach(resetState);
  afterEach(resetState);

  test('starts with the expected default limits', () => {
    assert.equal(state.settings.maxPoints, 50);
    assert.equal(state.settings.maxItems, 5);
    assert.equal(state.settings.minimumBid, 0);
    assert.equal(DEFAULT_SETTINGS.keepZeroItems, false);
    assert.equal(DEFAULT_SETTINGS.zeroItemWeight, 0.5);
    assert.equal(DEFAULT_SETTINGS.allowReactions, false);
  });

  test('stage bank counts only active participant allocations on unmerged lots', () => {
    state.players.set('a', { id: 'a', token: 'a', name: 'A', online: false, ready: true });
    state.players.set('spectator', { id: 's', token: 'spectator', isSpectator: true });
    state.items = [
      { id: 'a', title: 'A', basePoints: 90, allocations: { a: 7, spectator: 10, removed: 20 } },
      { id: 'b', title: 'Merged', allocations: { a: 7 }, mergedInto: 'a' }
    ];
    const stage = buildStageState();
    assert.equal(stage.totalBank, 7);
    assert.equal(stage.items.length, 1);
    assert.deepEqual(stage.players, [{ id: 'a', name: 'A', ready: true, online: false }]);
    assert.deepEqual(Object.keys(stage.items[0]).sort(), ['colorIndex', 'downvotes', 'id', 'kind', 'title', 'upvotes']);
  });

  test('awards round titles in priority order and resolves investor ties by bank share', () => {
    const players = [
      { id: 'a', token: 'a' }, { id: 'b', token: 'b' },
      { id: 'c', token: 'c' }, { id: 'd', token: 'd' }
    ];
    const items = [
      { id: 'win', createdByToken: 'a', allocations: { b: 20, c: 10 } },
      { id: 'first', createdByToken: 'c', allocations: { b: 20, c: 30 } },
      { id: 'other', createdByToken: 'd', allocations: { b: 10, c: 10, d: 12 } },
      { id: 'other3', createdByToken: 'a', allocations: { d: 1 } },
      { id: 'other2', createdByToken: 'a', allocations: { c: 10 } }
    ];
    const awards = calculateRoundAwards(players, items, 'win', 'first', 50);
    assert.equal(awards.a.title, 'ТРИУМФАТОР');
    assert.equal(awards.b.title, 'ИНВЕСТОР');
    assert.equal(awards.b.hint, 'Наибольший вклад в победителя: 20 очк.');
    assert.equal(awards.c.title, 'ПРОМАХ');
    assert.equal(awards.c.hint, 'Сгорело на первом вылете: 30 очк.');
    assert.equal(awards.d, undefined);

    const tied = calculateRoundAwards([
      { id: 'small', token: 'small', availablePoints: 20 }, { id: 'large', token: 'large', availablePoints: 10 }, { id: 'author', token: 'author' }
    ], [
      { id: 'winner', createdByToken: 'author', allocations: { small: 10, large: 10 } },
      { id: 'first', createdByToken: 'author', allocations: {} },
      { id: 'investor-own', createdByToken: 'small', allocations: { small: 1 } },
      { id: 'own-small', createdByToken: 'small', allocations: {} },
      { id: 'own-large', createdByToken: 'large', allocations: {} }
    ], 'winner', 'first', 50);
    assert.equal(tied.large.title, 'ИНВЕСТОР');
  });

  test('awards va-bank, balancer, and observer to remaining participants', () => {
    const players = [
      { id: 'allin', token: 'allin' }, { id: 'balance', token: 'balance' },
      { id: 'quiet', token: 'quiet' }, { id: 'viewer', token: 'viewer', isSpectator: true }
    ];
    const items = [
      { id: 'winner', createdByToken: 'author', allocations: {} },
      { id: 'first', createdByToken: 'author', allocations: {} },
      { id: 'allin-lot', createdByToken: 'allin', allocations: { allin: 46 } },
      { id: 'mine', createdByToken: 'allin', allocations: { allin: 1 } },
      { id: 'x', createdByToken: 'balance', allocations: { balance: 10 } },
      { id: 'y', createdByToken: 'balance', allocations: { balance: 11 } },
      { id: 'z', createdByToken: 'balance', allocations: { balance: 12 } }
    ];
    const awards = calculateRoundAwards(players, items, 'winner', 'first', 50);
    assert.equal(awards.allin.title, 'ВА-БАНК');
    assert.equal(awards.allin.hint, 'Ставка ва-банк: 46 очк. в один лот');
    assert.equal(awards.balance.title, 'БАЛАНСИР');
    assert.equal(awards.balance.hint, 'Равномерное распределение по 3 лотам');
    assert.equal(awards.quiet.title, 'НАБЛЮДАТЕЛЬ');
    assert.equal(awards.viewer.title, 'НАБЛЮДАТЕЛЬ');
    assert.equal(Object.keys(awards).length, players.length);
    const diplomacy = calculateRoundAwards([
      { id: 'diplomat', token: 'diplomat' }, { id: 'owner', token: 'owner' },
      { id: 'investor', token: 'investor' }, { id: 'broker', token: 'broker' },
      { id: 'saver', token: 'saver' }, { id: 'helper', token: 'helper' }
    ], [
      { id: 'winner', createdByToken: 'owner', allocations: { diplomat: 5, investor: 10, broker: 1, saver: 1, helper: 1 } },
      { id: 'first', createdByToken: 'owner', allocations: { investor: 1 } },
      { id: 'investor-own', createdByToken: 'investor', allocations: { investor: 1 } },
      { id: 'own', createdByToken: 'diplomat', allocations: { diplomat: 2 } },
      { id: 'foreign', createdByToken: 'broker', allocations: { diplomat: 8 } },
      { id: 'broker-own', createdByToken: 'broker', allocations: { broker: 1 } },
      { id: 'owner-own', createdByToken: 'owner', allocations: { owner: 1 } },
      { id: 'saver-own', createdByToken: 'saver', allocations: { saver: 1 } },
      { id: 'helper-own', createdByToken: 'helper', allocations: { helper: 1 } }
    ], 'winner', 'first', 50);
    assert.equal(diplomacy.diplomat.title, 'ДИПЛОМАТ');
    assert.equal(diplomacy.diplomat.hint, 'Вложено в чужие лоты: 13 очк.');
  });

  test('exports the expected room presets', () => {
    assert.deepEqual(ROOM_PRESETS.basic, { ...DEFAULT_SETTINGS });
    assert.deepEqual(ROOM_PRESETS.diplomacy, {
      ...DEFAULT_SETTINGS,
      restrictOwnPoints: true,
      foreignOnlyPoints: 25,
      allowReactions: true
    });
    assert.equal(ROOM_PRESETS.chaos.maxPoints, 100);
    assert.equal(ROOM_PRESETS.chaos.maxItems, 10);
    assert.equal(ROOM_PRESETS.chaos.keepZeroItems, true);
    assert.equal(ROOM_PRESETS.chaos.zeroItemWeight, 5);
    assert.equal(ROOM_PRESETS.chaos.allowFreeItemsForAll, false);
    assert.equal(ROOM_PRESETS.chaos.allowReactions, true);
    assert.equal(ROOM_PRESETS.investor.maxPoints, 100);
    assert.equal(ROOM_PRESETS.investor.maxItems, 5);
    assert.equal(ROOM_PRESETS.investor.foreignReserveMode, 'per_opponent');
    assert.equal(ROOM_PRESETS.investor.foreignOnlyPoints, 60);
    assert.equal(ROOM_PRESETS.investor.freePointsBudget, 40);
    assert.equal(ROOM_PRESETS.investor.allowReactions, true);
    assert.equal(ROOM_PRESETS.investor.keepZeroItems, false);
    assert.equal(ROOM_PRESETS.investor.allowFreeItemsForAll, false);
    const investorCatalogEntry = PRESET_CATALOG.find(preset => preset.id === 'investor');
    assert.equal(investorCatalogEntry.group, 'experimental');
    assert.deepEqual(investorCatalogEntry.features, [
      '100 очков',
      '5 лотов',
      '40/60 резерв поровну',
      'Реакции'
    ]);
  });

  test('catalog registers the stable all-or-nothing preset without copying base rules', () => {
    const allOrNothing = ROOM_PRESETS['all-or-nothing'];
    assert.ok(PRESET_CATALOG.some(preset => preset.id === 'all-or-nothing' && preset.group === 'experimental'));
    assert.deepEqual(PRESET_GROUPS.map(group => group.id), ['standard', 'experimental']);
    assert.equal(allOrNothing.maxPoints, 50);
    assert.equal(allOrNothing.minimumBid, 50);
    assert.deepEqual({ ...allOrNothing, minimumBid: 0 }, ROOM_PRESETS.basic);
    assert.ok(Object.isFrozen(allOrNothing));

    const applied = structuredClone(allOrNothing);
    applied.minimumBid = 0;
    applied.maxPoints = 99;
    assert.equal(allOrNothing.minimumBid, 50);
    assert.equal(allOrNothing.maxPoints, 50);
    assert.equal(ROOM_PRESETS.basic.minimumBid, 0);
  });

  test('one-for-all is an experimental preset and manual remains the default', () => {
    const preset = ROOM_PRESETS['one-for-all'];
    const catalogEntry = PRESET_CATALOG.find(entry => entry.id === 'one-for-all');
    assert.equal(DEFAULT_SETTINGS.distributionMode, 'manual');
    assert.equal(catalogEntry.group, 'experimental');
    assert.equal(catalogEntry.experimental, true);
    assert.equal(preset.maxPoints, 60);
    assert.equal(preset.maxItems, 5);
    assert.equal(preset.distributionMode, 'equal_split');
    assert.equal(preset.foreignOnlyPoints, 0);
    assert.equal(preset.allowReactions, false);
    assert.equal(preset.keepZeroItems, false);
  });

  test('equal split allocates shares on add, rejects own manual stakes, and recalculates after deletion', () => {
    const { connect } = createSocketHarness();
    const host = connect('equal-split-host');
    join(host, 'equal-split-token', 'Host', { preset: 'one-for-all' });
    const add = title => host.receive('add_item', { title });
    const shares = () => state.items.map(item => item.allocations['equal-split-token']);

    add('One');
    assert.deepEqual(shares(), [60]);
    add('Two');
    assert.deepEqual(shares(), [30, 30]);
    add('Three');
    assert.deepEqual(shares(), [20, 20, 20]);

    host.receive('set_points', { itemId: state.items[0].id, points: 59 });
    assert.deepEqual(shares(), [20, 20, 20]);
    host.receive('delete_item', { itemId: state.items[1].id });
    assert.deepEqual(shares(), [30, 30]);
  });

  test('switching an existing room to equal split recalculates current lots and manual mode stays editable', () => {
    const { connect } = createSocketHarness();
    const host = connect('mode-switch-host');
    join(host, 'mode-switch-token', 'Host');
    host.receive('add_item', { title: 'One' });
    const first = state.items[0];
    host.receive('add_item', { title: 'Two' });
    host.receive('set_points', { itemId: first.id, points: 17 });
    host.receive('update_settings', { ...DEFAULT_SETTINGS, distributionMode: 'equal_split' });
    assert.deepEqual(state.items.map(item => item.allocations['mode-switch-token']), [25, 25]);
    host.receive('update_settings', { ...DEFAULT_SETTINGS, distributionMode: 'manual' });
    host.receive('set_points', { itemId: first.id, points: 17 });
    assert.equal(first.allocations['mode-switch-token'], 17);
  });

  test('reports whether the room has a host', () => {
    assert.equal(buildClientState(null).hasHost, false);
    state.players.set('host-token', {
      id: 'host',
      token: 'host-token',
      name: 'Host',
      isHost: true,
      ready: false,
      online: true
    });
    state.hostToken = 'host-token';

    assert.equal(buildClientState(null).hasHost, true);
  });

  test('calculates raw and effective points, including zero-point items', () => {
    const supportSettings = { keepZeroItems: true, zeroItemWeight: 5 };
    for (const [rawPoints, expectedEffectivePoints] of [[0, 5], [1, 5], [4, 5], [5, 5], [8, 8]]) {
      const item = { allocations: { player1: rawPoints } };
      assert.equal(getRawPoints(item), rawPoints);
      assert.equal(getEffectivePoints(item, supportSettings), expectedEffectivePoints);
    }

    const noSupportSettings = { keepZeroItems: false, zeroItemWeight: 5 };
    assert.equal(getEffectivePoints({ allocations: { player1: 0 } }, noSupportSettings), 0);
    assert.equal(getEffectivePoints({ allocations: { player1: 5 } }, noSupportSettings), 5);
    assert.equal(getEffectivePoints({ allocations: { player1: 0 } }), 0);
    assert.equal(getEffectivePoints({ allocations: { player1: 0 } }, {
      keepZeroItems: true,
      zeroItemWeight: 0
    }), 0.5);
    state.settings.minimumBid = 5;
    assert.equal(getRawPoints({ allocations: { player1: 0 } }), 0);
    assert.equal(getEffectivePoints({ allocations: { player1: 0 } }), 0);
  });

  test('loads a deduplicated initial save without spending host budget or slots', () => {
    const host = {
      id: 'host-id',
      token: 'host-token',
      name: 'Host',
      isHost: true,
      ready: false,
      online: true
    };
    state.players.set(host.token, host);
    state.hostToken = host.token;
    const loaded = addInitialItems([
      { title: 'Film A', points: 7, isFreeSlot: false },
      { title: ' film a ', points: 3, isFreeSlot: true },
      { title: 'Film B', points: 2, isFreeSlot: false }
    ], host.token, host.name);

    assert.equal(loaded.length, 2);
    assert.equal(loaded[0].basePoints, 10);
    assert.equal(loaded[0].isFreeSlot, true);
    assert.equal(loaded[0].createdByToken, host.token);
    assert.equal(getRawPoints(loaded[0]), 10);
    const hostState = buildClientState(host.token);
    assert.equal(hostState.me.myItemsCount, 0);
    assert.equal(hostState.me.remainingPoints, state.settings.maxPoints);
    assert.equal(hostState.items.every(item => item.isSystem), true);
  });

  test('imports pool names with duplicate removal and slot-limit truncation', () => {
    state.settings.maxItems = 2;
    const player = {
      id: 'player-id',
      token: 'player-token',
      name: 'Player',
      isHost: false,
      ready: false,
      online: true
    };
    state.players.set(player.token, player);
    state.items = [
      { id: 'existing', title: 'Existing', createdByToken: 'another-player', allocations: {} },
      { id: 'owned', title: 'Owned', createdByToken: player.token, allocations: {} }
    ];

    const result = importPoolItems([
      { title: ' existing ' },
      { title: 'First', points: 50, isFreeSlot: true },
      { title: 'FIRST', points: 20 },
      { title: 'Second' },
      { title: 'Third' }
    ], player.token, player);

    assert.deepEqual(result, { added: 1, duplicates: 2, noSlots: 2 });
    assert.equal(state.items.at(-1).title, 'First');
    assert.equal(state.items.at(-1).basePoints, 0);
    assert.equal(state.items.at(-1).isFreeSlot, false);
  });

  test('does not count free-slot items toward a player item limit', () => {
    state.players.set('player1', {
      id: '1',
      token: 'player1',
      name: 'Player 1',
      isHost: false,
      ready: false,
      online: true
    });
    state.items = [
      { id: 'regular-1', title: 'Regular 1', createdByToken: 'player1', allocations: {} },
      { id: 'free', title: 'Free', createdByToken: 'player1', isFreeSlot: true, allocations: {} },
      { id: 'regular-2', title: 'Regular 2', createdByToken: 'player1', allocations: {} }
    ];

    assert.equal(buildClientState('player1').me.myItemsCount, 2);
  });

  test('hides other players’ bids during the POOL phase', () => {
    state.players.set('player1', {
      id: '1',
      token: 'player1',
      name: 'Player 1',
      isHost: false,
      ready: false,
      online: true
    });
    state.players.set('player2', {
      id: '2',
      token: 'player2',
      name: 'Player 2',
      isHost: false,
      ready: false,
      online: true
    });
    state.items = [{
      id: 'item-1',
      title: 'Item',
      createdByToken: 'player2',
      allocations: { player1: 3, player2: 17 }
    }];

    const clientState = buildClientState('player1');
    assert.equal(clientState.phase, 'POOL');
    assert.equal(clientState.items[0].myPoints, 3);
    assert.equal(clientState.allItems[0].myPoints, 3);
    assert.equal('totalPoints' in clientState.items[0], false);
    assert.equal('contributors' in clientState.allItems[0], false);
    // Random round IDs can contain "17". Changing a private bid must leave the entire view unchanged.
    state.items[0].allocations.player2 = 29;
    assert.deepEqual(buildClientState('player1'), clientState);
  });

  test('sends anonymous reaction totals and only the requesting player’s reaction', () => {
    state.items = [{
      id: 'item-1',
      title: 'Item',
      createdByToken: 'player2',
      allocations: {},
      reactions: { player1: 'up', player2: 'down', player3: 'up' }
    }];

    const clientState = buildClientState('player1');
    assert.deepEqual({
      upvotes: clientState.items[0].upvotes,
      downvotes: clientState.items[0].downvotes,
      reactionScore: clientState.items[0].reactionScore,
      myReaction: clientState.items[0].myReaction
    }, {
      upvotes: 2,
      downvotes: 1,
      reactionScore: 1,
      myReaction: 'up'
    });
    assert.equal('reactions' in clientState.items[0], false);
    assert.equal(JSON.stringify(clientState).includes('player3'), false);
  });

  test('selects the winner by points and the eliminated item by inverse points', t => {
    const candidates = [
      { id: 'low', allocations: { player1: 1 } },
      { id: 'high', allocations: { player1: 3 } }
    ];

    t.mock.method(Math, 'random', () => 0.75);
    assert.equal(pickPredeterminedWinner(candidates), 'high');
    t.mock.method(Math, 'random', () => 0.9);
    assert.equal(pickEliminatedItem(candidates), candidates[1]);
  });
});

describe('room heading and player interface', () => {
  beforeEach(resetState);
  afterEach(resetState);

  const latest = socket => socket.received.findLast(packet => packet.event === 'state_update').args[0];

  test('lobby follows active players, title, settings and phase without sending bids', () => {
    const { connect } = createSocketHarness();
    const waiting = connect('waiting');
    const host = connect('host');
    join(connect('viewer'), 'v', 'Viewer', { isSpectator: true });
    assert.equal(latest(waiting).playerCount, 0);
    join(host, 'h', 'Host', { roomTitle: '  Film    night ', preset: 'diplomacy' });
    assert.equal(latest(waiting).roomTitle, 'Film night');
    assert.equal(latest(waiting).playerCount, 1);
    assert.equal(latest(waiting).settings.foreignOnlyPoints, 25);
    host.receive('add_item', { title: 'Movie' });
    host.receive('set_points', { itemId: state.items[0].id, points: 15 });
    host.receive('toggle_ready');
    assert.equal(latest(waiting).phase, 'REVEAL');
    assert.equal(latest(waiting).items, undefined);
    assert.equal(latest(waiting).players, undefined);
    assert.equal(latest(waiting).me, null);
  });

  test('only the host and authenticated desktop scene rename the shared session', () => {
    const { connect } = createSocketHarness('launcher-key');
    const host = connect('host'), guest = connect('guest');
    const stage = connect('stage', { role: 'stage' });
    stage.receive('stage_title', { key: 'launcher-key', title: 'Before join' });
    join(host, 'h', 'Host');
    join(guest, 'g', 'Guest', { roomTitle: 'Ignored' });
    guest.receive('room_title', 'Ignored');
    stage.receive('stage_title', { key: 'wrong', title: 'Ignored' });
    assert.equal(latest(host).roomTitle, 'Before join');
    host.receive('room_title', 'A'.repeat(150));
    assert.equal(latest(stage).roomTitle.length, 120);
    stage.receive('stage_title', { key: 'launcher-key', title: 'New title' });
    assert.equal(latest(guest).roomTitle, 'New title');
    assert.ok(!JSON.stringify(latest(guest)).includes('launcher-key'));
    host.receive('reset_auction', { clearItems: false });
    assert.equal(latest(stage).roomTitle, 'New title');
    host.receive('hard_reset_auction');
    assert.equal(latest(stage).roomTitle, '');
    assert.equal(latest(host).roomTitle, '');
  });

  test('budget previews track available points for total and per-author reserves', async () => {
    const { budgetSummary } = await import('../public/js/pool-view.js');
    const items = [
      { id: 1, isOwn: true, myPoints: 5 },
      { id: 2, authorKey: 'a', myPoints: 10 },
      { id: 3, authorKey: 'a', myPoints: 0 }
    ];
    const view = { items, settings: ROOM_PRESETS.diplomacy };
    const total = budgetSummary(view);
    assert.deepEqual([total.remaining, total.freeRemaining, total.foreignRemaining], [35, 20, 15]);
    Object.assign(view, { settings: ROOM_PRESETS.investor, quotaPerOpponent: 30, effectiveFreePoints: 40, opponentsCount: 2 });
    const quota = budgetSummary(view, { itemId: 3, points: 25 });
    assert.deepEqual([quota.remaining, quota.freeRemaining, quota.foreignRemaining], [60, 30, 30]);
    assert.equal(items[2].myPoints, 0);
    assert.equal(budgetSummary({ items, settings: ROOM_PRESETS.basic }).showReserve, false);
    assert.equal(budgetSummary({ items, settings: ROOM_PRESETS['one-for-all'] }).perItemBudget, 5);
  });

  test('phone hold previews locally and commits once, cancellation restores the view', async t => {
    const { bindBidHold, holdingBid } = await import('../public/js/bid-hold.js');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const button = Object.assign(new EventTarget(), { setPointerCapture() {} });
    const phone = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: true }) });
    const item = { id: 'item', myPoints: 0 };
    const view = { me: {}, items: [item], settings: {}, roundId: 'test' };
    let previews = 0, commits = 0, resets = 0;
    bindBidHold(button, view, item, () => previews++, () => commits++, () => resets++, phone);
    const press = () => button.dispatchEvent(Object.assign(new Event('pointerdown'), { isPrimary: true, button: 0 }));
    press();
    assert.equal(holdingBid(view), true);
    t.mock.timers.tick(400);
    t.mock.timers.tick(125);
    assert.equal(previews, 2);
    assert.equal(commits, 0);
    button.dispatchEvent(new Event('pointerup'));
    assert.equal(commits, 1);
    assert.equal(holdingBid(view), false);
    press();
    t.mock.timers.tick(400);
    button.dispatchEvent(new Event('pointercancel'));
    t.mock.timers.tick(500);
    assert.equal(resets, 1);
    assert.equal(commits, 1);
    assert.equal(previews, 3);
  });

  test('bid filter includes both own and foreign stakes and falls back for spectators', async () => {
    const { filterPool } = await import('../public/js/pool-view.js');
    const items = [{ isOwn: true, myPoints: 5 }, { myPoints: 10 }, { myPoints: 0 }];
    const result = filterPool(items, 'bids', false);
    assert.deepEqual(result.counts, { all: 3, own: 1, others: 2, bids: 2 });
    assert.deepEqual(result.visibleItems, items.slice(0, 2));
    assert.deepEqual(filterPool(items, 'bids', true).visibleItems, items);
    items[0].myPoints = 0;
    assert.deepEqual(filterPool(items, 'bids', false).visibleItems, [items[1]]);
  });
});

describe('first-stage room rules', () => {
  beforeEach(resetState);
  afterEach(resetState);

  test('deletion unlocks only affected bidders and keeps the deadline', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { connect } = createSocketHarness();
    const host = connect('h'), bidder = connect('b'), other = connect('o');
    join(host, 'host', 'Host');
    join(bidder, 'bidder', 'Bidder');
    join(other, 'other', 'Other');
    host.receive('pool_timer', { action: 'start', duration: 60 });
    const deadline = state.poolTimer.endsAt;
    host.receive('add_item', { title: 'Deleted' });
    host.receive('add_item', { title: 'Kept' });
    const itemId = state.items[0].id;
    bidder.receive('set_points', { itemId, points: 50 });
    other.receive('set_points', { itemId: state.items[1].id, points: 10 });
    bidder.receive('toggle_ready');
    other.receive('toggle_ready');
    host.receive('delete_item', { itemId });
    host.receive('toggle_ready');
    assert.equal(state.phase, 'POOL');
    assert.equal(state.poolTimer.endsAt, deadline);
    assert.equal(buildClientState('bidder').me.remainingPoints, 50);
    assert.equal(state.players.get('bidder').ready, false);
    assert.equal(state.players.get('other').ready, true);
    assert.match(bidder.received.find(e => e.event === 'notice').args[0], /Deleted.*50.*Готовность/);
    assert.ok(!other.received.some(e => e.event === 'notice'));
    t.mock.timers.tick(60000);
    assert.equal(state.phase, 'REVEAL');
  });

  test('anonymous groups survive updates, rotate on reset and hide removed authors', () => {
    const { connect } = createSocketHarness();
    const host = connect('h'), author = connect('a');
    join(host, 'host', 'Host', { preset: 'investor' });
    join(author, 'secret-author-token', 'Author');
    author.receive('add_item', { title: 'A' });
    author.receive('add_item', { title: 'B' });
    const view = buildClientState('host');
    const key = view.items[0].authorKey;
    assert.ok(view.authorGroups.includes(key));
    assert.notEqual(buildClientState(null).items[0].authorKey, key);
    assert.equal(key, view.items[1].authorKey);
    assert.ok(view.players.every(p => p.id !== key && !('authorKey' in p) && !('authorSlot' in p)));
    assert.equal(buildClientState('host').items[0].authorKey, key);
    host.receive('reset_auction', { clearItems: false });
    assert.notEqual(buildClientState('host').items[0].authorKey, key);
    host.receive('kick_player', { playerId: state.players.get('secret-author-token').id });
    assert.ok(!JSON.stringify(buildClientState('host')).includes('secret-author-token'));
    state.settings = { ...DEFAULT_SETTINGS };
    assert.ok(!('authorKey' in buildClientState('host').items[0]));
  });

  test('replaced connection cannot act or take the live participant offline', () => {
    const { connect } = createSocketHarness();
    const old = connect('old'), current = connect('new');
    join(old, 'host', 'Host');
    join(current, 'host', 'Host');
    assert.ok(old.received.some(e => e.event === 'session_replaced'));
    old.receive('add_item', { title: 'Stale' });
    old.receive('disconnect');
    assert.equal(state.items.length, 0);
    assert.equal(state.players.get('host').online, true);
    current.receive('disconnect');
    assert.equal(state.players.get('host').online, false);
    assert.ok(state.players.get('host').offlineSince);
  });

  test('only the host can hand over to an online player between spins', () => {
    const { connect } = createSocketHarness();
    const host = connect('h'), next = connect('n'), viewer = connect('v');
    join(host, 'host', 'Host');
    join(next, 'next', 'Next');
    join(viewer, 'viewer', 'Viewer', { isSpectator: true });
    host.receive('add_item', { title: 'Kept' });
    host.receive('set_points', { itemId: state.items[0].id, points: 24 });
    const target = { playerId: state.players.get('next').id };
    next.receive('transfer_host', target);
    host.receive('transfer_host', { playerId: state.players.get('viewer').id });
    assert.equal(state.hostToken, 'host');
    state.wheel.isSpinning = true;
    host.receive('transfer_host', target);
    state.wheel.isSpinning = false;
    assert.equal(state.hostToken, 'host');
    next.receive('disconnect');
    host.receive('transfer_host', target);
    assert.equal(state.hostToken, 'host');
    join(connect('back'), 'next', 'Next');
    host.receive('transfer_host', target);
    assert.equal(state.hostToken, 'next');
    assert.equal(buildClientState('host').me.isHost, false);
    assert.equal(buildClientState('next').me.isHost, true);
    assert.equal(state.items[0].allocations.host, 24);
    assert.ok(viewer.received.some(e => e.event === 'notice' && e.args[0].includes('Next')));
  });

  test('unused budget warning requires a legal higher bid', async () => {
    const { canIncreaseBid } = await import('../public/js/bid-limits.js');
    const view = {
      phase: 'POOL', settings: ROOM_PRESETS.diplomacy,
      me: { remainingPoints: 25, mySpentOwnPoints: 25 },
      items: [{ isOwn: true, myPoints: 25 }]
    };
    assert.equal(canIncreaseBid(view), false);
    view.items.push({ isOwn: false, myPoints: 0, opponentPointsUsed: 0 });
    assert.equal(canIncreaseBid(view), true);
    view.settings = ROOM_PRESETS['all-or-nothing'];
    view.items.shift();
    assert.equal(canIncreaseBid(view), false);
    view.settings = ROOM_PRESETS.investor;
    Object.assign(view, { quotaPerOpponent: 30, effectiveFreePoints: 40, effectiveFreeSpent: 40 });
    assert.equal(canIncreaseBid(view), true);
    view.items[0].opponentPointsUsed = 30;
    assert.equal(canIncreaseBid(view), false);
    view.settings = ROOM_PRESETS['one-for-all'];
    view.items = [{ isOwn: true, myPoints: 0 }];
    assert.equal(canIncreaseBid(view), false);
  });

  test('offline refunds are shown once on reconnect and elapsed time reaches the stage', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const { connect } = createSocketHarness();
    const host = connect('h'), bidder = connect('b');
    join(host, 'host', 'Host');
    join(bidder, 'bidder', 'Bidder');
    host.receive('add_item', { title: 'Gone' });
    const itemId = state.items[0].id;
    bidder.receive('set_points', { itemId, points: 15 });
    bidder.receive('toggle_ready');
    bidder.receive('disconnect');
    t.mock.timers.tick(84000);
    assert.equal(buildStageState().players[1].offlineMs, 84000);
    assert.equal(buildClientState('host').players[1].offlineMs, 84000);
    host.receive('delete_item', { itemId });
    const back = connect('back');
    join(back, 'bidder', 'Bidder');
    join(back, 'bidder', 'Bidder');
    const notices = back.received.filter(e => e.event === 'notice');
    assert.equal(notices.length, 1);
    assert.match(notices[0].args[0], /Gone.*15/);
    assert.equal(buildClientState('host').players[1].offlineMs, 0);
  });

  test('chaos preserves the minimum weight rather than adding a bonus', () => {
    const weights = [0, 1, 4, 5, 6].map(points => getEffectivePoints({ allocations: { p: points } }, ROOM_PRESETS.chaos));
    assert.deepEqual(weights, [5, 5, 5, 5, 6]);
  });
});

describe('socket handler scenarios', () => {
  beforeEach(resetState);
  afterEach(resetState);

  test('stage receives the aggregate budget and a one-shot private-bid signal without exposing the bidder', () => {
    const { connect } = createSocketHarness();
    const host = connect('host-socket');
    const player = connect('player-socket');
    const stage = connect('screen', { role: 'stage' });
    const latest = socket => socket.received.filter(event => event.event === 'state_update').at(-1).args[0];
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    host.receive('add_item', { title: 'First' });
    host.receive('add_item', { title: 'Extra', isFreeSlot: true });
    assert.deepEqual(latest(stage).items.map(item => item.kind), ['regular', 'extra']);
    assert.equal(latest(stage).bankCapacity, 2 * state.settings.maxPoints);
    assert.equal(latest(player).bankCapacity, undefined);
    const roundId = latest(stage).roundId;
    const [a, b] = state.items;
    player.receive('set_points', { itemId: a.id, points: 3 });
    player.receive('set_points', { itemId: b.id, points: 3 });
    player.receive('set_points', { itemId: a.id, points: 0 });
    assert.equal(latest(stage).stageEvent, undefined);
    player.receive('set_points', { itemId: b.id, points: 0 });
    assert.deepEqual(latest(stage).stageEvent, { id: 1, type: 'stakesCleared' });
    assert.equal(latest(player).stageEvent, undefined);
    assert.equal(latest(connect('reconnect-stage', { role: 'stage' })).stageEvent, undefined);
    host.receive('reset_auction', { clearItems: false });
    assert.notEqual(latest(stage).roundId, roundId);
    assert.equal(latest(stage).items.length, 2);
  });

  test('bidding timer synchronizes with players and stage, pauses and reveals unready bids at the deadline', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { connect } = createSocketHarness();
    const host = connect('host-socket');
    const player = connect('player-socket');
    const stage = connect('screen', { role: 'stage' });
    const latest = socket => socket.received.filter(event => event.event === 'state_update').at(-1).args[0];
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    host.receive('add_item', { title: 'Two bids' });
    const item = state.items[0];
    host.receive('set_points', { itemId: item.id, points: 11 });
    player.receive('set_points', { itemId: item.id, points: 7 });

    assert.equal(latest(host).poolTimer, null);
    player.receive('pool_timer', { action: 'start', duration: 5 });
    host.receive('pool_timer', { action: 'start', duration: 0 });
    host.receive('pool_timer', { action: 'start', duration: 3601 });
    assert.equal(state.poolTimer, null);
    assert.equal(stage.hasHandler('pool_timer'), false);

    host.receive('pool_timer', { action: 'start', duration: 5 });
    const started = { duration: 5, status: 'running', remainingMs: 5000 };
    assert.deepEqual(latest(player).poolTimer, started);
    const { runId } = latest(stage).poolTimer;
    assert.ok(runId);
    assert.deepEqual(latest(stage).poolTimer, { ...started, runId });
    assert.equal(latest(stage).items[0].totalPoints, undefined);
    t.mock.timers.tick(1500);
    player.receive('pool_timer', { action: 'pause' });
    assert.equal(latest(player).poolTimer.status, 'running');
    host.receive('pool_timer', { action: 'pause' });
    t.mock.timers.tick(10000);
    assert.equal(state.phase, 'POOL');
    const reconnect = connect('reconnect-stage', { role: 'stage' });
    assert.deepEqual(latest(reconnect).poolTimer, { duration: 5, status: 'paused', remainingMs: 3500, runId });
    host.receive('pool_timer', { action: 'resume' });
    assert.equal(latest(stage).poolTimer.runId, runId);
    t.mock.timers.tick(3499);
    assert.equal(state.phase, 'POOL');
    t.mock.timers.tick(1);
    assert.equal(state.phase, 'REVEAL');
    assert.equal(state.wheel.isSpinning, false);
    assert.equal(state.players.get('player').ready, false);
    assert.equal(latest(reconnect).poolTimer, null);
    assert.equal(latest(stage).revealReason, 'timer');
    assert.equal(latest(player).revealReason, undefined);
    assert.equal(latest(stage).items[0].totalPoints, 18);
    player.receive('set_points', { itemId: item.id, points: 30 });
    assert.equal(getRawPoints(item), 18);
  });

  test('bidding timer handles all-ready, round restart, disabling and an empty pool', t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const { connect } = createSocketHarness();
    const host = connect('host-socket');
    const latest = () => host.received.filter(event => event.event === 'state_update').at(-1).args[0];
    join(host, 'host', 'Host');
    host.receive('pool_timer', { action: 'start', duration: 1 });
    t.mock.timers.tick(1000);
    assert.equal(state.phase, 'POOL');
    assert.equal(latest().poolTimer.status, 'expired');

    host.receive('add_item', { title: 'Active lot' });
    host.receive('set_points', { itemId: state.items[0].id, points: 10 });
    host.receive('pool_timer', { action: 'start', duration: 5 });
    host.receive('toggle_ready');
    assert.equal(state.phase, 'REVEAL');
    assert.equal(latest().poolTimer, null);

    host.receive('reset_auction');
    assert.equal(state.phase, 'POOL');
    assert.deepEqual(latest().poolTimer, { duration: 5, status: 'running', remainingMs: 5000 });
    t.mock.timers.tick(1000);
    host.receive('pool_timer', { action: 'pause' });
    host.receive('pool_timer', { action: 'disable' });
    assert.equal(latest().poolTimer, null);
    t.mock.timers.tick(5000);
    assert.equal(state.phase, 'POOL');

    host.receive('pool_timer', { action: 'start', duration: 5 });
    host.receive('hard_reset_auction');
    t.mock.timers.tick(5000);
    assert.equal(state.phase, 'POOL');
    assert.equal(state.poolTimer, null);
  });

  test('stage roles stay passive, hide stakes and track readiness without joining', () => {
    const { connect } = createSocketHarness();
    const stage = connect('screen', { role: 'stage' });
    const otherScreen = connect('other-screen', { role: 'spectator-screen' });
    const latest = socket => socket.received.filter(event => event.event === 'state_update').at(-1).args[0];
    assert.equal(state.players.size, 0);
    assert.equal(state.hostToken, null);
    for (const screen of [stage, otherScreen]) {
      assert.deepEqual(latest(screen).players, []);
      for (const event of ['join', 'add_item', 'set_points', 'toggle_ready', 'toggle_reaction',
        'update_settings', 'reset_auction', 'hard_reset_auction', 'spin_wheel']) {
        assert.equal(screen.hasHandler(event), false, `System screen must not handle ${event}`);
      }
    }
    const host = connect('host-socket');
    const spectator = connect('spectator-socket');
    join(host, 'host', 'Host');
    join(spectator, 'spectator', 'Spectator', { isSpectator: true });
    host.receive('add_item', { title: 'Private stakes' });
    const item = state.items[0];
    item.basePoints = 100;
    host.receive('set_points', { itemId: item.id, points: 12 });
    host.receive('update_settings', { ...state.settings, allowReactions: true });
    spectator.receive('toggle_reaction', { itemId: item.id, type: 'up' });
    assert.equal(latest(stage).totalBank, 12, 'Base points are not distributed player points');
    assert.equal(latest(stage).players.length, 1, 'Spectators and system screens are excluded');
    assert.deepEqual(latest(stage).items, [{ id: item.id, kind: 'regular', colorIndex: 0, title: item.title, upvotes: 1, downvotes: 0 }]);
    assert.equal(JSON.stringify(latest(stage)).includes('allocations'), false);
    assert.equal(JSON.stringify(latest(stage)).includes('host-socket'), false);
    assert.equal('me' in latest(stage), false);
    host.receive('toggle_ready');
    assert.equal(state.phase, 'REVEAL', 'Screens do not prevent all-ready transition');
    assert.equal(latest(stage).phase, 'REVEAL');
    assert.equal(latest(otherScreen).phase, 'REVEAL');
    host.receive('hard_reset_auction');
    assert.equal(latest(stage).phase, 'POOL');
    assert.equal(latest(stage).totalBank, 0);
    assert.deepEqual(latest(stage).players, []);
    assert.deepEqual(latest(stage).items, []);
    assert.equal('allItems' in latest(stage), false, 'Reset retains the safe stage payload');
    const reconnect = connect('reconnected-screen', { role: 'stage' });
    assert.deepEqual(latest(reconnect), latest(stage));
    stage.receive('disconnect');
    const updateCount = stage.received.length;
    join(host, 'host', 'New host');
    assert.equal(stage.received.length, updateCount, 'Disconnected screen subscription is removed');
    assert.equal(latest(reconnect).players.length, 1);
  });

  test('per-opponent mode calculates equal quotas and carries division remainder into free points', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host');
    const players = [];
    for (let i = 0; i < 3; i++) {
      const socket = connect(`socket-${i}`);
      join(socket, `player${i}`, `Player ${i}`);
      players.push(socket);
    }
    host.receive('update_settings', { ...DEFAULT_SETTINGS, maxPoints: 50, foreignReserveMode: 'per_opponent', freePointsBudget: 20 });
    const client = buildClientState('host');
    assert.equal(client.opponentsCount, 3);
    assert.equal(client.quotaPerOpponent, 10);
    assert.equal(client.effectiveFreePoints, 20);
    host.receive('update_settings', { ...state.settings, freePointsBudget: 19 });
    const remainder = buildClientState('host');
    assert.equal(remainder.quotaPerOpponent, 10);
    assert.equal(remainder.effectiveFreePoints, 20);
  });

  test('per-opponent stakes use each author quota and shared free points, rejecting excess atomically', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    const another = connect('socket-another');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    join(another, 'another', 'Another');
    host.receive('update_settings', { ...DEFAULT_SETTINGS, maxPoints: 30, foreignReserveMode: 'per_opponent', freePointsBudget: 10 });
    host.receive('add_item', { title: 'Host lot' });
    player.receive('add_item', { title: 'Player lot' });
    another.receive('add_item', { title: 'Another lot' });
    const hostLot = state.items.find(item => item.createdByToken === 'host');
    const playerLot = state.items.find(item => item.createdByToken === 'player');
    const anotherLot = state.items.find(item => item.createdByToken === 'another');
    // Two opponents: quota 10 and free bank 10.
    player.receive('set_points', { itemId: hostLot.id, points: 10 });
    player.receive('set_points', { itemId: playerLot.id, points: 5 });
    assert.equal(hostLot.allocations.player, 10);
    assert.equal(playerLot.allocations.player, 5);
    player.receive('set_points', { itemId: hostLot.id, points: 11 });
    assert.equal(hostLot.allocations.player, 11);
    player.receive('set_points', { itemId: anotherLot.id, points: 10 });
    assert.equal(anotherLot.allocations.player, 10);
    player.receive('set_points', { itemId: hostLot.id, points: 16 });
    assert.equal(hostLot.allocations.player, 11);
    assert.match(player.received.at(-2).args[0], /Недостаточно свободных очков/);
    assert.equal(state.players.get('player').ready, false);
  });

  test('per-opponent quota is recalculated when active roster changes and invalid stakes are reduced', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const a = connect('socket-a');
    const b = connect('socket-b');
    join(host, 'host', 'Host');
    join(a, 'a', 'A');
    join(b, 'b', 'B');
    host.receive('update_settings', { ...DEFAULT_SETTINGS, maxPoints: 50, foreignReserveMode: 'per_opponent', freePointsBudget: 20 });
    host.receive('add_item', { title: 'Host lot' });
    const lot = state.items[0];
    a.receive('set_points', { itemId: lot.id, points: 15 });
    state.players.get('a').ready = true;
    const c = connect('socket-c');
    join(c, 'c', 'C');
    assert.equal(buildClientState('a').quotaPerOpponent, 10);
    assert.equal(lot.allocations.a, 10);
    assert.equal(state.players.get('a').ready, false);
  });

  test('reserves foreign-only points while limiting bids on a player’s own item', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    host.receive('update_settings', {
      ...DEFAULT_SETTINGS,
      maxPoints: 50,
      restrictOwnPoints: true,
      foreignOnlyPoints: 25,
      minimumBid: 25
    });
    host.receive('add_item', { title: 'Host item' });
    player.receive('add_item', { title: 'Player item' });
    const ownItem = state.items.find(item => item.createdByToken === 'host');
    const foreignItem = state.items.find(item => item.createdByToken === 'player');

    host.receive('set_points', { itemId: ownItem.id, points: 30 });
    host.receive('set_points', { itemId: foreignItem.id, points: 25 });

    assert.equal(ownItem.allocations.host, 25);
    assert.equal(foreignItem.allocations.host, 25);
    assert.equal(ownItem.allocations.host + foreignItem.allocations.host, 50);

    host.receive('set_points', { itemId: ownItem.id, points: 30 });
    host.receive('set_points', { itemId: foreignItem.id, points: 30 });
    assert.equal(ownItem.allocations.host, 25);
    assert.equal(foreignItem.allocations.host, 25);
    assert.equal(ownItem.allocations.host + foreignItem.allocations.host, 50);
  });

  test('all-or-nothing uses normal minimum validation and cannot split the 50-point budget', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host', { preset: 'all-or-nothing' });
    assert.equal(state.settings.maxPoints, 50);
    assert.equal(state.settings.minimumBid, 50);
    assert.deepEqual({ ...state.settings, minimumBid: 0 }, ROOM_PRESETS.basic);

    host.receive('add_item', { title: 'First' });
    host.receive('add_item', { title: 'Second' });
    const [first, second] = state.items;
    host.receive('set_points', { itemId: first.id, points: 0 });
    host.receive('set_points', { itemId: first.id, points: 49 });
    assert.equal(first.allocations.host, undefined);
    host.receive('set_points', { itemId: first.id, points: 50 });
    assert.equal(first.allocations.host, 50);
    host.receive('set_points', { itemId: second.id, points: 50 });
    assert.equal(second.allocations.host, undefined);
    assert.equal(first.allocations.host + (second.allocations.host || 0), 50);
    host.receive('set_points', { itemId: first.id, points: 0 });
    assert.equal(first.allocations.host, undefined);
    assert.equal(ROOM_PRESETS.basic.minimumBid, 0);
  });

  test('investor preset applies 40 free points and equal 60-point opponent reserve on host join', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host', { preset: 'investor' });

    assert.equal(state.settings.maxPoints, 100);
    assert.equal(state.settings.maxItems, 5);
    assert.equal(state.settings.foreignReserveMode, 'per_opponent');
    assert.equal(state.settings.foreignOnlyPoints, 60);
    assert.equal(state.settings.freePointsBudget, 40);
    assert.equal(state.settings.allowReactions, true);
    assert.equal(state.settings.keepZeroItems, false);
    assert.equal(state.settings.allowFreeItemsForAll, false);
  });

  test('validates minimum bid against the flexible budget and rejects invalid values atomically', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host');
    host.receive('update_settings', {
      ...DEFAULT_SETTINGS,
      maxPoints: 50,
      restrictOwnPoints: true,
      foreignOnlyPoints: 25,
      minimumBid: 25
    });
    assert.equal(state.settings.minimumBid, 25);

    for (const minimumBid of [-1, 1.5, NaN, Infinity, 26]) {
      host.receive('update_settings', { ...state.settings, minimumBid });
      assert.equal(state.settings.maxPoints, 50, `maxPoints changed for invalid minimum ${minimumBid}`);
      assert.equal(state.settings.minimumBid, 25, `minimum changed for invalid value ${minimumBid}`);
      assert.match(host.received.at(-2).args[0], /Минимальная ставка должна быть целым числом/);
    }
    host.receive('update_settings', { ...state.settings, minimumBid: 0 });
    assert.equal(state.settings.minimumBid, 0);
  });

  test('allows zero or a bid at the minimum, rejects lower bids, and keeps the minimum per player', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const playerA = connect('socket-a');
    const playerB = connect('socket-b');
    join(host, 'host', 'Host');
    join(playerA, 'a', 'A');
    join(playerB, 'b', 'B');
    host.receive('update_settings', { ...DEFAULT_SETTINGS, minimumBid: 5 });
    host.receive('add_item', { title: 'Option' });
    const item = state.items[0];

    playerA.receive('set_points', { itemId: item.id, points: 0 });
    assert.equal(item.allocations.a, undefined);
    playerA.receive('set_points', { itemId: item.id, points: 4 });
    assert.equal(item.allocations.a, undefined);
    assert.match(playerA.received.at(-2).args[0], /Минимальная ставка — 5/);

    playerA.receive('set_points', { itemId: item.id, points: 5 });
    playerB.receive('set_points', { itemId: item.id, points: 4 });
    assert.equal(item.allocations.a, 5);
    assert.equal(item.allocations.b, undefined);
    playerB.receive('set_points', { itemId: item.id, points: 5 });
    assert.equal(item.allocations.b, 5);
    playerA.receive('set_points', { itemId: item.id, points: 0 });
    assert.equal(item.allocations.a, undefined);
    assert.equal(item.allocations.b, 5);
  });

  test('rejects a budget-clamped stake below the minimum without changing existing stakes', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    host.receive('update_settings', { ...DEFAULT_SETTINGS, minimumBid: 10 });
    host.receive('add_item', { title: 'One' });
    host.receive('add_item', { title: 'Two' });
    host.receive('add_item', { title: 'Three' });
    const [one, two, three] = state.items;

    player.receive('set_points', { itemId: one.id, points: 40 });
    player.receive('set_points', { itemId: two.id, points: 10 });
    player.receive('set_points', { itemId: three.id, points: 10 });
    assert.equal(one.allocations.player, 40);
    assert.equal(two.allocations.player, 10);
    assert.equal(three.allocations.player, undefined);
    assert.match(player.received.at(-2).args[0], /Недостаточно свободных очков/);
  });

  test('removes existing bids below a raised minimum, notifies players, and resets readiness', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    host.receive('add_item', { title: 'Low' });
    host.receive('add_item', { title: 'Valid' });
    const [low, valid] = state.items;
    player.receive('set_points', { itemId: low.id, points: 3 });
    player.receive('set_points', { itemId: valid.id, points: 7 });
    state.players.get('player').ready = true;

    host.receive('update_settings', { ...state.settings, minimumBid: 5 });
    assert.equal(state.settings.minimumBid, 5);
    assert.equal(low.allocations.player, undefined);
    assert.equal(valid.allocations.player, 7);
    assert.equal(state.players.get('player').ready, false);
    assert.ok(player.received.some(entry => entry.event === 'toast_error' && /ниже нового минимума/.test(entry.args[0])));
  });

  test('keeps legacy settings without minimumBid at zero and rejects edits outside the pool phase', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    const legacySettings = { ...DEFAULT_SETTINGS };
    delete legacySettings.minimumBid;
    host.receive('update_settings', legacySettings);
    assert.equal(state.settings.minimumBid, 0);

    player.receive('update_settings', { ...state.settings, minimumBid: 4 });
    assert.equal(state.settings.minimumBid, 0);
    state.phase = 'REVEAL';
    host.receive('update_settings', { ...state.settings, minimumBid: 4 });
    assert.equal(state.settings.minimumBid, 0);
  });

  test('transfers host from a spectator and enters REVEAL when active players are ready', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    const player = connect('socket-player');
    const spectator = connect('socket-spectator');
    join(host, 'host', 'Host');
    join(player, 'player', 'Player');
    join(spectator, 'spectator', 'Spectator', { isSpectator: true });
    player.receive('add_item', { title: 'Active item' });
    const item = state.items[0];
    player.receive('set_points', { itemId: item.id, points: 10 });

    join(host, 'host', 'Host', { isSpectator: true });
    assert.equal(state.players.get('host').isSpectator, true);
    assert.equal(state.players.get('host').isHost, false);
    assert.equal(state.players.get('player').isHost, true);
    assert.equal(state.hostToken, 'player');

    player.receive('toggle_ready');
    assert.equal(state.players.get('player').ready, true);
    assert.equal(state.players.get('spectator').ready, false);
    assert.equal(state.phase, 'REVEAL');
  });

  test('merges duplicate lots, bids, and base points before the first spin', () => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host');
    state.players.set('player', {
      id: 'player-id',
      token: 'player',
      socketId: 'socket-player',
      name: 'Player',
      isHost: false,
      ready: true,
      online: true,
      isSpectator: false
    });
    state.phase = 'REVEAL';
    state.items = [
      {
        id: 'lot-a', title: 'Lot A', basePoints: 2,
        allocations: { host: 5, player: 7 }, eliminated: false, mergedInto: null
      },
      {
        id: 'lot-b', title: 'Lot B', basePoints: 4,
        allocations: { host: 11, player: 13 }, eliminated: false, mergedInto: null
      }
    ];

    host.receive('merge_items', { sourceId: 'lot-b', targetId: 'lot-a' });

    assert.equal(state.items[0].basePoints, 6);
    assert.deepEqual(state.items[0].allocations, { host: 16, player: 20 });
    assert.equal(state.items[1].mergedInto, 'lot-a');
    assert.deepEqual(state.items[1].allocations, {});
    assert.deepEqual(getAliveWheelItems().map(item => item.id), ['lot-a']);
  });

  test('stage reveal payload hides tokens, excludes zeros and preserves frozen elimination risk', t => {
    const { connect } = createSocketHarness();
    const host = connect('host-screen');
    join(host, 'secret-host-token', 'Хост');
    const screen = connect('stage-screen', { role: 'stage' });
    const player = connect('player-screen');
    join(player, 'secret-player-token', 'Игрок');
    state.phase = 'REVEAL';
    state.settings.spinDuration = .1;
    state.items = [
      { id: 'a', title: 'A', createdByName: 'Хост', createdByToken: 'secret-host-token', basePoints: 0, allocations: { 'secret-host-token': 10 }, eliminated: false },
      { id: 'b', title: 'B', createdByName: 'Игрок', createdByToken: 'secret-player-token', basePoints: 0, allocations: { 'secret-player-token': 30 }, eliminated: false },
      { id: 'zero', title: 'Zero', basePoints: 0, allocations: {}, eliminated: false }
    ];
    state.settings.keepZeroItems = false;
    const revealed = buildStageState();
    assert.equal(revealed.items[0].roundElimShare, 75);
    assert.equal(revealed.items[1].roundElimShare, 25);
    assert.equal(revealed.items[2].droppedZero, true);
    assert.deepEqual(revealed.items[0].contributors, [{ name: 'Хост', points: 10 }]);
    assert.equal(revealed.wheel.awards, undefined);
    assert.ok(revealed.players.every(player => player.investedPoints === undefined));
    assert.doesNotMatch(JSON.stringify(revealed), /secret-|predeterminedWinner/);
    assert.equal(screen.hasHandler('wheel_presentation'), false);
    player.receive('wheel_presentation', { active: true, waitMs: 2000 });
    assert.equal(screen.received.filter(message => message.event === 'wheel_presentation').at(-1).args[0].active, false);
    host.receive('wheel_presentation', { active: true, waitMs: 2400 });
    const telemetry = screen.received.filter(message => message.event === 'wheel_presentation').at(-1).args[0];
    assert.equal(telemetry.active, true);
    assert.equal(telemetry.nextSpinAt - telemetry.serverNow, 2400);
    assert.equal(state.wheel.isSpinning, false, 'Presentation telemetry cannot start a spin');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    host.receive('spin_wheel');
    const spinning = buildStageState();
    assert.ok(spinning.wheel.spin.startedAt);
    assert.equal(spinning.wheel.spin.slices.length, 2);
    const reconnect = connect('reconnected-stage', { role: 'stage' });
    assert.ok(reconnect.received.find(message => message.event === 'state_update').args[0].wheel.spin);
    const eliminatedId = spinning.wheel.spin.eliminatedId;
    const risk = revealed.items.find(item => item.id === eliminatedId).roundElimShare;
    t.mock.timers.tick(500);
    const finished = buildStageState();
    assert.equal(finished.phase, 'FINISHED');
    assert.equal(finished.wheel.history[0].roundElimShare, risk);
    assert.equal(finished.wheel.spin, null);
    const author = finished.players.find(player => player.name === finished.wheel.winner.author);
    assert.equal(finished.wheel.awards[author.id].title, 'ТРИУМФАТОР');
    assert.equal(author.winnerPoints, finished.wheel.winner.totalPoints);
    assert.ok(finished.players.every(player => player.investedPoints > 0));
    assert.doesNotMatch(JSON.stringify(finished), /secret-|predeterminedWinner/);
  });

  test('finishes the wheel round and supports both host reset modes', t => {
    const { connect } = createSocketHarness();
    const host = connect('socket-host');
    join(host, 'host', 'Host');
    state.phase = 'REVEAL';
    state.settings.spinDuration = 0.1;
    state.items = [
      {
        id: 'lot-a', title: 'Lot A', basePoints: 2,
        allocations: { host: 8 }, eliminated: false, mergedInto: null
      },
      {
        id: 'lot-b', title: 'Lot B', basePoints: 3,
        allocations: { host: 12 }, eliminated: false, mergedInto: null
      }
    ];
    t.mock.timers.enable({ apis: ['setTimeout'] });

    host.receive('spin_wheel');
    assert.equal(state.wheel.isSpinning, true);
    t.mock.timers.tick(500);

    assert.equal(state.phase, 'FINISHED');
    assert.equal(state.wheel.isSpinning, false);
    assert.equal(state.wheel.history.length, 1);
    assert.ok(state.wheel.winner);
    assert.notEqual(state.wheel.history[0].id, state.wheel.winner.id);
    assert.ok(state.items.find(item => item.id === state.wheel.history[0].id).eliminated);

    state.settings.minimumBid = 5;
    host.receive('reset_auction', { clearItems: false });
    assert.equal(state.phase, 'POOL');
    assert.equal(state.settings.minimumBid, 5);
    assert.equal(state.items.length, 2);
    assert.ok(state.items.every(item =>
      item.basePoints === 0 && Object.keys(item.allocations).length === 0
    ));
    assert.equal(state.players.size, 1);

    state.phase = 'REVEAL';
    state.items[0].basePoints = 9;
    state.items[0].allocations = { host: 4 };
    host.receive('reset_auction', { clearItems: true });
    assert.equal(state.phase, 'POOL');
    assert.deepEqual(state.items, []);
    assert.equal(state.players.size, 1);
    assert.equal(state.players.has('host'), true);

    host.receive('hard_reset_auction');
    assert.equal(state.settings.minimumBid, 0);
  });
});
