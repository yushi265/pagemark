import { describe, it, expect } from 'vitest';
import { planPrune, pruneBackups, runBackup, finalizeBackup, backupFilename, nextBackupDelayMinutes, BACKUP_STATE_KEY } from '../../extension/lib/backup.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '../../extension/lib/settings.js';

function fakeStorage(initial = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key) => (key in data ? { [key]: data[key] } : {}),
    set: async (obj) => Object.assign(data, obj),
  };
}

function fakeDownloads({ failDownload = null, interrupt = false, manual = false } = {}) {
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
      items.set(id, { id, state: 'in_progress', filename: `/Users/me/Downloads/${opts.filename}`, byExtensionId: 'EXT', startTime: `s${id}`, exists: true });
      if (manual) return id;
      setTimeout(() => {
        items.get(id).state = interrupt ? 'interrupted' : 'complete';
        if (interrupt) items.get(id).error = 'FILE_NO_SPACE';
        for (const l of listeners) l({ id, state: { current: items.get(id).state } });
      }, 5);
      return id;
    },
    search: async ({ id }) => (items.has(id) ? [{ ...items.get(id) }] : []),
    removeFile: async (id) => calls.removeFile.push(id),
    erase: async ({ id }) => {
      calls.erase.push(id);
      items.delete(id);
    },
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

  const EXT = 'jnjoeeepffdlghfmjioipjndhpnkphgm';
  const rec = (id, at) => ({ downloadId: id, at, filename: `/dl/pagemark-backup/b${id}.json`, startTime: `t${id}` });
  const item = (r, extra = {}) => ({ id: r.downloadId, byExtensionId: EXT, filename: r.filename, startTime: r.startTime, exists: true, ...extra });

  function prunable(itemsById, { removeFails = false } = {}) {
    const calls = { removeFile: [], erase: [] };
    return {
      calls,
      search: async ({ id }) => (itemsById[id] ? [itemsById[id]] : []),
      removeFile: async (id) => {
        if (removeFails) throw new Error('locked');
        calls.removeFile.push(id);
      },
      erase: async ({ id }) => calls.erase.push(id),
    };
  }

  it('消すのは記録した自分のバックアップだけ', async () => {
    const recs = [rec(11, 1), rec(12, 2), rec(13, 3)];
    const downloads = prunable(Object.fromEntries(recs.map((r) => [r.downloadId, item(r)])));
    const result = await pruneBackups(downloads, recs, 1, EXT);
    expect(downloads.calls.removeFile).toEqual([11, 12]);
    expect(downloads.calls.erase).toEqual([11, 12]);
    expect(result.kept.map((r) => r.downloadId)).toEqual([13]);
  });

  it('履歴の消去で downloadId が再利用され別のファイルを指していたら、ファイルには触れず記録だけ捨てる', async () => {
    const old = rec(1, 1);
    const downloads = prunable({
      1: { id: 1, byExtensionId: undefined, filename: '/dl/大事な資料.pdf', startTime: 'later', exists: true },
      2: item(rec(2, 2)),
    });
    const result = await pruneBackups(downloads, [old, rec(2, 2)], 1, EXT);
    expect(downloads.calls.removeFile).toEqual([]);
    expect(downloads.calls.erase).toEqual([]);
    expect(result.forgotten).toEqual([old]);
    expect(result.kept.map((r) => r.downloadId)).toEqual([2]);
  });

  it('同じ拡張の新しいバックアップが古い ID を再利用していても、開始時刻が違えば消さない', async () => {
    const old = rec(1, 1);
    const downloads = prunable({ 1: item(old, { startTime: 'newer', filename: '/dl/pagemark-backup/new.json' }) });
    await pruneBackups(downloads, [old, rec(2, 2)], 1, EXT);
    expect(downloads.calls.removeFile).toEqual([]);
  });

  it('消せなかったファイル（ロック中など）の記録は次回に再試行するため残す', async () => {
    const old = rec(1, 1);
    const downloads = prunable({ 1: item(old), 2: item(rec(2, 2)) }, { removeFails: true });
    const result = await pruneBackups(downloads, [old, rec(2, 2)], 1, EXT);
    expect(result.kept.map((r) => r.downloadId)).toEqual([1, 2]);
    expect(downloads.calls.erase).toEqual([]);
  });

  it('利用者がすでに消したファイルは記録を片付ける', async () => {
    const old = rec(1, 1);
    const downloads = prunable({ 1: item(old, { exists: false }), 2: item(rec(2, 2)) });
    const result = await pruneBackups(downloads, [old, rec(2, 2)], 1, EXT);
    expect(downloads.calls.removeFile).toEqual([]);
    expect(result.forgotten).toEqual([old]);
    expect(result.kept.map((r) => r.downloadId)).toEqual([2]);
  });

  it('新しい世代を手で消していたら、それを数えずに古い復元点を残す', async () => {
    const a = rec(1, 1);
    const b = rec(2, 2);
    const c = rec(3, 3);
    const downloads = prunable({ 1: item(a), 2: item(b, { exists: false }), 3: item(c) });
    const result = await pruneBackups(downloads, [a, b, c], 2, EXT);
    expect(downloads.calls.removeFile).toEqual([]);
    expect(result.kept.map((r) => r.downloadId)).toEqual([1, 3]);
  });
});

describe('runBackup', () => {
  const settings = { backupIntervalHours: 24, backupKeep: 2 };

  it('pagemark-backup/ に保存し、成功を記録して、残す世代を超えた自分の分だけ消す', async () => {
    const downloads = fakeDownloads();
    const storage = fakeStorage();
    let t = Date.UTC(2026, 10, 28, 0, 0, 0);
    for (let i = 0; i < 3; i++) {
      const result = await runBackup({ createExport: exportOf(), downloads, storage, settings, extensionId: 'EXT', now: () => t });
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

  it('保存の完了を待つ間に Service Worker が止まっても、後から届いた完了で記録を確定する', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage();
    const deps = { createExport: exportOf(5), downloads, storage, settings, extensionId: 'EXT', now: () => 42, downloadTimeoutMs: 20 };
    const first = await runBackup(deps);
    expect(first).toMatchObject({ ok: false, pending: true });
    expect(storage.data[BACKUP_STATE_KEY].pendings).toEqual([{ downloadId: 100, at: 42, count: 5, startTime: 's100' }]);
    expect(storage.data[BACKUP_STATE_KEY].lastSuccessAt).toBeNull();
    expect(storage.data[BACKUP_STATE_KEY].lastError.message).toContain('保存がまだ終わっていません');

    downloads.items.get(100).state = 'complete';
    const settled = await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 100);
    expect(settled).toMatchObject({ ok: true, count: 5 });
    const state = storage.data[BACKUP_STATE_KEY];
    expect(state.pendings).toEqual([]);
    expect(state.lastSuccessAt).toBe(42);
    expect(state.lastError).toBeNull();
    expect(state.records).toEqual([{ downloadId: 100, filename: expect.stringContaining('pagemark-backup/'), startTime: 's100', at: 42, count: 5 }]);
    expect(await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 100)).toBeNull();
  });

  it('確定前に ID が別のダウンロードに再利用されていたら、成功として記録しない', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage();
    const deps = { createExport: exportOf(), downloads, storage, settings, extensionId: 'EXT', now: () => 7, downloadTimeoutMs: 10 };
    await runBackup(deps);
    downloads.items.set(100, { id: 100, state: 'complete', filename: '/dl/other.pdf', byExtensionId: undefined, startTime: 'other', exists: true });
    const result = await finalizeBackup(deps, 100);
    expect(result.ok).toBe(false);
    expect(storage.data[BACKUP_STATE_KEY].records).toEqual([]);
    expect(storage.data[BACKUP_STATE_KEY].lastSuccessAt).toBeNull();
  });

  it('前の保存が終わる前に次を始めても、両方の完了を記録して世代管理に載せる', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage();
    let t = 1;
    const deps = { createExport: exportOf(), downloads, storage, settings, extensionId: 'EXT', now: () => t, downloadTimeoutMs: 10 };
    await runBackup(deps);
    t = 2;
    await runBackup(deps);
    for (const id of [100, 101]) downloads.items.get(id).state = 'complete';
    await finalizeBackup(deps, 100);
    await finalizeBackup(deps, 101);
    expect(storage.data[BACKUP_STATE_KEY].records.map((r) => r.downloadId)).toEqual([100, 101]);
    expect(storage.data[BACKUP_STATE_KEY].lastSuccessAt).toBe(2);
  });

  it('並行して確定・開始しても、互いの保留や記録を上書きしない', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage();
    let t = 1;
    const deps = { createExport: exportOf(), downloads, storage, settings: { backupIntervalHours: 24, backupKeep: 10 }, extensionId: 'EXT', now: () => t, downloadTimeoutMs: 10 };
    await runBackup(deps);
    downloads.items.get(100).state = 'complete';
    t = 2;
    const [, second] = await Promise.all([finalizeBackup(deps, 100), runBackup(deps)]);
    expect(second.pending).toBe(true);
    const state = storage.data[BACKUP_STATE_KEY];
    expect(state.records.map((r) => r.downloadId)).toEqual([100]);
    expect(state.pendings.map((p) => p.downloadId)).toEqual([101]);
  });

  it('古い保留が後から終わっても、新しい失敗の表示は消さない', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage();
    let t = 1;
    const deps = { createExport: exportOf(), downloads, storage, settings, extensionId: 'EXT', now: () => t, downloadTimeoutMs: 10 };
    await runBackup(deps);
    t = 5;
    await runBackup({ ...deps, createExport: async () => { throw new Error('export failed'); } });
    downloads.items.get(100).state = 'complete';
    await finalizeBackup(deps, 100);
    const state = storage.data[BACKUP_STATE_KEY];
    expect(state.lastSuccessAt).toBe(1);
    expect(state.lastError).toEqual({ at: 5, message: 'export failed' });
  });

  it('古い保留が後から中断しても、新しい失敗の理由を上書きしない', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage({
      [BACKUP_STATE_KEY]: { records: [], pendings: [{ downloadId: 100, at: 1, count: 1, startTime: 's100' }], lastError: { at: 5, message: '新しい失敗' } },
    });
    downloads.items.set(100, { id: 100, state: 'interrupted', error: 'NETWORK_FAILED', byExtensionId: 'EXT', startTime: 's100' });
    await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 100);
    expect(storage.data[BACKUP_STATE_KEY].lastError).toEqual({ at: 5, message: '新しい失敗' });
  });

  it('新しい成功より古い保留が中断しても、再試行の対象にしない', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage({ [BACKUP_STATE_KEY]: { records: [], pendings: [{ downloadId: 100, at: 1, count: 1, startTime: 's100' }], lastSuccessAt: 9 } });
    downloads.items.set(100, { id: 100, state: 'interrupted', error: 'NETWORK_FAILED', byExtensionId: 'EXT', startTime: 's100' });
    const result = await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 100);
    expect(result).toMatchObject({ ok: false, current: false });
  });

  it('ダウンロード履歴から消えた保留は、記録せずに片付けて理由を残す', async () => {
    const downloads = fakeDownloads({ manual: true });
    const storage = fakeStorage({ [BACKUP_STATE_KEY]: { records: [], pendings: [{ downloadId: 55, at: 3, count: 1, startTime: 'x' }] } });
    const result = await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 55);
    expect(result.ok).toBe(false);
    expect(storage.data[BACKUP_STATE_KEY].pendings).toEqual([]);
  });

  it('以前の形式（保留 1 件）の状態も引き継いで確定する', async () => {
    const downloads = fakeDownloads({ manual: true });
    downloads.items.set(77, { id: 77, state: 'complete', filename: '/dl/pagemark-backup/a.json', byExtensionId: 'EXT', startTime: 's77', exists: true });
    const storage = fakeStorage({ [BACKUP_STATE_KEY]: { records: [], pending: { downloadId: 77, at: 4, count: 2 } } });
    const result = await finalizeBackup({ downloads, storage, settings, extensionId: 'EXT' }, 77);
    expect(result.ok).toBe(true);
    expect(storage.data[BACKUP_STATE_KEY].records.map((r) => r.downloadId)).toEqual([77]);
    expect(storage.data[BACKUP_STATE_KEY].pending).toBeUndefined();
  });

  it('失敗は日時と理由を記録し、前回の成功と記録は残す', async () => {
    const storage = fakeStorage({
      [BACKUP_STATE_KEY]: { records: [{ downloadId: 7, at: 1 }], lastSuccessAt: 1, lastError: null },
    });
    const result = await runBackup({ createExport: exportOf(), downloads: fakeDownloads({ failDownload: 'Invalid filename' }), storage, settings, now: () => 500 });
    expect(result).toMatchObject({ ok: false, error: 'Invalid filename' });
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
    expect(result).toMatchObject({ ok: false, error: 'db closed' });
  });
});

describe('予定と設定', () => {
  it('前回の成功から頻度ぶん後に次を予定し、未実施ならすぐ行う', () => {
    const s = { backupIntervalHours: 24, backupKeep: 7 };
    expect(nextBackupDelayMinutes(null, s, 0)).toBe(1);
    expect(nextBackupDelayMinutes({ lastSuccessAt: 0 }, s, 60 * 60_000)).toBe(23 * 60);
    expect(nextBackupDelayMinutes({ lastSuccessAt: 0 }, s, 48 * 3600_000)).toBe(1);
    // 時計が戻って成功日時が未来にあるときは、待たずに行う。
    expect(nextBackupDelayMinutes({ lastSuccessAt: 10 * 3600_000 }, s, 3600_000)).toBe(1);
  });

  it('設定は既定値（1 日 1 回、7 世代、アイコンでサイドパネル、訪問の区切り 7・30・90 日）で、範囲外の値は既定に戻す', () => {
    expect(DEFAULT_SETTINGS).toEqual({ backupIntervalHours: 24, backupKeep: 7, toolbarOpens: 'sidepanel', visitGapDays: [7, 30, 90], hideDismissedHosts: [] });
    expect(sanitizeSettings({ backupIntervalHours: 5, backupKeep: 0, toolbarOpens: 'window', visitGapDays: [-1, 30, 90], hideDismissedHosts: 'a.example' })).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({ backupIntervalHours: 168, backupKeep: 30, toolbarOpens: 'popup', visitGapDays: [3, 14, 60] })).toEqual({
      backupIntervalHours: 168,
      backupKeep: 30,
      toolbarOpens: 'popup',
      visitGapDays: [3, 14, 60],
      hideDismissedHosts: [],
    });
  });

  it('訪問の区切りが無い古い設定は既定の区切りで、順序が逆の区切りは組ごと既定に戻す', () => {
    expect(sanitizeSettings({ backupIntervalHours: 72, backupKeep: 3, toolbarOpens: 'popup' }).visitGapDays).toEqual([7, 30, 90]);
    expect(sanitizeSettings({ visitGapDays: [90, 30, 7] }).visitGapDays).toEqual([7, 30, 90]);
    expect(sanitizeSettings({ visitGapDays: ['7', '30', '90'] }).visitGapDays).toEqual([7, 30, 90]);
  });

  it('ファイル名は日時入り', () => {
    expect(backupFilename(new Date(2026, 10, 28, 9, 5, 7).getTime())).toBe('pagemark-backup/pagemark-20261128-090507.json');
  });
});
