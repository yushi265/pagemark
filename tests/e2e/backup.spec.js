import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test, expect, seedBookmarks, openList, SCREENSHOT_DIR } from './support/fixtures.js';

const FIXED_ID = 'jnjoeeepffdlghfmjioipjndhpnkphgm';

test('manifest の key で拡張 ID が固定される', async ({ extensionId }) => {
  expect(extensionId).toBe(FIXED_ID);
});

test('「今すぐバックアップ」で書き出しと同じ JSON がファイルに保存され、前回日時が出る', async ({ context, sw, extensionId, extPage }) => {
  await seedBookmarks(extPage, {
    folders: [{ name: '保存' }],
    bookmarks: [{ title: 'バックアップ対象', url: 'https://backup.example/a', folder: '保存', color: '#0ea5e9', text: '本文', favorite: true, tags: ['控え', '大事'] }],
  });
  await sw.evaluate(() => {
    const original = chrome.downloads.download.bind(chrome.downloads);
    globalThis.__requestedDownloads = [];
    chrome.downloads.download = (opts) => {
      globalThis.__requestedDownloads.push({ filename: opts.filename, saveAs: opts.saveAs, conflictAction: opts.conflictAction });
      return original(opts);
    };
  });
  const page = await openList(context, extensionId);
  await expect(page.locator('#backup-status')).toHaveText(/前回バックアップ|バックアップはまだありません/);

  await page.locator('#backup-now').click();
  await expect(page.locator('#status')).toHaveText('バックアップしました（1 件）', { timeout: 30_000 });
  await expect(page.locator('#backup-status')).toContainText('前回バックアップ ');

  const state = await sw.evaluate(async () => (await chrome.storage.local.get('backupState')).backupState);
  const last = state.records.at(-1);
  const [item] = await sw.evaluate((id) => chrome.downloads.search({ id }), last.downloadId);
  expect(item.state).toBe('complete');
  // Playwright はダウンロードを自前の一時フォルダへ GUID 名で保存するため、保存先は依頼した filename で確かめる。
  const requested = await sw.evaluate(() => globalThis.__requestedDownloads);
  expect(requested.at(-1)).toMatchObject({ filename: expect.stringMatching(/^pagemark-backup\/pagemark-\d{8}-\d{6}\.json$/), saveAs: false });
  expect((await stat(item.filename)).size).toBeGreaterThan(100);
  const json = JSON.parse(await readFile(item.filename, 'utf8'));
  expect(json.format).toBe('pagemark');
  expect(json.settings).toEqual({ backupIntervalHours: 24, backupKeep: 7, toolbarOpens: 'sidepanel', visitGapDays: [7, 30, 90], hideDismissedHosts: [] });
  expect(json.bookmarks[0]).toMatchObject({ title: 'バックアップ対象', favorite: true, text: '本文' });
  expect(json.bookmarks[0].tags.sort()).toEqual(['控え', '大事'].sort());
  expect(json.tags.map((t) => t.name).sort()).toEqual(['控え', '大事'].sort());
  expect(json.bookmarks[0].thumbnail.data.length).toBeGreaterThan(50);
  expect(json.folders.map((f) => f.name)).toEqual(['保存']);
});

test('設定で残す世代数を変えると、それを超えた自分のバックアップだけが消える', async ({ context, sw, extensionId }) => {
  const page = await openList(context, extensionId);
  await page.locator('#settings-open').click();
  await page.locator('#setting-interval').selectOption('12');
  await page.locator('#setting-keep').fill('2');
  await page.locator('#settings-form button[value="save"]').click();
  await expect(page.locator('#status')).toHaveText('設定を保存しました（12 時間ごと、2 世代、アイコンでサイドパネル、バッジの色の区切り 7・30・90 日）');
  await expect.poll(() => sw.evaluate(async () => (await chrome.alarms.get('pagemark-backup'))?.periodInMinutes)).toBe(720);

  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await sw.evaluate(() => globalThis.pagemark.backupNow());
    expect(r.ok).toBe(true);
    const state = await sw.evaluate(async () => (await chrome.storage.local.get('backupState')).backupState);
    ids.push(state.records.at(-1).downloadId);
  }
  const state = await sw.evaluate(async () => (await chrome.storage.local.get('backupState')).backupState);
  expect(state.records.map((r) => r.downloadId)).toEqual(ids.slice(1));
  const oldest = await sw.evaluate((id) => chrome.downloads.search({ id }), ids[0]);
  expect(oldest).toEqual([]);
});

test('バッジの色の区切りは順序が逆だと保存できず、直して保存するとバックアップにも入る', async ({ context, sw, extensionId }) => {
  const page = await openList(context, extensionId);
  await page.locator('#settings-open').click();
  await expect(page.locator('#setting-gap-week')).toHaveValue('7');
  await expect(page.locator('#setting-gap-month')).toHaveValue('30');
  await expect(page.locator('#setting-gap-quarter')).toHaveValue('90');

  await page.locator('#setting-gap-week').fill('40');
  await page.locator('#settings-form button[value="save"]').click();
  await expect(page.locator('#settings-dialog')).toHaveJSProperty('open', true);
  expect(await page.locator('#setting-gap-week').evaluate((el) => el.validationMessage)).toBe('青・緑・黄の順に大きい日数にしてください');
  await page.locator('#settings-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'settings-visit-gap.png') });

  await page.locator('#setting-gap-week').fill('3');
  await page.locator('#setting-gap-month').fill('14');
  await page.locator('#setting-gap-quarter').fill('60');
  await page.locator('#settings-form button[value="save"]').click();
  await expect(page.locator('#status')).toContainText('バッジの色の区切り 3・14・60 日');
  await expect.poll(() => sw.evaluate(async () => (await chrome.storage.local.get('settings')).settings.visitGapDays)).toEqual([3, 14, 60]);
  const result = await sw.evaluate(() => globalThis.pagemark.backupNow());
  expect(result.ok).toBe(true);
  const state = await sw.evaluate(async () => (await chrome.storage.local.get('backupState')).backupState);
  const [item] = await sw.evaluate((id) => chrome.downloads.search({ id }), state.records.at(-1).downloadId);
  const json = JSON.parse(await readFile(item.filename, 'utf8'));
  expect(json.settings.visitGapDays).toEqual([3, 14, 60]);
});

test('バックアップに失敗すると一覧に失敗日時と理由が出る', async ({ context, sw, extensionId }) => {
  const page = await openList(context, extensionId);
  await sw.evaluate(() => {
    chrome.downloads.download = () => Promise.reject(new Error('Invalid filename'));
  });
  await page.locator('#backup-now').click();
  await expect(page.locator('#status')).toHaveText('バックアップできませんでした: Invalid filename');
  await expect(page.locator('#backup-status')).toHaveText(/^バックアップ失敗 \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}: Invalid filename$/);
  await expect(page.locator('#backup-status')).toHaveClass(/failed/);
});
