import {orderSessions} from './program.js';

/**
 * 大屏播报的纯领域规则。时间一律使用服务端场馆时钟（当天分钟数），
 * 任何场次都不依赖观众设备本地时间。
 */

export const LEAD_CHOICES = Object.freeze([5, 10, 15, 30]);
export const DEFAULT_LEAD = 15;

export function normalizeLead(value) {
  const lead = Number(value);
  if (!Number.isInteger(lead) || !LEAD_CHOICES.includes(lead)) return DEFAULT_LEAD;
  return lead;
}

/**
 * 播报队列：已开始且尚未结束（进行中），或在提前关注时段内开始的有效场次。
 * 按开始时间稳定排序，已取消场次不进队列，但仍可能触发紧急提示。
 */
export function buildQueue(rows, now, lead) {
  if (!Number.isInteger(now) || now < 0 || now > 1439) throw new Error('场馆时间无效');
  const window = normalizeLead(lead);
  return orderSessions(rows.filter(row => row.state === 'scheduled' &&
    row.start <= now + window && row.end > now));
}

/**
 * 判断一批变更事件中是否有需要立即上屏的紧急取消。
 * 必须传入“变更前”的行数据：取消生效后该场次已离开播报队列，
 * 但只要取消前它正在显示、进行中或处于提前关注时段，就要立即插播。
 * 普通改期、改馆不属于紧急事件，由轮播原地吸收。
 */
export function findUrgent(events, {rowsBefore, now, lead, displayedId}) {
  const queuedBefore = new Set(buildQueue(rowsBefore, now, lead).map(row => row.id));
  for (const event of [...events].reverse()) {
    if (event.session?.state === 'cancelled' &&
        (event.session.id === displayedId || queuedBefore.has(event.session.id))) {
      return event;
    }
  }
  return null;
}

/**
 * 重连校对：在可能已经错过若干变更（超出实时回放窗口）后，
 * 决定原来正在显示的场次应该怎样处理，避免先播旧内容再等下一条变更。
 */
export function reconcile(rows, displayedId, now, lead) {
  if (!displayedId) return {action: 'start'};
  const row = rows.find(item => item.id === displayedId);
  const queue = buildQueue(rows, now, lead);
  if (!row || row.state === 'cancelled') {
    return {action: 'urgent', id: displayedId, row: row ?? null, queue};
  }
  const position = queue.findIndex(item => item.id === displayedId);
  if (position === -1) {
    return {action: 'relocate', id: displayedId, row, queue, reason: row.end <= now ? 'ended' : 'outside-window'};
  }
  return {action: 'keep', id: displayedId, row, queue, position};
}

/**
 * 普通变更后重新计算锚点位置。锚点场次仍有效且仍在队列时保持原位，
 * 读者不会因为改期/改馆/顺延连续丢失正在看的场次。
 */
export function anchorPosition(rows, displayedId, now, lead) {
  const queue = buildQueue(rows, now, lead);
  const position = queue.findIndex(item => item.id === displayedId);
  return {queue, position};
}

export function nextPosition(queue, position) {
  if (!queue.length) return -1;
  if (position < 0 || position >= queue.length - 1) return 0;
  return position + 1;
}
