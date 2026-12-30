import { useI18n } from '@affine/i18n';
import { useEffect, useId, useState } from 'react';

import type { Lifetime } from './lifetime';
import { monitorFor, type RuntimeReport } from './runtime-diagnostics';
import type { RuntimeStorageUsage } from './runtime-diagnostics-storage';

function Report({ report }: { report: RuntimeReport }) {
  const t = useI18n();
  const storage = ({ bytes, status }: RuntimeStorageUsage) => {
    if (status === 'denied') return t['com.affine.plugins.runtime.denied']();
    if (bytes === null) return t['com.affine.plugins.runtime.unavailable']();
    const usage = new Intl.NumberFormat(undefined, {
      style: 'unit',
      unit: 'byte',
    }).format(bytes);
    return status === 'partial'
      ? t['com.affine.plugins.runtime.partial']({ usage })
      : usage;
  };
  return (
    <div data-runtime-report="">
      <p>
        {t['com.affine.plugins.runtime.connection']({
          device: t[`com.affine.plugins.runtime.${report.device}`](),
          workspace: t[`com.affine.plugins.runtime.${report.workspace}`](),
        })}
      </p>
      <p>
        {t['com.affine.plugins.runtime.queue']({
          queued: report.queued.toLocaleString(),
          running: report.running.toLocaleString(),
          stalled: report.stalled.toLocaleString(),
        })}
      </p>
      <p>
        {t['com.affine.plugins.runtime.retries']({
          attempted: report.scheduledRetries.toLocaleString(),
          waiting: report.retriesWaiting.toLocaleString(),
        })}
      </p>
      <p>
        {t['com.affine.plugins.runtime.events']({
          dropped: report.droppedEvents.toLocaleString(),
        })}
      </p>
      <p>
        {t['com.affine.plugins.runtime.device']({
          usage: storage(report.deviceStorage),
        })}
      </p>
      <p>
        {t['com.affine.plugins.runtime.local-data']({
          usage: storage(report.localCollections),
        })}
      </p>
      {report.unsupported.length > 0 && (
        <p>
          {t['com.affine.plugins.runtime.features']()}{' '}
          <bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>
            {report.unsupported.join(' · ')}
          </bdi>
        </p>
      )}
      {report.recovery.length > 0 && (
        <ul>
          {report.recovery.map(action => (
            <li key={action}>{t[`com.affine.plugins.runtime.${action}`]()}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function RuntimeDiagnosticsPanel({ lifetime }: { lifetime: Lifetime }) {
  const t = useI18n();
  const id = useId();
  const monitor = monitorFor(lifetime);
  const [request, start] = useState<{ source: typeof monitor }>();
  const [result, setResult] = useState<RuntimeReport | 'loading' | 'failed'>(
    'loading'
  );
  useEffect(() => {
    if (!request || !monitor || request.source !== monitor) return;
    const controller = new AbortController();
    const { signal } = controller;
    const stop = monitor.watch(() => {
      controller.abort();
      setResult('failed');
    });
    // An account watcher may invalidate the request synchronously.
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    monitor
      .runtime({ signal })
      .then(report => {
        if (!signal.aborted) setResult(report);
      })
      .catch(() => {
        if (!signal.aborted) {
          controller.abort();
          setResult('failed');
        }
      });
    return () => controller.abort();
  }, [monitor, request]);
  if (!monitor) return null;
  const active = request?.source === monitor;
  const busy = active && result === 'loading';
  return (
    <div data-runtime-check="">
      <button
        type="button"
        aria-controls={id}
        aria-disabled={busy}
        onClick={() => {
          if (busy) return;
          setResult('loading');
          start({ source: monitor });
        }}
      >
        {t['com.affine.plugins.runtime.check']()}
      </button>
      <div id={id} role="status" aria-busy={busy} aria-atomic="true">
        {active &&
          (result === 'loading' ? (
            t['com.affine.plugins.runtime.checking']()
          ) : result === 'failed' ? (
            t['com.affine.plugins.runtime.refresh']()
          ) : (
            <Report report={result} />
          ))}
      </div>
    </div>
  );
}
