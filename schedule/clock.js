const MIN = 0;
const MAX = 1439;

class ClockError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

function validMinute(value) {
  return Number.isInteger(value) && value >= MIN && value <= MAX;
}

/**
 * 场馆统一时钟。大屏与手机都以服务端时钟判断“临近/进行中”，
 * 不依赖各自设备时间。tick 为 0 时暂停，仅由 /api/clock 手动推进，
 * 便于现场演示与可重复测试。
 */
export function createClock({start = 540, tick = 0} = {}) {
  if (!validMinute(start)) throw new Error('场馆时钟起点无效');
  if (!Number.isInteger(tick) || tick < 0 || tick > 60) throw new Error('场馆时钟步进无效');
  let minute = start;
  const listeners = new Set();
  let timer = null;
  function emit() {
    for (const listener of listeners) {
      try {
        listener(minute);
      } catch {
        listeners.delete(listener);
      }
    }
  }
  function advance(delta = 1) {
    if (!Number.isInteger(delta) || delta < 1 || delta > 120) throw new ClockError('时钟推进幅度无效');
    const before = minute;
    minute = Math.min(MAX, minute + delta);
    if (minute !== before) emit();
    return minute;
  }
  function set(value) {
    if (!validMinute(value)) throw new ClockError('场馆时钟起点无效');
    if (value !== minute) {
      minute = value;
      emit();
    }
  }
  if (tick > 0) {
    timer = setInterval(() => {
      if (minute < MAX) {
        minute += 1;
        emit();
      }
    }, tick * 1000);
    timer.unref?.();
  }
  return {
    get now() {
      return minute;
    },
    advance,
    set,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
