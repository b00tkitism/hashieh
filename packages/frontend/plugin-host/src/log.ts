const levels = [
  'debug',
  'error',
  'info',
  'log',
  'trace',
  'warn',
  'group',
  'groupCollapsed',
] as const;

// Name the plugin on every line. The prefix joins a leading format string, so
// `%d` and `%s` keep working; other console methods are unchanged.
export function pluginLog(id: string): Console {
  const prefix = `[${id}]`;
  const log: Console = Object.create(console);
  for (const level of levels) {
    log[level] = (...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        console[level](`${prefix} ${args[0]}`, ...args.slice(1));
      } else {
        console[level](prefix, ...args);
      }
    };
  }
  return log;
}
