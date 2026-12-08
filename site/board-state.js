import {orderSessions} from '../schedule/program.js';

/**
 * 大屏状态：只维护赛程版本、行数据与场馆时钟。
 * 与观众手机端的 site/state.js 完全独立，轮播逻辑不会进入手机首屏闭包。
 */
export function createBoardState(initial) {
  let active = {day: initial.day, version: initial.version, rows: [...initial.rows]};
  let now = Number.isInteger(initial.now) ? initial.now : null;
  const callbacks = new Set();
  function announce(reason) {
    for (const callback of callbacks) callback(reason);
  }
  function receive(event) {
    if (event.version <= active.version) return 'duplicate';
    if (event.version !== active.version + 1 ||
        !active.rows.some(row => row.id === event.session.id)) {
      return 'gap';
    }
    active = {
      ...active,
      version: event.version,
      rows: orderSessions(active.rows.map(row => row.id === event.session.id ? event.session : row)),
    };
    announce('change');
    return 'accepted';
  }
  function replace(next) {
    if (!next || next.day !== active.day || next.version < active.version) return false;
    const resynced = next.version > active.version + 1;
    active = {day: next.day, version: next.version, rows: [...next.rows]};
    if (Number.isInteger(next.now)) now = next.now;
    announce(resynced ? 'resync' : 'replace');
    return resynced ? 'resynced' : 'replaced';
  }
  function tick(value) {
    if (!Number.isInteger(value) || value < 0 || value > 1439) return;
    if (value !== now) {
      now = value;
      announce('clock');
    }
  }
  return {
    receive, replace, tick,
    subscribe(callback) {
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    get() {
      return {day: active.day, version: active.version, rows: [...active.rows], now};
    },
  };
}
