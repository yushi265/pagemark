// 保存の記録がとりうる状態と、そこから移れる先。同じ知らせが二度届いたり、中止と完了が行き違ったりしても、
// 表にない移り方は受け付けないので、記録が壊れた組み合わせ（完了したのに中止など）にならない。
export const TRANSITIONS = Object.freeze({
  queued: ['running', 'waiting', 'cancelled'],
  waiting: ['queued', 'cancelled'],
  running: ['done', 'failed', 'cancelled', 'waiting'],
  failed: ['queued'],
  cancelled: ['queued'],
  done: [],
});

export const ACTIVE_STATUSES = Object.freeze(['queued', 'waiting', 'running']);

export function canTransition(from, to) {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function isActive(video) {
  return ACTIVE_STATUSES.includes(video.status);
}

export const FAILURE_MESSAGES = Object.freeze({
  interrupted: '保存の途中でブラウザか拡張が止まりました',
  permission: '保存先フォルダへの書き込みが許可されていません',
});
