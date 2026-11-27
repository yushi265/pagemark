const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });

export function compareFolders(a, b) {
  return collator.compare(a.name, b.name) || a.createdAt - b.createdAt;
}

export function childrenMap(folders) {
  const map = new Map();
  for (const f of folders) {
    const parent = f.parentId ?? null;
    if (!map.has(parent)) map.set(parent, []);
    map.get(parent).push(f);
  }
  for (const list of map.values()) list.sort(compareFolders);
  return map;
}

export function descendantIds(folders, rootId) {
  const children = childrenMap(folders);
  const result = [];
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop();
    result.push(id);
    for (const child of children.get(id) ?? []) stack.push(child.id);
  }
  return result;
}

export function flattenTree(folders) {
  const children = childrenMap(folders);
  const out = [];
  const walk = (parentId, depth) => {
    for (const f of children.get(parentId) ?? []) {
      out.push({ folder: f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function folderPath(folders, id) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const names = [];
  let cur = byId.get(id);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    names.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return names.join(' / ');
}

export function canMoveFolder(folders, folderId, newParentId) {
  if (newParentId === null) return true;
  if (folderId === newParentId) return false;
  if (!folders.some((f) => f.id === newParentId)) return false;
  return !descendantIds(folders, folderId).includes(newParentId);
}
