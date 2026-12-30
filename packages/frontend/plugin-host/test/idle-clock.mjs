import { after } from 'node:test';

/**
 * Let time pass only while this file has nothing to do. Every wait is then as
 * long as it says, also on a busy computer, and takes no time. Do not use it
 * where a test waits for other threads, processes, files or hashes: the clock
 * would run on without them.
 */
export function useIdleClock() {
  const { setImmediate } = globalThis;
  const { now: date } = Date;
  const names = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'];
  const real = names.map(name => globalThis[name]);
  const [dateStart, start] = [Date.now(), performance.now()];
  const timers = new Set();
  let time = 0;
  let stopped = false;

  const add = (run, ms, args, repeats) => {
    const wait = Math.max(Number(ms) || 0, 1);
    const timer = { run, args, at: time + wait, repeats, wait };
    timer.ref = timer.unref = () => timer;
    timers.add(timer);
    return timer;
  };
  const clear = timer => void timers.delete(timer);
  const set = ([setTimeout, clearTimeout, setInterval, clearInterval]) =>
    Object.assign(globalThis, {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
  set([
    (run, ms, ...args) => add(run, ms, args, false),
    clear,
    (run, ms, ...args) => add(run, ms, args, true),
    clear,
  ]);
  Date.now = () => dateStart + time;
  performance.now = () => start + time;

  (async () => {
    while (!stopped) {
      // What the last one started ends first.
      for (let turn = 0; turn < 10; turn++) {
        await new Promise(resolve => setImmediate(resolve));
      }
      const [next] = [...timers].sort((a, b) => a.at - b.at);
      if (next && !stopped) {
        time = Math.max(time, next.at);
        if (next.repeats) {
          next.at = time + next.wait;
        } else {
          timers.delete(next);
        }
        next.run(...next.args);
      }
    }
  })();
  after(() => {
    stopped = true;
    set(real);
    Date.now = date;
    delete performance.now;
  });
}
