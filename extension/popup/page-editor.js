import { flattenTree } from '../lib/folder-tree.js';
import { hostnameOf } from '../lib/url.js';
import { formatDate, formatDateTime } from '../lib/badge.js';
import { describeVisitGap, visitOrdinal } from '../lib/visit-gap.js';
import { linkStatusLabel } from '../lib/link-status.js';
import { sendMessage, notifyDataChanged } from '../lib/messaging.js';
import { TagInput } from '../lib/tag-input.js';
import { sameTagNames, tagChanges } from '../lib/tags.js';
import { DISMISSED_KEY, loadDismissed, dismissedEntry } from '../lib/dismissed.js';
import { SETTINGS_KEY, loadSettings, hidesDismissedOn, setHideDismissedOn } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);

// popup とサイドパネルで同じ「今のページ」の登録・編集フォームを使う。サイドパネルはタブを切り替えるたびに show() を呼び直す。
export function createPageEditor({ db, onChange = () => {}, onRegisterNotice = () => {} }) {
  const state = { tabId: null, page: null, bookmark: null, favorite: false, thumbUrl: null, initial: null, shownTags: [], tagNames: new Map() };
  let seq = 0;
  let deleteArmedUntil = 0;
  // タブを切り替えてから新しいページの内容がフォームに揃うまでの間に押された登録・削除は、
  // 見えている前のページではなく切り替え先を対象にしてしまうので受け付けない。
  let ready = false;

  // ready を下ろすだけだと、ロックの前に始まった表示が後から終わってフォームを開け直してしまうので、順番も進める。
  function lock() {
    ready = false;
    $('form').inert = true;
    deleteArmedUntil = 0;
    $('delete').textContent = '削除';
    return ++seq;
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
    const gap = document.createElement('strong');
    gap.className = 'visit-gap';
    gap.textContent = describeVisitGap(visits, Date.now());
    const lines = [gap];
    if (visits.count > 0) {
      const detail = (text) => Object.assign(document.createElement('div'), { className: 'visit-detail', textContent: text });
      lines.push(detail(`今回で ${visitOrdinal(visits)} 回目（前回 ${formatDateTime(visits.lastVisitTime)}）`));
      lines.push(detail(`最初に見た日 ${formatDate(visits.firstVisitTime)}`));
    }
    el.replaceChildren(...lines);
    el.classList.toggle('seen', visits.count > 0);
    el.dataset.count = String(visits.count);
  }

  // ×は右クリックやショートカット、一覧からも変わるので、フォームとは別に保存先の変化で描き直す。
  let dismissSeq = 0;
  async function renderDismiss() {
    const mySeq = ++dismissSeq;
    const page = state.page;
    if (!page?.supported) {
      $('dismiss').hidden = true;
      return;
    }
    const [list, settings] = await Promise.all([loadDismissed(), loadSettings()]);
    if (mySeq !== dismissSeq || page !== state.page) return;
    const entry = dismissedEntry(list, page.url);
    $('dismiss').hidden = false;
    $('dismissed-note').hidden = !entry;
    $('dismissed-note').textContent = entry ? `×を付けたページです（${formatDate(entry.at)} に付けました）` : '';
    $('dismiss-toggle').textContent = entry ? '× を外す' : '× もう見ない';
    $('dismiss-toggle').setAttribute('aria-pressed', String(Boolean(entry)));
    $('hide-site').checked = hidesDismissedOn(settings, hostnameOf(page.url));
  }

  async function toggleDismiss() {
    if (!state.page?.supported) return;
    const button = $('dismiss-toggle');
    button.disabled = true;
    try {
      await sendMessage({ type: 'toggleDismissed', tabId: state.tabId, expectedKey: state.page.key });
    } catch (e) {
      showNotice(e.message, true);
    } finally {
      button.disabled = false;
    }
  }

  // あとで見るは右クリックやショートカット、カードの「見た」からも変わるので、フォームとは別に描き直す。
  let laterSeq = 0;
  async function renderLater() {
    const mySeq = ++laterSeq;
    const page = state.page;
    if (!page?.supported) return;
    const item = await db.findLaterByUrl(page.url);
    if (mySeq !== laterSeq || page !== state.page) return;
    $('later-toggle').textContent = item ? 'あとで見る から外す' : 'あとで見る';
    $('later-toggle').setAttribute('aria-pressed', String(Boolean(item)));
  }

  async function toggleLater() {
    if (!state.page?.supported) return;
    const button = $('later-toggle');
    button.disabled = true;
    try {
      const { later } = await sendMessage({ type: 'toggleLater', tabId: state.tabId, expectedKey: state.page.key });
      showNotice(later ? 'あとで見る に追加しました' : 'あとで見る から外しました');
      await renderLater();
    } catch (e) {
      showNotice(e.message, true);
    } finally {
      button.disabled = false;
    }
  }

  function renderFolders(folders, selectedId) {
    const select = $('folder');
    select.replaceChildren(new Option('（フォルダなし）', ''));
    for (const { folder, depth } of flattenTree(folders)) {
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

  // 読み込みを待つ間に別のタブへ切り替わると、古い描画が新しい対象のフォームを書き換えてロックを外すので、
  // 必要なデータを読み終えて表示対象がまだ同じことを確かめてから、フォームを一度に書き換える。
  async function renderForm(mySeq, { keepDraft = false } = {}) {
    const bm = state.bookmark;
    const [tags, folders] = await Promise.all([db.listTags(), db.listFolders()]);
    if (mySeq !== seq) return false;
    // 読み込みを待つ間にも入力は続くので、書き換える直前の入力を重ねる。
    const draft = keepDraft ? { fields: currentFields(), initial: state.initial } : null;
    state.tagNames = new Map(tags.map((t) => [t.id, t.name]));
    tagInput.setAvailable(tags);
    $('form').hidden = false;
    $('title').value = bm ? bm.title : state.page.title;
    renderFolders(folders, bm?.folderId ?? null);
    setFavorite(bm ? bm.favorite : false);
    state.shownTags = bm ? bm.tagIds.filter((id) => state.tagNames.has(id)).map((id) => ({ id, name: state.tagNames.get(id) })) : [];
    tagInput.names = state.shownTags.map((t) => t.name);
    $('submit').textContent = bm ? '保存' : '登録';
    $('delete').hidden = !bm;
    $('delete').textContent = '削除';
    deleteArmedUntil = 0;
    $('form').dataset.mode = bm ? 'edit' : 'create';
    state.initial = currentFields();
    if (draft) restoreDraft(draft.fields, draft.initial);
    ready = true;
    $('form').inert = false;

    if (state.thumbUrl) URL.revokeObjectURL(state.thumbUrl);
    state.thumbUrl = null;
    const thumb = bm ? await db.getThumb(bm.id) : null;
    if (mySeq !== seq) return false;
    $('thumb').hidden = !thumb?.blob;
    if (thumb?.blob) {
      state.thumbUrl = URL.createObjectURL(thumb.blob);
      $('thumb').src = state.thumbUrl;
    }

    const meta = $('meta');
    meta.replaceChildren();
    if (bm) {
      const link = await db.getLinkCheck(bm.id);
      if (mySeq !== seq) return false;
      meta.append(`登録 ${formatDateTime(bm.createdAt)} `);
      const label = linkStatusLabel(link);
      const chip = document.createElement('span');
      chip.className = `link-status ${label.cls}`;
      chip.textContent = label.text;
      chip.title = label.title;
      meta.append(chip);
    }
    return true;
  }

  async function takeRegisterNotice(tabId, bookmarkId) {
    if (!bookmarkId) return null;
    const raw = await sendMessage({ type: 'takeNotice', tabId, bookmarkId });
    // ショートカット直後に開けなかった場合の知らせが、後で別のページを開いたときに出ないようにする。
    return raw && Date.now() - raw.at < 60_000 ? raw : null;
  }

  // 書きかけのフォームを描き直すと入力が消えるので、登録された内容に書きかけで変えた項目だけを重ね、
  // 先に登録されていた場合と同じく「保存」で反映できるようにする。
  async function showRegisterNoticeOverDraft() {
    const mySeq = seq;
    if (!state.page?.supported) return;
    const bookmark = await db.findBookmarkByUrl(state.page.url);
    if (!bookmark || mySeq !== seq) return;
    const notice = await takeRegisterNotice(state.tabId, bookmark.id);
    if (!notice || mySeq !== seq) return;
    onRegisterNotice();
    if (!state.bookmark) {
      state.bookmark = bookmark;
      if (!(await renderForm(mySeq, { keepDraft: true }))) return;
    }
    showNotice(
      notice.status === 'created'
        ? '登録しました。書きかけの内容は「保存」で反映します。'
        : '登録済みのページです。書きかけの内容は「保存」で反映します。',
    );
  }

  // タブを素早く切り替えると前のタブの読み込みが後から終わることがあるため、最後に始めた表示だけを画面に出す。
  async function show(tabId) {
    const mySeq = lock();
    state.tabId = tabId;
    state.initial = null;
    if (tabId === null) {
      $('dismiss').hidden = true;
      showNotice('対象のタブが見つかりません', true);
      return;
    }
    const page = await sendMessage({ type: 'getPageState', tabId });
    if (mySeq !== seq) return;
    state.page = page;
    renderDismiss();
    renderLater();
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

    const notice = await takeRegisterNotice(tabId, page.bookmark?.id);
    if (mySeq !== seq) return;
    if (notice) onRegisterNotice();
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

  // 先に登録された項目には、登録フォームで利用者が実際に変えた項目だけを重ねる。初期値のまま重ねると、
  // 先に付いていた星やタグを外す保存になる。
  function restoreDraft(fields, createInitial) {
    if (fields.title !== createInitial.title) $('title').value = fields.title;
    if (fields.folderId !== createInitial.folderId) $('folder').value = fields.folderId ?? '';
    if (fields.favorite !== createInitial.favorite) setFavorite(fields.favorite);
    const added = fields.tags.filter((n) => !createInitial.tags.includes(n));
    if (added.length > 0) tagInput.names = [...tagInput.names, ...added];
  }

  async function submit(event) {
    event.preventDefault();
    if (!ready) return;
    const button = $('submit');
    button.disabled = true;
    const mySeq = seq;
    const fields = currentFields();
    const shown = state.bookmark;
    const createInitial = state.initial;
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
        if (await renderForm(mySeq)) showNotice('保存しました');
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
      // 描画を待つ間に別のタブへ移っていたら、知らせも下書きも移った先のフォームには入れない。
      if (!(await renderForm(mySeq))) return;
      if (result.status === 'created') {
        showNotice('登録しました');
      } else {
        // 入力している間にショートカットなどで先に登録されていた。入力を既存の内容で消さず、保存で反映できるようにする。
        restoreDraft(fields, createInitial);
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
  $('dismiss-toggle').addEventListener('click', toggleDismiss);
  $('later-toggle').addEventListener('click', toggleLater);
  $('hide-site').addEventListener('change', () => {
    if (state.page?.supported) setHideDismissedOn(hostnameOf(state.page.url), $('hide-site').checked).catch((e) => showNotice(e.message, true));
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[DISMISSED_KEY] || changes[SETTINGS_KEY])) renderDismiss();
  });

  return {
    show,
    renderLater,
    showRegisterNoticeOverDraft,
    lock,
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
