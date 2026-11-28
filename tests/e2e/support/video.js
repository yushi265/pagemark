import { Input, ALL_FORMATS, BufferSource } from 'mediabunny';

// 保存した mp4 を Mediabunny で読み直し、最高画質（640×360）の映像と音声が入っているかを見る。
export async function describeMp4(bytes) {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(bytes) });
  const video = await input.getPrimaryVideoTrack();
  const audio = await input.getPrimaryAudioTrack();
  return {
    format: (await input.getFormat()).name,
    width: video?.displayWidth,
    height: video?.displayHeight,
    audio: Boolean(audio),
    duration: await input.computeDuration(),
  };
}

export async function videosInDb(extPage) {
  return extPage.evaluate(async () => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const list = await db.listVideos();
    db.close();
    return list;
  });
}

export async function mediaOf(sw, tabId) {
  return sw.evaluate(async (id) => (await globalThis.pagemark.getPageState(id)).media ?? [], tabId);
}

export async function chooseOpfsFolder(extPage, name = 'chosen') {
  await extPage.evaluate(async (dirName) => {
    const { PagemarkDb } = await import('/lib/db.js');
    const db = await PagemarkDb.open();
    const root = await navigator.storage.getDirectory();
    await db.setVideoFolder(await root.getDirectoryHandle(dirName, { create: true }));
    db.close();
  }, name);
}

export async function opfsFiles(extPage, name = 'chosen') {
  return extPage.evaluate(async (dirName) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirName);
    const out = [];
    for await (const [file] of dir.entries()) out.push(file);
    return out.sort();
  }, name);
}

// 選んだフォルダ（OPFS）に保存したファイルの中身を読む。
export async function opfsFileBytes(extPage, file, name = 'chosen') {
  const bytes = await extPage.evaluate(
    async ({ dirName, fileName }) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(dirName);
      const data = new Uint8Array(await (await (await dir.getFileHandle(fileName)).getFile()).arrayBuffer());
      return Array.from(data);
    },
    { dirName: name, fileName: file },
  );
  return new Uint8Array(bytes);
}

export async function saveFirstMedia(sw, tabId) {
  return sw.evaluate(async (id) => {
    const { media } = await globalThis.pagemark.getPageState(id);
    return (await globalThis.pagemark.videos.save({ tabId: id, mediaId: media[0].id })).video.id;
  }, tabId);
}
