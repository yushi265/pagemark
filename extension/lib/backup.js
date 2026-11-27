export const BACKUP_DIR = 'pagemark-backup';
export const BACKUP_STATE_KEY = 'backupState';
export const BACKUP_ALARM = 'pagemark-backup';
export const BACKUP_RETRY_ALARM = 'pagemark-backup-retry';
export const BACKUP_RETRY_MINUTES = 15;
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const EXISTS_RECHECK_MS = 500;

export function emptyBackupState() {
  return { records: [], pendings: [], lastSuccessAt: null, lastAttemptAt: null, lastError: null, lastFile: null };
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

// 手で消した・移したバックアップまで世代に数えると、まだ使える古い復元点を先に消してしまうので、
// 実在して自分のものと確かめられた記録だけを数える。
export async function pruneBackups(downloads, records, keep, extensionId) {
  const live = [];
  const forgotten = [];
  // search が返す exists は前回の確認結果で、問い合わせを機にディスクを見直す。直後の値だけで数えると、
  // 移動・削除された直後の世代を残した扱いにして古い復元点を消しうるので、一度問い合わせてから読み直す。
  for (const rec of records) await downloads.search({ id: rec.downloadId });
  await new Promise((r) => setTimeout(r, EXISTS_RECHECK_MS));
  for (const rec of records) {
    const [item] = await downloads.search({ id: rec.downloadId });
    if (isSameBackup(item, rec, extensionId) && item.exists !== false) live.push(rec);
    else forgotten.push(rec);
  }
  const { remove, keep: kept } = planPrune(live, keep);
  const retry = [];
  const removed = [];
  for (const rec of remove) {
    try {
      await downloads.removeFile(rec.downloadId);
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

export async function readBackupState(storage) {
  return loadState(storage);
}

async function loadState(storage) {
  const raw = (await storage.get(BACKUP_STATE_KEY))[BACKUP_STATE_KEY] ?? {};
  const state = { ...emptyBackupState(), ...raw };
  // 保留を 1 件だけ持っていた以前の形式から引き継ぐ。捨てると、その保存は記録も世代管理もされない。
  if (raw.pending) {
    state.pendings = [...(state.pendings ?? []), raw.pending];
    delete state.pending;
  }
  return state;
}

// runBackup・onChanged・起動時の確定がそれぞれ状態全体を読み書きするので、並行すると互いの保留や記録を
// 古い内容で上書きしてしまう。状態の読み書きはすべてこの 1 本の列に並べる。
let stateChain = Promise.resolve();
function withState(storage, fn) {
  const run = stateChain.then(async () => {
    const state = await loadState(storage);
    const { result, save = true } = await fn(state);
    if (save) await storage.set({ [BACKUP_STATE_KEY]: state });
    return result;
  });
  stateChain = run.catch(() => {});
  return run;
}

// 失敗を記録したとき、それより新しい成功があれば利用者に見せる必要も再試行する必要もない。
function failure(state, at, message) {
  if (!state.lastError || at >= state.lastError.at) state.lastError = { at, message };
  return { ok: false, error: message, current: at >= (state.lastSuccessAt ?? 0) };
}

export function finalizeBackup({ downloads, storage, settings, extensionId }, downloadId) {
  return withState(storage, async (state) => {
    const pending = state.pendings.find((p) => p.downloadId === downloadId);
    if (!pending) return { result: null, save: false };
    const [item] = await downloads.search({ id: downloadId });
    if (item?.state === 'in_progress') return { result: null, save: false };
    state.pendings = state.pendings.filter((p) => p.downloadId !== downloadId);
    if (item?.state === 'interrupted') {
      return { result: failure(state, pending.at, `保存が中断されました（${item.error ?? '理由不明'}）`) };
    }
    // 履歴が消えた、または確定前に ID が別のダウンロードに再利用されていたら、バックアップとして記録しない。
    if (!item || (pending.startTime && (item.startTime !== pending.startTime || item.byExtensionId !== extensionId))) {
      return { result: failure(state, pending.at, '保存したバックアップをダウンロード履歴で見つけられませんでした') };
    }
    state.records = [
      ...state.records,
      { downloadId, filename: item.filename, startTime: item.startTime, at: pending.at, count: pending.count },
    ];
    const pruned = await pruneBackups(downloads, state.records, settings.backupKeep, extensionId);
    state.records = pruned.kept;
    // 古い保留が後から終わっても、それより新しい成功・失敗の表示は書き換えない。
    if (pending.at >= (state.lastSuccessAt ?? 0) || state.lastSuccessAt > Date.now()) {
      state.lastSuccessAt = pending.at;
      state.lastFile = item.filename;
    }
    if (!state.lastError || state.lastError.at <= pending.at) state.lastError = null;
    return { result: { ok: true, filename: item.filename, count: pending.count, removed: pruned.removed.length } };
  });
}

// Service Worker では URL.createObjectURL が使えないので、downloads.download には data URL で渡す。
export async function runBackup(deps) {
  const { createExport, downloads, storage, now = () => Date.now() } = deps;
  const startedAt = now();
  const fail = (message) =>
    withState(storage, async (state) => {
      state.lastAttemptAt = startedAt;
      return { result: failure(state, startedAt, message) };
    });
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
  // 前の保存がまだ終わっていないこともあるので、上書きせず並べて持つ（上書きすると後で終わった分が世代管理から漏れる）。
  const [started] = await downloads.search({ id: downloadId });
  await withState(storage, async (state) => {
    state.lastAttemptAt = startedAt;
    state.pendings = [...state.pendings, { downloadId, at: startedAt, count, startTime: started?.startTime ?? null }];
    return { result: null };
  });
  const settle = async () => {
    const result = await finalizeBackup(deps, downloadId);
    if (result) return result;
    // onChanged 側が先に確定させていた場合も、記録に載っていれば成功として扱う。
    const after = await loadState(storage);
    if (after.records.some((r) => r.downloadId === downloadId && r.at === startedAt)) {
      return { ok: true, filename: after.lastFile, count, removed: 0 };
    }
    return null;
  };
  try {
    await waitForDownload(downloads, downloadId, deps.downloadTimeoutMs);
  } catch (e) {
    if (String(e?.message).startsWith('保存が中断')) return (await settle()) ?? fail(e.message);
    const message = `保存がまだ終わっていません（終わったら記録します）: ${e.message}`;
    return withState(storage, async (state) => {
      failure(state, startedAt, message);
      return { result: { ok: false, error: message, pending: true } };
    });
  }
  return (await settle()) ?? fail('保存の記録に失敗しました');
}

export function nextBackupDelayMinutes(state, settings, now = Date.now()) {
  const interval = settings.backupIntervalHours * 60;
  // 未来の成功日時（時計が進んでいた間の記録）を信じると、時計が直った後も自動バックアップが止まり続ける。
  if (typeof state?.lastSuccessAt !== 'number' || state.lastSuccessAt > now) return 1;
  const elapsed = (now - state.lastSuccessAt) / 60000;
  return Math.max(1, Math.ceil(interval - elapsed));
}
