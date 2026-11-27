export function formatDateTime(ms) {
  return new Date(ms).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function badgeFor(state) {
  if (!state?.supported) return { saved: false, text: '', title: 'pagemark（このページは対象外）' };
  const { count, lastVisitTime } = state.visits;
  const saved = Boolean(state.bookmark);
  const lines = ['pagemark'];
  lines.push(count > 0 ? `前に ${count} 回見ています（前回 ${formatDateTime(lastVisitTime)}）` : '初めて見るページです');
  if (saved) lines.push('登録済み');
  return {
    saved,
    text: count > 0 ? (count > 999 ? '999+' : String(count)) : '',
    title: lines.join('\n'),
  };
}
