// Одинаковые пределы для ползунка и предупреждения перед готовностью.
export function maxBid(state, item) {
  const { settings, me } = state;
  const available = item.myPoints + me.remainingPoints;
  if (settings.foreignReserveMode === 'per_opponent') {
    const free = Math.max(0, state.effectiveFreePoints - state.effectiveFreeSpent);
    const quota = item.isOwn ? 0 : Math.max(0, state.quotaPerOpponent - item.opponentPointsUsed);
    return Math.min(available, item.myPoints + free + quota);
  }
  if (!item.isOwn || !settings.restrictOwnPoints) return available;
  const ownLimit = settings.maxPoints - settings.foreignOnlyPoints;
  return Math.max(0, Math.min(available, ownLimit - me.mySpentOwnPoints + item.myPoints));
}

export function canIncreaseBid(state) {
  if (!state.me?.remainingPoints || state.me.ready || state.me.isSpectator || state.phase !== 'POOL') return false;
  return state.items.some(item => {
    if (state.settings.distributionMode === 'equal_split' && item.isOwn && !item.isFreeSlot && !item.isSystem) return false;
    const next = Math.max(Math.floor(item.myPoints) + 1, state.settings.minimumBid || 0);
    return maxBid(state, item) >= next;
  });
}
