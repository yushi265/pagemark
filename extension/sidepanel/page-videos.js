import { REFUSALS } from '../lib/media-policy.js';
import { sendMessage } from '../lib/messaging.js';
import {
  sizeText,
  videoRow,
  applyProgress,
  runVideoAction,
  videoFolderState,
  ensureFolderPermission,
  renderPermissionBanner,
  DEFAULT_VIDEO_DIR,
} from '../lib/video-view.js';

const $ = (id) => document.getElementById(id);

const KIND_LABELS = { hls: 'HLS', mp4: 'mp4' };

function aboutText(item) {
  switch (item.status) {
    case 'checking':
      return '確かめています…';
    case 'refused':
      return REFUSALS[item.reason] ?? '保存できません';
    case 'unknown':
      return `長さや画質は分かりませんでした（${item.message}）`;
    default:
      return sizeText(item) || '最高画質で保存します';
  }
}

function detectedRow(item) {
  const li = document.createElement('li');
  li.className = `detected-row ${item.status}`;
  li.dataset.mediaId = item.id;
  const kind = document.createElement('span');
  kind.className = 'kind';
  kind.textContent = KIND_LABELS[item.kind] ?? item.kind;
  const about = document.createElement('span');
  about.className = 'about';
  about.textContent = aboutText(item);
  about.title = item.url;
  li.append(kind, about);
  if (item.status !== 'refused') {
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'primary';
    save.textContent = '保存';
    save.dataset.action = 'save';
    li.append(save);
  }
  return li;
}

// サイドパネルの「動画」タブ。見つけた動画の保存と、このページで保存した動画の進み具合を出す。
export function createPageVideos({ db }) {
  // 開いて見た動画を、ページごとに覚える。ページが変わったら、そこで見つかった動画はどれもまだ見ていないものになる。
  const state = { tabId: null, page: null, videos: [], seen: { key: null, ids: new Set() } };
  let seq = 0;

  function notice(text, isError = false) {
    const el = $('video-notice');
    el.textContent = text;
    el.classList.toggle('error', isError);
    el.hidden = !text;
  }

  function renderMark() {
    const page = state.page ?? { media: [] };
    const savable = page.media.filter((m) => m.status !== 'refused').map((m) => m.id);
    if (state.seen.key !== page.key) state.seen = { key: page.key, ids: new Set() };
    if (!$('panel-videos').hidden) for (const id of savable) state.seen.ids.add(id);
    const unseen = savable.some((id) => !state.seen.ids.has(id));
    const mark = $('video-mark');
    mark.hidden = savable.length === 0;
    mark.textContent = `▶ ${savable.length}`;
    mark.classList.toggle('unseen', unseen);
    $('tab-videos').title =
      savable.length > 0 ? `このページで保存できる動画が ${savable.length} 本あります${unseen ? '（新しく見つかりました）' : ''}` : '';
  }

  // 保存先フォルダの許可切れの知らせはどのタブを開いていても上に出すので、登録できないページでも描く。
  async function render() {
    const mySeq = ++seq;
    const [page, folder] = await Promise.all([
      state.tabId === null ? { supported: false, media: [] } : sendMessage({ type: 'getPageMedia', tabId: state.tabId }),
      videoFolderState(db),
    ]);
    const videos = page.bookmarkId ? await db.listVideosOfBookmark(page.bookmarkId) : [];
    // タブを切り替えた後に、前のタブの読み込みが遅れて終わっても描かない。
    if (mySeq !== seq) return;
    state.page = page;
    state.videos = videos;
    renderPermissionBanner($('video-permission'), folder, { db, onChange: render });
    renderMark();
    $('video-unsupported').hidden = page.supported;
    $('video-body').hidden = !page.supported;
    if (!page.supported) return;
    $('detected').replaceChildren(...page.media.map(detectedRow));
    $('detected-empty').hidden = page.media.length > 0;
    $('saved-videos').replaceChildren(...videos.map((v) => videoRow(v)));
    $('saved-empty').hidden = videos.length > 0;
    $('video-dest').textContent = `保存先: ${folder.handle ? folder.name : DEFAULT_VIDEO_DIR}（一覧の「設定」で変えられます）`;
  }

  function show(tabId) {
    if (tabId !== state.tabId) notice('');
    state.tabId = tabId;
    return render();
  }

  async function save(mediaId, button) {
    const page = state.page;
    button.disabled = true;
    try {
      // 許可の確認ダイアログは、クリックからあまり時間が経つと出せなくなるので、最初に確かめる。
      if (!(await ensureFolderPermission(db))) {
        notice('保存先フォルダへの書き込みが許可されなかったので、保存を始めませんでした。一覧の「設定」で保存先を選び直せます。', true);
        return;
      }
      // ここで許可を出し直した場合に備えて、許可を待っていた保存も続ける。
      await sendMessage({ type: 'resumeVideos' });
      const result = await sendMessage({ type: 'saveVideo', tabId: state.tabId, mediaId, expectedKey: page.key });
      notice(result.registered === 'created' ? 'ページを登録して、動画の保存を始めました。' : '動画の保存を始めました。');
    } catch (e) {
      notice(e.message, true);
    } finally {
      button.disabled = false;
      await render();
    }
  }

  $('detected').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action="save"]');
    const id = button?.closest('.detected-row')?.dataset.mediaId;
    if (id) save(id, button);
  });

  $('saved-videos').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-video-action]');
    const video = state.videos.find((v) => v.id === button?.closest('.video-row')?.dataset.videoId);
    if (!video) return;
    try {
      await runVideoAction(button.dataset.videoAction, video, { db });
    } catch (e) {
      notice(e.message, true);
    }
    await render();
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'video:progress') applyProgress($('saved-videos'), message);
    else if (message?.type === 'videosChanged' || (message?.type === 'mediaChanged' && message.tabId === state.tabId)) render();
  });

  return { show, render, renderMark };
}
