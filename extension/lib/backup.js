export const BACKUP_DIR = 'pagemark-backup';
export const BACKUP_STATE_KEY = 'backupState';
export const BACKUP_ALARM = 'pagemark-backup';
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

export function emptyBackupState() {
  return { records: [], lastSuccessAt: null, lastAttemptAt: null, lastError: null, lastFile: null };
}

export function backupFilename(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${BACKUP_DIR}/pagemark-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}

// 消してよいのは拡張自身が保存して downloadId を記録したファイルだけ。利用者が同じフォルダに置いたファイルや
// 名前の似たファイルを巻き込まないよう、フォルダの中身ではなく記録から古い順に選ぶ。
export function planPrune(records, keep) {
  const sorted = [...records].sort((a, b) => a.at - b.at);
  const excess = Math.max(0, sorted.length - keep);
  return { remove: sorted.slice(0, excess), keep: sorted.slice(excess) };
}

export async function pruneBackups(downloads, records, keep) {
  const { remove, keep: kept } = planPrune(records, keep);
  const failed = [];
  for (const rec of remove) {
    try {
      await downloads.removeFile(rec.downloadId);
    } catch {
      // 利用者がすでに手で消した・移したファイルは removeFile が失敗するが、記録は消してよい。
    }
    try {
      await downloads.erase({ id: rec.downloadId });
    } catch {
      failed.push(rec);
    }
  }
  return { kept: [...failed, ...kept].sort((a, b) => a.at - b.at), removed: remove.filter((r) => !failed.includes(r)) };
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

// Service Worker では URL.createObjectURL が使えないので、downloads.download には data URL で渡す。
export async function runBackup({ createExport, downloads, storage, settings, now = () => Date.now() }) {
  const state = { ...emptyBackupState(), ...((await storage.get(BACKUP_STATE_KEY))[BACKUP_STATE_KEY] ?? {}) };
  const startedAt = now();
  state.lastAttemptAt = startedAt;
  try {
    const { blob, count } = await createExport();
    const filename = backupFilename(startedAt);
    const downloadId = await downloads.download({
      url: await blobToDataUrl(blob),
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    const item = await waitForDownload(downloads, downloadId);
    state.records = [...state.records, { downloadId, filename: item.filename || filename, at: startedAt, count }];
    const pruned = await pruneBackups(downloads, state.records, settings.backupKeep);
    state.records = pruned.kept;
    state.lastSuccessAt = startedAt;
    state.lastError = null;
    state.lastFile = item.filename || filename;
    await storage.set({ [BACKUP_STATE_KEY]: state });
    return { ok: true, filename: state.lastFile, count, removed: pruned.removed.length };
  } catch (e) {
    state.lastError = { at: startedAt, message: String(e?.message ?? e) };
    await storage.set({ [BACKUP_STATE_KEY]: state });
    return { ok: false, error: state.lastError.message };
  }
}

export function nextBackupDelayMinutes(state, settings, now = Date.now()) {
  const interval = settings.backupIntervalHours * 60;
  if (typeof state?.lastSuccessAt !== 'number') return 1;
  const elapsed = (now - state.lastSuccessAt) / 60000;
  return Math.max(1, Math.ceil(interval - elapsed));
}
