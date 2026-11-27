import { describe, it, expect } from 'vitest';
import { planPrune, pruneBackups, runBackup, backupFilename, nextBackupDelayMinutes, BACKUP_STATE_KEY } from '../../extension/lib/backup.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../../extension/lib/settings.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key) => (key in data ? { [key]: data[key] } : {}),
    set: async (obj) => Object.assign(data, obj),
  };
}

function fakeDownloads({ failDownload = null, interrupt = false } = {}) {
  const calls = { download: [], removeFile: [], erase: [] };
  const listeners = new Set();
  let nextId = 100;
  const items = new Map();
  return {
    calls,
    items,
    onChanged: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
    download: async (opts) => {
      calls.download.push(opts);
      if (failDownload) throw new Error(failDownload);
      const id = nextId++;
      items.set(id, { id, state: 'in_progress', filename: `/Users/me/Downloads/${opts.filename}` });
      setTimeout(() => {
        items.get(id).state = interrupt ? 'interrupted' : 'complete';
        if (interrupt) items.get(id).error = 'FILE_NO_SPACE';
        for (const l of listeners) l({ id, state: { current: items.get(id).state } });
      }, 5);
      return id;
    },
    search: async ({ id }) => (items.has(id) ? [{ ...items.get(id) }] : []),
    removeFile: async (id) => calls.removeFile.push(id),
    erase: async ({ id }) => calls.erase.push(id),
  };
}

const exportOf = (count = 3) => async () => ({ blob: new Blob([JSON.stringify({ format: 'pagemark' })]), count });

describe('世代管理', () => {
  it('記録のうち古いものから、残す世代数を超えた分だけ選ぶ', () => {
    const recs = [5, 1, 4, 2, 3].map((at) => ({ downloadId: at, at }));
    const { remove, keep } = planPrune(recs, 3);
    expect(remove.map((r) => r.at)).toEqual([1, 2]);
    expect(keep.map((r) => r.at)).toEqual([3, 4, 5]);
  });

  it('消すのは記録した downloadId のファイルだけ（ほかのダウンロードには触れない）', async () => {
    const downloads = fakeDownloads();
    const recs = [1, 2, 3].map((at) => ({ downloadId: 10 + at, at }));
    const result = await pruneBackups(downloads, recs, 1);
    expect(downloads.calls.removeFile).toEqual([11, 12]);
    expect(downloads.calls.erase).toEqual([11, 12]);
    expect(result.kept.map((r) => r.downloadId)).toEqual([13]);
  });

  it('ファイルがすでに消されていても記録は片付ける', async () => {
    const downloads = { ...fakeDownloads(), removeFile: async () => { throw new Error('gone'); }, erase: async () => {} };
    const result = await pruneBackups(downloads, [{ downloadId: 1, at: 1 }, { downloadId: 2, at: 2 }], 1);
    expect(result.kept.map((r) => r.downloadId)).toEqual([2]);
    expect(result.removed.map((r) => r.downloadId)).toEqual([1]);
  });
});

describe('runBackup', () => {
  const settings = { backupIntervalHours: 24, backupKeep: 2 };

  it('pagemark-backup/ に保存し、成功を記録して、残す世代を超えた自分の分だけ消す', async () => {
    const downloads = fakeDownloads();
    const storage = fakeStorage();
    let t = Date.UTC(2026, 10, 28, 0, 0, 0);
    for (let i = 0; i < 3; i++) {
      const result = await runBackup({ createExport: exportOf(), downloads, storage, settings, now: () => t });
      expect(result.ok).toBe(true);
      t += 3600_000;
    }
    expect(downloads.calls.download[0].filename).toMatch(/^pagemark-backup\/pagemark-\d{8}-\d{6}\.json$/);
    expect(downloads.calls.download[0].url).toMatch(/^data:application\/json;base64,/);
    expect(downloads.calls.removeFile).toEqual([100]);
    const state = storage.data[BACKUP_STATE_KEY];
    expect(state.records.map((r) => r.downloadId)).toEqual([101, 102]);
    expect(state.lastSuccessAt).toBe(t - 3600_000);
    expect(state.lastError).toBeNull();
  });

  it('失敗は日時と理由を記録し、前回の成功と記録は残す', async () => {
    const storage = fakeStorage({
      [BACKUP_STATE_KEY]: { records: [{ downloadId: 7, at: 1 }], lastSuccessAt: 1, lastError: null },
    });
    const result = await runBackup({ createExport: exportOf(), downloads: fakeDownloads({ failDownload: 'Invalid filename' }), storage, settings, now: () => 500 });
    expect(result).toEqual({ ok: false, error: 'Invalid filename' });
    const state = storage.data[BACKUP_STATE_KEY];
    expect(state.lastError).toEqual({ at: 500, message: 'Invalid filename' });
    expect(state.lastSuccessAt).toBe(1);
    expect(state.records).toEqual([{ downloadId: 7, at: 1 }]);
  });

  it('保存が中断されたら失敗として理由を残す', async () => {
    const storage = fakeStorage();
    const result = await runBackup({ createExport: exportOf(), downloads: fakeDownloads({ interrupt: true }), storage, settings, now: () => 9 });
    expect(result.ok).toBe(false);
    expect(storage.data[BACKUP_STATE_KEY].lastError.message).toContain('FILE_NO_SPACE');
    expect(storage.data[BACKUP_STATE_KEY].records).toEqual([]);
  });

  it('書き出しの作成で失敗しても記録する', async () => {
    const storage = fakeStorage();
    const result = await runBackup({ createExport: async () => { throw new Error('db closed'); }, downloads: fakeDownloads(), storage, settings, now: () => 3 });
    expect(result).toEqual({ ok: false, error: 'db closed' });
  });
});

describe('予定と設定', () => {
  it('前回の成功から頻度ぶん後に次を予定し、未実施ならすぐ行う', () => {
    const s = { backupIntervalHours: 24, backupKeep: 7 };
    expect(nextBackupDelayMinutes(null, s, 0)).toBe(1);
    expect(nextBackupDelayMinutes({ lastSuccessAt: 0 }, s, 60 * 60_000)).toBe(23 * 60);
    expect(nextBackupDelayMinutes({ lastSuccessAt: 0 }, s, 48 * 3600_000)).toBe(1);
  });

  it('設定は既定値（1 日 1 回、7 世代）で、範囲外の値は既定に戻す', () => {
    expect(DEFAULT_SETTINGS).toEqual({ backupIntervalHours: 24, backupKeep: 7 });
    expect(sanitizeSettings({ backupIntervalHours: 5, backupKeep: 0 })).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ backupIntervalHours: 168, backupKeep: 30 })).toEqual({ backupIntervalHours: 168, backupKeep: 30 });
  });

  it('ファイル名は日時入り', () => {
    expect(backupFilename(new Date(2026, 10, 28, 9, 5, 7).getTime())).toBe('pagemark-backup/pagemark-20261128-090507.json');
  });
});
