import { useI18n } from '@affine/i18n';

import { errorText } from './errors';
import type { Entry } from './plugin';
import { details } from './plugin-errors';
import { notify } from './ui';

/** What the plugin's code threw in this page, with stacks for its author. */
export function PluginProblems({ entry: { problems } }: { entry: Entry }) {
  const t = useI18n();
  const { records } = problems;
  if (!records.length) {
    return null;
  }
  function copy() {
    navigator.clipboard
      .writeText(problems.text())
      .then(() => notify(t['com.affine.plugins.errors.copied']()))
      .catch(error => notify(errorText(error)));
  }
  return (
    <details className="ext-timings">
      <summary>
        {t['com.affine.plugins.errors']({ total: String(records.length) })}
      </summary>
      <p>{t['com.affine.plugins.errors.help']()}</p>
      {records.toReversed().map(({ time, phase, error }, index) => (
        <details key={records.length - index} dir="ltr">
          <summary>
            {new Date(time).toLocaleTimeString()} · {phase} ·{' '}
            {errorText(error).slice(0, 200)}
          </summary>
          <pre className="ext-stack">{details(error)}</pre>
        </details>
      ))}
      <button onClick={copy}>{t['com.affine.plugins.errors.copy']()}</button>
    </details>
  );
}
