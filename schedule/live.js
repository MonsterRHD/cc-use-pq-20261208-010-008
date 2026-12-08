function send(response, event, id, payload) {
  const data = JSON.stringify(payload);
  return response.write('id: ' + id + '\nevent: ' + event + '\ndata: ' + data + '\n\n');
}

export function connect(request, response, board, queryAfter, events, clock, registry) {
  const header = request.headers['last-event-id'];
  const source = header ?? queryAfter;
  const after = /^\d+$/.test(String(source ?? '')) ? Number(source) : null;
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  response.write('retry: 300\n\n');
  events.connections++;
  registry?.add(response);
  const initial = board.updateFrom(after);
  if (initial.snapshot) {
    send(response, 'snapshot', initial.snapshot.version,
      {...initial.snapshot, now: clock.now});
    events.snapshots++;
  }
  for (const event of initial.events) {
    send(response, 'change', event.version, event);
    events.replayed++;
  }
  let detach;
  let detachClock;
  const heartbeat = setInterval(() => {
    if (!response.destroyed && !response.write(': heartbeat\n\n')) response.destroy();
  }, 10000);
  function close() {
    clearInterval(heartbeat);
    detach?.();
    detachClock?.();
    registry?.delete(response);
    events.connections--;
  }
  response.once('close', close);
  detach = board.subscribe(event => {
    if (response.destroyed || !send(response, 'change', event.version, event)) response.destroy();
    else events.changes++;
  });
  // 场馆时钟事件不带事件 id：时钟推进不是赛程版本，重连时由快照/校对补齐。
  detachClock = clock.subscribe(now => {
    if (!response.destroyed && !response.write('event: clock\ndata: ' + JSON.stringify({now}) + '\n\n')) {
      response.destroy();
    }
  });
}
