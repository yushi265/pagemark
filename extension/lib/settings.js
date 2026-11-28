import { DEFAULT_VISIT_GAP_DAYS, isValidVisitGapDays } from './visit-gap.js';
import { cleanHost, cleanHideHosts, hidesOnHost } from './link-dim.js';

export const SETTINGS_KEY = 'settings';

export const BACKUP_INTERVAL_CHOICES = [6, 12, 24, 72, 168];

export const TOOLBAR_CHOICES = ['sidepanel', 'popup'];

export const DEFAULT_SETTINGS = Object.freeze({
  backupIntervalHours: 24,
  backupKeep: 7,
  toolbarOpens: 'sidepanel',
  visitGapDays: DEFAULT_VISIT_GAP_DAYS,
  // 隠す範囲の推定は外れることがあり、どのサイトでも隠すと×と関係のない項目まで消えるので、サイトごとに選んでもらう。
  hideDismissedHosts: Object.freeze([]),
});


export function sanitizeSettings(input) {
  const s = { ...DEFAULT_SETTINGS };
  const hours = Number(input?.backupIntervalHours);
  if (BACKUP_INTERVAL_CHOICES.includes(hours)) s.backupIntervalHours = hours;
  const keep = Number(input?.backupKeep);
  if (Number.isInteger(keep) && keep >= 1 && keep <= 100) s.backupKeep = keep;
  if (TOOLBAR_CHOICES.includes(input?.toolbarOpens)) s.toolbarOpens = input.toolbarOpens;
  // 1 つだけ直すと他の区切りとの順序が崩れうるので、組として正しくなければ組ごと既定に戻す。
  s.visitGapDays = isValidVisitGapDays(input?.visitGapDays) ? [...input.visitGapDays] : [...DEFAULT_VISIT_GAP_DAYS];
  s.hideDismissedHosts = cleanHideHosts(input?.hideDismissedHosts);
  return s;
}

export async function loadSettings(storage = chrome.storage.local) {
  const stored = await storage.get(SETTINGS_KEY);
  return sanitizeSettings(stored[SETTINGS_KEY]);
}

export async function saveSettings(settings, storage = chrome.storage.local) {
  const clean = sanitizeSettings(settings);
  await storage.set({ [SETTINGS_KEY]: clean });
  return clean;
}

export function hidesDismissedOn(settings, host) {
  return hidesOnHost(settings.hideDismissedHosts, host);
}

// 設定画面とサイドパネルが別々に保存しても互いの変更を消さないよう、保存の直前に読み直した設定へ重ねる。
export async function setHideDismissedOn(host, on, storage = chrome.storage.local) {
  const settings = await loadSettings(storage);
  const h = cleanHost(host);
  const others = settings.hideDismissedHosts.filter((x) => x !== h);
  return saveSettings({ ...settings, hideDismissedHosts: on && h ? [...others, h] : others }, storage);
}
