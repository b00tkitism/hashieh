import { useI18n } from '@affine/i18n';
import type { ErrorObject } from 'ajv';
import { useEffect, useId, useRef, useState } from 'react';

import { errorText } from './errors';
import type { Host } from './host';
import { type Json, stableText } from './json';
import { Lifetime } from './lifetime';
import type { RegisteredSection } from './settings-navigation';
import { settingOf } from './settings-schema';
import { notify } from './ui';

type Field = {
  type?: string | string[];
  format?: string;
  title?: string;
  description?: string;
  enum?: Json[];
  /** What people see for each value of `enum`. */
  enumNames?: string[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
};

type Edit = {
  original?: string;
  value: Json | undefined;
  /** What the user typed, if it is not a value yet. */
  text?: string;
  problem?: string;
};

type Control = {
  id: string;
  'aria-invalid'?: boolean;
  'aria-required'?: boolean;
  'aria-describedby'?: string;
};

type Texts = ReturnType<typeof useI18n>;

function SettingField({
  field,
  name,
  required,
  value,
  text,
  multiline,
  control,
  onChange,
}: {
  field: Field;
  name: string;
  required: boolean;
  value: Json | undefined;
  text?: string;
  multiline: boolean;
  control: Control;
  onChange: (value: Json | undefined, text?: string, problem?: string) => void;
}) {
  const t = useI18n();
  if (field.enum) {
    return (
      <select
        {...control}
        value={JSON.stringify(value) ?? ''}
        onChange={({ currentTarget }) =>
          onChange(
            currentTarget.value ? JSON.parse(currentTarget.value) : undefined
          )
        }
      >
        <option value="" disabled={required}>
          {t['com.affine.plugins.choose-value']()}
        </option>
        {field.enum.map((v, index) => (
          <option key={JSON.stringify(v)} value={JSON.stringify(v)}>
            {field.enumNames?.[index] ?? String(v)}
          </option>
        ))}
      </select>
    );
  }
  switch (field.type) {
    case 'boolean':
      return (
        <input
          {...control}
          type="checkbox"
          checked={!!value}
          onChange={event => onChange(event.target.checked)}
        />
      );
    case 'number':
    case 'integer':
      return (
        <input
          {...control}
          type="number"
          step={field.type === 'integer' ? 1 : 'any'}
          min={field.minimum}
          max={field.maximum}
          value={String(value ?? '')}
          onChange={({ currentTarget }) =>
            onChange(
              currentTarget.value === ''
                ? undefined
                : currentTarget.valueAsNumber,
              undefined,
              // The browser shows what was typed, but tells only this about it.
              currentTarget.validity?.badInput
                ? t['com.affine.plugins.setting.number']()
                : undefined
            )
          }
        />
      );
    case 'string': {
      const shared = { ...control, value: String(value ?? '') };
      if (multiline) {
        return (
          <textarea
            {...shared}
            onChange={event => onChange(event.target.value)}
          />
        );
      }
      if (field.format === 'color') {
        return (
          <span className="ext-value">
            <input
              {...shared}
              type="color"
              // Browsers show black for anything else and log a warning.
              value={shared.value || '#000000'}
              onChange={event => onChange(event.target.value)}
            />
            <span>
              {shared.value || t['com.affine.plugins.setting.not-set']()}
            </span>
            {shared.value && !required && (
              <button
                type="button"
                aria-label={t['com.affine.plugins.setting.clear-for']({ name })}
                onClick={() => onChange(undefined)}
              >
                {t['com.affine.plugins.setting.clear']()}
              </button>
            )}
          </span>
        );
      }
      return (
        <input
          {...shared}
          type={field.format === 'date' ? 'date' : 'text'}
          dir="auto"
          onChange={({ currentTarget }) =>
            onChange(
              currentTarget.value || field.format !== 'date'
                ? currentTarget.value
                : undefined
            )
          }
        />
      );
    }
    default:
      // Use JSON for unions so null stays distinct from an empty string or false.
      return (
        <textarea
          {...control}
          value={text ?? JSON.stringify(value, null, 2) ?? ''}
          onChange={({ currentTarget }) => {
            // Keep the draft verbatim, including temporarily invalid JSON.
            const raw = currentTarget.value;
            try {
              onChange(
                raw.trim() || required ? JSON.parse(raw) : undefined,
                raw
              );
            } catch {
              onChange(value, raw, t['com.affine.plugins.invalid-json']());
            }
          }}
        />
      );
  }
}

/** The stored value never gets here, so that nothing can show or copy it. */
function SecretField({
  name,
  stored,
  draft,
  control,
  onChange,
}: {
  name: string;
  stored: boolean;
  /** Null deletes the stored value. */
  draft: string | null | undefined;
  control: Control;
  onChange: (draft: string | null | undefined) => void;
}) {
  const t = useI18n();
  const kept = stored && draft !== null;
  return (
    <span className="ext-value">
      <input
        {...control}
        type="password"
        // Browsers ignore "off" and would offer to save the user's password.
        autoComplete="new-password"
        spellCheck={false}
        placeholder={t[
          kept
            ? 'com.affine.plugins.setting.stored'
            : 'com.affine.plugins.setting.not-set'
        ]()}
        value={draft ?? ''}
        onChange={event =>
          // An empty field keeps what is stored, or stays cleared.
          onChange(event.target.value || (draft === null ? null : undefined))
        }
      />
      {(kept || draft) && (
        <button
          type="button"
          aria-label={t['com.affine.plugins.setting.clear-for']({ name })}
          onClick={() => onChange(stored ? null : undefined)}
        >
          {t['com.affine.plugins.setting.clear']()}
        </button>
      )}
    </span>
  );
}

function problemText(t: Texts, error: ErrorObject) {
  const { keyword, params, message = '' } = error;
  const [, , ...inside] = error.instancePath.split('/');
  if (inside.length) {
    return t['com.affine.plugins.setting.invalid']({
      reason: `${inside.join('/')} ${message}`,
    });
  }
  const limit = String(params.limit);
  switch (keyword) {
    case 'required':
      return t['com.affine.plugins.setting.required']();
    case 'enum':
      return t['com.affine.plugins.choose-value']();
    case 'type':
      if (params.type === 'number' || params.type === 'integer') {
        return t[`com.affine.plugins.setting.${params.type as 'number'}`]();
      }
      break;
    case 'minimum':
    case 'maximum':
      return t[`com.affine.plugins.setting.${keyword}`]({ limit });
    case 'minLength':
      return params.limit === 1
        ? t['com.affine.plugins.setting.required']()
        : t['com.affine.plugins.setting.min-length']({ limit });
    case 'maxLength':
      return t['com.affine.plugins.setting.max-length']({ limit });
    case 'pattern':
    case 'format':
      return t['com.affine.plugins.setting.format']();
  }
  return t['com.affine.plugins.setting.invalid']({ reason: message });
}

export function SettingsForm({
  runtime,
  id,
  schema,
  section,
}: {
  section?: RegisteredSection;
  runtime: Host;
  id: string;
  schema: Record<string, unknown>;
}) {
  const t = useI18n();
  const prefix = useId();
  const entry = runtime.entries.get(id);
  const [workspace, setWorkspace] = useState(false);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [secrets, setSecrets] = useState<Record<string, string | null>>({});
  const [stored, setStored] = useState<ReadonlySet<string>>(new Set());
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const fields = (schema.properties ?? {}) as Record<string, Field>;
  const isSecret = (key: string) => fields[key]?.format === 'secret';
  const required = Array.isArray(schema.required) ? schema.required : [];
  // Members of the workspace would all read a secret there.
  const shown = Object.entries(fields).filter(
    ([key]) => !(workspace && isSecret(key))
  );

  const hasSecrets = Object.keys(fields).some(isSecret);
  useEffect(() => {
    if (!hasSecrets) {
      return;
    }
    const lifetime = new Lifetime();
    const watch = async () => {
      const store = runtime.settingSecrets(id, lifetime);
      const read = async () => {
        const keys = await store.keys();
        if (!lifetime.disposed) {
          setStored(new Set(keys));
        }
      };
      store.onDidChange(() => void read().catch(console.warn));
      await read();
    };
    watch().catch(console.warn);
    return () => lifetime.dispose();
  }, [hasSecrets, id, runtime]);

  // Once the message is there, so that screen readers read it with the field.
  const wrong = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (wrong.current !== undefined) {
      document.getElementById(wrong.current)?.focus();
      wrong.current = undefined;
    }
  }, [problems]);

  // Merge only fields edited in this form. A plugin or a synced peer may
  // have changed other settings between opening the form and pressing Save.
  function currentValues() {
    const values = runtime.settings(id, workspace);
    for (const [key, { value }] of Object.entries(edits)) {
      if (value === undefined) {
        delete values[key];
      } else {
        values[key] = value;
      }
    }
    return values;
  }

  function findProblems() {
    const found: Record<string, string> = {};
    const latest = section ? runtime.settings(id, false) : undefined;
    for (const [key, { problem, original }] of Object.entries(edits)) {
      if (latest && stableText(latest[key]) !== original) {
        found[key] = t['com.affine.plugins.setting.changed-elsewhere']();
      } else if (problem) {
        found[key] = problem;
      }
    }
    for (const error of runtime.settingErrors(id, currentValues())) {
      const key = settingOf(error);
      if (key !== undefined && Object.hasOwn(fields, key)) {
        found[key] ??= problemText(t, error);
      }
    }
    for (const [key] of shown) {
      if (
        isSecret(key) &&
        required.includes(key) &&
        !secrets[key] &&
        (secrets[key] === null || !stored.has(key))
      ) {
        found[key] = t['com.affine.plugins.setting.required']();
      }
    }
    return found;
  }

  async function save() {
    if (section && !section.valid()) {
      notify(t['com.affine.plugins.unavailable']());
      return;
    }
    const found = findProblems();
    setProblems(found);
    const first = shown.find(([key]) => found[key]);
    if (first) {
      wrong.current = prefix + first[0];
      return;
    }
    setSaving(true);
    try {
      runtime.save(id, currentValues(), workspace);
      setEdits({});
      for (const [key, value] of Object.entries(secrets)) {
        const store = runtime.settingSecrets(id);
        await (value === null ? store.delete(key) : store.set(key, value));
        setSecrets(({ [key]: _, ...rest }) => rest);
      }
      notify(t['com.affine.plugins.settings-saved']());
    } catch (err) {
      notify(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  const solved = (key: string) => setProblems(({ [key]: _, ...rest }) => rest);
  const saved = runtime.settings(id, workspace);
  const values = currentValues();
  return (
    <form
      className="ext-settings-form"
      // The messages below say more, and stay until the field changes.
      noValidate
      onSubmit={event => {
        event.preventDefault();
        if (!saving) {
          save().catch(console.error);
        }
      }}
    >
      {!section &&
        runtime.binding.current &&
        entry &&
        runtime.grants.has(entry, 'workspace.write') && (
          <label>
            <input
              type="checkbox"
              checked={workspace}
              onChange={() => {
                setWorkspace(!workspace);
                setEdits({});
                setSecrets({});
                setProblems({});
              }}
            />
            {t['com.affine.plugins.workspace-settings']()}
          </label>
        )}
      {workspace && runtime.hasNewerSettings(id) && (
        <p>{t['com.affine.plugins.workspace-settings-newer']()}</p>
      )}

      {shown.map(([key, field]) => {
        const name = field.title ?? key;
        const problem = problems[key];
        const at = prefix + key;
        const control: Control = {
          id: at,
          'aria-invalid': problem ? true : undefined,
          'aria-required': required.includes(key) || undefined,
          'aria-describedby':
            [problem && at + ':problem', field.description && at + ':help']
              .filter(Boolean)
              .join(' ') || undefined,
        };
        return (
          <div key={key} className="ext-setting" data-setting={key}>
            <label htmlFor={at}>{name}</label>
            {isSecret(key) ? (
              <SecretField
                name={name}
                stored={stored.has(key)}
                draft={secrets[key]}
                control={control}
                onChange={draft => {
                  solved(key);
                  setSecrets(({ [key]: _, ...rest }) =>
                    draft === undefined ? rest : { ...rest, [key]: draft }
                  );
                }}
              />
            ) : (
              <SettingField
                key={String(workspace)}
                field={field}
                name={name}
                required={required.includes(key)}
                value={values[key]}
                text={edits[key]?.text}
                multiline={
                  field.format === 'multiline' ||
                  // One line would drop the breaks of a value from before.
                  String(saved[key] ?? '').includes('\n')
                }
                control={control}
                onChange={(value, text, problem) => {
                  solved(key);
                  setEdits(previous => ({
                    ...previous,
                    [key]: {
                      value,
                      text,
                      problem,
                      ...(section && {
                        original: previous[key]
                          ? previous[key].original
                          : stableText(saved[key]),
                      }),
                    },
                  }));
                }}
              />
            )}
            {problem && (
              <p id={at + ':problem'} role="alert">
                {problem}
              </p>
            )}
            {section && problem && edits[key] && (
              <button
                type="button"
                onClick={() => {
                  setEdits(({ [key]: _old, ...rest }) => rest);
                  solved(key);
                  document.getElementById(at)?.focus();
                }}
              >
                {t['com.affine.plugins.setting.use-current']()}
              </button>
            )}
            {field.description && (
              <small id={at + ':help'}>{field.description}</small>
            )}
          </div>
        );
      })}
      <button type="submit" disabled={saving}>
        {t['com.affine.plugins.save-settings']()}
      </button>
    </form>
  );
}
