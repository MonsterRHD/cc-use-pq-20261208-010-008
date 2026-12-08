import {test} from 'node:test';
import assert from 'node:assert/strict';
import {makeProgram} from '../schedule/program.js';
import {createClock} from '../schedule/clock.js';
import {
  buildQueue, findUrgent, reconcile, anchorPosition, nextPosition, normalizeLead,
} from '../schedule/announce.js';

const base = makeProgram();

test('venue clock keeps one authoritative minute and validates controls', () => {
  const clock = createClock({start: 600, tick: 0});
  const seen = [];
  const off = clock.subscribe(value => seen.push(value));
  assert.equal(clock.now, 600);
  assert.equal(clock.advance(3), 603);
  clock.set(700);
  clock.set(700);
  assert.deepEqual(seen, [603, 700]);
  assert.throws(() => clock.advance(0), /幅度/);
  assert.throws(() => clock.advance(121), /幅度/);
  assert.throws(() => clock.set(1440), /起点/);
  assert.throws(() => createClock({start: -1}), /起点/);
  assert.throws(() => createClock({start: 0, tick: 61}), /步进/);
  clock.stop();
  off();
  assert.equal(clock.advance(1), 701);
  assert.deepEqual(seen, [603, 700]);
});

test('venue clock ticks on an interval and clamps at end of day', async () => {
  const clock = createClock({start: 1438, tick: 1});
  await new Promise(resolve => setTimeout(resolve, 2300));
  assert.equal(clock.now, 1439);
  clock.stop();
});

test('lead window normalizes unsupported values back to the default', () => {
  assert.equal(normalizeLead(10), 10);
  assert.equal(normalizeLead('30'), 30);
  assert.equal(normalizeLead(7), 15);
  assert.equal(normalizeLead('soon'), 15);
  assert.equal(normalizeLead(undefined), 15);
});

test('broadcast queue only keeps sessions underway or inside the lead window', () => {
  // 09:30：theory(09:30-10:20) 与 curator(09:30-10:12) 同时进行；tools(10:30) 还差 60 分钟
  const at570 = buildQueue(base, 570, 15).map(row => row.id);
  assert.deepEqual(at570, ['curator', 'theory']);
  // 10:21：theory/curator 均已结束；tools 10:30 开始，进入提前 15 分钟窗口
  const at621 = buildQueue(base, 621, 15).map(row => row.id);
  assert.deepEqual(at621, ['tools']);
  // 提前 30 分钟时 hands(10:50) 进入窗口；patterns(11:25) 还差 34 分钟，不进
  const wider = buildQueue(base, 621, 30).map(row => row.id);
  assert.deepEqual(wider, ['tools', 'hands']);
  // 11:00 起 tools 仍在进行，hands(10:50) 进行中，patterns(11:25) 进入提前 30 分钟窗口
  assert.deepEqual(buildQueue(base, 660, 30).map(row => row.id), ['tools', 'hands', 'patterns']);
  // 10:21 时 curator 已不在队列；11:07 时 hands(10:50-12:15) 进行中，patterns 还差 18 分钟
  assert.ok(!buildQueue(base, 621, 15).some(row => row.id === 'curator'));
  assert.deepEqual(buildQueue(base, 667, 15).map(row => row.id), ['hands']);
  // 11:11 起 patterns(11:25) 进入提前 15 分钟窗口
  assert.deepEqual(buildQueue(base, 671, 15).map(row => row.id), ['hands', 'patterns']);
  assert.throws(() => buildQueue(base, 1500, 15), /场馆时间/);
});

test('cancelled sessions leave the queue but still trigger urgent display', () => {
  const cancelled = base.map(row => row.id === 'curator'
    ? {...row, state: 'cancelled', reason: '设备中断'} : row);
  const event = {version: 2, session: cancelled.find(row => row.id === 'curator'),
    previous: base.find(row => row.id === 'curator')};
  // 取消生效后队列已不含该场次（theory 仍在进行）
  assert.deepEqual(buildQueue(cancelled, 570, 15).map(row => row.id), ['theory']);
  // 紧急判定基于变更前队列：curator 取消前正在进行，虽未在播也要立即插播
  const urgentInWindow = findUrgent([event], {
    rowsBefore: base, now: 570, lead: 15, displayedId: 'theory',
  });
  assert.equal(urgentInWindow.session.id, 'curator');
  // 正在显示的场次无论窗口如何都紧急
  const urgentDisplayed = findUrgent([event], {
    rowsBefore: base, now: 570, lead: 15, displayedId: 'curator',
  });
  assert.equal(urgentDisplayed.session.id, 'curator');
  // 变更前不在队列且未在显示（curator 09:30 才开始，08:30 距其 60 分钟）：不打断轮播
  const far = findUrgent([event], {
    rowsBefore: base, now: 510, lead: 15, displayedId: 'opening',
  });
  assert.equal(far, null);
  // 改期不是紧急事件
  const moved = {version: 2,
    session: {...base.find(row => row.id === 'curator'), start: 560, end: 600, reason: '提前'},
    previous: base.find(row => row.id === 'curator')};
  assert.equal(findUrgent([moved], {
    rowsBefore: base, now: 570, lead: 15, displayedId: 'curator',
  }), null);
  // 多个事件时取最新的紧急取消
  const other = {version: 3,
    session: {...base.find(row => row.id === 'tools'), state: 'cancelled', reason: '停用'},
    previous: base.find(row => row.id === 'tools')};
  const batch = findUrgent([event, other], {
    rowsBefore: base, now: 620, lead: 30, displayedId: 'curator',
  });
  assert.equal(batch.session.id, 'tools');
});

test('reconcile routes the displayed session to urgent, relocate, or keep', () => {
  // 校对时原显示项已取消
  const cancelled = base.map(row => row.id === 'curator'
    ? {...row, state: 'cancelled', reason: '中断'} : row);
  const urgent = reconcile(cancelled, 'curator', 570, 15);
  assert.equal(urgent.action, 'urgent');
  assert.equal(urgent.id, 'curator');
  // 原显示项已自然结束：移出播报，从队列合理位置继续（theory 10:20 结束）
  const ended = reconcile(base, 'theory', 621, 15);
  assert.equal(ended.action, 'relocate');
  assert.equal(ended.reason, 'ended');
  assert.deepEqual(ended.queue.map(row => row.id), ['tools']);
  // 原显示项仍有效且仍在窗口内：保持位置，不打断读者
  const kept = reconcile(base, 'curator', 570, 15);
  assert.equal(kept.action, 'keep');
  assert.equal(kept.position, 0);
  // 没有原显示项（首次启动）
  assert.equal(reconcile(base, null, 570, 15).action, 'start');
  // 场次整体被移除
  const removed = base.filter(row => row.id !== 'curator');
  assert.equal(reconcile(removed, 'curator', 570, 15).action, 'urgent');
});

test('ordinary changes keep the anchor stable and rotation wraps the queue', () => {
  // curator 提前到 09:20 开始，09:30 时仍在进行；以 curator 为锚点，位置与内容同步更新
  const moved = base.map(row => row.id === 'curator'
    ? {...row, start: 560, end: 600, reason: '提前开场'} : row);
  const result = anchorPosition(moved, 'curator', 570, 15);
  assert.equal(result.position, 0);
  assert.equal(result.queue[0].start, 560);
  // 两项队列的轮播
  const two = anchorPosition(base, 'tools', 621, 30);
  assert.equal(two.position, 0);
  assert.equal(nextPosition(two.queue, 0), 1);
  assert.equal(nextPosition(two.queue, two.queue.length - 1), 0);
  assert.equal(nextPosition([], 0), -1);
  // 锚点被改到窗口外时，位置报告为 -1，由主持器决定合理续播点
  const outside = anchorPosition(base, 'theory', 621, 15);
  assert.equal(outside.position, -1);
});
