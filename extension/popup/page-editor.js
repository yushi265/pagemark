import { flattenTree } from '../lib/folder-tree.js';
import { hostnameOf } from '../lib/url.js';
import { formatDateTime } from '../lib/badge.js';
import { linkStatusLabel } from '../lib/link-status.js';
import { sendMessage, notifyDataChanged } from '../lib/messaging.js';
import { TagInput } from '../lib/tag-input.js';
import { sameTagNames, tagChanges } from '../lib/tags.js';

const $ = (id) => document.getElementById(id);

// popup とサイドパネルで同じ「今のページ」の登録・編集フォームを使う。サイドパネルはタブを切り替えるたびに show() を呼び直す。
export function createPageEditor({ db, onChange = () => {} }) {
  const state = { tabId: null, page: null, bookmark: null, favorite: false, thumbUrl: null, initial: null, shownTags: [], tagNames: new Map() };
  let seq = 0;
  let deleteArmedUntil = 0;
  // タブを切り替えてから新しいページの内容がフォームに揃うまでの間に押された登録・削除は、
  // 見えている前のページではなく切り替え先を対象にしてしまうので受け付けない。
  let ready = false;

  function lock() {
    ready = false;
    $('form').inert = true;
    deleteArmedUntil = 0;
    $('delete').textContent = '削除';
  }
  const tagInput = new TagInput($('tags'));

  function showNotice(text, isError = false) {
    const el = $('notice');
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.hidden = !text;
  }

  function renderVisit(visits) {
    const el = $('visit');
    el.hidden = false;
    if (visits.count > 0) {
      el.textContent = `前に ${visits.count} 回見ています（前回 ${formatDateTime(visits.lastVisitTime)}）`;
      el.classList.add('seen');
    } else {
      el.textContent = '初めて見るページです';
      el.classList.remove('seen');
    }
    el.dataset.count = String(visits.count);
  }

  async function renderFolders(selectedId) {
    const select = $('folder');
    select.replaceChildren(new Option('（フォルダなし）', ''));
    for (const { folder, depth } of flattenTree(await db.listFolders())) {
      select.append(new Option(`${'　'.repeat(depth)}${folder.name}`, folder.id));
    }
    select.value = selectedId ?? '';
  }

  function setFavorite(on) {
    state.favorite = on;
    $('favorite').setAttribute('aria-pressed', String(on));
  }

  function currentFields() {
    return { title: $('title').value, folderId: $('folder').value || null, favorite: state.favorite, tags: tagInput.names };
  }

  async function renderForm(mySeq) {
    const bm = state.bookmark;
    const tags = await db.listTags();
    if (mySeq !== seq) return;
    state.tagNames = new Map(tags.map((t) => [t.id, t.name]));
    tagInput.setAvailable(tags);
    $('form').hidden = false;
    $('title').value = bm ? bm.title : state.page.title;
    await renderFolders(bm?.folderId ?? null);
    setFavorite(bm ? bm.favorite : false);
    state.shownTags = bm ? bm.tagIds.filter((id) => state.tagNames.has(id)).map((id) => ({ id, name: state.tagNames.get(id) })) : [];
    tagInput.names = state.shownTags.map((t) => t.name);
    $('submit').textContent = bm ? '保存' : '登録';
    $('delete').hidden = !bm;
    $('delete').textContent = '削除';
    deleteArmedUntil = 0;
    $('form').dataset.mode = bm ? 'edit' : 'create';
    state.initial = currentFields();
    ready = true;
    $('form').inert = false;

    if (state.thumbUrl) URL.revokeObjectURL(state.thumbUrl);
    state.thumbUrl = null;
    const thumb = bm ? await db.getThumb(bm.id) : null;
    if (mySeq !== seq) return;
    $('thumb').hidden = !thumb?.blob;
    if (thumb?.blob) {
      state.thumbUrl = URL.createObjectURL(thumb.blob);
      $('thumb').src = state.thumbUrl;
    }

    const meta = $('meta');
    meta.replaceChildren();
    if (bm) {
      const link = await db.getLinkCheck(bm.id);
      if (mySeq !== seq) return;
      meta.append(`登録 ${formatDateTime(bm.createdAt)} `);
      const label = linkStatusLabel(link);
      const chip = document.createElement('span');
      chip.className = `link-status ${label.cls}`;
      chip.textContent = label.text;
      chip.title = label.title;
      meta.append(chip);
    }
  }

  // タブを素早く切り替えると前のタブの読み込みが後から終わることがあるため、最後に始めた表示だけを画面に出す。
  async function show(tabId) {
    const mySeq = ++seq;
    lock();
    state.tabId = tabId;
    state.initial = null;
    if (tabId === null) {
      showNotice('対象のタブが見つかりません', true);
      return;
    }
    const page = await sendMessage({ type: 'getPageState', tabId });
    if (mySeq !== seq) return;
    state.page = page;
    showNotice('');
    $('page-title').textContent = page.title || page.url;
    $('page-host').textContent = hostnameOf(page.url);
    if (page.url) {
      const fav = new URL(chrome.runtime.getURL('/_favicon/'));
      fav.searchParams.set('pageUrl', page.url);
      fav.searchParams.set('size', '32');
      $('favicon').src = fav.href;
    } else {
      $('favicon').removeAttribute('src');
    }
    if (!page.supported) {
      $('visit').hidden = true;
      $('form').hidden = true;
      $('unsupported').hidden = false;
      return;
    }
    $('unsupported').hidden = true;
    renderVisit(page.visits);
    state.bookmark = page.bookmark;

    const raw = await sendMessage({ type: 'takeNotice', tabId });
    if (mySeq !== seq) return;
    // ショートカット直後に開けなかった場合の知らせが、後で別のページを開いたときに出ないようにする。
    const notice = raw && raw.bookmarkId === page.bookmark?.id && Date.now() - raw.at < 60_000 ? raw : null;
    if (notice?.status === 'created') showNotice('登録しました。必要ならフォルダやタイトル、タグを直してください。');
    else if (notice?.status === 'exists' || page.bookmark) showNotice('登録済みのページです。内容を編集できます。');
    await renderForm(mySeq);
  }

  function isDirty() {
    if (!state.initial) return false;
    const now = currentFields();
    return (
      now.title !== state.initial.title ||
      now.folderId !== state.initial.folderId ||
      now.favorite !== state.initial.favorite ||
      !sameTagNames(now.tags, state.initial.tags)
    );
  }

  function restoreDraft(fields) {
    $('title').value = fields.title;
    $('folder').value = fields.folderId ?? '';
    setFavorite(fields.favorite);
    tagInput.names = fields.tags;
  }

  async function submit(event) {
    event.preventDefault();
    if (!ready) return;
    const button = $('submit');
    button.disabled = true;
    const mySeq = seq;
    const fields = currentFields();
    const shown = state.bookmark;
    try {
      if (shown) {
        // 開いている間に一覧で変えた項目を古い値で書き戻さないよう、ここで変えた項目だけを保存する。
        const patch = {};
        if (fields.title !== state.initial.title) patch.title = fields.title;
        if (fields.folderId !== state.initial.folderId) patch.folderId = fields.folderId;
        if (fields.favorite !== state.initial.favorite) patch.favorite = fields.favorite;
        const tags = tagChanges(state.shownTags, fields.tags);
        if (tags) patch.tags = tags;
        const updated = Object.keys(patch).length ? await db.updateBookmark(shown.id, patch, { expectedUrl: shown.url }) : shown;
        await notifyDataChanged();
        onChange();
        // 保存中に別のタブへ切り替わっていたら、その結果を今のタブのフォームに持ち込まない。
        if (mySeq !== seq) return;
        state.bookmark = updated;
        showNotice('保存しました');
        await renderForm(mySeq);
        return;
      }
      button.textContent = '登録中…';
      const result = await sendMessage({
        type: 'register',
        tabId: state.tabId,
        expectedKey: state.page.key,
        title: fields.title,
        folderId: fields.folderId,
        favorite: fields.favorite,
        tags: fields.tags,
      });
      await notifyDataChanged();
      onChange();
      if (mySeq !== seq) return;
      state.bookmark = result.bookmark;
      await renderForm(mySeq);
      if (result.status === 'created') {
        showNotice('登録しました');
      } else {
        // 入力している間にショートカットなどで先に登録されていた。入力を既存の内容で消さず、保存で反映できるようにする。
        restoreDraft(fields);
        showNotice('このページは先に登録されていました。入力した内容は「保存」で反映します。');
      }
    } catch (e) {
      if (mySeq !== seq) return;
      showNotice(e.message, true);
      $('submit').textContent = state.bookmark ? '保存' : '登録';
    } finally {
      button.disabled = false;
    }
  }

  // action popup ではネイティブの confirm() が環境によって出なかったり popup ごと閉じたりするため、2 度押しで確かめる。
  async function remove() {
    if (!ready || !state.bookmark) return;
    if (Date.now() > deleteArmedUntil) {
      deleteArmedUntil = Date.now() + 4000;
      $('delete').textContent = 'もう一度押すと削除';
      setTimeout(() => {
        if (Date.now() > deleteArmedUntil) $('delete').textContent = '削除';
      }, 4100);
      return;
    }
    deleteArmedUntil = 0;
    $('delete').textContent = '削除';
    const mySeq = seq;
    try {
      await db.deleteBookmark(state.bookmark.id, { expectedUrl: state.bookmark.url });
      await notifyDataChanged();
      onChange();
      if (mySeq !== seq) return;
      state.bookmark = null;
      showNotice('削除しました');
      await renderForm(mySeq);
    } catch (e) {
      if (mySeq === seq) showNotice(e.message, true);
    }
  }

  $('form').addEventListener('submit', submit);
  $('favorite').addEventListener('click', () => setFavorite(!state.favorite));
  $('delete').addEventListener('click', remove);

  return {
    show,
    isDirty,
    showNotice,
    get tabId() {
      return state.tabId;
    },
    get pageKey() {
      return state.page?.key ?? null;
    },
  };
}
