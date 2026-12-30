import { useI18n } from '@affine/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  type AIControlsRecord,
  type AIHistoryEntry,
  aiPlace,
  maximumModels,
  modelChoices,
  readAIControls,
  saveAIControls,
} from './ai-controls-store';
import { AIError } from './ai-error';
import type { Host } from './host';
import type { Entry } from './plugin';

type Props = { runtime: Host; entry: Entry };

function HistoryItem({ item }: { item: AIHistoryEntry }) {
  const t = useI18n();
  const kind =
    item.kind === 'action'
      ? t['com.affine.plugins.ai.review-action']()
      : item.kind === 'edit'
        ? t['com.affine.plugins.ai.review']()
        : t[`com.affine.plugins.ai-controls.${item.kind}`]();
  const status = () => {
    if (item.kind === 'action')
      return t[`com.affine.plugins.ai.action.${item.status}`]();
    if (item.kind === 'edit')
      return t[`com.affine.plugins.ai.status.${item.status}`]();
    if (item.status === 'complete') return t.Complete();
    if (item.status === 'failed')
      return t['com.affine.plugins.status.failed']();
    return t[`com.affine.plugins.ai-controls.${item.status}`]();
  };
  return (
    <li>
      <b>{kind}</b> · <bdi>{new Date(item.at).toLocaleString()}</bdi> ·{' '}
      <bdi>{item.version}</bdi>
      {'model' in item && item.model && (
        <>
          {' '}
          · <bdi>{item.model}</bdi>
        </>
      )}
      <p>{status()}</p>
    </li>
  );
}

type Job = 'models' | 'save';

function Panel({ runtime, entry }: Props) {
  const t = useI18n();
  const { manifest } = entry;
  const [{ place, account, revision }] = useState(() => ({
    place: aiPlace(runtime, manifest),
    account: runtime.aiAccount,
    revision: runtime.binding.workspaceRevision,
  }));
  const [row, setRow] = useState<AIControlsRecord>();
  const [limit, setLimit] = useState('');
  const [automatic, setAutomatic] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [models, setModels] = useState<string[]>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<'conflict' | 'unavailable'>();
  const [saved, setSaved] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);
  const [reload, setReload] = useState(0);
  const canGenerate = [
    ...manifest.capabilities,
    ...(manifest.optionalCapabilities ?? []),
  ].includes('ai.generate');
  const check = useCallback(() => {
    place.installed();
    if (
      !entry.source.installed ||
      runtime.entries.get(manifest.id) !== entry ||
      runtime.isShared ||
      runtime.aiAccount !== account ||
      aiPlace(runtime, manifest).db !== place.db ||
      revision !== runtime.binding.workspaceRevision
    )
      throw new AIError('stale_context');
    runtime.server?.checkServer();
  }, [place, account, entry, manifest, revision, runtime]);
  const current = (record: AIControlsRecord) => {
    setRow(record);
    setLimit(String(record.dailyLimit));
    setAutomatic(record.approvedModels === null);
    setSelected(record.approvedModels ?? []);
  };
  useEffect(() => {
    const work = new AbortController();
    controller.current = work;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    readAIControls(place, work.signal).then(
      result => {
        if (!work.signal.aborted) {
          try {
            check();
            current(result);
          } catch {
            setRow(undefined);
            setError('unavailable');
          }
          setBusy(false);
        }
      },
      () => {
        if (!work.signal.aborted) {
          setError('unavailable');
          setBusy(false);
        }
      }
    );
    return () => work.abort();
  }, [place, reload, check]);

  const permitted = automatic ? null : selected;
  const dirty =
    row &&
    (row.dailyLimit !== Number(limit) ||
      JSON.stringify(permitted) !== JSON.stringify(row.approvedModels));
  const valid = /^\d{1,5}$/u.test(limit) && Number(limit) <= 10_000;
  const canSave = dirty && valid && (automatic || selected.length > 0);
  const run = async (job: Job) => {
    const signal = controller.current?.signal;
    if (!row || !signal || signal.aborted || busy || !canGenerate) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      check();
      if (job === 'save') {
        if (!canSave) return;
        const next = await saveAIControls(
          place,
          row.revision,
          { dailyLimit: Number(limit), approvedModels: permitted },
          check,
          signal
        );
        if (!signal.aborted) {
          check();
          current(next);
          setSaved(true);
        }
      } else {
        const workspace = runtime.binding.workspace;
        if (!workspace || !account || !runtime.aiAdapter?.models)
          throw new AIError('unavailable');
        const available = await runtime.aiAdapter.models(
          { account, workspaceId: workspace.id },
          AbortSignal.any([
            signal,
            runtime.binding.session,
            AbortSignal.timeout(12_000),
          ])
        );
        if (!signal.aborted) {
          check();
          setModels(available.slice(0, maximumModels));
        }
      }
    } catch (error) {
      if (!signal.aborted)
        setError(
          error instanceof AIError && error.code === 'conflict'
            ? 'conflict'
            : 'unavailable'
        );
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const options = modelChoices(models, selected, row?.approvedModels);
  const history = row
    ? [...row.usage, ...row.reviews].sort((a, b) => b.at - a.at).slice(0, 100)
    : [];
  return (
    <div aria-busy={busy}>
      <bdi>{manifest.id}</bdi>
      {row && canGenerate && (
        <div className="ext-settings-form">
          <p>{t['com.affine.plugins.ai-controls.scope']()}</p>
          <p>
            {t['com.affine.plugins.ai-controls.used']()} ·{' '}
            <bdi>{row.requestsToday}</bdi>
          </p>
          <label className="ext-setting">
            {t['com.affine.plugins.ai-controls.budget']()}
            <input
              type="number"
              dir="ltr"
              min="0"
              max="10000"
              required
              aria-invalid={!valid}
              value={limit}
              disabled={busy}
              onChange={event => {
                setLimit(event.currentTarget.value);
                setSaved(false);
              }}
            />
          </label>
          <fieldset disabled={busy}>
            <legend>{t['com.affine.plugins.ai-controls.models']()}</legend>
            <div className="ext-settings-form">
              <label>
                <input
                  type="checkbox"
                  checked={automatic}
                  onChange={event => {
                    setAutomatic(event.currentTarget.checked);
                    setSaved(false);
                  }}
                />
                {t['com.affine.plugins.ai-controls.automatic']()}
              </label>
              {!automatic && (
                <>
                  <p>{t['com.affine.plugins.ai-controls.restrict']()}</p>
                  <button
                    type="button"
                    onClick={event => {
                      if (event.isTrusted) run('models').catch(console.error);
                    }}
                  >
                    {t['com.affine.plugins.ai-controls.load']()}
                  </button>
                  {models?.length === 0 && (
                    <p role="status">
                      {t['com.affine.plugins.ai-controls.none']()}
                    </p>
                  )}
                  {options.map(({ id, unavailable }) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(id)}
                        disabled={
                          !selected.includes(id) &&
                          selected.length === maximumModels
                        }
                        onChange={event => {
                          setSelected(
                            event.currentTarget.checked
                              ? [...selected, id]
                              : selected.filter(value => value !== id)
                          );
                          setSaved(false);
                        }}
                      />
                      <bdi>{id}</bdi>
                      {unavailable && (
                        <> · {t['com.affine.plugins.runtime.unavailable']()}</>
                      )}
                    </label>
                  ))}
                </>
              )}
            </div>
          </fieldset>
        </div>
      )}
      <div className="ext-choices">
        {row && canGenerate && (
          <button
            type="button"
            data-ai-controls-save=""
            disabled={!canSave || busy}
            onClick={event => {
              if (event.isTrusted) run('save').catch(console.error);
            }}
          >
            {t['com.affine.plugins.save-settings']()}
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => setReload(n => n + 1)}
        >
          {t['com.affine.plugins.performance.refresh']()}
        </button>
      </div>
      {error && (
        <p role="alert">{t[`com.affine.plugins.ai-controls.${error}`]()}</p>
      )}
      {saved && <p role="status">{t['com.affine.plugins.settings-saved']()}</p>}
      {row && (
        <>
          <b>{t['com.affine.plugins.ai-controls.history']()}</b>
          {history.length ? (
            <ol data-ai-controls-history="">
              {history.map(item => (
                <HistoryItem key={item.id} item={item} />
              ))}
            </ol>
          ) : (
            <p>{t['com.affine.plugins.ai.empty']()}</p>
          )}
        </>
      )}
    </div>
  );
}

export function AIControlSettings({ runtime, entry }: Props) {
  const t = useI18n();
  const [open, setOpen] = useState(false);
  if (!entry.source.installed || runtime.isShared) return null;
  const scope = JSON.stringify([
    runtime.aiAccount,
    runtime.dataAccount,
    runtime.binding.workspaceRevision,
    entry.installation,
  ]);
  return (
    <details
      data-ai-controls={entry.manifest.id}
      className="ext-facts"
      onToggle={event => setOpen(event.currentTarget.open)}
    >
      <summary>{t['com.affine.plugins.ai-controls.title']()}</summary>
      {open && <Panel key={scope} runtime={runtime} entry={entry} />}
    </details>
  );
}
