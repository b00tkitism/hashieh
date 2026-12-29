// @vitest-environment happy-dom

import type { DocCustomPropertyInfo } from '@affine/core/modules/db';
import {
  switchTypedMethod,
  typedRuleMatcher,
  validTypedRule,
} from '@affine/core/modules/workspace-property/typed';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import {
  ChoiceFilterValue,
  PersonFilterValue,
  TypedPropertyValue,
} from './typed';

const info = vi.hoisted(() => ({
  id: 'stage',
  type: 'multiSelect' as const,
  name: 'مرحله',
  additionalData: {
    options: [
      { id: 'a', name: 'Alpha' },
      { id: 'b', name: 'Beta' },
    ],
  },
}));
const filter = {
  type: 'property',
  key: 'stage',
  method: 'include-any-of',
  value: 'a',
};
vi.mock('@affine/core/modules/workspace', () => ({
  WorkspaceService: class {},
}));
vi.mock('@affine/core/modules/workspace-property', () => ({
  WorkspacePropertyService: class {},
}));
vi.mock('@affine/core/modules/cloud/views/public-user', () => ({
  PublicUserLabel: () => null,
}));
vi.mock('../member-selector', () => ({ MemberSelectorInline: () => null }));
vi.mock('./created-updated-by', () => ({
  CreatedByUpdatedByFilterValue: () => null,
}));
vi.mock('@toeverything/infra', () => ({
  useLiveData: (value: unknown) => value,
  useService: () => ({
    workspace: { flavour: 'local' },
    propertyInfo$: () => info,
  }),
}));
vi.mock('@affine/i18n', () => ({
  useI18n: () => new Proxy({}, { get: (_, key) => () => String(key) }),
}));
vi.mock('@affine/component', () => ({
  PropertyValue: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MenuItem: ({
    onClick,
    children,
    selected,
  }: {
    onClick: () => void;
    children: ReactNode;
    selected: boolean;
  }) => (
    <button type="button" aria-pressed={selected} onClick={onClick}>
      {children}
    </button>
  ),
}));
vi.mock('../filter/filter-value-menu', () => ({
  FilterValueMenu: ({
    children,
    items,
    onDraftCompleted,
  }: {
    children: ReactNode;
    items: ReactNode;
    onDraftCompleted?: () => void;
  }) => (
    <div>
      {children}
      {items}
      <button type="button" onClick={onDraftCompleted}>
        close
      </button>
    </div>
  ),
}));
afterEach(() => cleanup());

test('multiple choices remain open until the native condition menu closes', () => {
  const change = vi.fn(),
    done = vi.fn();
  render(
    <ChoiceFilterValue
      filter={filter}
      onChange={change}
      isDraft
      onDraftCompleted={done}
    />
  );
  const second = screen.getByRole('button', { name: 'Beta' });
  expect(fireEvent.click(second)).toBe(false);
  expect(change).toHaveBeenLastCalledWith({ ...filter, value: 'a,b' });
  expect(done).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('close'));
  expect(done).toHaveBeenCalledTimes(1);
});

for (const Value of [ChoiceFilterValue, PersonFilterValue]) {
  test(
    Value.name + ' completes an operand-free filter as soon as its turn starts',
    () => {
      const done = vi.fn();
      const empty = switchTypedMethod('multiSelect', {
        ...filter,
        method: 'is-empty',
      });
      expect(empty).not.toHaveProperty('value');
      const view = render(<Value filter={empty} onDraftCompleted={done} />);
      expect(done).not.toHaveBeenCalled();
      view.rerender(<Value filter={empty} isDraft onDraftCompleted={done} />);
      expect(done).toHaveBeenCalledTimes(1);
    }
  );
}

test('date operands survive switching between overlap and open-ended methods', () => {
  const bounds = '2025-01-02,2025-01-16';
  const after = switchTypedMethod('dateRange', {
    method: 'after',
    value: bounds,
  });
  expect(after.value).toBe('2025-01-16');
  expect(
    switchTypedMethod('dateRange', { method: 'before', value: bounds }).value
  ).toBe('2025-01-02');
  expect(
    switchTypedMethod('dateRange', { ...after, method: 'between' }).value
  ).toBe('2025-01-16,2025-01-16');
  expect(validTypedRule('dateRange', after, [])).toBe(true);
  const match = typedRuleMatcher(
    'dateRange',
    { method: 'between', value: bounds },
    []
  );
  expect(
    match(JSON.stringify({ start: '2025-01-01', end: '2025-01-02' }))
  ).toBe(true);
  expect(
    match(JSON.stringify({ start: '2025-01-17', end: '2025-01-18' }))
  ).toBe(false);
});

test('missing and incompatible data do not satisfy negative comparisons', () => {
  for (const [type, method] of [
    ['select', 'is-not'],
    ['multiSelect', 'not-include-any-of'],
  ] as const) {
    const choices = info.additionalData.options;
    const match = typedRuleMatcher(type, { method, value: 'a' }, choices);
    for (const raw of [
      undefined,
      null,
      '',
      'not json',
      '{"optionId":"unknown"}',
    ]) {
      expect(match(raw)).toBe(false);
      expect(typedRuleMatcher(type, { method: 'is-empty' }, choices)(raw)).toBe(
        raw == null || raw === ''
      );
    }
  }
});

for (const type of ['dateRange', 'duration', 'url'] as const) {
  test(
    type + ' preserves unknown native representations and unset fields on blur',
    () => {
      const onChange = vi.fn();
      const field: DocCustomPropertyInfo = { id: 'a', type, name: 'A' };
      const show = (value: string) => (
        <TypedPropertyValue
          propertyInfo={field}
          value={value}
          onChange={onChange}
        />
      );
      const view = render(show('{"unrecognized":true}'));
      expect(screen.getByRole('status')).toBeTruthy();
      for (const input of view.container.querySelectorAll('input'))
        fireEvent.blur(input);
      view.rerender(show(''));
      for (const input of view.container.querySelectorAll('input'))
        fireEvent.blur(input);
      expect(onChange).not.toHaveBeenCalled();
    }
  );
}

test('the date pair commits together after leaving the last control', () => {
  const onChange = vi.fn();
  const field: DocCustomPropertyInfo = {
    id: 'a',
    name: 'Day',
    type: 'dateRange',
  };
  const view = render(
    <TypedPropertyValue
      propertyInfo={field}
      value='{"start":"2025-01-01","end":"2025-01-03"}'
      onChange={onChange}
    />
  );
  const [start, end] = view.container.querySelectorAll('input');
  fireEvent.change(start, { target: { value: '2025-01-04' } });
  fireEvent.blur(start, { relatedTarget: end });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(end, { target: { value: '2025-01-07' } });
  fireEvent.blur(end);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledWith(
    JSON.stringify({ start: '2025-01-04', end: '2025-01-07' })
  );
});
