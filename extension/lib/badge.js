import { visitGapTier, visitOrdinal, VISIT_GAP_BADGE_COLORS } from './visit-gap.js';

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

const DISMISSED_BADGE_COLORS = { background: '#6b7280', text: '#ffffff' };
const VIDEO_BADGE_COLORS = { background: '#6d28d9', text: '#ffffff' };

// ×は「もう見ない」と自分で決めた印なので、動画や前回からの間隔より先に判定する。
// 動画は ▶ の文字でも分かるので、地の色は前回からの間隔を優先し、間隔の無い初めてのページでだけ紫にする。
function badgeColors({ dismissed, visits, videoFound, now, visitGapDays }) {
  if (dismissed) return DISMISSED_BADGE_COLORS;
  const tier = visitGapTier(visits, now, visitGapDays);
  if (tier === 'first' && videoFound) return VIDEO_BADGE_COLORS;
  return VISIT_GAP_BADGE_COLORS[tier] ?? VISIT_GAP_BADGE_COLORS.older;
}

// ブックマーク済みでも、×のページでは訪問回数や動画の数を出さずに×だけを出す。
function dismissedBadge(state) {
  const lines = ['pagemark', `×を付けたページです（${formatDate(state.dismissed.at)} に付けました）`];
  if (state.bookmark) lines.push('登録済み');
  return { saved: Boolean(state.bookmark), colors: badgeColors({ dismissed: true }), text: '×', title: lines.join('\n') };
}

// バッジは訪問回数に使っているので、保存できる動画を見つけたときは回数の前に ▶ を付けて知らせる（4 文字に収める）。
export function badgeFor(state, { now = Date.now(), visitGapDays } = {}) {
  if (!state?.supported) return { saved: false, colors: VISIT_GAP_BADGE_COLORS.older, text: '', title: 'pagemark（このページは対象外）' };
  if (state.dismissed) return dismissedBadge(state);
  const { count, lastVisitTime } = state.visits;
  const saved = Boolean(state.bookmark);
  const media = state.media ?? [];
  const savable = media.filter((m) => m.status !== 'refused').length;
  const lines = ['pagemark'];
  const ordinal = visitOrdinal(state.visits);
  lines.push(count > 0 ? `今回で ${ordinal} 回目です（前回 ${formatDateTime(lastVisitTime)}）` : '初めて見るページです');
  if (saved) lines.push('登録済み');
  if (savable > 0) lines.push(`動画が ${savable} 本見つかりました（サイドパネルから保存できます）`);
  else if (media.length > 0) lines.push('このページの動画は保存できません');
  // 初めてのページは「1」と出すより空けておくほうが、前に見たページとひと目で見分けられる。
  const visits = count > 0 ? (ordinal > 999 ? '999+' : String(ordinal)) : '';
  const colors = badgeColors({ visits: state.visits, videoFound: savable > 0, now, visitGapDays });
  return {
    saved,
    colors,
    text: savable > 0 ? `▶${ordinal > 99 ? '99+' : visits}` : visits,
    title: lines.join('\n'),
  };
}
