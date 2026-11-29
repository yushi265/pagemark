import { exportData, parseExport, importData } from '../lib/transfer.js';
import { loadSettings, saveSettings } from '../lib/settings.js';
import { isValidVisitGapDays } from '../lib/visit-gap.js';
import { BACKUP_STATE_KEY } from '../lib/backup.js';
import { formatDateTime } from '../lib/badge.js';
import { loadDismissed } from '../lib/dismissed.js';
import { sendMessage } from '../lib/messaging.js';

const $ = (id) => document.getElementById(id);
const GAP_INPUTS = ['setting-gap-week', 'setting-gap-month', 'setting-gap-quarter'];

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}

function chooseImportMode(summary) {
  const dialog = $('import-dialog');
  $('import-summary').textContent = summary;
  dialog.querySelector('input[value="add"]').checked = true;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener(
      'close',
      () => resolve(dialog.returnValue === 'ok' ? dialog.querySelector('input[name="import-mode"]:checked').value : null),
      { once: true },
    );
  });
}

export function setupTransfer({ db, setStatus, confirmDialog, afterMutation }) {
  $('export').addEventListener('click', async () => {
    $('export').disabled = true;
    setStatus('書き出し中…');
    try {
      const { blob, count, laterCount } = await exportData(db, { settings: await loadSettings(), dismissed: await loadDismissed() });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pagemark-${stamp()}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setStatus(`${count.toLocaleString()} 件を書き出しました${laterCount ? `（あとで見る ${laterCount.toLocaleString()} 件も）` : ''}`);
    } catch (e) {
      setStatus(`書き出せませんでした: ${e.message}`);
    } finally {
      $('export').disabled = false;
    }
  });

  async function renderBackupStatus() {
    const state = (await chrome.storage.local.get(BACKUP_STATE_KEY))[BACKUP_STATE_KEY];
    const el = $('backup-status');
    const failedAfterSuccess = state?.lastError && (!state.lastSuccessAt || state.lastError.at > state.lastSuccessAt);
    el.classList.toggle('failed', Boolean(failedAfterSuccess));
    el.title = '';
    if (failedAfterSuccess) {
      el.textContent = `バックアップ失敗 ${formatDateTime(state.lastError.at)}: ${state.lastError.message}`;
    } else if (state?.lastSuccessAt) {
      el.textContent = `前回バックアップ ${formatDateTime(state.lastSuccessAt)}`;
      el.title = state.lastFile ?? '';
    } else {
      el.textContent = 'バックアップはまだありません';
    }
  }
  renderBackupStatus();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[BACKUP_STATE_KEY]) renderBackupStatus();
  });

  $('backup-now').addEventListener('click', async () => {
    $('backup-now').disabled = true;
    setStatus('バックアップ中…');
    try {
      const result = await sendMessage({ type: 'backupNow' });
      setStatus(result.ok ? `バックアップしました（${result.count.toLocaleString()} 件）` : `バックアップできませんでした: ${result.error}`);
    } catch (e) {
      setStatus(`バックアップできませんでした: ${e.message}`);
    } finally {
      $('backup-now').disabled = false;
      renderBackupStatus();
    }
  });

  $('settings-open').addEventListener('click', async () => {
    const settings = await loadSettings();
    $('setting-interval').value = String(settings.backupIntervalHours);
    $('setting-keep').value = String(settings.backupKeep);
    $('setting-toolbar').value = settings.toolbarOpens;
    GAP_INPUTS.forEach((id, i) => {
      $(id).value = String(settings.visitGapDays[i]);
      $(id).setCustomValidity('');
    });
    $('setting-clear-visits-message').textContent = '';
    $('setting-toolbar').disabled = !chrome.sidePanel;
    $('setting-toolbar-note').hidden = Boolean(chrome.sidePanel);
    $('settings-dialog').returnValue = '';
    $('settings-dialog').showModal();
  });
  // 順序が逆のまま保存を通すと、読み込み時と同じく黙って既定値に戻ってしまうので、閉じる前に止めて直してもらう。
  $('setting-visit-gap').addEventListener('input', () => {
    for (const id of GAP_INPUTS) $(id).setCustomValidity('');
    if (!GAP_INPUTS.every((id) => $(id).validity.valid)) return;
    if (isValidVisitGapDays(GAP_INPUTS.map((id) => Number($(id).value)))) return;
    for (const id of GAP_INPUTS) $(id).setCustomValidity('青・緑・黄の順に大きい日数にしてください');
  });
  $('setting-clear-visits').addEventListener('click', async () => {
    const ok = await confirmDialog(
      '訪問の記録を消す',
      'この拡張が記録した訪問回数と訪問日時をすべて消します。元に戻せません。ブラウザの履歴に残っている訪問は、これからも数えます。',
      '消す',
    );
    if (!ok) return;
    $('setting-clear-visits').disabled = true;
    try {
      await sendMessage({ type: 'clearVisitLog' });
      $('setting-clear-visits-message').textContent = '訪問の記録を消しました';
    } catch (e) {
      $('setting-clear-visits-message').textContent = `訪問の記録を消せませんでした: ${e.message}`;
    } finally {
      $('setting-clear-visits').disabled = false;
    }
  });
  $('settings-cancel').addEventListener('click', () => $('settings-dialog').close('cancel'));
  $('settings-dialog').addEventListener('close', async () => {
    if ($('settings-dialog').returnValue !== 'save') return;
    // 画面にない設定（サイトごとの「隠す」など）まで既定値に戻さないよう、今の設定に重ねて保存する。
    const saved = await saveSettings({
      ...(await loadSettings()),
      backupIntervalHours: Number($('setting-interval').value),
      backupKeep: Number($('setting-keep').value),
      toolbarOpens: $('setting-toolbar').value,
      visitGapDays: GAP_INPUTS.map((id) => Number($(id).value)),
    });
    const opens = saved.toolbarOpens === 'sidepanel' ? 'アイコンでサイドパネル' : 'アイコンでポップアップ';
    setStatus(`設定を保存しました（${saved.backupIntervalHours} 時間ごと、${saved.backupKeep} 世代、${opens}、バッジの色の区切り ${saved.visitGapDays.join('・')} 日）`);
  });

  $('import').addEventListener('click', () => $('import-file').click());
  // 大きなファイルを読んでいる間に次のファイルを選ぶと、2 つの処理が同じダイアログの選択を共有し、
  // 表示していない方のファイルで置き換えてしまうため、終わるまで次の読み込みを受け付けない。
  let importing = false;
  $('import-file').addEventListener('change', async () => {
    const file = $('import-file').files[0];
    $('import-file').value = '';
    if (!file) return;
    if (importing) {
      setStatus('前の読み込みが終わってから選んでください');
      return;
    }
    importing = true;
    $('import').disabled = true;
    try {
      setStatus('ファイルを確認中…');
      const parsed = parseExport(await file.text());
      const dismissedCount = parsed.dismissed ? Object.keys(parsed.dismissed).length : 0;
      const laterCount = parsed.later?.length ?? 0;
      const summary = `「${file.name}」: フォルダ ${parsed.folders.length} 個、ブックマーク ${parsed.entries.length} 件${
        laterCount ? `、あとで見る ${laterCount} 件` : ''
      }${dismissedCount ? `、×のページ ${dismissedCount} 件` : ''}${parsed.invalid.length ? `（読めない ${parsed.invalid.length} 件は飛ばします）` : ''}`;
      const mode = await chooseImportMode(summary);
      if (!mode) {
        setStatus('読み込みをやめました');
        return;
      }
      if (mode === 'replace') {
        // あとで見るを持たない前のファイルでは、手元のあとで見るは消さない。
        const what = parsed.later ? 'フォルダとブックマーク、あとで見る' : 'フォルダとブックマーク';
        const ok = await confirmDialog('今のデータを置き換える', `今ある${what}をすべて消して、ファイルの内容に置き換えます。元に戻せません。`, '置き換える');
        if (!ok) {
          setStatus('読み込みをやめました');
          return;
        }
      }
      setStatus('読み込み中…');
      const result = await importData(db, parsed, mode);
      // 追加でファイルの設定まで上書きすると、手元で決めたバックアップの頻度や世代数が黙って変わってしまう。
      if (mode === 'replace' && parsed.settings) await saveSettings(parsed.settings);
      if (parsed.dismissed) await sendMessage({ type: 'importDismissed', list: Object.values(parsed.dismissed), mode });
      await afterMutation();
      if (result.videos > 0) chrome.runtime.sendMessage({ type: 'videosChanged' }).catch(() => {});
      const notes = [];
      if (result.videos) notes.push(`動画の記録 ${result.videos} 件も戻しました`);
      if (result.later) notes.push(`あとで見る ${result.later} 件も戻しました`);
      if (result.skipped.length) notes.push(`登録済みの ${result.skipped.length} 件は飛ばしました`);
      if (result.invalid.length) notes.push(`読めない ${result.invalid.length} 件は飛ばしました`);
      setStatus(`${result.added.toLocaleString()} 件を読み込みました${notes.length ? `（${notes.join('、')}）` : ''}`);
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`);
    } finally {
      importing = false;
      $('import').disabled = false;
    }
  });
}
