import { join } from 'node:path';
import { test, expect, seedBookmarks, openList, listBookmarks, openWindowWith, openSidePanel, SCREENSHOT_DIR } from './support/fixtures.js';

const fresh = () => ({ state: 'ok', status: 200, method: 'HEAD', checkedAt: Date.now() });

function sample() {
  return {
    folders: [{ name: '料理' }, { name: '旅行' }],
    bookmarks: [
      { title: 'カレーの作り方', url: 'https://cook.example/curry', folder: '料理', text: '玉ねぎを炒める', tags: ['スパイス', '夕飯'], favorite: true, createdAt: Date.now() - 4e6, linkCheck: fresh() },
      { title: '麻婆豆腐', url: 'https://cook.example/mabo', folder: '料理', text: '豆板醤', tags: ['スパイス'], createdAt: Date.now() - 3e6, linkCheck: fresh() },
      { title: 'インドの旅', url: 'https://travel.example/india', folder: '旅行', text: '市場の香り', tags: ['スパイス'], favorite: true, createdAt: Date.now() - 2e6, linkCheck: fresh() },
      { title: 'タグなし', url: 'https://memo.example/', text: 'メモ', createdAt: Date.now() - 1e6, linkCheck: fresh() },
    ],
  };
}

// 仮想グリッドはカードの DOM を使い回すので、DOM の並びは表示順と一致しない。ここでは何が出ているかだけを見る。
const cardTitles = async (page) => (await page.locator('.card .title').allTextContents()).sort();
const treeRow = (page, name) => page.locator('.node-row', { has: page.locator('.name', { hasText: new RegExp(`^${name}$`) }) });
const tagToggle = (page, name) => page.locator('.tag-toggle', { hasText: new RegExp(`^${name}\\d+$`) });
const manageRow = (page, name) => page.locator('.tag-manage-row', { has: page.locator('.name', { hasText: new RegExp(`^${name}$`) }) });

async function tagsByTitle(extPage) {
  return extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const names = new Map((await db.listTags()).map((t) => [t.id, t.name]));
    const out = {};
    for (const b of await db.listBookmarks()) out[b.title] = b.tagIds.map((id) => names.get(id)).sort();
    db.close();
    return out;
  });
}

test('一覧：タグの絞り込みはフォルダ・お気に入り・検索と組み合わせられ、タグ名でも検索できる', async ({ context, extensionId, extPage }) => {
  await seedBookmarks(extPage, sample());
  const page = await openList(context, extensionId);
  await expect(page.locator('.card')).toHaveCount(4);
  await expect(page.locator('.card').filter({ hasText: 'カレー' }).locator('.tags')).toHaveText(/#スパイス/);

  await tagToggle(page, 'スパイス').click();
  await expect.poll(() => cardTitles(page)).toEqual(['インドの旅', '麻婆豆腐', 'カレーの作り方'].sort());
  await expect(page.locator('#status')).toHaveText('3 件（タグ: スパイス）');
  await treeRow(page, '料理').click();
  await expect.poll(() => cardTitles(page)).toEqual(['麻婆豆腐', 'カレーの作り方'].sort());
  await page.locator('#fav-filter').click();
  await expect.poll(() => cardTitles(page)).toEqual(['カレーの作り方']);
  await page.locator('#fav-filter').click();
  // 複数のタグは、すべて付いているものだけ。
  await tagToggle(page, '夕飯').click();
  await expect.poll(() => cardTitles(page)).toEqual(['カレーの作り方']);
  await page.locator('#tag-filter-clear').click();
  await expect.poll(() => cardTitles(page)).toEqual(['麻婆豆腐', 'カレーの作り方'].sort());

  await treeRow(page, 'すべて').click();
  await page.locator('#search').fill('夕飯');
  await expect.poll(() => cardTitles(page)).toEqual(['カレーの作り方']);
  await page.locator('#search').fill('香り');
  await tagToggle(page, 'スパイス').click();
  await expect.poll(() => cardTitles(page)).toEqual(['インドの旅']);
  await page.screenshot({ path: join(SCREENSHOT_DIR, 'list-tags.png') });
});

test('編集ダイアログでタグを付け外しでき、入力中に既存のタグが候補に出る', async ({ context, extensionId, extPage }) => {
  const { ids } = await seedBookmarks(extPage, sample());
  const page = await openList(context, extensionId, `#edit=${ids['タグなし']}`);
  await expect(page.locator('#edit-dialog')).toBeVisible();
  const input = page.locator('#edit-tags .tag-text');
  await input.fill('ス');
  await expect(page.locator('#edit-tags .tag-option')).toHaveText(['スパイス']);
  await page.locator('#edit-tags .tag-option', { hasText: 'スパイス' }).click();
  await expect(page.locator('#edit-tags .tag-chip')).toHaveText(['スパイス×']);
  // Enter で確定（ダイアログは閉じない）、カンマ区切りでまとめて足せる。
  await input.fill('あとで読む');
  await input.press('Enter');
  await expect(page.locator('#edit-dialog')).toBeVisible();
  await input.fill('メモ, 一時');
  await expect(page.locator('#edit-tags .tag-chip')).toHaveCount(4);
  // IME の変換中に読点が入っても確定せず、変換が終わってから区切る。
  await input.evaluate((el) => {
    el.value = 'かんじ、';
    el.dispatchEvent(new InputEvent('input', { isComposing: true }));
  });
  await expect(page.locator('#edit-tags .tag-chip')).toHaveCount(4);
  await input.evaluate((el) => {
    el.value = '漢字、';
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '漢字、' }));
  });
  await expect(page.locator('#edit-tags .tag-chip')).toHaveCount(5);
  await page.locator('#edit-tags .tag-chip', { hasText: '漢字' }).locator('button').click();
  await page.locator('#edit-tags .tag-chip', { hasText: 'スパイス' }).locator('button').click();
  await page.locator('#edit-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'edit-tags.png') });
  await page.locator('#edit-form button[value="save"]').click();
  await expect.poll(async () => (await tagsByTitle(extPage))['タグなし']).toEqual(['あとで読む', 'メモ', '一時'].sort());
  await expect(page.locator('.card').filter({ hasText: 'タグなし' }).locator('.tags')).toContainText('#あとで読む');
});

test('タグの管理：作成・名前変更・統合・削除が付いているブックマークすべてに反映される', async ({ context, extensionId, extPage }) => {
  await seedBookmarks(extPage, sample());
  const page = await openList(context, extensionId);
  await page.locator('#manage-tags').click();
  await expect(page.locator('#tags-dialog')).toBeVisible();

  await page.locator('#new-tag-name').fill('辛い');
  await page.locator('#new-tag-name').press('Enter');
  await expect(manageRow(page, '辛い')).toContainText('0 件');

  await manageRow(page, 'スパイス').locator('[data-action="rename"]').click();
  await page.locator('.tag-rename-input').fill('香辛料');
  await page.locator('.tag-rename-input').press('Enter');
  await expect(manageRow(page, '香辛料')).toContainText('3 件');
  expect((await tagsByTitle(extPage))['麻婆豆腐']).toEqual(['香辛料']);

  // 既にある名前への変更は断る。
  await manageRow(page, '夕飯').locator('[data-action="rename"]').click();
  await page.locator('.tag-rename-input').fill('香辛料');
  await page.locator('.tag-rename-input').press('Enter');
  await expect(page.locator('#tags-message')).toContainText('統合');
  await page.locator('.tag-manage-row [data-action="cancel"]').click();

  await manageRow(page, '夕飯').locator('[data-action="merge"]').click();
  await manageRow(page, '夕飯').locator('.tag-merge-target').selectOption({ label: '香辛料' });
  await manageRow(page, '夕飯').locator('[data-action="merge-run"]').click();
  await expect(page.locator('#confirm-message')).toContainText('「夕飯」（1 件）を「香辛料」にまとめます');
  await page.locator('#confirm-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'tags-merge-confirm.png') });
  await page.locator('#confirm-ok').click();
  await expect(manageRow(page, '夕飯')).toHaveCount(0);
  expect((await tagsByTitle(extPage))['カレーの作り方']).toEqual(['香辛料']);

  await page.locator('#tags-dialog').screenshot({ path: join(SCREENSHOT_DIR, 'tags-manage.png') });
  await manageRow(page, '香辛料').locator('[data-action="delete"]').click();
  await expect(page.locator('#confirm-message')).toContainText('付いている 3 件のブックマークから外れます');
  await page.locator('#confirm-ok').click();
  await expect(manageRow(page, '香辛料')).toHaveCount(0);
  const after = await tagsByTitle(extPage);
  expect(Object.values(after).every((names) => names.length === 0)).toBe(true);
  expect(await listBookmarks(extPage)).toHaveLength(4);
  await page.locator('#tags-dialog button[value="close"]').click();
  await expect(page.locator('.tag-toggle')).toHaveText(['辛い0']);
});

test('サイドパネル：今のページを登録・タグ付け・星にでき、タブを切り替えると追従する', async ({ context, sw, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample());
  const a = `${server.origin}/article/A`;
  const b = `${server.origin}/og`;
  const { windowId, tabIds } = await openWindowWith(sw, [a, b]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);

  // アクティブなのは後から開いた og ページ。
  await expect(panel.locator('#page-title')).toHaveText('og ページ');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
  await expect(panel.locator('#visit')).toHaveText('初めて');
  await panel.locator('#tags .tag-text').fill('スパ');
  await panel.locator('#tags .tag-option', { hasText: 'スパイス' }).click();
  await panel.locator('#tags .tag-text').fill('テスト');
  await panel.locator('#favorite').click();
  await panel.locator('#submit').click();
  await expect(panel.locator('#notice')).toHaveText('登録しました');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');
  await expect(panel.locator('#tags .tag-chip')).toHaveText(['スパイス×', 'テスト×']);
  const saved = (await listBookmarks(extPage)).find((x) => x.url === b);
  expect(saved).toMatchObject({ title: 'og ページ', favorite: true });
  expect((await tagsByTitle(extPage))['og ページ']).toEqual(['スパイス', 'テスト'].sort());
  await panel.screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel.png') });
  // 登録したページは『ブックマーク』タブの一覧の先頭に出て、今のページとして印が付く。
  await panel.locator('#tab-bookmarks').click();
  await expect(panel.locator('.sp-item').first()).toHaveAttribute('aria-current', 'page');
  await expect(panel.locator('.sp-item .sp-title').first()).toHaveText('og ページ');
  await panel.mouse.move(0, 890);
  await panel.screenshot({ path: join(SCREENSHOT_DIR, 'sidepanel-bookmarks.png') });
  await panel.locator('#tab-page').click();

  // タブを切り替えると、今のページの表示が追従する。
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[0]);
  await expect(panel.locator('#page-title')).toHaveText('記事 A');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[1]);
  await expect(panel.locator('#page-title')).toHaveText('og ページ');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');

  // 同じタブで別のページへ移っても追従する。
  await sw.evaluate(({ id, url }) => chrome.tabs.update(id, { url }), { id: tabIds[1], url: `${server.origin}/article/C` });
  await expect(panel.locator('#page-title')).toHaveText('記事 C');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
});

test('サイドパネル：検索・フォルダ・タグ・星で絞り込み、行を押すと今のタブで開く', async ({ context, sw, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample());
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/blank`]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-bookmarks').click();
  const titles = () => panel.locator('.sp-item .sp-title').allTextContents();
  await expect.poll(titles).toEqual(['タグなし', 'インドの旅', '麻婆豆腐', 'カレーの作り方']);

  await panel.locator('#sp-tag').selectOption({ label: '#スパイス' });
  await expect.poll(titles).toEqual(['インドの旅', '麻婆豆腐', 'カレーの作り方']);
  await panel.locator('#sp-folder').selectOption({ label: '料理' });
  await expect.poll(titles).toEqual(['麻婆豆腐', 'カレーの作り方']);
  await panel.locator('#sp-fav').click();
  await expect.poll(titles).toEqual(['カレーの作り方']);
  await panel.locator('#sp-fav').click();
  await panel.locator('#sp-folder').selectOption({ label: 'すべてのフォルダ' });
  await panel.locator('#sp-tag').selectOption({ label: 'すべてのタグ' });

  await panel.locator('#sp-search').fill('夕飯');
  await expect.poll(titles).toEqual(['カレーの作り方']);
  await expect(panel.locator('#sp-count')).toHaveText('1 件（全フォルダから検索）');

  // 行の星で付け外しでき、一覧のデータにも反映される。
  await panel.locator('.sp-item', { hasText: 'カレーの作り方' }).locator('.star-toggle').click();
  await expect.poll(async () => (await listBookmarks(extPage)).find((x) => x.title === 'カレーの作り方').favorite).toBe(false);

  await panel.locator('.sp-item .sp-link', { hasText: 'カレーの作り方' }).click();
  await expect.poll(() => sw.evaluate(async (id) => (await chrome.tabs.get(id)).pendingUrl ?? (await chrome.tabs.get(id)).url, tabIds[0])).toBe('https://cook.example/curry');
  expect(panel.url()).toContain('/sidepanel/sidepanel.html');

  const listPromise = context.waitForEvent('page', (p) => p.url().endsWith('/pages/list.html'));
  await panel.locator('#open-list').click();
  await listPromise;
});

test('サイドパネル：4 つのタブで表示を分け、最後に開いていたタブから次回を始める', async ({ context, sw, extensionId, extPage, server }) => {
  await seedBookmarks(extPage, sample());
  const { windowId } = await openWindowWith(sw, [`${server.origin}/og`]);
  let panel = await openSidePanel(context, sw, extensionId, windowId);
  const shown = () => panel.locator('[role="tabpanel"]:visible').evaluateAll((els) => els.map((el) => el.id));

  // 初めて開いたときは『このページ』から。
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(shown).toEqual(['panel-page']);
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
  // 書きかけの入力は、タブを行き来しても残る。
  await panel.locator('#title').fill('書きかけの題');

  await panel.locator('#tab-bookmarks').click();
  await expect.poll(shown).toEqual(['panel-bookmarks']);
  await expect(panel.locator('#tab-bookmarks')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'false');
  await expect(panel.locator('.sp-item')).toHaveCount(4);

  // 矢印キーでも移れる。
  await panel.locator('#tab-bookmarks').press('ArrowRight');
  await expect.poll(shown).toEqual(['panel-videos']);
  await expect(panel.locator('#tab-videos')).toBeFocused();
  await expect(panel.locator('#detected-empty')).toBeVisible();
  await panel.locator('#tab-videos').press('ArrowRight');
  await expect.poll(shown).toEqual(['panel-later']);
  await expect(panel.locator('#later-count')).toHaveText('あとで見るページはありません');
  await panel.locator('#tab-later').press('ArrowRight');
  await expect.poll(shown).toEqual(['panel-page']);
  await expect(panel.locator('#title')).toHaveValue('書きかけの題');

  await panel.locator('#tab-bookmarks').click();
  await panel.close();
  panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#tab-bookmarks')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(shown).toEqual(['panel-bookmarks']);
  await expect(panel.locator('.sp-item')).toHaveCount(4);
});

test('サイドパネル：ショートカットで登録してパネルを開くと、別のタブを開いていても登録の結果を見せる', async ({ context, sw, extensionId, server }) => {
  const url = `${server.origin}/og`;
  const { windowId, tabIds } = await openWindowWith(sw, [url]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-bookmarks').click();
  // 本物のパネルは自動操作では開けないので、開くのに成功したことにする（開いているのはテスト用に開いたこのパネル）。
  await sw.evaluate(() => {
    chrome.sidePanel.open = () => Promise.resolve();
  });
  const result = await sw.evaluate(async (id) => globalThis.pagemark.onCommand('register-page', await chrome.tabs.get(id)), tabIds[0]);
  expect(result).toMatchObject({ status: 'created', opened: 'sidepanel' });
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('#notice')).toHaveText('登録しました。必要ならフォルダやタイトル、タグを直してください。');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');
});

test('サイドパネル：登録より先に描き始めた表示が登録の知らせを受け取っても、登録後の描き直しで結果を見せる', async ({ context, sw, extensionId, server }) => {
  const { windowId, tabIds } = await openWindowWith(sw, [`${server.origin}/og`]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await panel.locator('#tab-bookmarks').click();
  // 登録前に問い合わせたページの状態が、登録を終えて知らせを置いた後に届くようにする（描き直しの 100ms の待ちの間）。
  await panel.evaluate(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    globalThis.__held = [];
    chrome.runtime.sendMessage = (m) => {
      const answer = original(m);
      if (m?.type !== 'getPageState' || globalThis.__held.length > 0) return answer;
      return new Promise((resolve) => globalThis.__held.push(() => resolve(answer)));
    };
  });
  await sw.evaluate(() => {
    chrome.sidePanel.open = () => Promise.resolve();
  });
  await sw.evaluate((id) => chrome.tabs.reload(id), tabIds[0]);
  await expect.poll(() => panel.evaluate(() => globalThis.__held.length)).toBe(1);
  await sw.evaluate(async (id) => globalThis.pagemark.onCommand('register-page', await chrome.tabs.get(id)), tabIds[0]);
  await panel.evaluate(() => globalThis.__held[0]());
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await expect(panel.locator('#notice')).toHaveText('登録しました。必要ならフォルダやタイトル、タグを直してください。');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');
});

test('サイドパネル：書きかけのまま別のタブにいてショートカットで登録しても、書きかけを残して登録の結果を見せる', async ({ context, sw, extensionId, extPage, server }) => {
  const url = `${server.origin}/og`;
  const { windowId, tabIds } = await openWindowWith(sw, [url]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
  await panel.locator('#title').fill('書きかけの題');
  await panel.locator('#tab-videos').click();
  await sw.evaluate(() => {
    chrome.sidePanel.open = () => Promise.resolve();
  });
  // 編集フォームへの切り替えに要るフォルダの読み込みを遅らせ、その間にも入力を続ける。
  await panel.evaluate(() => {
    const getAll = IDBObjectStore.prototype.getAll;
    IDBObjectStore.prototype.getAll = function (...args) {
      const request = getAll.apply(this, args);
      if (this.name !== 'folders') return request;
      const add = request.addEventListener.bind(request);
      request.addEventListener = (type, listener, options) =>
        add(type, type === 'success' ? (event) => setTimeout(() => listener(event), 600) : listener, options);
      return request;
    };
  });
  await sw.evaluate(async (id) => globalThis.pagemark.onCommand('register-page', await chrome.tabs.get(id)), tabIds[0]);
  await expect(panel.locator('#tab-page')).toHaveAttribute('aria-selected', 'true');
  await panel.locator('#title').fill('書きかけの題（続き）');
  await expect(panel.locator('#notice')).toHaveText('登録しました。書きかけの内容は「保存」で反映します。');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');
  await expect(panel.locator('#title')).toHaveValue('書きかけの題（続き）');
  await panel.locator('#submit').click();
  await expect(panel.locator('#notice')).toHaveText('保存しました');
  const bookmarks = await listBookmarks(extPage);
  expect(bookmarks).toHaveLength(1);
  expect(bookmarks[0]).toMatchObject({ title: '書きかけの題（続き）', url });
});

test('ツールバーのアイコンは既定でサイドパネルを開閉し、設定でポップアップに戻せる', async ({ context, sw, extensionId }) => {
  const behavior = () => sw.evaluate(async () => ({
    popup: await chrome.action.getPopup({}),
    panel: (await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick,
  }));
  await expect.poll(behavior).toEqual({ popup: '', panel: true });
  const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.side_panel.default_path).toBe('sidepanel/sidepanel.html');
  expect(manifest.commands._execute_action.suggested_key.default).toBe('Alt+Shift+P');

  const page = await openList(context, extensionId);
  await page.locator('#settings-open').click();
  await expect(page.locator('#setting-toolbar')).toHaveValue('sidepanel');
  await page.locator('#setting-toolbar').selectOption('popup');
  await page.locator('#settings-form button[value="save"]').click();
  await expect.poll(behavior).toEqual({ popup: `chrome-extension://${extensionId}/popup/popup.html`, panel: false });
  // Service Worker が起き直しても設定どおりに戻す。
  await sw.evaluate(() => globalThis.pagemark.applyToolbarMode());
  await expect.poll(behavior).toEqual({ popup: `chrome-extension://${extensionId}/popup/popup.html`, panel: false });
});

test('サイドパネル：登録中に別のタブへ移っても、移った先のフォームで前のページを書き換えない', async ({ context, sw, extensionId, extPage, server }) => {
  const a = `${server.origin}/article/A`;
  await seedBookmarks(extPage, { bookmarks: [{ title: '登録済み A', url: a }] });
  const { windowId, tabIds } = await openWindowWith(sw, [a, `${server.origin}/og`]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#page-title')).toHaveText('og ページ');
  // 登録の完了（サムネイルの取得を含む）を待たずに A へ移る。
  await panel.locator('#submit').click();
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[0]);
  await expect(panel.locator('#title')).toHaveValue('登録済み A');
  await expect.poll(async () => (await listBookmarks(extPage)).length).toBe(2);
  await expect(panel.locator('#title')).toHaveValue('登録済み A');
  await panel.locator('#title').fill('A を直した');
  await panel.locator('#submit').click();
  await expect(panel.locator('#notice')).toHaveText('保存しました');
  const titles = (await listBookmarks(extPage)).map((b) => b.title).sort();
  expect(titles).toEqual(['A を直した', 'og ページ'].sort());
});

test('サイドパネル：入力中に同じページが先に登録されても、入力した内容を消さずに保存できる', async ({ context, sw, extensionId, extPage, server }) => {
  const url = `${server.origin}/og`;
  const { windowId } = await openWindowWith(sw, [url]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'create');
  await panel.locator('#title').fill('自分で付けた題');
  await panel.locator('#tags .tag-text').fill('下書き');
  // 別の経路（ショートカットなど）で先に登録される。
  await seedBookmarks(extPage, { bookmarks: [{ title: '先に登録', url, favorite: true, tags: ['既存'] }] });
  await panel.locator('#submit').click();
  await expect(panel.locator('#notice')).toContainText('先に登録されていました');
  await expect(panel.locator('#form')).toHaveAttribute('data-mode', 'edit');
  // 変えたタイトルと足したタグだけを重ね、先に付いていた星とタグは残す。
  await expect(panel.locator('#title')).toHaveValue('自分で付けた題');
  await expect(panel.locator('#tags .tag-chip')).toHaveText(['既存×', '下書き×']);
  await expect(panel.locator('#favorite')).toHaveAttribute('aria-pressed', 'true');
  await panel.locator('#submit').click();
  await expect(panel.locator('#notice')).toHaveText('保存しました');
  const [bm] = await listBookmarks(extPage);
  expect(bm).toMatchObject({ title: '自分で付けた題', favorite: true });
  expect((await tagsByTitle(extPage))['自分で付けた題']).toEqual(['下書き', '既存'].sort());
});

test('サイドパネル：タブの切り替え中に押した削除は、切り替え先のページを消さない', async ({ context, sw, extensionId, extPage, server }) => {
  const a = `${server.origin}/article/A`;
  const b = `${server.origin}/article/B`;
  await seedBookmarks(extPage, { bookmarks: [{ title: 'A', url: a }, { title: 'B', url: b }] });
  const { windowId, tabIds } = await openWindowWith(sw, [b, a]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#title')).toHaveValue('A');
  await panel.locator('#delete').click();
  await expect(panel.locator('#delete')).toHaveText('もう一度押すと削除');
  // 切り替え先のページ状態の取得を遅らせ、その間に前のフォームの削除を押す。
  await panel.evaluate(() => {
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (m) => {
      if (m?.type === 'getPageState') await new Promise((r) => setTimeout(r, 800));
      return original(m);
    };
  });
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[0]);
  await panel.waitForTimeout(100);
  await panel.locator('#delete').evaluate((el) => el.click());
  await expect(panel.locator('#title')).toHaveValue('B');
  await expect(panel.locator('#delete')).toHaveText('削除');
  expect((await listBookmarks(extPage)).map((x) => x.title).sort()).toEqual(['A', 'B']);
});

test('サイドパネル：切り替え先のタブを調べている間に押した削除は、前のページを消さない', async ({ context, sw, extensionId, extPage, server }) => {
  const a = `${server.origin}/article/A`;
  const b = `${server.origin}/article/B`;
  await seedBookmarks(extPage, { bookmarks: [{ title: 'A', url: a }, { title: 'B', url: b }] });
  const { windowId, tabIds } = await openWindowWith(sw, [b, a]);
  const panel = await openSidePanel(context, sw, extensionId, windowId);
  await expect(panel.locator('#title')).toHaveValue('A');
  await panel.locator('#delete').click();
  await expect(panel.locator('#delete')).toHaveText('もう一度押すと削除');
  // 今のタブを調べる問い合わせを遅らせ、その間に前のフォームの削除を押す。
  await panel.evaluate(() => {
    const original = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (q) => {
      if (q?.active) await new Promise((r) => setTimeout(r, 800));
      return original(q);
    };
  });
  await sw.evaluate((id) => chrome.tabs.update(id, { active: true }), tabIds[0]);
  await panel.waitForTimeout(100);
  await panel.locator('#delete').evaluate((el) => el.click());
  await expect(panel.locator('#title')).toHaveValue('B');
  await expect(panel.locator('#delete')).toHaveText('削除');
  expect((await listBookmarks(extPage)).map((x) => x.title).sort()).toEqual(['A', 'B']);
});

test('タグの管理：書きかけの名前と統合先は、別の画面の変更で描き直しても残る', async ({ context, extensionId, extPage }) => {
  await seedBookmarks(extPage, sample());
  const page = await openList(context, extensionId);
  await page.locator('#manage-tags').click();
  await manageRow(page, 'スパイス').locator('[data-action="rename"]').click();
  await page.locator('.tag-rename-input').fill('香辛料（書きかけ）');
  await seedBookmarks(extPage, { bookmarks: [{ title: '別画面で追加', url: 'https://other.example/', tags: ['新規'] }] });
  await page.evaluate(() => window.pagemarkList.reloadData());
  await expect(manageRow(page, '新規')).toHaveCount(1);
  await expect(page.locator('.tag-rename-input')).toHaveValue('香辛料（書きかけ）');
  await page.locator('.tag-manage-row [data-action="cancel"]').click();

  await manageRow(page, '夕飯').locator('[data-action="merge"]').click();
  await manageRow(page, '夕飯').locator('.tag-merge-target').selectOption({ label: '新規' });
  await page.evaluate(() => window.pagemarkList.reloadData());
  await expect(manageRow(page, '夕飯').locator('.tag-merge-target')).toHaveValue(await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    return (await (await PagemarkDb.open()).listTags()).find((t) => t.name === '新規').id;
  }));
});

test('右クリックの「サイドパネルで開く」は、パネルを開けないときに一覧を開いて何も起きないままにしない', async ({ context, sw }) => {
  const listPromise = context.waitForEvent('page', (p) => p.url().endsWith('/pages/list.html'));
  // テストからの呼び出しは利用者の操作ではないので sidePanel.open() は断られ、代わりの動作になる。
  const result = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({});
    return globalThis.pagemark.onMenuClicked({ menuItemId: 'pagemark-open-side-panel' }, tab);
  });
  expect(result).toBe('list');
  await listPromise;
});

test('タグの管理：削除の確認中に同じタグが別のブックマークに付いたら、件数を出し直して確かめ直す', async ({ context, extensionId, extPage }) => {
  await seedBookmarks(extPage, sample());
  const page = await openList(context, extensionId);
  await page.locator('#manage-tags').click();
  await manageRow(page, '夕飯').locator('[data-action="delete"]').click();
  await expect(page.locator('#confirm-message')).toContainText('付いている 1 件');
  await extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const bm = (await db.listBookmarks()).find((b) => b.title === 'タグなし');
    await db.updateBookmark(bm.id, { tags: { add: ['夕飯'], remove: [] } });
    db.close();
  });
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#confirm-message')).toContainText('件数を確かめ直してください');
  await expect(page.locator('#confirm-message')).toContainText('付いている 2 件');
  expect((await tagsByTitle(extPage))['タグなし']).toEqual(['夕飯']);
  await page.locator('#confirm-ok').click();
  await expect(manageRow(page, '夕飯')).toHaveCount(0);
  expect((await tagsByTitle(extPage))['タグなし']).toEqual([]);
});
