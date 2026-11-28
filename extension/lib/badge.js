export function formatDateTime(ms) {
  return new Date(ms).toLocaleString('ja-JP', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatDate(ms) {
  return new Date(ms).toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

const COLORS = { dismissed: '#6b7280', video: '#6d28d9', visits: '#b45309' };

// ×は「もう見ない」と自分で決めた印なので、訪問回数や動画より先に、ブックマーク済みでも灰色の×だけを出す。
function dismissedBadge(state) {
  const lines = ['pagemark', `×を付けたページです（${formatDate(state.dismissed.at)} に付けました）`];
  if (state.bookmark) lines.push('登録済み');
  return { saved: Boolean(state.bookmark), video: false, text: '×', color: COLORS.dismissed, title: lines.join('\n') };
}

// バッジは訪問回数に使っているので、保存できる動画を見つけたときは回数の前に ▶ を付けて知らせる（4 文字に収める）。
export function badgeFor(state) {
  if (!state?.supported) return { saved: false, text: '', color: COLORS.visits, title: 'pagemark（このページは対象外）' };
  if (state.dismissed) return dismissedBadge(state);
  const { count, lastVisitTime } = state.visits;
  const saved = Boolean(state.bookmark);
  const media = state.media ?? [];
  const savable = media.filter((m) => m.status !== 'refused').length;
  const lines = ['pagemark'];
  lines.push(count > 0 ? `前に ${count} 回見ています（前回 ${formatDateTime(lastVisitTime)}）` : '初めて見るページです');
  if (saved) lines.push('登録済み');
  if (savable > 0) lines.push(`動画が ${savable} 本見つかりました（サイドパネルから保存できます）`);
  else if (media.length > 0) lines.push('このページの動画は保存できません');
  const visits = count > 0 ? (count > 999 ? '999+' : String(count)) : '';
  return {
    saved,
    video: savable > 0,
    color: savable > 0 ? COLORS.video : COLORS.visits,
    text: savable > 0 ? `▶${count > 99 ? '99+' : visits}` : visits,
    title: lines.join('\n'),
  };
}
