import { useI18n } from '@affine/i18n';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import { type AllDocsSnapshot, observeAllDocs } from './all-docs';
import {
  allDocsActions,
  type AllDocsNative,
  type AllDocsOptions,
  projectAllDocs,
} from './all-docs-projection';
import { PluginError } from './errors';
import { host, usePluginRevision } from './runtime';
import { notify } from './ui';

const css = `
  .ext-doc-tools { display:flex;gap:8px;align-items:center;padding:6px 16px;flex-shrink:0;max-inline-size:100%;overflow-x:auto; }
  .ext-doc-tools select { color:inherit;background-color:var(--affine-v2-layer-background-primary,Canvas);padding-inline:6px;
    font:inherit;font-size:13px;border:1px solid var(--affine-v2-layer-insideBorder-border,#8886);border-radius:8px;
    min-inline-size:88px;max-inline-size:min(48vw,25ch);block-size:34px;text-overflow:ellipsis; }
  .ext-doc-tools select:focus-visible {outline:2px solid var(--affine-primary-color,#5783dc);outline-offset:1px}
  @media(pointer:coarse){.ext-doc-tools select {min-block-size:44px;font-size:16px}}
  .ext-doc-data {display:inline-flex;align-items:center;gap:5px;max-inline-size:27%;min-inline-size:0;
    font-size:12px;line-height:20px;flex:0 1 auto;overflow:hidden}
  .ext-doc-data[data-card=true] {max-inline-size:100%;flex-shrink:0}
  .ext-doc-data bdi {min-inline-size:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  .ext-doc-data [data-all-docs-cell] {font-variant-numeric:tabular-nums;inline-size:11ch}
  .ext-doc-data [data-all-docs-badge] {border-radius:6px;padding:0 6px;background:var(--affine-hover-color,#8883)}
  .ext-doc-data [data-tone=positive]{background:color-mix(in srgb,#248354 21%,transparent)}
  .ext-doc-data [data-tone=warning]{background:color-mix(in srgb,#c38b18 23%,transparent)}
  .ext-doc-data [data-tone=critical]{background:color-mix(in srgb,#c74d53 21%,transparent)}
`;

type Props = AllDocsNative & {
  active: boolean;
  workspaceId: string;
  read: () => AllDocsNative;
};

type View = ReturnType<typeof projectAllDocs>;

export function usePluginAllDocs({
  active,
  workspaceId,
  groups,
  selectedDocIds,
  read,
}: Props) {
  usePluginRevision();
  const t = useI18n();
  const runtime = host;
  const [snapshot, setSnapshot] = useState<AllDocsSnapshot>();
  const [options, setOptions] = useState<AllDocsOptions>({});
  const current = useRef<View | undefined>(undefined);
  useLayoutEffect(() => {
    if (!runtime || !active) return;
    return observeAllDocs(runtime, workspaceId, setSnapshot);
  }, [active, runtime, workspaceId]);
  const model = useMemo(
    () =>
      active &&
      snapshot &&
      !snapshot.signal.aborted &&
      snapshot.workspaceId === workspaceId
        ? projectAllDocs(snapshot, groups, options)
        : undefined,
    [active, snapshot, workspaceId, groups, options]
  );
  useLayoutEffect(() => {
    current.current = model;
    return () => {
      current.current = undefined;
    };
  }, [model]);
  if (!model || !snapshot) return;
  const choose = (field: keyof AllDocsOptions, key: string) =>
    setOptions(previous => ({ ...previous, [field]: key }));
  const defaultLabel = t['com.affine.plugins.all-docs-default']();
  const select = (
    name: keyof AllDocsOptions,
    label: string,
    items: View['filters'],
    selected?: string
  ) =>
    items.length ? (
      <select
        aria-label={label}
        title={label}
        data-all-docs-choice={name}
        value={selected ?? ''}
        onChange={event => choose(name, event.currentTarget.value)}
      >
        <option value="">
          {label} · {defaultLabel}
        </option>
        {items.map(item => (
          <option key={item.key} value={item.key}>
            {item.source.owner} · {item.title}
          </option>
        ))}
      </select>
    ) : null;
  const orders = model.orders.map(item => ({
    ...item,
    title:
      item.title +
      ' · ' +
      (item.descending
        ? t['com.affine.plugins.all-docs-desc']()
        : t['com.affine.plugins.all-docs-asc']()),
  }));
  const toolbar = (
    <>
      <style>{css}</style>
      {!!(model.fields.length || model.filters.length) && (
        <div className="ext-doc-tools">
          {select(
            'field',
            t['com.affine.plugins.all-docs-field'](),
            model.fields,
            model.field?.key
          )}
          {select(
            'filter',
            t['com.affine.plugins.all-docs-filter'](),
            model.filters,
            model.filter?.key
          )}
          {select(
            'sort',
            t['com.affine.plugins.all-docs-sort'](),
            orders,
            model.sort?.key
          )}
        </div>
      )}
    </>
  );
  return {
    groups: model.groups,
    toolbar,
    values(docId: string, card: boolean) {
      const data = model.values(docId);
      if (!data) return null;
      const { field, cell, badges } = data;
      const title =
        field && cell !== undefined ? field.title + ' · ' + cell : undefined;
      return (
        <span className="ext-doc-data" data-card={card}>
          {title && (
            <bdi
              data-all-docs-cell={field?.id}
              title={title}
              aria-label={title}
            >
              {cell}
            </bdi>
          )}
          {badges.map(badge => (
            <bdi
              key={badge.key}
              data-all-docs-badge={badge.id}
              data-tone={badge.tone}
              title={badge.owner + ' · ' + badge.label}
            >
              {badge.label}
            </bdi>
          ))}
        </span>
      );
    },
    actions(docId: string) {
      const resolve = () => {
        if (current.current !== model)
          throw new PluginError('stale', 'All Docs changed');
        return read();
      };
      return allDocsActions(snapshot, docId, {
        groups,
        selectedDocIds,
        read: resolve,
        projected: model.groups,
        signal: snapshot.mount,
      }).map(action => ({
        key: action.key,
        title: action.title,
        owner: action.owner,
        disabled: action.disabled,
        run() {
          action.run().catch(() => {
            if (!snapshot.mount.aborted)
              notify(t['com.affine.plugins.action-unavailable']());
          });
        },
      }));
    },
  };
}
