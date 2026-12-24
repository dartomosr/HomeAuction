const { DEFAULT_SETTINGS, PRESET_GROUPS, PRESET_CATALOG, ROOM_PRESETS, generateId } = require('./config');
const {
  state,
  getRawPoints,
  getEffectivePoints,
  getActiveRevealItems,
  getAliveWheelItems,
  buildClientState,
  buildStageState,
  normalizeItemTitle,
  addInitialItems,
  importPoolItems,
  getReserveAllocation,
  getPerOpponentUsage,
  getPerOpponentFreeSpent,
  redistributeOwnItems,
  calculateRoundAwards
} = require('./state');
const { pickPredeterminedWinner, pickEliminatedItem } = require('./wheel-math');

function registerSocketHandlers(io, stageKey = process.env.HOMEAUCTION_STAGE_KEY) {
  const lobby = new Set();
  let lastLobbySnapshot;
  function lobbySnapshot() {
    const { phase, roomTitle, players, settings, hostToken } = state;
    const playerCount = [...players.values()].filter(p => !p.isSpectator).length;
    return {
      phase, roomTitle, settings, playerCount, hasHost: Boolean(hostToken),
      hasPlayers: players.size > 0, presetGroups: PRESET_GROUPS, presetCatalog: PRESET_CATALOG, me: null
    };
  }

  function publishLobby() {
    if (!lobby.size) {
      lastLobbySnapshot = null;
      return;
    }
    const snapshot = lobbySnapshot();
    const signature = JSON.stringify([snapshot.phase, snapshot.roomTitle, snapshot.settings, snapshot.hasHost,
      snapshot.hasPlayers, snapshot.playerCount]);
    if (signature === lastLobbySnapshot) return;
    lastLobbySnapshot = signature;
    for (const waiting of lobby) waiting.emit('state_update', snapshot);
  }

  function renameRoom(title) {
    if (typeof title !== 'string') return;
    state.roomTitle = title.replace(/\s+/g, ' ').trim().slice(0, 120);
    broadcastState();
  }

  let pendingPoolTimer = null;
  let pendingSpinTimer = null;
  let spinGeneration = 0;
  let lastStageEventId = 0;
  const stageScreens = new Set();
  let wheelPresentation = { active: false, nextSpinAt: 0 };

  function broadcastState(stageEventType) {
    publishLobby();
    if (state.phase !== 'REVEAL' || !state.players.get(state.hostToken)?.online) {
      wheelPresentation = { active: false, nextSpinAt: 0 };
      for (const screen of stageScreens) screen.emit('wheel_presentation', { ...wheelPresentation, serverNow: Date.now() });
    }
    for (const [token, player] of state.players.entries()) {
      if (player.socketId) {
        io.to(player.socketId).emit('state_update', buildClientState(token));
      }
    }
    if (stageScreens.size > 0) {
      const snapshot = buildStageState();
      if (stageEventType) snapshot.stageEvent = { type: stageEventType, id: ++lastStageEventId };
      for (const socket of stageScreens) socket.emit('state_update', snapshot);
    }
  }

  function reconcilePerOpponentBids() {
    if (state.settings.foreignReserveMode !== 'per_opponent' || state.phase !== 'POOL') return;
    const { quotaPerOpponent, effectiveFreePoints } = getReserveAllocation();
    for (const [token, player] of state.players) {
      const usage = getPerOpponentUsage(token);
      let changed = false;
      for (const [author, total] of usage.byAuthor) {
        let excess = total - quotaPerOpponent;
        if (excess <= 0) continue;
        for (const item of [...state.items].reverse()) {
          if (item.mergedInto || item.createdByToken !== author) continue;
          const current = item.allocations[token] || 0;
          const reduction = Math.min(current, excess);
          if (!reduction) continue;
          if (current === reduction) delete item.allocations[token];
          else item.allocations[token] = current - reduction;
          excess -= reduction;
          changed = true;
          if (!excess) break;
        }
      }
      let freeSpent = getPerOpponentFreeSpent(token);
      if (freeSpent > effectiveFreePoints) {
        let excess = freeSpent - effectiveFreePoints;
        for (const item of [...state.items].reverse()) {
          if (item.mergedInto) continue;
          const current = item.allocations[token] || 0;
          if (!current) continue;
          const isOwn = item.createdByToken === token;
          const authorTotal = usage.byAuthor.get(item.createdByToken) || 0;
          const reducible = isOwn ? current : Math.max(0, authorTotal - quotaPerOpponent);
          const reduction = Math.min(current, reducible, excess);
          if (!reduction) continue;
          if (current === reduction) delete item.allocations[token];
          else item.allocations[token] = current - reduction;
          if (!isOwn) usage.byAuthor.set(item.createdByToken, authorTotal - reduction);
          excess -= reduction;
          changed = true;
          if (!excess) break;
        }
      }
      if (changed) player.ready = false;
    }
  }

  // Автоматический переход к REVEAL только когда 100% игроков нажали «Готов»
  function stopPoolCountdown() {
    clearTimeout(pendingPoolTimer);
    pendingPoolTimer = null;
  }

  function revealPool(reason) {
    if (getActiveRevealItems().length === 0) return false;
    stopPoolCountdown();
    state.phase = 'REVEAL';
    state.revealReason = reason;
    return true;
  }

  function expirePoolTimer() {
    const timer = state.poolTimer;
    if (state.phase !== 'POOL' || timer?.endsAt == null || Date.now() < timer.endsAt) return;
    stopPoolCountdown();
    state.poolTimer = { ...timer, endsAt: null, remainingMs: 0 };
    if (!revealPool('timer')) {
      io.emit('toast_error', 'Время ставок вышло, но в пуле нет активных вариантов. Добавьте вариант и распределите очки.');
    }
    broadcastState();
  }

  function startPoolTimer(duration, remainingMs = duration * 1000, runId = generateId()) {
    stopPoolCountdown();
    const timer = { duration, remainingMs, endsAt: Date.now() + remainingMs, runId };
    state.poolTimer = timer;
    const onDeadline = () => {
      if (state.phase !== 'POOL' || state.poolTimer !== timer) return;
      const remaining = timer.endsAt - Date.now();
      if (remaining > 0) pendingPoolTimer = setTimeout(onDeadline, remaining);
      else expirePoolTimer();
    };
    pendingPoolTimer = setTimeout(onDeadline, remainingMs);
  }

  function checkAllReady() {
    if (state.phase !== 'POOL') return;
    const allPlayers = Array.from(state.players.values()).filter(p => !p.isSpectator);
    if (allPlayers.length === 0) return;

    const everyoneReady = allPlayers.every(p => p.ready);
    if (!everyoneReady) return;

    if (!revealPool('ready')) {
      for (const p of allPlayers) p.ready = false;
      io.emit('toast_error', 'В пуле нет ни одного активного варианта! Добавьте вариант и распределите очки.');
    }
    broadcastState();
  }

  io.on('connection', (socket) => {
    // Системные экраны не получают обработчиков участия и не регистрируются игроками.
    if (['stage', 'spectator-screen'].includes(socket.handshake?.auth?.role)) {
      stageScreens.add(socket);
      if (socket.handshake.auth.role === 'stage' && stageKey) {
        socket.on('stage_title', payload => {
          if (payload?.key === stageKey) renameRoom(payload.title);
        });
      }
      socket.emit('state_update', buildStageState());
      socket.emit('wheel_presentation', { ...wheelPresentation, serverNow: Date.now() });
      socket.on('disconnect', () => stageScreens.delete(socket));
      return;
    }
    let currentToken = null;
    let replaced = false;
    socket.data.clearSession = () => { currentToken = null; };
    socket.data.deactivate = () => {
      replaced = true;
      currentToken = null;
      socket.emit('session_replaced');
      socket.disconnect?.(true);
    };
    // Закрываем пул по дедлайну даже если новый пакет пришёл до вызова таймера Node.js.
    socket.onAny(expirePoolTimer);

    socket.on('pool_timer', payload => {
      const player = state.players.get(currentToken);
      if (!player?.isHost || player.socketId !== socket.id || state.phase !== 'POOL') return;

      const { action, duration } = payload || {};
      const timer = state.poolTimer;
      if (action === 'start') {
        if (!Number.isSafeInteger(duration) || duration < 1 || duration > 3600) {
          socket.emit('toast_error', 'Длительность таймера должна быть целым числом от 1 до 3600 секунд.');
          return;
        }
        startPoolTimer(duration);
      } else if (action === 'pause' && timer?.endsAt != null) {
        const remainingMs = timer.endsAt - Date.now();
        if (remainingMs <= 0) {
          expirePoolTimer();
          return;
        }
        stopPoolCountdown();
        state.poolTimer = { ...timer, endsAt: null, remainingMs };
      } else if (action === 'resume' && timer?.endsAt === null && timer.remainingMs > 0) {
        startPoolTimer(timer.duration, timer.remainingMs, timer.runId);
      } else if (action === 'disable' && timer) {
        stopPoolCountdown();
        state.poolTimer = null;
      } else {
        return;
      }
      broadcastState();
    });

    socket.on('wheel_presentation', (data = {}) => {
      const player = state.players.get(currentToken);
      if (!player?.isHost || player.socketId !== socket.id) return;
      const active = Boolean(data?.active) && state.phase === 'REVEAL';
      const waitMs = Number.isFinite(data?.waitMs) ? Math.max(0, Math.min(10000, data.waitMs)) : 0;
      wheelPresentation = { active, nextSpinAt: active && waitMs > 0 ? Date.now() + waitMs : 0 };
      for (const screen of stageScreens) screen.emit('wheel_presentation', { ...wheelPresentation, serverNow: Date.now() });
    });
    lobby.add(socket);
    socket.emit('state_update', lobbySnapshot());

    socket.on('room_title', title => {
      const host = state.players.get(currentToken);
      if (host?.isHost && host.socketId === socket.id) renameRoom(title);
    });

    socket.on('join', (joinData = {}) => {
      if (replaced) return;
      const { token, name, isSpectator, preset } = joinData;
      const cleanName = (name || '').trim().slice(0, 24);
      if (!cleanName) return;

      const hasSpectatorChoice = Object.prototype.hasOwnProperty.call(joinData, 'isSpectator');
      const spectatorChoice = Boolean(isSpectator);
      const hasActiveBids = state.items.some(item =>
        Object.values(item.allocations || {}).some(points => points > 0)
      );
      const shouldApplyPreset = !state.hostToken && !spectatorChoice &&
        state.phase === 'POOL' && !hasActiveBids;
      const playerToken = (token && state.players.has(token)) ? token : (token || generateId());
      const canLoadInitialItems = [...state.players.values()].every(p => p.isSpectator) &&
        !state.players.has(playerToken) && !state.hostToken &&
        state.items.length === 0 && !spectatorChoice;
      if (currentToken && playerToken !== currentToken) return;
      lobby.delete(socket);
      currentToken = playerToken;

      let player = state.players.get(playerToken);
      if (!player) {
        if (!spectatorChoice && !state.hostToken) {
          state.hostToken = playerToken;
        }
        player = {
          id: generateId(),
          token: playerToken,
          socketId: socket.id,
          name: cleanName,
          isHost: state.hostToken === playerToken,
          ready: false,
          online: true,
          isSpectator: spectatorChoice
        };
        state.players.set(playerToken, player);
      } else {
        if (!player.id) player.id = generateId();
        if (player.socketId !== socket.id) {
          io.sockets.sockets.get(player.socketId)?.data.deactivate?.();
        }
        player.socketId = socket.id;
        player.offlineSince = null;
        player.name = cleanName;
        player.online = true;
        if (hasSpectatorChoice) {
          player.isSpectator = spectatorChoice;
          if (player.isSpectator) {
            player.ready = false;
            if (state.phase === 'POOL') {
              for (const item of state.items) delete item.allocations[playerToken];
            }
          }
        }
      }

      if (state.hostToken === playerToken && player.isSpectator) {
        const nextHost = Array.from(state.players.entries()).find(
          ([candidateToken, candidate]) => candidateToken !== playerToken && !candidate.isSpectator
        );
        state.hostToken = nextHost ? nextHost[0] : null;
      } else if (!state.hostToken && !player.isSpectator) {
        state.hostToken = playerToken;
      }
      for (const p of state.players.values()) p.isHost = state.hostToken === p.token;
      if (!state.hostToken && state.poolTimer) {
        stopPoolCountdown();
        state.poolTimer = null;
      }

      if (shouldApplyPreset && state.hostToken === playerToken && typeof joinData.roomTitle === 'string') {
        state.roomTitle = joinData.roomTitle.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
      if (shouldApplyPreset && state.hostToken === playerToken &&
          Object.prototype.hasOwnProperty.call(ROOM_PRESETS, preset)) {
        state.settings = structuredClone(ROOM_PRESETS[preset]);
      }

      if (canLoadInitialItems && state.hostToken === playerToken) {
        addInitialItems(joinData.initialItems, playerToken, player.name);
      }

      socket.emit('joined', { token: playerToken });
      for (const message of player.pendingRefunds || []) socket.emit('notice', message);
      delete player.pendingRefunds;
      reconcilePerOpponentBids();
      broadcastState();
      checkAllReady();
    });

    socket.on('transfer_host', ({ playerId } = {}) => {
      const host = state.players.get(currentToken);
      if (!host?.isHost || host.socketId !== socket.id || state.wheel.isSpinning) return;
      const next = [...state.players.values()].find(p => p.id === playerId);
      if (!next?.online || next.isSpectator || next === host) return;
      host.isHost = false;
      next.isHost = true;
      state.hostToken = next.token;
      wheelPresentation = { active: false, nextSpinAt: 0 };
      for (const screen of stageScreens) screen.emit('wheel_presentation', { ...wheelPresentation, serverNow: Date.now() });
      broadcastState();
      for (const p of state.players.values()) {
        if (p.online) io.to(p.socketId).emit('notice', `Теперь аукцион ведёт ${next.name}.`);
      }
    });

    // Кик пользователя из лобби Хостом
    socket.on('kick_player', ({ playerId }) => {
      const hostPlayer = state.players.get(currentToken);
      if (!hostPlayer || !hostPlayer.isHost || state.wheel.isSpinning) return;

      let targetToken = null;
      let targetPlayer = null;
      for (const [tok, p] of state.players.entries()) {
        if (p.id === playerId) {
          targetToken = tok;
          targetPlayer = p;
          break;
        }
      }

      if (!targetPlayer || targetToken === currentToken) return;

      if (state.phase === 'POOL') {
        for (const item of state.items) {
          delete item.allocations[targetToken];
        }
      }

      if (targetPlayer.socketId) {
        const targetSocket = io.sockets.sockets.get(targetPlayer.socketId);
        targetSocket?.data.clearSession?.();
        if (targetSocket) lobby.add(targetSocket);
        io.to(targetPlayer.socketId).emit('kicked', {
          reason: 'Ведущий удалил вас из комнаты.'
        });
      }

      state.players.delete(targetToken);
      reconcilePerOpponentBids();
      broadcastState();
      checkAllReady();
    });

    // Обновление настроек Хостом
    socket.on('update_settings', (newSettings) => {
      const player = state.players.get(currentToken);
      if (!player || !player.isHost || state.wheel.isSpinning) return;
      if (!newSettings || typeof newSettings !== 'object') return;
      if (state.phase !== 'POOL' && Object.prototype.hasOwnProperty.call(newSettings, 'minimumBid') &&
          Number(newSettings.minimumBid) !== (state.settings.minimumBid ?? 0)) {
        socket.emit('toast_error', 'Минимальную ставку можно менять только на этапе формирования пула.');
        socket.emit('state_update', buildClientState(currentToken));
        return;
      }

      const maxPoints = Math.max(1, Math.min(100000, parseInt(newSettings.maxPoints, 10) || 50));
      const maxItems = Math.max(1, Math.min(50, parseInt(newSettings.maxItems, 10) || 5));
      const distributionMode = newSettings.distributionMode === 'equal_split'
        ? 'equal_split'
        : Object.prototype.hasOwnProperty.call(newSettings, 'distributionMode')
          ? 'manual' : (state.settings.distributionMode || 'manual');
      const keepZeroItems = Boolean(newSettings.keepZeroItems);
      const zeroItemWeight = Object.prototype.hasOwnProperty.call(newSettings, 'zeroItemWeight')
        ? Math.max(0.01, Math.min(100, parseFloat(newSettings.zeroItemWeight) || 0.5))
        : state.settings.zeroItemWeight;
      const restrictOwnPoints = Boolean(newSettings.restrictOwnPoints);
      const foreignReserveMode = newSettings.foreignReserveMode === 'per_opponent' ? 'per_opponent' : 'total';
      const freePointsBudget = Math.max(0, Math.min(maxPoints, Math.floor(Number(newSettings.freePointsBudget) || 0)));
      const foreignOnlyPoints = restrictOwnPoints
        ? Math.max(0, Math.min(maxPoints, Math.floor(Number(newSettings.foreignOnlyPoints) || 0))) : 0;
      const freePointLimit = foreignReserveMode === 'per_opponent' ? maxPoints : maxPoints - foreignOnlyPoints;
      const hasMinimumBid = Object.prototype.hasOwnProperty.call(newSettings, 'minimumBid');
      const rawMinimumBid = hasMinimumBid ? newSettings.minimumBid : (state.settings.minimumBid ?? 0);
      const minimumBid = typeof rawMinimumBid === 'string' && rawMinimumBid.trim() !== ''
        ? Number(rawMinimumBid) : rawMinimumBid;
      const validatedMinimumBid = Number.isSafeInteger(minimumBid) && minimumBid >= 0 && minimumBid <= freePointLimit
        ? minimumBid
        : (!hasMinimumBid && Number.isSafeInteger(minimumBid) && minimumBid > freePointLimit
          ? freePointLimit
          : null);
      if (validatedMinimumBid === null) {
        socket.emit('toast_error', `Минимальная ставка должна быть целым числом от 0 до ${freePointLimit}.`);
        socket.emit('state_update', buildClientState(currentToken));
        return;
      }
      const playersBelowMinimum = new Set();
      if (validatedMinimumBid > 0) {
        for (const item of state.items) {
          if (item.mergedInto) continue;
          for (const [playerToken, points] of Object.entries(item.allocations)) {
            if (distributionMode === 'equal_split' && item.createdByToken === playerToken &&
                !item.isFreeSlot && !item.isSystem) continue;
            if (points > 0 && points < validatedMinimumBid) playersBelowMinimum.add(playerToken);
          }
        }
      }
      const allowFreeItemsForAll = Boolean(newSettings.allowFreeItemsForAll);
      const allowReactions = Boolean(newSettings.allowReactions);
      const spinDuration = state.settings.spinDuration;

      if (state.phase === 'POOL' && maxPoints < state.settings.maxPoints) {
        for (const pToken of state.players.keys()) {
          let spent = 0;
          for (const item of state.items) spent += (item.allocations[pToken] || 0);
          if (spent > maxPoints) {
            for (const item of state.items) delete item.allocations[pToken];
            const p = state.players.get(pToken);
            if (p) p.ready = false;
          }
        }
      }

      if (state.phase === 'POOL') {
        const activePlayers = Array.from(state.players.values()).filter(player => !player.isSpectator).length;
        const opponents = Math.max(0, activePlayers - 1);
        const opponentQuota = foreignReserveMode === 'per_opponent' && opponents > 0
          ? Math.floor(foreignOnlyPoints / opponents) : 0;
        const ownLimit = foreignReserveMode === 'per_opponent'
          ? maxPoints - opponentQuota * opponents
          : maxPoints - foreignOnlyPoints;
        for (const pToken of state.players.keys()) {
          let ownSpent = state.items.filter(it => !it.mergedInto && it.createdByToken === pToken)
            .reduce((sum, it) => sum + (it.allocations[pToken] || 0), 0);
          let changed = false;
          for (const item of state.items) {
            if (ownSpent <= ownLimit) break;
            if (item.mergedInto || item.createdByToken !== pToken) continue;
            const current = item.allocations[pToken] || 0;
            const reduction = Math.min(current, ownSpent - ownLimit);
            if (reduction) {
              if (current === reduction) delete item.allocations[pToken];
              else item.allocations[pToken] = current - reduction;
              ownSpent -= reduction;
              changed = true;
            }
          }
          if (changed) state.players.get(pToken).ready = false;
        }
      }
      state.settings = {
        maxPoints,
        maxItems,
        distributionMode,
        keepZeroItems,
        zeroItemWeight,
        minimumBid: validatedMinimumBid,
        spinDuration,
        restrictOwnPoints,
        foreignOnlyPoints,
        foreignReserveMode,
        freePointsBudget,
        allowFreeItemsForAll,
        allowReactions
      };
      if (distributionMode === 'equal_split') {
        for (const token of state.players.keys()) redistributeOwnItems(token);
      }
      const affectedPlayers = playersBelowMinimum;
      if (validatedMinimumBid > 0) {
        for (const item of state.items) {
          if (item.mergedInto) continue;
          for (const [playerToken, points] of Object.entries(item.allocations)) {
            if (distributionMode === 'equal_split' && item.createdByToken === playerToken &&
                !item.isFreeSlot && !item.isSystem) continue;
            if (points > 0 && points < validatedMinimumBid) {
              delete item.allocations[playerToken];
              affectedPlayers.add(playerToken);
            }
          }
        }
      }
      for (const playerToken of affectedPlayers) {
        const affected = state.players.get(playerToken);
        if (!affected) continue;
        affected.ready = false;
        if (affected.socketId) {
          io.to(affected.socketId).emit(
            'toast_error',
            `Ставки ниже нового минимума (${validatedMinimumBid} очк.) удалены. Проверьте пул и отметьте готовность снова.`
          );
        }
      }
      reconcilePerOpponentBids();
      broadcastState();
    });

    socket.on('toggle_reaction', (payload = {}) => {
      if (!payload || typeof payload !== 'object') return;
      const { itemId, type } = payload;
      const player = state.players.get(currentToken);
      if (state.phase !== 'POOL' || !state.settings.allowReactions || !player) return;
      if (type !== 'up' && type !== 'down') return;

      const item = state.items.find(candidate => candidate.id === itemId && !candidate.mergedInto);
      if (!item || item.createdByToken === currentToken) return;

      if (!item.reactions) item.reactions = {};
      if (item.reactions[currentToken] === type) delete item.reactions[currentToken];
      else item.reactions[currentToken] = type;
      broadcastState();
    });

    // Ведущий меняет время непосредственно у колеса
    socket.on('update_spin_duration', ({ duration }) => {
      const player = state.players.get(currentToken);
      if (!player || player.socketId !== socket.id || !player.isHost ||
          state.phase !== 'REVEAL' || state.wheel.isSpinning) return;
      const n = Number(duration);
      if (!Number.isFinite(n)) return;
      state.settings.spinDuration = Math.max(2, Math.min(500, Math.round(n * 2) / 2));
      broadcastState();
    });

    // Добавление варианта в общий пул (обычное или вне лимита + ДОП)
    socket.on('add_item', ({ title, isFreeSlot } = {}) => {
      const player = state.players.get(currentToken);
      if (!player || player.isSpectator || state.phase !== 'POOL') return;

      const wantsFreeSlot = Boolean(isFreeSlot);
      const canAddFreeSlot = Boolean(player.isHost || state.settings.allowFreeItemsForAll);

      // Обычный игрок не может добавлять лоты, когда нажал «Готов»
      // (но Хост может добавить + ДОП из админ-панели даже будучи готовым)
      if (player.ready && !(player.isHost && wantsFreeSlot)) return;

      const cleanTitle = (title || '').trim().slice(0, 80);
      if (!cleanTitle) return;

      if (wantsFreeSlot) {
        if (!canAddFreeSlot) {
          socket.emit('toast_error', 'Добавление вариантов вне лимита (+ ДОП) сейчас доступно только Хосту.');
          return;
        }
      } else {
        const myItemsCount = state.items.filter(
          it => it.createdByToken === currentToken && !it.mergedInto && !it.isFreeSlot
        ).length;
        if (myItemsCount >= state.settings.maxItems) {
          socket.emit('toast_error', `Лимит вариантов (${state.settings.maxItems} шт.) исчерпан.`);
          return;
        }
      }

      const existing = state.items.find(it => !it.mergedInto && normalizeItemTitle(it.title) === normalizeItemTitle(cleanTitle));
      if (existing) {
        socket.emit('toast_error', 'Такой вариант уже есть в общем списке!');
        return;
      }

      state.items.push({
        id: generateId(),
        title: cleanTitle,
        createdByToken: currentToken,
        createdByName: player.name,
        isFreeSlot: wantsFreeSlot,
        allocations: {},
        reactions: {},
        originalAllocations: null,
        eliminated: false,
        mergedInto: null
      });

      redistributeOwnItems(currentToken);

      broadcastState();
      socket.emit('item_added');
    });

    socket.on('import_pool_items', ({ items } = {}) => {
      const player = state.players.get(currentToken);
      if (!player || player.isSpectator || state.phase !== 'POOL') return;

      const result = importPoolItems(items, currentToken, player);
      if (result.added > 0) redistributeOwnItems(currentToken);
      if (result.added > 0) player.ready = false;
      socket.emit('pool_import_result', result);
      broadcastState();
    });

    // Удаление варианта (разрешено автору варианта ИЛИ Хосту даже для чужих вариантов)
    socket.on('delete_item', ({ itemId }) => {
      const player = state.players.get(currentToken);
      if (!player || player.isSpectator || state.phase !== 'POOL') return;

      const idx = state.items.findIndex(it => it.id === itemId && !it.mergedInto);
      if (idx === -1) return;

      const targetItem = state.items[idx];
      const isOwner = targetItem.createdByToken === currentToken;
      const isHost = Boolean(player.isHost);

      if (!isHost && (!isOwner || player.ready)) return;
      state.items.splice(idx, 1);
      redistributeOwnItems(targetItem.createdByToken);
      for (const [token, points] of Object.entries(targetItem.allocations)) {
        const bidder = state.players.get(token);
        if (!bidder || points <= 0) continue;
        const wasReady = bidder.ready;
        bidder.ready = false;
        const redistributed = state.settings.distributionMode === 'equal_split' &&
          token === targetItem.createdByToken && !targetItem.isFreeSlot && !targetItem.isSystem &&
          state.items.some(it => it.createdByToken === token && !it.isFreeSlot && !it.isSystem);
        const refund = redistributed ? 'Очки распределены заново.' : `Возвращено ${points} очк.`;
        const message = `Вариант «${targetItem.title}» удалён. ${refund}${wasReady ? ' Готовность снята.' : ''}`;
        if (bidder.online) io.to(bidder.socketId).emit('notice', message);
        else (bidder.pendingRefunds ??= []).push(message);
      }
      broadcastState();
    });

    // Изменение тайной ставки очков на конкретный вариант
    socket.on('set_points', ({ itemId, points }) => {
      const player = state.players.get(currentToken);
      if (!player || player.isSpectator || state.phase !== 'POOL' || player.ready) return;

      const item = state.items.find(it => it.id === itemId && !it.mergedInto);
      if (!item) return;
      if (state.settings.distributionMode === 'equal_split' && item.createdByToken === currentToken &&
          !item.isFreeSlot && !item.isSystem) return;

      const desired = Math.max(0, parseInt(points, 10) || 0);
      const minimumBid = Number.isSafeInteger(state.settings.minimumBid) ? state.settings.minimumBid : 0;
      const rejectBid = message => {
        socket.emit('toast_error', message);
        socket.emit('state_update', buildClientState(currentToken));
      };
      if (desired > 0 && desired < minimumBid) {
        rejectBid(`Минимальная ставка — ${minimumBid} очк. Поставьте 0, чтобы оставить вариант без ставки или снять ставку.`);
        return;
      }
      const commitBid = allowed => {
        const cleared = allowed === 0 && item.allocations[currentToken] > 0 && !state.items.some(other =>
          other !== item && !other.mergedInto && other.allocations[currentToken] > 0);
        if (allowed === 0) delete item.allocations[currentToken];
        else item.allocations[currentToken] = allowed;
        broadcastState(cleared ? 'stakesCleared' : undefined);
      };
      if (state.settings.foreignReserveMode === 'per_opponent') {
        const usage = getPerOpponentUsage(currentToken);
        const { quotaPerOpponent, effectiveFreePoints } = getReserveAllocation();
        const oldPoints = Number(item.allocations[currentToken]) || 0;
        let freeSpent = getPerOpponentFreeSpent(currentToken) - (item.createdByToken === currentToken ? oldPoints : Math.max(0, oldPoints - quotaPerOpponent));
        if (item.createdByToken === currentToken) freeSpent += desired;
        else {
          const authorTotal = (usage.byAuthor.get(item.createdByToken) || 0) - oldPoints + desired;
          freeSpent += Math.max(0, authorTotal - quotaPerOpponent);
        }
        if (freeSpent > effectiveFreePoints) {
          rejectBid('Недостаточно свободных очков для этой ставки. Уменьшите ставку или измените другие ставки.');
          return;
        }
        commitBid(desired);
        return;
      }
      let spentOnOthers = 0;
      for (const it of state.items) {
        if (it.id !== itemId && !it.mergedInto) {
          spentOnOthers += (it.allocations[currentToken] || 0);
        }
      }

      const ownLimit = state.settings.maxPoints - (state.settings.restrictOwnPoints ? state.settings.foreignOnlyPoints : 0);
      const spentOnOwnOthers = item.createdByToken === currentToken
        ? state.items.filter(it => !it.mergedInto && it.id !== itemId && it.createdByToken === currentToken)
            .reduce((sum, it) => sum + (it.allocations[currentToken] || 0), 0)
        : 0;
      const allowed = Math.max(
        0,
        Math.min(
          desired,
          state.settings.maxPoints - spentOnOthers,
          item.createdByToken === currentToken ? ownLimit - spentOnOwnOthers : state.settings.maxPoints
        )
      );
      if (desired > 0 && allowed < minimumBid) {
        rejectBid(`Недостаточно свободных очков для ставки не ниже ${minimumBid}. Поставьте 0 или измените другие ставки.`);
        return;
      }
      commitBid(allowed);
    });

    // Переключение статуса «Готов»
    socket.on('toggle_ready', () => {
      const player = state.players.get(currentToken);
      if (!player || player.isSpectator || state.phase !== 'POOL') return;

      player.ready = !player.ready;
      broadcastState();
      checkAllReady();
    });

    // Слияние двух дубликатов Хостом перед запуском колеса
    socket.on('merge_items', ({ sourceId, targetId }) => {
      const player = state.players.get(currentToken);
      if (!player || !player.isHost || state.phase !== 'REVEAL') return;
      if (state.wheel.isSpinning || state.wheel.predeterminedWinnerId) return;
      if (sourceId === targetId) return;

      const source = state.items.find(it => it.id === sourceId && !it.mergedInto);
      const target = state.items.find(it => it.id === targetId && !it.mergedInto);
      if (!source || !target) return;

      source.originalAllocations = { ...source.allocations };
      source.originalBasePoints = Number(source.basePoints) || 0;
      target.basePoints = (Number(target.basePoints) || 0) + source.originalBasePoints;
      source.basePoints = 0;
      for (const [token, pts] of Object.entries(source.allocations)) {
        target.allocations[token] = (target.allocations[token] || 0) + pts;
      }
      if (source.isFreeSlot && !target.isFreeSlot) {
        // Оставляем целевому лоту его статус, ничего не ломая
      }
      source.mergedInto = target.id;
      source.allocations = {};

      broadcastState();
    });

    // Запуск очередного раунда колеса на выбывание Хостом
    socket.on('spin_wheel', () => {
      const player = state.players.get(currentToken);
      if (!player || !player.isHost || state.phase !== 'REVEAL') return;
      if (state.wheel.isSpinning) return;

      const aliveItems = getAliveWheelItems();
      if (aliveItems.length === 0) return;

      if (aliveItems.length === 1) {
        state.phase = 'FINISHED';
        state.wheel.winner = {
          id: aliveItems[0].id,
          title: aliveItems[0].title,
          totalPoints: getRawPoints(aliveItems[0])
        };
        state.wheel.awards = calculateRoundAwards(Array.from(state.players.values()), state.items, aliveItems[0].id, state.wheel.history[0]?.id, state.settings.maxPoints);
        broadcastState();
        return;
      }

      if (!state.wheel.predeterminedWinnerId || !aliveItems.some(it => it.id === state.wheel.predeterminedWinnerId)) {
        state.wheel.predeterminedWinnerId = pickPredeterminedWinner(aliveItems);
      }

      const candidates = aliveItems.filter(it => it.id !== state.wheel.predeterminedWinnerId);
      const eliminatedItem = pickEliminatedItem(candidates);

      const invWeights = aliveItems.map(it => 1 / getEffectivePoints(it));
      const totalInv = invWeights.reduce((a, b) => a + b, 0);

      let cursor = 0;
      let targetFraction = 0.5;
      const slices = aliveItems.map((it, idx) => {
        const share = invWeights[idx] / totalInv;
        const start = cursor;
        const end = cursor + share;
        cursor = end;

        if (it.id === eliminatedItem.id) {
          targetFraction = start + (0.15 + Math.random() * 0.7) * share;
        }

        return {
          id: it.id,
          title: it.title,
          totalPoints: getRawPoints(it),
          share
        };
      });

      const durationSec = state.settings.spinDuration;
      const extraSpins = Math.max(6, Math.round(durationSec * 0.85)) + Math.floor(Math.random() * 3);

      const presentationSpin = {
        slices,
        eliminatedId: eliminatedItem.id,
        eliminatedTitle: eliminatedItem.title,
        targetFraction,
        extraSpins,
        durationSec,
        startedAt: Date.now()
      };
      state.wheel.isSpinning = true;
      state.wheel.presentationSpin = presentationSpin;
      broadcastState();
      io.emit('wheel_spin', presentationSpin);

      const thisSpin = ++spinGeneration;
      pendingSpinTimer = setTimeout(() => {
        if (thisSpin !== spinGeneration) return;
        pendingSpinTimer = null;
        eliminatedItem.eliminated = true;
        state.wheel.isSpinning = false;
        state.wheel.presentationSpin = null;
        state.wheel.history.push({
          id: eliminatedItem.id,
          title: eliminatedItem.title,
          totalPoints: getRawPoints(eliminatedItem),
          roundElimShare: slices.find(slice => slice.id === eliminatedItem.id).share * 100,
          contributors: Object.entries(eliminatedItem.allocations || {})
            .filter(([, points]) => points > 0)
            .map(([token, points]) => ({ name: state.players.get(token)?.name || 'Удалённый игрок', points }))
            .sort((a, b) => b.points - a.points)
        });

        const remaining = getAliveWheelItems();
        if (remaining.length === 1) {
          state.phase = 'FINISHED';
          state.wheel.winner = {
            id: remaining[0].id,
            title: remaining[0].title,
            totalPoints: getRawPoints(remaining[0])
          };
          state.wheel.awards = calculateRoundAwards(Array.from(state.players.values()), state.items, remaining[0].id, state.wheel.history[0]?.id, state.settings.maxPoints);
        }

        broadcastState();
      }, durationSec * 1000 + 400);
    });

    // Полная очистка комнаты без остановки Node.js / Cloudflare tunnel.
    socket.on('hard_reset_auction', () => {
      const player = state.players.get(currentToken);
      if (!player || player.socketId !== socket.id || !player.isHost) return;
      spinGeneration++;
      if (pendingSpinTimer) clearTimeout(pendingSpinTimer);
      pendingSpinTimer = null;
      stopPoolCountdown();
      state.poolTimer = null;
      state.phase = 'POOL';
      state.roundId = generateId();
      state.revealReason = null;
      state.settings = { ...DEFAULT_SETTINGS };
      state.roomTitle = '';
      state.hostToken = null;
      state.players.clear();
      state.items = [];
      state.wheel = { predeterminedWinnerId: null, isSpinning: false, history: [], winner: null, awards: null };
      for (const sock of io.sockets.sockets.values()) sock.data.clearSession?.();
      lastLobbySnapshot = null;
      io.emit('auction_hard_reset');
      for (const sock of io.sockets.sockets.values()) {
        if (!stageScreens.has(sock)) lobby.add(sock);
        sock.emit('state_update', stageScreens.has(sock) ? buildStageState() : lobbySnapshot());
      }
    });

    // Сброс аукциона для новой игры Хостом
    socket.on('reset_auction', ({ clearItems } = {}) => {
      const player = state.players.get(currentToken);
      if (!player || !player.isHost || state.wheel.isSpinning) return;

      state.phase = 'POOL';
      state.roundId = generateId();
      state.revealReason = null;
      state.wheel = {
        predeterminedWinnerId: null,
        isSpinning: false,
        history: [],
        winner: null,
        awards: null
      };

      for (const p of state.players.values()) {
        p.ready = false;
        delete p.pendingRefunds;
      }

      if (clearItems) {
        state.items = [];
      } else {
        state.items = state.items.filter(it => !it.mergedInto).map(it => ({
          ...it,
          basePoints: 0,
          allocations: {},
          reactions: {},
          originalAllocations: null,
          eliminated: false,
          mergedInto: null
        }));
      }

      if (state.poolTimer) startPoolTimer(state.poolTimer.duration);
      broadcastState();
    });

    socket.on('disconnect', () => {
      lobby.delete(socket);
      if (currentToken && state.players.has(currentToken)) {
        const player = state.players.get(currentToken);
        if (player.socketId !== socket.id) return;
        player.online = false;
        player.offlineSince = Date.now();
        broadcastState();
      }
    });
  });
}

module.exports = { registerSocketHandlers };
