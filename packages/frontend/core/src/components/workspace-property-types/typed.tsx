import { MenuItem, PropertyValue } from '@affine/component';
import { PublicUserLabel } from '@affine/core/modules/cloud/views/public-user';
import type { DocCustomPropertyInfo } from '@affine/core/modules/db';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { WorkspacePropertyService } from '@affine/core/modules/workspace-property';
import {
  asTypedValue,
  hasChoices,
  isTypedProperty,
  propertyChoices,
  readTypedValue,
  type TypedValue,
} from '@affine/core/modules/workspace-property/typed';
import { i18nTime, useI18n } from '@affine/i18n';
import { useLiveData, useService } from '@toeverything/infra';
import { type CSSProperties, useEffect, useState } from 'react';

import type { DocListPropertyProps } from '../explorer/types';
import { FilterValueMenu } from '../filter/filter-value-menu';
import { MemberSelectorInline } from '../member-selector';
import type { PropertyValueProps } from '../properties/types';
import { CreatedByUpdatedByFilterValue } from './created-updated-by';

const inputStyle: CSSProperties = {
  color: 'inherit',
  background: 'transparent',
  font: 'inherit',
  padding: 4,
  maxWidth: '100%',
  minWidth: 0,
};
function ChoiceInput({
  info,
  multiple,
  selected,
  change,
  disabled,
}: {
  info: DocCustomPropertyInfo;
  multiple: boolean;
  selected: string[];
  change: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const t = useI18n();
  const options = propertyChoices(info);
  const title = info.name || t['com.affine.page-properties.property.select']();
  if (!multiple)
    return (
      <select
        aria-label={title}
        style={inputStyle}
        value={selected[0] ?? ''}
        disabled={disabled}
        onChange={event =>
          change(event.currentTarget.value ? [event.currentTarget.value] : [])
        }
      >
        <option value="">{t['com.affine.filter.empty']()}</option>
        {options.map(o => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    );
  return (
    <details>
      <summary
        aria-label={title}
        style={{ cursor: 'pointer', overflowWrap: 'anywhere' }}
      >
        {options
          .filter(o => selected.includes(o.id))
          .map(o => o.name)
          .join(', ') || t['com.affine.filter.empty']()}
      </summary>
      <div
        role="group"
        aria-label={title}
        style={{ maxHeight: 180, overflowY: 'auto' }}
      >
        {options.map(o => (
          <label
            key={o.id}
            style={{
              display: 'flex',
              gap: 6,
              padding: 6,
              overflowWrap: 'anywhere',
            }}
          >
            <input
              type="checkbox"
              disabled={disabled}
              checked={selected.includes(o.id)}
              onChange={event => {
                change(
                  event.currentTarget.checked
                    ? [...selected, o.id]
                    : selected.filter(id => id !== o.id)
                );
              }}
            />
            {o.name}
          </label>
        ))}
      </div>
    </details>
  );
}
type FilterProps = Parameters<typeof CreatedByUpdatedByFilterValue>[0];

function useNoOperand({ isDraft, filter, onDraftCompleted }: FilterProps) {
  const empty =
    filter.method === 'is-empty' || filter.method === 'is-not-empty';
  useEffect(() => {
    if (empty && isDraft) onDraftCompleted?.();
  }, [empty, isDraft, onDraftCompleted]);
  return empty;
}

export function ChoiceFilterValue(props: FilterProps) {
  const { filter, isDraft, onDraftCompleted, onChange } = props;
  const service = useService(WorkspacePropertyService);
  const info = useLiveData(service.propertyInfo$(filter.key));
  const t = useI18n();
  const empty = useNoOperand(props);
  if (!info || !hasChoices(info.type) || empty) return null;
  const multi = info.type === 'multiSelect';
  const options = propertyChoices(info);
  const selected = new Set(filter.value?.split(','));
  const current = () => options.filter(o => selected.has(o.id));
  return (
    <FilterValueMenu
      isDraft={isDraft}
      onDraftCompleted={onDraftCompleted}
      items={options.map(o => (
        <MenuItem
          key={o.id}
          selected={selected.has(o.id)}
          onClick={event => {
            if (multi) event.preventDefault();
            const ids = !multi
              ? [o.id]
              : options
                  .filter(
                    option => selected.has(option.id) !== (option.id === o.id)
                  )
                  .map(option => option.id);
            onChange?.({ ...filter, value: ids.join(',') });
          }}
        >
          {o.name}
        </MenuItem>
      ))}
    >
      <span>
        {current()
          .map(o => o.name)
          .join(', ') || t['com.affine.filter.empty']()}
      </span>
    </FilterValueMenu>
  );
}

export function PersonFilterValue(props: FilterProps) {
  const empty = useNoOperand(props);
  return !empty && props.filter.method === 'include' ? (
    <CreatedByUpdatedByFilterValue {...props} />
  ) : null;
}

function Display({
  item,
  info,
}: {
  item?: TypedValue;
  info: DocCustomPropertyInfo;
}) {
  if (!item) return null;
  if ('personId' in item)
    return <PublicUserLabel id={item.personId} size={20} showName />;
  if ('start' in item)
    return (
      <bdi>
        {i18nTime(item.start, { absolute: { accuracy: 'day' } })} –{' '}
        {i18nTime(item.end, { absolute: { accuracy: 'day' } })}
      </bdi>
    );
  if ('url' in item) return <bdi dir="ltr">{item.url}</bdi>;
  if ('milliseconds' in item)
    return <bdi>{item.milliseconds.toLocaleString()} ms</bdi>;
  const ids = 'optionId' in item ? [item.optionId] : item.optionIds;
  return (
    <bdi>
      {propertyChoices(info)
        .filter(o => ids.includes(o.id))
        .map(o => o.name)
        .join(', ')}
    </bdi>
  );
}

function Edit({
  item,
  info,
  commit,
}: {
  item?: TypedValue;
  info: DocCustomPropertyInfo;
  commit: (next: string) => void;
}) {
  const t = useI18n();
  const workspace = useService(WorkspaceService).workspace;
  const [invalid, setInvalid] = useState(false);
  const initialRaw =
    item && 'url' in item
      ? item.url
      : item && 'milliseconds' in item
        ? String(item.milliseconds)
        : '';
  const [raw, setRaw] = useState(initialRaw);
  const initialDates = item && 'start' in item ? item : { start: '', end: '' };
  const [dates, setDates] = useState(initialDates);
  const type = info.type;
  if (!isTypedProperty(type)) return null;
  const save = (value: unknown) => {
    if (value === null) {
      setInvalid(false);
      commit('');
      return;
    }
    const valid = asTypedValue(type, value, propertyChoices(info));
    setInvalid(!valid);
    if (valid) commit(JSON.stringify(valid));
  };
  if (type === 'person') {
    if (workspace.flavour === 'local')
      return <Display info={info} item={item} />;
    return (
      <MemberSelectorInline
        placeholder={t['com.affine.filter.empty']()}
        selected={item && 'personId' in item ? [item.personId] : []}
        onChange={ids => save(ids.length ? { personId: ids.at(-1) } : null)}
      />
    );
  }
  if (hasChoices(type))
    return (
      <ChoiceInput
        info={info}
        multiple={type === 'multiSelect'}
        selected={
          item && 'optionId' in item
            ? [item.optionId]
            : item && 'optionIds' in item
              ? item.optionIds
              : []
        }
        change={ids =>
          save(
            ids.length
              ? type === 'multiSelect'
                ? { optionIds: ids }
                : { optionId: ids[0] }
              : null
          )
        }
      />
    );
  const label = info.name || t.t('com.affine.page-properties.property.' + type);
  return (
    <div
      style={{ display: 'flex', gap: 4, flexWrap: 'wrap', minWidth: 0 }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement)
          event.target.blur();
      }}
    >
      {type === 'dateRange' ? (
        (['start', 'end'] as const).map(key => (
          <input
            key={key}
            style={inputStyle}
            aria-invalid={invalid}
            type="date"
            aria-label={
              label +
              ' ' +
              (key === 'start'
                ? t['com.affine.page-properties.property.start-date']()
                : t['com.affine.page-properties.property.end-date']())
            }
            value={dates[key]}
            onChange={event =>
              setDates({ ...dates, [key]: event.target.value })
            }
            onBlur={event => {
              if (
                event.currentTarget.parentElement?.contains(event.relatedTarget)
              )
                return;
              if (
                dates.start === initialDates.start &&
                dates.end === initialDates.end
              ) {
                setInvalid(false);
                return;
              }
              save(!dates.start && !dates.end ? null : dates);
            }}
          />
        ))
      ) : (
        <input
          aria-label={label}
          aria-invalid={invalid}
          value={raw}
          dir="ltr"
          style={{ ...inputStyle, width: '100%' }}
          maxLength={2048}
          type={type === 'duration' ? 'text' : 'url'}
          inputMode={type === 'duration' ? 'numeric' : 'url'}
          onChange={event => setRaw(event.target.value)}
          onBlur={() => {
            const text = raw.trim();
            if (text === initialRaw) {
              setInvalid(false);
              return;
            }
            save(
              !text
                ? null
                : type === 'duration'
                  ? { milliseconds: /^\d+$/.test(text) ? Number(text) : NaN }
                  : { url: text }
            );
          }}
        />
      )}
      {invalid && (
        <span role="alert">
          {t['com.affine.page-properties.property.invalid-value']()}
        </span>
      )}
    </div>
  );
}

export function TypedPropertyValue({
  value,
  propertyInfo: info,
  readonly,
  onChange,
}: PropertyValueProps) {
  const t = useI18n();
  if (!info || !isTypedProperty(info.type)) return null;
  const item = readTypedValue(info.type, value, propertyChoices(info));
  return (
    <PropertyValue
      isEmpty={!value}
      readonly={readonly}
      onClick={event => event.stopPropagation()}
    >
      {value && !item && (
        <span role="status">
          {t['com.affine.page-properties.property.invalid-value']()}
        </span>
      )}
      {readonly ? (
        <Display info={info} item={item} />
      ) : (
        <Edit
          key={JSON.stringify([info.id, value])}
          item={item}
          info={info}
          commit={onChange}
        />
      )}
    </PropertyValue>
  );
}

export function TypedListProperty({
  propertyInfo: info,
  value,
}: DocListPropertyProps) {
  if (!isTypedProperty(info.type)) return null;
  return (
    <Display
      info={info}
      item={readTypedValue(info.type, value, propertyChoices(info))}
    />
  );
}
