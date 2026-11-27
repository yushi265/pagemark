export const BACKUP_DIR = 'pagemark-backup';
export const BACKUP_STATE_KEY = 'backupState';
export const BACKUP_ALARM = 'pagemark-backup';
export const BACKUP_RETRY_ALARM = 'pagemark-backup-retry';
export const BACKUP_RETRY_MINUTES = 15;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

export function emptyBackupState() {
  return { records: [], pending: null, lastSuccessAt: null, lastAttemptAt: null, lastError: null, lastFile: null };
}

export function backupFilename(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${BACKUP_DIR}/pagemark-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}

// 消してよいのは拡張自身が保存して記録したファイルだけ。利用者が同じフォルダに置いたファイルや
// 名前の似たファイルを巻き込まないよう、フォルダの中身ではなく記録から古い順に選ぶ。
export function planPrune(records, keep) {
  const sorted = [...records].sort((a, b) => a.at - b.at);
  const excess = Math.max(0, sorted.length - keep);
  return { remove: sorted.slice(0, excess), keep: sorted.slice(excess) };
}

// downloadId はダウンロード履歴を消すと再利用されるので、ID だけを信じると利用者の別のファイルや
// 新しいバックアップを消しかねない。保存した拡張・ファイル名・開始時刻がすべて記録と同じときだけ消す。
export function isSameBackup(item, rec, extensionId) {
  return Boolean(
    item &&
      item.byExtensionId === extensionId &&
      item.filename === rec.filename &&
      item.startTime === rec.startTime,
  );
}

export async function pruneBackups(downloads, records, keep, extensionId) {
  const { remove, keep: kept } = planPrune(records, keep);
  const retry = [];
  const removed = [];
  const forgotten = [];
  for (const rec of remove) {
    const [item] = await downloads.search({ id: rec.downloadId });
    if (!isSameBackup(item, rec, extensionId)) {
      forgotten.push(rec);
      continue;
    }
    try {
      if (item.exists !== false) await downloads.removeFile(rec.downloadId);
    } catch {
      // ロック中などで消せなかったファイルの記録を捨てると二度と消せなくなるので、確かに無いと分かるまで残す。
      const [after] = await downloads.search({ id: rec.downloadId });
      if (after?.exists !== false) {
        retry.push(rec);
        continue;
      }
    }
    await downloads.erase({ id: rec.downloadId }).catch(() => {});
    removed.push(rec);
  }
  return { kept: [...retry, ...kept].sort((a, b) => a.at - b.at), removed, forgotten };
}

export function waitForDownload(downloads, downloadId, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      downloads.onChanged.removeListener(onChanged);
      fn(value);
    };
    const check = (item) => {
      if (item?.state === 'complete') finish(resolve, item);
      else if (item?.state === 'interrupted') finish(reject, new Error(`保存が中断されました（${item.error ?? '理由不明'}）`));
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      downloads.search({ id: downloadId }).then(([item]) => check(item), (e) => finish(reject, e));
    };
    const timer = setTimeout(() => finish(reject, new Error('保存が時間内に終わりませんでした')), timeoutMs);
    downloads.onChanged.addListener(onChanged);
    // onChanged だけを待つと、リスナーを付ける前に終わった保存を取りこぼす。
    downloads.search({ id: downloadId }).then(([item]) => check(item), (e) => finish(reject, e));
  });
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return `data:application/json;base64,${btoa(binary)}`;
}

async function loadState(storage) {
  return { ...emptyBackupState(), ...((await storage.get(BACKUP_STATE_KEY))[BACKUP_STATE_KEY] ?? {}) };
}

const finalizing = new Map();

// 保存の完了は runBackup の待機と onChanged（Service Worker の再起動後も届く）の両方から知らされるので、
// 同じダウンロードを二重に記録しないよう、保留中の記録と一致したときに 1 回だけ確定する。
export function finalizeBackup(deps, downloadId) {
  if (!finalizing.has(downloadId)) {
    finalizing.set(
      downloadId,
      doFinalize(deps, downloadId).finally(() => finalizing.delete(downloadId)),
    );
  }
  return finalizing.get(downloadId);
}

async function doFinalize({ downloads, storage, settings, extensionId }, downloadId) {
  const state = await loadState(storage);
  const pending = state.pending;
  if (!pending || pending.downloadId !== downloadId) return null;
  const [item] = await downloads.search({ id: downloadId });
  if (!item || item.state === 'in_progress') return null;
  if (item.state === 'interrupted') {
    state.pending = null;
    state.lastError = { at: pending.at, message: `保存が中断されました（${item.error ?? '理由不明'}）` };
    await storage.set({ [BACKUP_STATE_KEY]: state });
    return { ok: false, error: state.lastError.message };
  }
  state.records = [
    ...state.records,
    { downloadId, filename: item.filename, startTime: item.startTime, at: pending.at, count: pending.count },
  ];
  const pruned = await pruneBackups(downloads, state.records, settings.backupKeep, extensionId);
  state.records = pruned.kept;
  state.pending = null;
  state.lastSuccessAt = pending.at;
  state.lastError = null;
  state.lastFile = item.filename;
  await storage.set({ [BACKUP_STATE_KEY]: state });
  return { ok: true, filename: item.filename, count: pending.count, removed: pruned.removed.length };
}

// Service Worker では URL.createObjectURL が使えないので、downloads.download には data URL で渡す。
export async function runBackup(deps) {
  const { createExport, downloads, storage, now = () => Date.now() } = deps;
  const startedAt = now();
  const fail = async (message) => {
    const state = await loadState(storage);
    state.lastAttemptAt = startedAt;
    state.lastError = { at: startedAt, message };
    await storage.set({ [BACKUP_STATE_KEY]: state });
    return { ok: false, error: message };
  };
  let downloadId;
  let count;
  try {
    const exported = await createExport();
    count = exported.count;
    downloadId = await downloads.download({
      url: await blobToDataUrl(exported.blob),
      filename: backupFilename(startedAt),
      conflictAction: 'uniquify',
      saveAs: false,
    });
  } catch (e) {
    return fail(String(e?.message ?? e));
  }
  // 待っている間に Service Worker が止まっても完了を記録できるよう、待つ前に保留として残す。
  const state = await loadState(storage);
  state.lastAttemptAt = startedAt;
  state.pending = { downloadId, at: startedAt, count };
  await storage.set({ [BACKUP_STATE_KEY]: state });
  try {
    await waitForDownload(downloads, downloadId, deps.downloadTimeoutMs);
  } catch (e) {
    if (String(e?.message).startsWith('保存が中断')) return (await finalizeBackup(deps, downloadId)) ?? fail(e.message);
    return { ok: false, error: `${e.message}（完了したら記録します）`, pending: true };
  }
  return (await finalizeBackup(deps, downloadId)) ?? fail('保存の記録に失敗しました');
}

export function nextBackupDelayMinutes(state, settings, now = Date.now()) {
  const interval = settings.backupIntervalHours * 60;
  if (typeof state?.lastSuccessAt !== 'number') return 1;
  const elapsed = Math.max(0, (now - state.lastSuccessAt) / 60000);
  return Math.max(1, Math.ceil(interval - elapsed));
}
