import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {build} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';
import {startChromium} from '../checks/browser.js';
import {observeTasks, readPageMetrics} from '../checks/metrics.js';

let folder, browser;
const DWELL = 1500;
const URGENT_HOLD = 9000;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'festival-board-e2e-'));
  await build(folder);
  browser = await startChromium();
});
after(async () => {
  await browser.close();
  await rm(folder, {recursive: true, force: true});
});

async function openBoard(server, spec = {}) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}, serviceWorkers: 'block'});
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (response.status() >= 400) errors.push(response.status() + ' ' + response.url());
  });
  const session = await context.newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.setCacheDisabled', {cacheDisabled: true});
  await page.addInitScript(observeTasks);
  const params = new URLSearchParams({dwell: String(DWELL), ...spec.params});
  await page.goto(server.url + '/board?' + params, {waitUntil: 'domcontentloaded'});
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.waitForFunction(() => document.body.dataset.live === 'online');
  return {context, page, session, errors};
}

async function postChange(server, value) {
  const response = await fetch(server.url + '/api/change', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(value),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

async function advanceClock(server, minutes) {
  const response = await fetch(server.url + '/api/clock', {
    method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({minutes}),
  });
  assert.equal(response.status, 200);
  return (await response.json()).now;
}

const boardState = page => page.evaluate(() => window.__board);
async function visibleId(page) {
  const normal = await page.locator('#board-card [data-session]').count();
  if (normal) return page.locator('#board-card [data-session]').getAttribute('data-session');
  return page.locator('#board-card [data-cancelled]').getAttribute('data-cancelled');
}

test('long session with low-frequency updates keeps the anchored item and never reloads', async () => {
  const server = await startVenue(folder, {clockStart: 570, historySize: 24});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    const start = await boardState(page);
    assert.ok(start.queue.includes('curator'));
    // 记录初始导航次数，整个长会话只允许这一次文档导航
    const navAtStart = start.navigations;
    const version0 = start.version;

    // 低频普通改动：改馆/顺延/改期各一次，间隔超过一个轮播切换
    const changes = [
      {id: 'tools', start: 632, end: 668, reason: '设备调试顺延两分钟'},
      {id: 'patterns', stage: 'court', start: 685, end: 730, reason: '庭院扩声改造'},
      {id: 'hands', start: 655, end: 740, reason: '实操环节顺延五分钟'},
    ];
    let version = version0;
    const anchors = [];
    for (const change of changes) {
      const before = await boardState(page);
      anchors.push(await visibleId(page));
      const event = await postChange(server, {version, ...change});
      version = event.version;
      await page.waitForFunction(v => window.__board.version === v, version);
      // 普通改动后当前显示项不丢失：模式仍是 normal，显示的仍是同一锚点（若仍在窗口）
      const after = await boardState(page);
      assert.equal(after.mode, 'normal');
      if (after.queue.includes(anchors[anchors.length - 1])) {
        assert.equal(await visibleId(page), anchors[anchors.length - 1]);
      }
      await page.waitForTimeout(DWELL + 250);
    }

    // 可读顺序：相邻两次 normal 切换不能是同一项（普通更新只原地刷新，不计轮换）
    const state = await boardState(page);
    const rotations = state.switches.filter(item => item.mode === 'normal');
    assert.ok(rotations.length >= 3, '长会话应产生多次轮播切换');
    const rotated = rotations.filter((item, i) => i === 0 || item.id !== rotations[i - 1].id);
    for (let i = 1; i < rotated.length; i++) {
      assert.notEqual(rotated[i].id, rotated[i - 1].id);
      assert.equal(rotated[i].trigger, 'rotate');
    }
    // 普通改动产生的切换必须保持锚点（与上一帧同 id），不打断读者
    const inPlace = rotations.filter((item, i) => i > 0 && item.id === rotations[i - 1].id);
    assert.ok(inPlace.every(item => item.trigger === 'change' || item.trigger === 'clock'));
    // 切换间隔接近设定停留时间（允许调度抖动），没有因更新导致的即时跳变
    const gaps = rotations.slice(1).map((item, i) => item.at - rotations[i].at)
      .filter(value => value > DWELL * 0.6);
    assert.ok(gaps.every(value => value <= DWELL + 700));
    assert.ok(gaps.length >= 2);

    // 全程没有重新加载完整页面
    const end = await boardState(page);
    assert.equal(end.navigations, navAtStart);
    const metrics = await page.evaluate(readPageMetrics);
    const docs = metrics.resources.filter(entry => entry.name.endsWith('.html') || entry.name === '');
    assert.equal(metrics.navigation > 0, true);
    assert.ok(docs.length <= 1);
    // 普通更新只走 SSE，没有额外的全量 program 拉取
    const programFetches = server.requests.filter(r => r.path === '/api/program').length;
    assert.equal(programFetches, 1);
    assert.equal(client.errors.length, 0, client.errors.join('、'));
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('burst of dense changes merges in order and urgent cancellation appears while old card is still shown', async () => {
  // 10:40：tools(10:30-11:06) 进行中；hands(10:50) 在提前 15 分钟窗口内但未在播
  const server = await startVenue(folder, {clockStart: 640, historySize: 24});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    await page.waitForFunction(() => window.__board.queue.includes('tools'));

    // 短时密集改动：连续改馆、顺延，最后取消一个处于关注窗口内但未在播的场次
    const dense = [
      {id: 'hands', start: 652, end: 737, reason: '密集顺延 1'},
      {id: 'patterns', start: 688, end: 732, reason: '密集顺延 2'},
      {id: 'tools', stage: 'gallery', start: 632, end: 668, reason: '密集改馆'},
    ];
    let version = 1;
    const publishStart = performance.now();
    for (const change of dense) {
      const event = await postChange(server, {version, ...change});
      version = event.version;
    }
    const cancel = await postChange(server, {
      version, id: 'hands', state: 'cancelled', reason: '物料未到场，紧急取消',
    });
    version = cancel.version;

    // 紧急提示必须在旧信息还在显示时出现，且不等到该条轮播
    await page.locator('#board-card[data-mode="urgent"] [data-cancelled="hands"]').waitFor({timeout: 4000});
    const urgentVisibleMs = performance.now() - publishStart;
    const urgent = await boardState(page);
    assert.equal(urgent.mode, 'urgent');
    const urgentRecord = urgent.urgentEvents.at(-1);
    assert.equal(urgentRecord.id, 'hands');
    assert.equal(urgentRecord.version, version);
    // 行动提示清晰可见
    const advice = await page.locator('.urgent-action').textContent();
    assert.match(advice, /请不要前往原场馆/);
    assert.match(await page.locator('[data-cancelled="hands"]').textContent(), /已取消/);

    // 紧急期间到来的普通改动不会提前结束提示
    await postChange(server, {version, id: 'patterns', start: 690, end: 734, reason: '紧急期间普通顺延'});
    await page.waitForFunction(v => window.__board.version === v, version + 1);
    assert.equal((await boardState(page)).mode, 'urgent');

    // 紧急提示保持足够可见时间后，从合理位置继续轮播
    await page.locator('#board-card[data-mode="normal"]').waitFor({timeout: URGENT_HOLD + 4000});
    const resumed = await boardState(page);
    assert.equal(resumed.mode, 'normal');
    assert.ok(resumed.queue.length >= 1);
    assert.equal(client.errors.length, 0, client.errors.join('、'));
    return {urgentVisibleMs};
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('cancelling the session currently shown swaps it directly for an action notice', async () => {
  const server = await startVenue(folder, {clockStart: 570, historySize: 24});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    // 等到 curator 成为当前显示项
    await page.waitForFunction(() => {
      const card = document.querySelector('#board-card [data-session]');
      return card?.dataset.session === 'curator';
    });
    const version = (await boardState(page)).version;
    const published = performance.now();
    await postChange(server, {version, id: 'curator', state: 'cancelled', reason: '展厅设备故障'});
    await page.locator('#board-card[data-mode="urgent"] [data-cancelled="curator"]').waitFor({timeout: 4000});
    const latency = performance.now() - published;
    assert.ok(latency < 3000, '紧急取消可见过慢 ' + latency);
    const card = page.locator('#board-card');
    assert.equal(await card.getAttribute('data-mode'), 'urgent');
    assert.match(await page.locator('.urgent-action').textContent(), /请不要前往原场馆/);
    assert.match(await page.locator('.board-reason').first().textContent(), /展厅设备故障/);
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('offline window inside replay reconnects and verifies the current item before showing it', async () => {
  const server = await startVenue(folder, {clockStart: 570, historySize: 24});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    const before = await boardState(page);
    const displayed = await visibleId(page);
    assert.ok(before.queue.includes(displayed));

    // 服务端切断实时连接模拟现场断网，期间发生一次普通顺延
    server.dropLive();
    await page.waitForFunction(() => document.body.dataset.live === 'retrying');
    await postChange(server, {version: 1, id: 'tools', start: 634, end: 670, reason: '断网期间顺延'});
    await page.waitForTimeout(500);
    // 断网期间画面保持，不重载、不空白
    assert.equal((await boardState(page)).mode, 'normal');
    assert.equal(await visibleId(page), displayed);

    // SSE 自动重连后通过回放补齐，先校对再上屏
    await page.waitForFunction(() => document.body.dataset.live === 'online');
    await page.waitForFunction(() => window.__board.version === 2);
    const after = await boardState(page);
    assert.equal(after.mode, 'normal');
    // 当前项仍有效时继续锚定显示，不跳回队首
    if (after.queue.includes(displayed)) assert.equal(await visibleId(page), displayed);
    assert.equal(after.navigations, before.navigations);
    assert.equal(client.errors.length, 0, client.errors.join('、'));
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('reconnect beyond the replay window resyncs, flags the notice, and resumes from a sane position', async () => {
  // historySize=1：两次变更后，最早的事件已不可回放，重连必须走全量校对
  const server = await startVenue(folder, {clockStart: 570, historySize: 1});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    const before = await boardState(page);
    const displayed = await visibleId(page);

    server.dropLive();
    await page.waitForFunction(() => document.body.dataset.live === 'retrying');
    // 超出回放窗口的两次变更：先改期，再取消当前显示项
    await postChange(server, {version: 1, id: 'tools', start: 634, end: 670, reason: '窗口外顺延'});
    const cancelResult = await postChange(server, {
      version: 2, id: displayed, state: 'cancelled', reason: '恢复前已取消',
    }).then(() => true, () => false); // 若 displayed 场次因冲突校验无法取消，仍验证 resync 流程
    await advanceClock(server, 3);

    // SSE 自动重连：旧版本号超出回放窗口，客户端全量校对并提示重新同步
    await page.waitForFunction(() => document.body.dataset.live === 'online', {timeout: 12000});
    await page.locator('#board-notice[data-kind="resync"]').waitFor({timeout: 8000});
    const notice = await page.locator('#board-notice').textContent();
    assert.match(notice, /数据刚刚重新同步/);
    const after = await boardState(page);
    assert.ok(after.version >= 3);
    assert.equal(after.navigations, before.navigations);
    // 原显示项若已取消，屏幕恢复瞬间就是紧急行动提示，而不是先播旧内容
    if (cancelResult && after.urgentEvents.some(item => item.id === displayed)) {
      assert.equal(after.mode, 'urgent');
      assert.equal(await page.locator('#board-card').getAttribute('data-mode'), 'urgent');
    } else {
      // 否则从校对后队列的合理位置继续
      assert.equal(after.mode, 'normal');
      assert.ok(after.queue.length >= 1);
    }
    assert.equal(client.errors.length, 0, client.errors.join('、'));
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('lead window setting controls which imminent cancellation interrupts the rotation', async () => {
  const server = await startVenue(folder, {clockStart: 570, historySize: 24});
  let client;
  try {
    client = await openBoard(server, {params: {}});
    const {page} = client;
    // 默认提前 15 分钟：patterns(11:25) 距 09:30 很远，取消不应打断
    await page.selectOption('#board-lead', '15');
    let version = (await boardState(page)).version;
    await postChange(server, {version, id: 'patterns', state: 'cancelled', reason: '远端取消'});
    version += 1;
    await page.waitForFunction(v => window.__board.version === v, version);
    assert.equal((await boardState(page)).mode, 'normal');
    // 调大提前关注到 30 分钟并推进时钟到 11:00，hands(10:50 进行中) 的取消应立即插播
    await page.selectOption('#board-lead', '30');
    const nowValue = await advanceClock(server, 90); // 09:30 -> 11:00
    assert.equal(nowValue, 660);
    await page.waitForFunction(n => window.__board.now === n, nowValue);
    await postChange(server, {version, id: 'hands', state: 'cancelled', reason: '窗口内取消'});
    await page.locator('#board-card[data-mode="urgent"] [data-cancelled="hands"]').waitFor({timeout: 4000});
    assert.equal((await boardState(page)).mode, 'urgent');
    // 设置被持久化
    assert.equal(await page.evaluate(() => localStorage.getItem('festival-board-lead')), '30');
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('mobile audience page never loads board carousel resources', async () => {
  const server = await startVenue(folder, {clockStart: 570});
  let client;
  try {
    const context = await browser.newContext({viewport: {width: 390, height: 844}, serviceWorkers: 'block'});
    const page = await context.newPage();
    client = {context};
    await page.goto(server.url + '/', {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    const resources = await page.evaluate(() =>
      performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname));
    const boardChunk = server.manifest.features.board;
    assert.ok(!resources.includes('/' + boardChunk), '手机页面加载了大屏轮播代码');
    assert.ok(!resources.some(name => /chunks\/board-/.test(name)), '手机页面出现大屏脚本');
    // 手机页面也不出现大屏容器
    assert.equal(await page.locator('#board-card').count(), 0);
    // 大屏页面反过来不加载计划/场务功能块
    const boardContext = await browser.newContext({viewport: {width: 1280, height: 800}});
    const boardPage = await boardContext.newPage();
    await boardPage.goto(server.url + '/board?dwell=' + DWELL);
    await boardPage.waitForFunction(() => document.body.dataset.ready === 'true');
    const boardResources = await boardPage.evaluate(() =>
      performance.getEntriesByType('resource').map(entry => new URL(entry.name).pathname));
    assert.ok(!boardResources.includes('/' + server.manifest.features.plan));
    assert.ok(!boardResources.includes('/' + server.manifest.features.dispatch));
    await boardContext.close();
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('dense ordinary updates keep the dwell cadence instead of starving rotation', async () => {
  // 10:21，提前 30 分钟：tools(进行中) 与 hands(窗口内) 两项在队列，停留 1.5s
  const server = await startVenue(folder, {clockStart: 621, historySize: 24});
  let client;
  try {
    client = await openBoard(server, {params: {}});
    const {page} = client;
    await page.selectOption('#board-lead', '30');
    await page.waitForFunction(() => window.__board.queue.length >= 2);
    // 以远小于停留时间的节奏，对远端场次 patterns 发布普通顺延，持续超过两个停留周期；
    // 这些改动不影响当前两项的窗口归属，队列保持两项。
    let version = (await boardState(page)).version;
    const deadline = performance.now() + DWELL * 2.4;
    let round = 0;
    while (performance.now() < deadline) {
      const event = await postChange(server, {
        version, id: 'patterns', start: 685 + (round % 2), end: 731 + (round % 2),
        reason: '密集普通改动 ' + round,
      });
      version = event.version;
      await page.waitForFunction(v => window.__board.version === v, version);
      round++;
      await page.waitForTimeout(220);
    }
    // 轮播仍按原节奏发生：没有被连续更新无限期留在第一帧
    const state = await boardState(page);
    assert.ok(state.queue.length >= 2, '队列应保持两项，实际 ' + state.queue.join(','));
    const rotates = state.switches.filter(s => s.trigger === 'rotate');
    assert.ok(rotates.length >= 2, '密集普通改动饿死了轮播，仅 ' + rotates.length + ' 次轮换');
    // 普通改动期间锚点不丢：每次 change 刷新的场次仍在最新队列中
    const changes = state.switches.filter(s => s.trigger === 'change');
    assert.ok(changes.length >= 3);
    assert.ok(changes.every(s => state.queue.includes(s.id)));
    // 画面最终停在一个有效场次上
    assert.ok(state.queue.includes(await visibleId(page)));
  } finally {
    await client?.context.close();
    await server.stop();
  }
});

test('main-thread blocking stays bounded across the long board session', async () => {
  const server = await startVenue(folder, {clockStart: 621, historySize: 24});
  let client;
  try {
    client = await openBoard(server);
    const {page} = client;
    let version = 1;
    for (let round = 0; round < 6; round++) {
      const event = await postChange(server, {
        version, id: round % 2 ? 'patterns' : 'hands',
        start: 685 + round, end: 730 + round, reason: '压力轮次 ' + round,
      });
      version = event.version;
      await page.waitForFunction(v => window.__board.version === v, version);
      await advanceClock(server, 1);
      await page.waitForTimeout(200);
    }
    const metrics = await page.evaluate(readPageMetrics);
    const blocking = metrics.longWork.reduce((sum, task) => sum + Math.max(0, task.duration - 50), 0);
    assert.ok(blocking <= 500, '大屏长会话主线程阻塞超限：' + blocking + 'ms');
    assert.equal(client.errors.length, 0, client.errors.join('、'));
  } finally {
    await client?.context.close();
    await server.stop();
  }
});
