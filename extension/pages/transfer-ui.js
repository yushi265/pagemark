import { exportData, parseExport, importData } from '../lib/transfer.js';

const $ = (id) => document.getElementById(id);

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
      const { blob, count } = await exportData(db);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pagemark-${stamp()}.json`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setStatus(`${count.toLocaleString()} 件を書き出しました`);
    } catch (e) {
      setStatus(`書き出せませんでした: ${e.message}`);
    } finally {
      $('export').disabled = false;
    }
  });

  $('import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', async () => {
    const file = $('import-file').files[0];
    $('import-file').value = '';
    if (!file) return;
    try {
      setStatus('ファイルを確認中…');
      const parsed = parseExport(await file.text());
      const summary = `「${file.name}」: フォルダ ${parsed.folders.length} 個、ブックマーク ${parsed.entries.length} 件${
        parsed.invalid.length ? `（読めない ${parsed.invalid.length} 件は飛ばします）` : ''
      }`;
      const mode = await chooseImportMode(summary);
      if (!mode) {
        setStatus('読み込みをやめました');
        return;
      }
      if (mode === 'replace') {
        const ok = await confirmDialog('今のデータを置き換える', '今あるフォルダとブックマークをすべて消して、ファイルの内容に置き換えます。元に戻せません。', '置き換える');
        if (!ok) {
          setStatus('読み込みをやめました');
          return;
        }
      }
      setStatus('読み込み中…');
      const result = await importData(db, parsed, mode);
      await afterMutation();
      const notes = [];
      if (result.skipped.length) notes.push(`登録済みの ${result.skipped.length} 件は飛ばしました`);
      if (result.invalid.length) notes.push(`読めない ${result.invalid.length} 件は飛ばしました`);
      setStatus(`${result.added.toLocaleString()} 件を読み込みました${notes.length ? `（${notes.join('、')}）` : ''}`);
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`);
    }
  });
}
