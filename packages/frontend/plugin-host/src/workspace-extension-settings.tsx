import { useI18n } from '@affine/i18n';
import {
  type ExtensionPolicy,
  extensionPolicy,
  type ExtensionRule,
} from '@affine/realtime/extension-policy';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { PluginError } from './errors';
import type { Host } from './host';
import { Lifetime } from './lifetime';
import { ui } from './ui';
import type { WorkspacePolicyGate } from './workspace-extension-policy';

type Draft = {
  identity: string;
  revision: string | null;
  otherwise: ExtensionPolicy['otherwise'];
  rules: Array<{ key: string; value: ExtensionRule }>;
};
type Feedback = 'invalid' | 'stale' | 'failed' | 'success';
const clean = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');

function Policy({
  gate,
  runtime,
  busy,
}: {
  gate: WorkspacePolicyGate;
  runtime: Host;
  busy: boolean;
}) {
  const t = useI18n();
  const label = (decision: ExtensionRule['decision']) =>
    t[`com.affine.plugins.workspace-extensions.${decision}`]();
  const anyVersion = t['com.affine.plugins.workspace-extensions.all']();
  const defaults = t['com.affine.plugins.workspace-extensions.otherwise']();
  const { workspace, client, snapshot, mode } = gate;
  const [draft, setDraft] = useState<Draft>();
  const [feedback, setFeedback] = useState<Feedback>();
  const [waiting, setWaiting] = useState(false);
  const review = useRef<AbortController | undefined>(undefined);
  const rows = useRef<HTMLFieldSetElement>(null);
  const focus = useRef<string | undefined>(undefined);
  const listId = useId();
  const identity = client && JSON.stringify([client.serverKey, client.target]);
  const matches = !!draft && draft.identity === identity;
  const stale = matches && snapshot && draft.revision !== snapshot.revision;
  const current = snapshot?.policy;
  const locked = busy || waiting;

  useEffect(() => () => review.current?.abort(), []);
  useEffect(() => {
    if (identity && draft && !matches) {
      setDraft(undefined);
      setFeedback(undefined);
    }
  }, [identity, draft, matches]);
  useLayoutEffect(() => {
    if (!focus.current) return;
    rows.current
      ?.querySelector<HTMLInputElement>(`[data-rule="${focus.current}"] input`)
      ?.focus();
    focus.current = undefined;
  }, [draft]);

  if (!workspace || mode === 'local' || mode === 'published') return null;
  const format = (policy: ExtensionPolicy) =>
    [
      defaults + ' · ' + label(policy.otherwise),
      ...policy.rules.map(rule =>
        [label(rule.decision), rule.id, rule.version ?? anyVersion].join(' · ')
      ),
    ].join('\n');
  const begin = () => {
    if (!snapshot?.canManage || !identity) return;
    setFeedback(undefined);
    setDraft({
      identity,
      revision: snapshot.revision,
      otherwise: snapshot.policy.otherwise,
      rules: snapshot.policy.rules.map(value => ({
        key: crypto.randomUUID(),
        value,
      })),
    });
  };
  const update = (key: string, value: ExtensionRule | null) => {
    if (!draft) return;
    setFeedback(undefined);
    const rules = draft.rules.flatMap(row =>
      row.key !== key ? [row] : value ? [{ key, value }] : []
    );
    setDraft({ ...draft, rules });
  };
  const submit = async () => {
    if (
      !draft ||
      !matches ||
      !workspace ||
      !snapshot?.canManage ||
      stale ||
      locked ||
      review.current
    )
      return;
    const candidate = extensionPolicy.safeParse({
      otherwise: draft.otherwise,
      rules: draft.rules
        .map(({ value }) => value)
        .sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1)),
    });
    if (!candidate.success) {
      setFeedback('invalid');
      return;
    }
    const controller = new AbortController();
    review.current = controller;
    setWaiting(true);
    setFeedback(undefined);
    const life = new Lifetime();
    try {
      const proposed = await gate.prepare(candidate.data, controller.signal);
      const accepted = await ui(life, undefined, undefined, undefined, [
        {
          label: t['com.affine.plugins.confirm.workspace'](),
          value: [
            clean(workspace.docCollection.meta?.name ?? ''),
            proposed.origin,
          ]
            .filter(Boolean)
            .join(' · '),
          id: proposed.target.workspaceId,
        },
        {
          label: t['com.affine.plugins.confirm.account'](),
          value: proposed.target.accountId,
        },
        {
          label: t['com.affine.plugins.workspace-extensions.before'](),
          value: format(proposed.before),
        },
        {
          label: t['com.affine.plugins.workspace-extensions.after'](),
          value: format(proposed.after),
        },
      ]).confirm({
        title: t['com.affine.plugins.workspace-extensions.title'](),
        message: t['com.affine.plugins.workspace-extensions.effect'](),
        confirmLabel: t['com.affine.plugins.workspace-extensions.confirm'](),
        signal: proposed.signal,
      });
      if (!accepted) return;
      const updated = await proposed.apply();
      if (controller.signal.aborted) return;
      setDraft(undefined);
      setFeedback('success');
      if (gate.mode === 'ready' && gate.snapshot?.revision !== updated)
        gate.refresh();
    } catch (error) {
      if (!controller.signal.aborted) {
        setFeedback(
          error instanceof PluginError && error.code === 'stale'
            ? 'stale'
            : 'failed'
        );
        if (gate.mode === 'ready') gate.refresh();
      }
    } finally {
      life.dispose();
      if (review.current === controller) review.current = undefined;
      if (!controller.signal.aborted) setWaiting(false);
    }
  };

  return (
    <details className="ext-timings" data-workspace-extensions={mode}>
      <summary>{t['com.affine.plugins.workspace-extensions.title']()}</summary>
      <p>
        <bdi>{clean(workspace.docCollection.meta?.name ?? '')}</bdi> ·{' '}
        <bdi>{workspace.id}</bdi>
      </p>
      <p>{t['com.affine.plugins.workspace-extensions.help']()}</p>
      {mode !== 'ready' && (
        <p role="status">
          {t[`com.affine.plugins.workspace-extensions.${mode}`]()}
        </p>
      )}
      {(mode === 'offline' || mode === 'unavailable') && (
        <button type="button" disabled={locked} onClick={() => gate.refresh()}>
          {t['com.affine.plugins.workspace-extensions.retry']()}
        </button>
      )}
      {current && (
        <>
          <p>{t['com.affine.plugins.workspace-extensions.details']()}</p>
          <div data-policy-current="" style={{ whiteSpace: 'pre-wrap' }}>
            {format(current)}
          </div>
          {snapshot?.canManage && !matches && (
            <button
              type="button"
              data-edit-policy=""
              disabled={locked}
              onClick={begin}
            >
              {t['com.affine.plugins.workspace-extensions.edit']()}
            </button>
          )}
        </>
      )}
      {matches && snapshot?.canManage && (
        <fieldset
          ref={rows}
          disabled={locked}
          style={{ display: 'grid', gap: 10, paddingBlock: 12 }}
        >
          <label>
            {defaults}
            <select
              data-default-policy=""
              value={draft.otherwise}
              onChange={event => {
                const otherwise =
                  event.target.value === 'restrict' ? 'restrict' : 'allow';
                setDraft({ ...draft, otherwise });
              }}
            >
              <option value="allow">{label('allow')}</option>
              <option value="restrict">{label('restrict')}</option>
            </select>
          </label>
          <datalist id={listId}>
            {[...runtime.entries.values()].map(({ manifest }) => (
              <option key={manifest.id} value={manifest.id}>
                {manifest.name}
              </option>
            ))}
          </datalist>
          {draft.rules.map(({ key, value }) => (
            <div
              key={key}
              data-rule={key}
              style={{
                display: 'grid',
                alignItems: 'end',
                gap: 8,
                minWidth: 0,
                gridTemplateColumns:
                  'repeat(auto-fit,minmax(min(150px,100%),1fr))',
                paddingBlockEnd: 10,
                borderBlockEnd: '1px solid var(--line)',
              }}
            >
              <label>
                {t['com.affine.plugins.workspace-extensions.extension']()}
                <input
                  dir="ltr"
                  list={listId}
                  spellCheck={false}
                  autoCapitalize="none"
                  value={value.id}
                  maxLength={160}
                  onChange={event =>
                    update(key, { ...value, id: event.target.value })
                  }
                />
              </label>
              <label>
                {t['com.affine.plugins.workspace-extensions.decision']()}
                <select
                  value={value.decision}
                  onChange={event =>
                    update(key, {
                      ...value,
                      decision: event.target.value as ExtensionRule['decision'],
                    })
                  }
                >
                  <option value="allow">{label('allow')}</option>
                  <option value="recommend">{label('recommend')}</option>
                  <option value="restrict">{label('restrict')}</option>
                </select>
              </label>
              <label>
                {t['com.affine.plugins.workspace-extensions.exact']()}
                <input
                  dir="ltr"
                  spellCheck={false}
                  autoCapitalize="none"
                  maxLength={256}
                  value={value.version ?? ''}
                  placeholder={anyVersion}
                  onChange={event =>
                    update(key, {
                      ...value,
                      version: event.target.value || undefined,
                    })
                  }
                />
              </label>
              <button
                type="button"
                aria-label={
                  t['com.affine.plugins.workspace-extensions.remove']() +
                  ' ' +
                  value.id
                }
                onClick={() => update(key, null)}
              >
                {t['com.affine.plugins.workspace-extensions.remove']()}
              </button>
            </div>
          ))}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button
              type="button"
              data-add-rule=""
              disabled={draft.rules.length >= 128}
              onClick={() => {
                const key = crypto.randomUUID();
                focus.current = key;
                setDraft({
                  ...draft,
                  rules: [
                    ...draft.rules,
                    { key, value: { id: '', decision: 'recommend' } },
                  ],
                });
              }}
            >
              {t['com.affine.plugins.workspace-extensions.add']()}
            </button>
            <button
              type="button"
              data-discard-policy=""
              onClick={() => {
                setDraft(undefined);
                setFeedback(undefined);
              }}
            >
              {t['com.affine.plugins.workspace-extensions.discard']()}
            </button>
            <button
              type="button"
              data-review-policy=""
              disabled={!!stale}
              onClick={event => {
                if (event.isTrusted)
                  submit().catch(() => setFeedback('failed'));
              }}
            >
              {t['com.affine.plugins.workspace-extensions.review']()}
            </button>
          </div>
        </fieldset>
      )}
      {stale ? (
        <p role="alert">
          {t['com.affine.plugins.workspace-extensions.stale']()}
        </p>
      ) : (
        feedback && (
          <p
            data-policy-message={feedback}
            role={feedback === 'success' ? 'status' : 'alert'}
          >
            {t[`com.affine.plugins.workspace-extensions.${feedback}`]()}
          </p>
        )
      )}
    </details>
  );
}

export function WorkspaceExtensionSettings({
  runtime,
  busy,
}: {
  runtime: Host;
  busy: boolean;
}) {
  const gate = runtime.binding.policy;
  return gate?.workspace &&
    gate.mode !== 'local' &&
    gate.mode !== 'published' ? (
    <Policy key={gate.workspace.id} gate={gate} runtime={runtime} busy={busy} />
  ) : null;
}
