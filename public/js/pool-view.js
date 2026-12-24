export function budgetSummary(state, override = null) {
  const maxPoints = Number(state.settings.maxPoints) || 0;
  const mode = state.settings.foreignReserveMode;
  const totalReserve = state.settings.restrictOwnPoints && mode === 'total'
    ? Math.max(0, Number(state.settings.foreignOnlyPoints) || 0)
    : 0;
  const equalSplit = state.settings.distributionMode === 'equal_split';
  const ownItems = state.items.filter(item => item.isOwn && !item.isFreeSlot && !item.isSystem);
  const perItemBudget = ownItems.length
    ? Number(ownItems[0].myPoints) || 0
    : 0;
  let ownSpent = 0;
  let foreignSpent = 0;
  const spentByAuthor = new Map();

  for (const item of state.items) {
    const points = override?.itemId === item.id ? override.points : Number(item.myPoints) || 0;
    if (item.isOwn) {
      ownSpent += points;
    } else {
      foreignSpent += points;
      const author = item.authorKey || item.id;
      spentByAuthor.set(author, (spentByAuthor.get(author) || 0) + points);
    }
  }

  const remaining = Math.max(0, maxPoints - ownSpent - foreignSpent);
  let freeRemaining = remaining;
  let foreignRemaining = 0;
  if (mode === 'per_opponent') {
    const quota = Math.max(0, Number(state.quotaPerOpponent) || 0);
    const reserveUsed = [...spentByAuthor.values()].reduce((sum, spent) => sum + Math.min(quota, spent), 0);
    const freeSpent = ownSpent + [...spentByAuthor.values()].reduce((sum, spent) => sum + Math.max(0, spent - quota), 0);
    freeRemaining = Math.max(0, (Number(state.effectiveFreePoints) || 0) - freeSpent);
    foreignRemaining = Math.max(0, (Number(state.opponentsCount) || 0) * quota - reserveUsed);
  } else if (totalReserve > 0) {
    const freeBudget = Math.max(0, maxPoints - totalReserve);
    freeRemaining = Math.max(0, freeBudget - ownSpent - Math.max(0, foreignSpent - totalReserve));
    foreignRemaining = Math.max(0, totalReserve - foreignSpent);
  }

  const reserved = mode === 'per_opponent' ? state.quotaPerOpponent * state.opponentsCount : totalReserve;
  const showReserve = !equalSplit && reserved > 0;
  return { maxPoints, mode, reserved, remaining, freeRemaining, foreignRemaining, equalSplit, perItemBudget, showReserve };
}

export function filterPool(items, selected, isSpectator) {
  const filter = isSpectator && selected === 'bids' ? 'all' : selected;
  const counts = { all: items.length, own: 0, others: 0, bids: 0 };
  const visibleItems = items.filter(item => {
    const owner = item.isOwn ? 'own' : 'others';
    counts[owner]++;
    if (item.myPoints > 0) counts.bids++;
    return filter === 'all' || filter === owner || (filter === 'bids' && item.myPoints > 0);
  });
  return { filter, counts, visibleItems };
}
