export function updateOfflineTimes(container) {
  for (const label of container.querySelectorAll('[data-offline-since]')) {
    const seconds = Math.floor((Date.now() - Number(label.dataset.offlineSince)) / 1000);
    const minutes = Math.floor(seconds / 60);
    const elapsed = minutes + ':' + String(seconds % 60).padStart(2, '0');
    label.textContent = seconds < 60 ? 'Нет связи' : 'Нет связи · ' + elapsed;
  }
}
