import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {build, closure} from '../release/bundle.js';
import {startVenue} from '../schedule/http.js';

let folder;
before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'festival-board-http-'));
  await build(folder);
});
after(() => rm(folder, {recursive: true, force: true}));

function request(url, {method = 'GET', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, {method, headers}, res => {
      const parts = [];
      res.on('data', part => parts.push(part));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(parts)}));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function post(server, route, value) {
  return request(server.url + route, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(value),
  });
}

test('board route serves a separate screen entry absent from the mobile closure', async () => {
  const server = await startVenue(folder, {clockStart: 570});
  try {
    const home = await request(server.url + '/');
    assert.equal(home.status, 200);
    const board = await request(server.url + '/board');
    assert.equal(board.status, 200);
    const html = board.body.toString();
    assert.match(html, /data-screen="board"/);
    assert.match(html, new RegExp('/' + server.manifest.features.board.replace('.', '\\.')));
    // 手机首屏入口闭包不含大屏轮播模块
    assert.ok(!closure(server.manifest, server.manifest.entry).has(server.manifest.features.board));
    // 大屏入口闭包不含手机计划/场务功能
    const boardClosure = closure(server.manifest, server.manifest.features.board);
    assert.ok(![...boardClosure].some(name =>
      server.manifest.assets[name].modules.some(module => module.startsWith('site/planner'))));
    // 大屏 JS 与 CSS 作为真实资产可获取
    const asset = await request(server.url + '/' + server.manifest.features.board);
    assert.equal(asset.status, 200);
    assert.match(asset.headers['content-type'], /javascript/);
    const css = await request(server.url + '/festival.css');
    assert.equal(css.status, 200);
    assert.match(css.body.toString(), /data-screen=board/);
  } finally {
    await server.stop();
  }
});

test('programme snapshot carries the single authoritative venue time', async () => {
  const server = await startVenue(folder, {clockStart: 600});
  try {
    const snapshot = JSON.parse((await request(server.url + '/api/program')).body);
    assert.equal(snapshot.now, 600);
    const advanced = await post(server, '/api/clock', {minutes: 5});
    assert.equal(advanced.status, 200);
    assert.equal(JSON.parse(advanced.body).now, 605);
    const jumped = await post(server, '/api/clock', {now: 700});
    assert.equal(JSON.parse(jumped.body).now, 700);
    assert.equal(JSON.parse((await request(server.url + '/api/program')).body).now, 700);
    assert.equal((await post(server, '/api/clock', {minutes: 0})).status, 400);
    assert.equal((await post(server, '/api/clock', {now: 1440})).status, 400);
    assert.equal((await post(server, '/api/clock', {})).status, 400);
  } finally {
    await server.stop();
  }
});

test('live stream emits venue clock events without changing schedule version', async () => {
  const server = await startVenue(folder, {clockStart: 600});
  try {
    const response = await fetch(server.url + '/api/live?after=1');
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const readBlock = async () => {
      while (!buffer.includes('\n\n')) {
        const {value, done} = await reader.read();
        if (done) throw new Error('stream closed');
        buffer += decoder.decode(value, {stream: true});
      }
      const end = buffer.indexOf('\n\n');
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return block;
    };
    assert.match(await readBlock(), /retry: 300/);
    // after=1 在版本 1 时没有增量事件，推进时钟后应收到无 id 的 clock 事件
    await post(server, '/api/clock', {minutes: 1});
    const block = await readBlock();
    assert.match(block, /event: clock/);
    assert.doesNotMatch(block, /^id: /m);
    assert.match(block, /"now":601/);
    await reader.cancel();
    // 时钟推进不产生赛程变更计数
    assert.equal(server.live.changes, 0);
  } finally {
    await server.stop();
  }
});

test('new board connections receive current venue time inside the snapshot', async () => {
  const server = await startVenue(folder, {clockStart: 640});
  try {
    const response = await fetch(server.url + '/api/live');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!buffer.includes('event: snapshot')) {
      const {value, done} = await reader.read();
      if (done) throw new Error('stream closed');
      buffer += decoder.decode(value, {stream: true});
    }
    const dataLine = buffer.split('\n').find(line => line.startsWith('data: '));
    const snapshot = JSON.parse(dataLine.slice(6));
    assert.equal(snapshot.now, 640);
    assert.equal(snapshot.version, 1);
    await reader.cancel();
  } finally {
    await server.stop();
  }
});
