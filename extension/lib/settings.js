export const SETTINGS_KEY = 'settings';

export const BACKUP_INTERVAL_CHOICES = [6, 12, 24, 72, 168];

export const TOOLBAR_CHOICES = ['sidepanel', 'popup'];

export const DEFAULT_SETTINGS = Object.freeze({
  backupIntervalHours: 24,
  backupKeep: 7,
  toolbarOpens: 'sidepanel',
});

export function sanitizeSettings(input) {
  const s = { ...DEFAULT_SETTINGS };
  const hours = Number(input?.backupIntervalHours);
  if (BACKUP_INTERVAL_CHOICES.includes(hours)) s.backupIntervalHours = hours;
  const keep = Number(input?.backupKeep);
  if (Number.isInteger(keep) && keep >= 1 && keep <= 100) s.backupKeep = keep;
  if (TOOLBAR_CHOICES.includes(input?.toolbarOpens)) s.toolbarOpens = input.toolbarOpens;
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
