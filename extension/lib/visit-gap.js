export const DEFAULT_VISIT_GAP_DAYS = Object.freeze([7, 30, 90]);
export const VISIT_GAP_MAX_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;

// 区切りは「青まで・緑まで・黄まで」の日数で、短い順に並んでいなければ色の帯が逆転して意味をなさない。
export function isValidVisitGapDays(days) {
  return (
    Array.isArray(days) &&
    days.length === DEFAULT_VISIT_GAP_DAYS.length &&
    days.every((d, i) => Number.isInteger(d) && d >= 1 && d <= VISIT_GAP_MAX_DAYS && (i === 0 || d > days[i - 1]))
  );
}

// 24 時間で割ると、昨夜 23 時に見たページを今朝開いたときに「今日見た」になってしまうので、暦の日付の差で数える。
export function calendarDaysBetween(from, to) {
  const start = new Date(from);
  const end = new Date(to);
  const startDay = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endDay = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.max(0, Math.round((endDay - startDay) / DAY_MS));
}

export const VISIT_GAP_TIERS = ['first', 'today', 'week', 'month', 'quarter', 'older'];

export function visitGapTier(visits, now, gapDays = DEFAULT_VISIT_GAP_DAYS) {
  if (!visits || visits.count === 0 || typeof visits.lastVisitTime !== 'number') return 'first';
  const days = calendarDaysBetween(visits.lastVisitTime, now);
  if (days === 0) return 'today';
  const [week, month, quarter] = isValidVisitGapDays(gapDays) ? gapDays : DEFAULT_VISIT_GAP_DAYS;
  if (days <= week) return 'week';
  if (days <= month) return 'month';
  if (days <= quarter) return 'quarter';
  return 'older';
}

// 黄の地に白い文字は読めないので、文字色も帯ごとに決める（どれも WCAG のコントラスト比 4.5 以上）。
export const VISIT_GAP_BADGE_COLORS = Object.freeze({
  today: { background: '#1e3a8a', text: '#ffffff' },
  week: { background: '#2563eb', text: '#ffffff' },
  month: { background: '#15803d', text: '#ffffff' },
  quarter: { background: '#facc15', text: '#1f2328' },
  older: { background: '#4b5563', text: '#ffffff' },
});

const halfStep = (n) => Math.floor(n * 2) / 2;
const withHalf = (n, unit) => `${Math.floor(n)}${unit}${n % 1 ? '半' : ''}`;

// バッジの数字とサイドパネルの「○回目」がずれないよう、どちらも今回の訪問を含めた回数で表す。
export function visitOrdinal(visits) {
  return visits.count + 1;
}

export function describeVisitGap(visits, now) {
  if (!visits || visits.count === 0 || typeof visits.lastVisitTime !== 'number') return '初めて';
  const days = calendarDaysBetween(visits.lastVisitTime, now);
  if (days === 0) return `今日見た（${visitOrdinal(visits)}回目）`;
  if (days === 1) return '昨日見た';
  if (days < 14) return `${days}日前に見た`;
  if (days < 30) return `${Math.floor(days / 7)}週間前に見た`;
  if (days < 365) {
    const months = (days * 12) / 365;
    if (months < 6) return `${withHalf(Math.max(1, halfStep(months)), 'か月')}前に見た`;
    if (months < 9) return '半年ぶり';
    return `${Math.floor(months)}か月ぶり`;
  }
  const years = days / 365;
  return `${withHalf(years < 2 ? halfStep(years) : Math.floor(years), '年')}ぶり`;
}
