import {clock as formatClock, findStage, kinds} from '../schedule/program.js';
import {node} from './dom.js';
import {
  buildQueue, findUrgent, reconcile, anchorPosition, nextPosition,
  normalizeLead, LEAD_CHOICES, DEFAULT_LEAD,
} from '../schedule/announce.js';
import {createBoardState} from './board-state.js';
import {json} from './dom.js';

const DEFAULT_DWELL = 8000;
const URGENT_HOLD = 9000;
const RESYNC_HOLD = 7000;
const STORAGE_KEY = 'festival-board-lead';

function dwellMs() {
  const value = Number(new URLSearchParams(location.search).get('dwell'));
  return Number.isFinite(value) && value >= 1000 && value <= 60000 ? Math.round(value) : DEFAULT_DWELL;
}

function readLead() {
  try {
    return normalizeLead(localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_LEAD;
  }
}

export function mountBoard() {
  const card = document.getElementById('board-card');
  const upNext = document.getElementById('board-upnext');
  const status = document.getElementById('live-status');
  const notice = document.getElementById('board-notice');
  const settings = document.getElementById('board-settings');
  const DWELL = dwellMs();
  let lead = readLead();
  let state;
  let stream;
  let synchronize = null;
  let queue = [];
  let position = -1;
  let mode = 'loading'; // loading | normal | urgent | empty
  let urgentId = null;
  let timer = null;
  let rotationDue = 0; // 当前停留帧的计划切换时刻；普通更新保留它，不重置计时
  let notices = [];
  let switches = [];
  let urgentEvents = [];
  let navigations = 1;

  const now = () => state.get().now ?? 0;
  const currentRow = () => mode === 'normal' && position >= 0 ? queue[position] : null;

  // 性能与行为证据：长会话测试通过 window.__board 读取，不影响正常页面。
  window.__board = {
    get mode() { return mode; },
    get position() { return position; },
    get queue() { return queue.map(row => row.id); },
    get lead() { return lead; },
    get now() { return state?.get().now ?? null; },
    get version() { return state?.get().version ?? 0; },
    get switches() { return [...switches]; },
    get urgentEvents() { return [...urgentEvents]; },
    get notices() { return [...notices]; },
    get navigations() { return navigations; },
  };
  window.addEventListener('pagehide', () => { navigations++; });

  function showNotice(text, kind, hold = RESYNC_HOLD) {
    notice.textContent = text;
    notice.dataset.kind = kind;
    notices.push({text, kind, at: performance.now()});
    notices = notices.slice(-12);
    if (showNotice.timer) clearTimeout(showNotice.timer);
    showNotice.timer = setTimeout(() => {
      notice.textContent = '';
      delete notice.dataset.kind;
    }, hold);
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  // reset=false 用于普通更新：沿用原计划切换时刻，读者的停留节奏不被打断。
  function scheduleAdvance(reset = true) {
    clearTimer();
    if (mode !== 'normal' || queue.length < 2) return;
    if (reset || rotationDue <= performance.now()) rotationDue = performance.now() + DWELL;
    timer = setTimeout(advance, Math.max(0, rotationDue - performance.now()));
  }

  function advance() {
    clearTimer();
    if (mode !== 'normal') return;
    position = nextPosition(queue, position);
    rotationDue = performance.now() + DWELL;
    paint('rotate');
    scheduleAdvance(false);
  }

  function paint(trigger) {
    const stamp = performance.now();
    card.dataset.mode = mode;
    card.dataset.trigger = trigger;
    if (mode === 'urgent') {
      const rows = state.get().rows;
      const row = rows.find(item => item.id === urgentId);
      card.replaceChildren(buildUrgent(row, urgentId));
      upNext.replaceChildren();
      switches.push({at: stamp, mode, id: urgentId, trigger});
      return;
    }
    if (mode === 'empty' || !queue.length) {
      mode = 'empty';
      position = -1;
      card.replaceChildren(node('p', '当前时段没有进行中或即将开始的场次', {class: 'board-empty'}));
      upNext.replaceChildren();
      switches.push({at: stamp, mode, id: null, trigger});
      return;
    }
    const row = queue[position];
    card.replaceChildren(buildNormal(row));
    const after = queue[(position + 1) % queue.length];
    upNext.replaceChildren(
      node('h2', '接下来'),
      node('p', `${formatClock(after.start)} · ${after.title} · ${findStage(after.stage).name}`,
        {'data-next': after.id}));
    switches.push({at: stamp, mode, id: row.id, trigger});
  }

  function buildNormal(row) {
    const fragment = document.createDocumentFragment();
    fragment.append(
      node('p', kinds[row.kind], {class: 'kind'}),
      node('h2', row.title, {'data-session': row.id, class: 'board-title'}),
      node('p', `${formatClock(row.start)}–${formatClock(row.end)} · ${findStage(row.stage).name}`,
        {class: 'slot-time'}),
      node('p', row.reason ? `最新调整：${row.reason}` : '按当前赛程进行', {class: 'board-reason'}));
    return fragment;
  }

  function buildUrgent(row, id) {
    const fragment = document.createDocumentFragment();
    const title = row?.title ?? id;
    const place = row ? findStage(row.stage).name : '';
    fragment.append(
      node('p', '紧急变更', {class: 'urgent-tag'}),
      node('h2', `${title} 已取消`, {'data-cancelled': id, class: 'board-title'}),
      node('p', place ? `原安排 ${formatClock(row.start)}–${formatClock(row.end)} · ${place}` : '该场次已移出播报',
        {class: 'slot-time'}),
      node('p', row?.reason ? `原因：${row.reason}` : '', {class: 'board-reason'}),
      node('p', actionAdvice(id), {class: 'urgent-action', role: 'alert'}));
    return fragment;
  }

  function actionAdvice(id) {
    const alternative = queue.find(item => item.id !== id);
    if (alternative) {
      return `请不要前往原场馆，可改看 ${formatClock(alternative.start)} ${alternative.title}（${findStage(alternative.stage).name}）`;
    }
    // 队列暂无可替代场次（例如全部取消或临近闭场），给出不依赖具体场次的指引。
    const rows = state.get().rows;
    const upcoming = buildQueue(rows, now(), lead).find(item => item.id !== id);
    return upcoming
      ? `请不要前往原场馆，可改看 ${formatClock(upcoming.start)} ${upcoming.title}（${findStage(upcoming.stage).name}）`
      : '请不要前往原场馆，并留意现场工作人员指引';
  }

  function holdUrgent(id, trigger) {
    mode = 'urgent';
    urgentId = id;
    urgentEvents.push({id, at: performance.now(), trigger, version: state.get().version});
    clearTimer();
    paint(trigger);
    timer = setTimeout(leaveUrgent, URGENT_HOLD);
  }

  function leaveUrgent() {
    clearTimer();
    const result = anchorPosition(state.get().rows, urgentId, now(), lead);
    queue = result.queue;
    urgentId = null;
    rotationDue = performance.now() + DWELL;
    if (!queue.length) {
      mode = 'empty';
      paint('urgent-done');
      return;
    }
    mode = 'normal';
    // 从被取消场次之后的合理位置继续，而不是回到队列开头。
    position = Math.min(result.position < 0 ? 0 : result.position, queue.length - 1);
    paint('urgent-done');
    scheduleAdvance(false);
  }

  // 普通更新：以正在显示的场次为锚点原地融入，不重置停留计时、不丢当前项。
  function absorbSchedule(events, rowsBefore, trigger) {
    const urgentContext = {rowsBefore, now: now(), lead,
      displayedId: mode === 'urgent' ? urgentId : currentRow()?.id ?? null};
    const urgent = findUrgent(events, urgentContext);
    if (urgent) {
      holdUrgent(urgent.session.id, trigger);
      return;
    }
    if (mode === 'urgent') {
      paint(trigger);
      return;
    }
    const anchor = currentRow()?.id ?? null;
    const result = anchorPosition(state.get().rows, anchor, now(), lead);
    queue = result.queue;
    if (!queue.length) {
      mode = 'empty';
      position = -1;
      paint(trigger);
      return;
    }
    if (result.position === -1) {
      // 锚点已结束或移出关注窗口：从合理位置继续，而不是继续播旧内容。
      mode = 'normal';
      position = 0;
      rotationDue = performance.now() + DWELL;
      paint(trigger);
      scheduleAdvance(false);
    } else {
      // 锚点仍在队列：保持位置，仅刷新卡片内容，停留计时延续，读者不会反复丢失当前项。
      mode = 'normal';
      position = result.position;
      paint(trigger);
      scheduleAdvance(false);
    }
  }

  function handleClock() {
    if (mode === 'urgent') return; // 紧急提示展示期间不受时钟推进影响。
    const anchor = currentRow()?.id ?? null;
    const result = anchorPosition(state.get().rows, anchor, now(), lead);
    queue = result.queue;
    if (!queue.length) {
      mode = 'empty';
      position = -1;
      paint('clock');
      return;
    }
    const anchorKept = result.position !== -1 && result.queue[result.position]?.id === anchor;
    mode = 'normal';
    position = anchorKept ? result.position : 0;
    if (!anchorKept) rotationDue = performance.now() + DWELL;
    paint('clock');
    scheduleAdvance(false);
  }

  // 重连校对：先按最新赛程判断原显示项，再上屏，绝不先播旧内容。
  function reconcileScreen(trigger, resynced) {
    clearTimer();
    const displayedId = mode === 'urgent' ? urgentId : currentRow()?.id ?? null;
    const result = reconcile(state.get().rows, displayedId, now(), lead);
    queue = result.queue ?? buildQueue(state.get().rows, now(), lead);
    rotationDue = performance.now() + DWELL;
    if (result.action === 'urgent') {
      holdUrgent(displayedId, trigger);
    } else if (result.action === 'relocate' || !queue.length) {
      mode = queue.length ? 'normal' : 'empty';
      position = 0;
      urgentId = null;
      paint(trigger);
      if (queue.length) scheduleAdvance(false);
    } else {
      mode = 'normal';
      position = result.position;
      urgentId = null;
      paint(trigger);
      scheduleAdvance(false);
    }
    if (resynced) {
      showNotice('数据刚刚重新同步，已按最新赛程校对当前场次', 'resync');
    }
  }

  function connect() {
    stream = new EventSource('/api/live?after=' + state.get().version);
    stream.onopen = () => {
      status.textContent = '赛程实时更新';
      document.body.dataset.live = 'online';
    };
    stream.onerror = () => {
      status.textContent = '实时连接中断，正在重新连接';
      document.body.dataset.live = 'retrying';
    };
    stream.addEventListener('snapshot', event => {
      const data = JSON.parse(event.data);
      const outcome = state.replace(data);
      reconcileScreen('snapshot', outcome === 'resynced');
    });
    stream.addEventListener('clock', event => {
      state.tick(JSON.parse(event.data).now);
    });
    stream.addEventListener('change', event => {
      const changed = JSON.parse(event.data);
      const rowsBefore = state.get().rows;
      const verdict = state.receive(changed);
      if (verdict === 'gap' && !synchronize) {
        // 超出服务端回放窗口：全量校对，而不是继续等下一条变更。
        synchronize = json('/api/program')
          .then(value => {
            const outcome = state.replace(value);
            reconcileScreen('resync-fetch', outcome === 'resynced');
          })
          .catch(() => {
            stream.close();
            setTimeout(connect, 350);
          })
          .finally(() => { synchronize = null; });
      } else if (verdict === 'accepted') {
        absorbSchedule([changed], rowsBefore, 'change');
      }
    });
  }

  function buildSettings() {
    const select = node('select', '', {id: 'board-lead', 'aria-label': '提前关注时段'});
    for (const value of LEAD_CHOICES) {
      const option = node('option', `提前 ${value} 分钟关注`, {value: String(value)});
      option.selected = value === lead;
      select.append(option);
    }
    select.addEventListener('change', () => {
      lead = normalizeLead(select.value);
      try { localStorage.setItem(STORAGE_KEY, String(lead)); } catch { /* 忽略存储限制 */ }
      if (mode !== 'urgent') handleClock();
    });
    const label = node('label', '提前关注时段');
    label.append(select);
    settings.append(label,
      node('span', '时间以场馆统一时钟为准', {class: 'board-clock-note'}));
  }

  async function boot() {
    try {
      const initial = await json('/api/program');
      state = createBoardState(initial);
      buildSettings();
      state.subscribe(reason => {
        if (reason === 'clock') handleClock();
      });
      queue = buildQueue(initial.rows, initial.now ?? 0, lead);
      if (queue.length) {
        mode = 'normal';
        position = 0;
        rotationDue = performance.now() + DWELL;
        paint('boot');
        scheduleAdvance(false);
      } else {
        mode = 'empty';
        paint('boot');
      }
      connect();
      document.body.dataset.ready = 'true';
      performance.mark('board-ready');
    } catch (error) {
      status.textContent = error.message;
      document.body.dataset.ready = 'error';
    }
  }

  return {boot};
}
