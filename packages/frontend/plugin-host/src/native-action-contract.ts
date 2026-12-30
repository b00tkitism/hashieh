/** Exact application routes, with no arbitrary URL parameters or callback data.
 * This module is used by both the page and Electron main process. */
export function actionAddress(scheme: string, plugin: string, command: string) {
  if (
    !/^affine(?:-[a-z0-9-]{1,24})?$/.test(scheme) ||
    !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(plugin) ||
    plugin.length > 160 ||
    !/^[\w.-]{1,200}$/.test(command) ||
    command === '.' ||
    command === '..'
  )
    return;
  return scheme + '://plugin/' + plugin + '/action/' + command;
}

export const actionId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

export function actionTitle(text: string) {
  return Array.from(
    text.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, ' ').trim()
  )
    .slice(0, 64)
    .join('');
}
