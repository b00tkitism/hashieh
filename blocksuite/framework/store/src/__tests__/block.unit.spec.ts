import { batch, computed, effect, signal } from '@preact/signals-core';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockSchemaExtension } from '../extension/schema.js';
import {
  Block,
  BlockModel,
  defineBlockSchema,
  internalPrimitives,
} from '../model/block/index.js';
import type { YBlock } from '../model/block/types.js';
import type { Text } from '../reactive/text/index.js';
import { createAutoIncrementIdGenerator } from '../test/index.js';
import { TestWorkspace } from '../test/test-workspace.js';

const pageSchema = defineBlockSchema({
  flavour: 'page',
  props: internal => ({
    title: internal.Text(),
    count: 0,
    toggle: false,
    style: {} as Record<string, unknown>,
    boxed: internal.Boxed(new Y.Map()),
  }),
  metadata: {
    role: 'root',
    version: 1,
  },
});
const pageSchemaExtension = BlockSchemaExtension(pageSchema);

const tableSchema = defineBlockSchema({
  flavour: 'table',
  props: () => ({
    cols: {} as Record<string, { color: string }>,
    rows: [] as Array<{ color: string }>,
  }),
  metadata: {
    role: 'content',
    version: 1,
  },
});
const tableSchemaExtension = BlockSchemaExtension(tableSchema);

const flatTableSchema = defineBlockSchema({
  flavour: 'flat-table',
  props: internal => ({
    title: internal.Text(),
    cols: { internal: { color: 'white' } } as Record<string, { color: string }>,
    textCols: {} as Record<string, Text>,
    rows: {} as Record<string, { color: string }>,
    labels: [] as Array<string>,
    optional: undefined as string | undefined,
  }),
  metadata: {
    role: 'content',
    version: 1,
    isFlatData: true,
  },
});
const flatTableSchemaExtension = BlockSchemaExtension(flatTableSchema);

class RootModel extends BlockModel<
  ReturnType<(typeof pageSchema)['model']['props']>
> {}
class TableModel extends BlockModel<
  ReturnType<(typeof tableSchema)['model']['props']>
> {}
class FlatTableModel extends BlockModel<
  ReturnType<(typeof flatTableSchema)['model']['props']>
> {}

function createTestOptions() {
  const idGenerator = createAutoIncrementIdGenerator();
  return { id: 'test-collection', idGenerator };
}

const defaultDocId = 'doc:home';
function createTestDoc(docId = defaultDocId) {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();
  const doc = collection.createDoc(docId);
  doc.load();
  const store = doc.getStore({
    extensions: [
      pageSchemaExtension,
      tableSchemaExtension,
      flatTableSchemaExtension,
    ],
  });
  return store;
}

test('init block without props should add default props', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'page');
  yBlock.set('sys:children', new Y.Array());

  const block = new Block(doc.schema, yBlock, doc);
  const model = block.model as RootModel;

  expect(yBlock.get('prop:count')).toBe(0);
  expect(model.props.count).toBe(0);
  expect(model.props.style).toEqual({});
});

describe('block model should has signal props', () => {
  test('atom', () => {
    const doc = createTestDoc();
    const yDoc = new Y.Doc();
    const yBlock = yDoc.getMap('yBlock') as YBlock;
    yBlock.set('sys:id', '0');
    yBlock.set('sys:flavour', 'page');
    yBlock.set('sys:children', new Y.Array());

    const block = new Block(doc.schema, yBlock, doc);
    const model = block.model as RootModel;

    const isOdd = computed(() => model.props.count$.value % 2 === 1);

    expect(model.props.count$.value).toBe(0);
    expect(isOdd.peek()).toBe(false);

    // set prop
    model.props.count = 1;
    expect(model.props.count$.value).toBe(1);
    expect(isOdd.peek()).toBe(true);
    expect(yBlock.get('prop:count')).toBe(1);

    // set signal
    model.props.count$.value = 2;
    expect(model.props.count).toBe(2);
    expect(isOdd.peek()).toBe(false);
    expect(yBlock.get('prop:count')).toBe(2);

    // set prop
    yBlock.set('prop:count', 3);
    expect(model.props.count).toBe(3);
    expect(model.props.count$.value).toBe(3);
    expect(isOdd.peek()).toBe(true);

    const toggleEffect = vi.fn();
    effect(() => {
      toggleEffect(model.props.toggle$.value);
    });
    expect(toggleEffect).toHaveBeenCalledTimes(1);
    const runToggle = () => {
      const next = !model.props.toggle;
      model.props.toggle = next;
      expect(model.props.toggle$.value).toBe(next);
    };
    const times = 10;
    for (let i = 0; i < times; i++) {
      runToggle();
    }
    expect(toggleEffect).toHaveBeenCalledTimes(times + 1);
    const runToggleReverse = () => {
      const next = !model.props.toggle;
      model.props.toggle$.value = next;
      expect(model.props.toggle).toBe(next);
    };
    for (let i = 0; i < times; i++) {
      runToggleReverse();
    }
    expect(toggleEffect).toHaveBeenCalledTimes(times * 2 + 1);
  });

  test('nested', () => {
    const doc = createTestDoc();
    const yDoc = new Y.Doc();
    const yBlock = yDoc.getMap('yBlock') as YBlock;
    yBlock.set('sys:id', '0');
    yBlock.set('sys:flavour', 'page');
    yBlock.set('sys:children', new Y.Array());

    const block = new Block(doc.schema, yBlock, doc);
    const model = block.model as RootModel;
    expect(model.props.style).toEqual({});

    model.props.style = { color: 'red' };
    expect((yBlock.get('prop:style') as Y.Map<unknown>).toJSON()).toEqual({
      color: 'red',
    });
    expect(model.props.style$.value).toEqual({ color: 'red' });

    model.props.style.color = 'yellow';
    expect((yBlock.get('prop:style') as Y.Map<unknown>).toJSON()).toEqual({
      color: 'yellow',
    });
    expect(model.props.style$.value).toEqual({ color: 'yellow' });

    model.props.style$.value = { color: 'blue' };
    expect(model.props.style.color).toBe('blue');
    expect((yBlock.get('prop:style') as Y.Map<unknown>).toJSON()).toEqual({
      color: 'blue',
    });

    const map = new Y.Map();
    map.set('color', 'green');
    yBlock.set('prop:style', map);
    expect(model.props.style.color).toBe('green');
    expect(model.props.style$.value).toEqual({ color: 'green' });
  });

  test('with stash and pop', () => {
    const doc = createTestDoc();
    const yDoc = new Y.Doc();
    const yBlock = yDoc.getMap('yBlock') as YBlock;
    yBlock.set('sys:id', '0');
    yBlock.set('sys:flavour', 'page');
    yBlock.set('sys:children', new Y.Array());

    const onChange = vi.fn();
    const block = new Block(doc.schema, yBlock, doc, { onChange });
    const model = block.model as RootModel;

    expect(model.props.count).toBe(0);
    model.stash('count');

    onChange.mockClear();
    model.props.count = 1;
    expect(model.props.count$.value).toBe(1);
    expect(yBlock.get('prop:count')).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(1);

    model.props.count$.value = 2;
    expect(model.props.count).toBe(2);
    expect(yBlock.get('prop:count')).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(2);

    model.pop('count');
    expect(yBlock.get('prop:count')).toBe(2);
    expect(model.props.count).toBe(2);
    expect(model.props.count$.value).toBe(2);
    expect(onChange).toHaveBeenCalledTimes(3);

    model.stash('count');
    yBlock.set('prop:count', 3);
    expect(model.props.count).toBe(3);
    expect(model.props.count$.value).toBe(3);

    model.props.count$.value = 4;
    expect(yBlock.get('prop:count')).toBe(3);
    expect(model.props.count).toBe(4);

    model.pop('count');
    expect(yBlock.get('prop:count')).toBe(4);
  });
});

test('on change', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'page');
  yBlock.set('sys:children', new Y.Array());

  const onPropsUpdated = vi.fn();
  const block = new Block(doc.schema, yBlock, doc, {
    onChange: onPropsUpdated,
  });
  const model = block.model as RootModel;

  model.props.title = internalPrimitives.Text('abc');
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'title', true);
  expect(model.props.title$.value.toDelta()).toEqual([{ insert: 'abc' }]);

  onPropsUpdated.mockClear();

  model.props.title.insert('d', 1);
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'title', true);

  expect(model.props.title$.value.toDelta()).toEqual([{ insert: 'adbc' }]);

  onPropsUpdated.mockClear();

  model.props.boxed.getValue()!.set('foo', 0);
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'boxed', true);
  expect(model.props.boxed$.value.getValue()!.toJSON()).toEqual({
    foo: 0,
  });
});

test('deep sync', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'table');
  yBlock.set('sys:children', new Y.Array());

  const onPropsUpdated = vi.fn();
  const block = new Block(doc.schema, yBlock, doc, {
    onChange: onPropsUpdated,
  });
  const model = block.model as TableModel;
  expect(model.props.cols).toEqual({});
  expect(model.props.rows).toEqual([]);

  model.props.cols = {
    '1': { color: 'red' },
  };
  const onColsUpdated = vi.fn();
  const onRowsUpdated = vi.fn();
  effect(() => {
    onColsUpdated(model.props.cols$.value);
  });
  effect(() => {
    onRowsUpdated(model.props.rows$.value);
  });
  const getColsMap = () => yBlock.get('prop:cols') as Y.Map<unknown>;
  const getRowsArr = () => yBlock.get('prop:rows') as Y.Array<unknown>;
  expect(getColsMap().toJSON()).toEqual({
    '1': { color: 'red' },
  });
  expect(model.props.cols$.value).toEqual({
    '1': { color: 'red' },
  });

  onPropsUpdated.mockClear();
  onColsUpdated.mockClear();

  model.props.cols['2'] = { color: 'blue' };
  expect(getColsMap().toJSON()).toEqual({
    '1': { color: 'red' },
    '2': { color: 'blue' },
  });
  expect(onColsUpdated).toHaveBeenCalledWith({
    '1': { color: 'red' },
    '2': { color: 'blue' },
  });
  expect(onPropsUpdated).toHaveBeenCalledTimes(1);
  expect(onColsUpdated).toHaveBeenCalledTimes(1);

  onPropsUpdated.mockClear();
  onColsUpdated.mockClear();

  const map = new Y.Map();
  map.set('color', 'green');
  getColsMap().set('3', map);
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'cols', true);
  expect(onColsUpdated).toHaveBeenCalledWith({
    '1': { color: 'red' },
    '2': { color: 'blue' },
    '3': { color: 'green' },
  });
  expect(onPropsUpdated).toHaveBeenCalledTimes(1);
  expect(onColsUpdated).toHaveBeenCalledTimes(1);

  onPropsUpdated.mockClear();
  onRowsUpdated.mockClear();

  model.props.rows.push({ color: 'yellow' });
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'rows', true);
  expect(onRowsUpdated).toHaveBeenCalledWith([{ color: 'yellow' }]);
  expect(onPropsUpdated).toHaveBeenCalledTimes(1);
  expect(onRowsUpdated).toHaveBeenCalledTimes(1);

  onPropsUpdated.mockClear();
  onRowsUpdated.mockClear();

  const row1 = getRowsArr().get(0) as Y.Map<string>;
  row1.set('color', 'green');
  expect(onRowsUpdated).toHaveBeenCalledWith([{ color: 'green' }]);
  expect(onPropsUpdated).toHaveBeenCalledWith(expect.anything(), 'rows', true);
  expect(model.props.rows$.value).toEqual([{ color: 'green' }]);
  expect(onPropsUpdated).toHaveBeenCalledTimes(1);
  expect(onRowsUpdated).toHaveBeenCalledTimes(1);
});

describe('flat', () => {
  test('flat crud', async () => {
    const doc = createTestDoc();
    const yDoc = new Y.Doc();
    const yBlock = yDoc.getMap('yBlock') as YBlock;
    yBlock.set('sys:id', '0');
    yBlock.set('sys:flavour', 'flat-table');
    yBlock.set('sys:children', new Y.Array());

    const onChange = vi.fn();
    const onColUpdated = vi.fn();

    const block = new Block(doc.schema, yBlock, doc, { onChange });
    const model = block.model as FlatTableModel;
    model.props.title = internalPrimitives.Text();

    model.props.cols$.subscribe(onColUpdated);
    onChange.mockClear();
    onColUpdated.mockClear();

    model.props.cols = {
      ...model.props.cols,
      a: { color: 'red' },
    };
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(yBlock.get('prop:cols.a.color')).toBe('red');
    expect(yBlock.get('prop:cols.internal.color')).toBe('white');
    expect(onChange).toHaveBeenCalledTimes(1);

    onChange.mockClear();
    onColUpdated.mockClear();
    model.props.cols.b = { color: 'blue' };
    expect(yBlock.get('prop:cols.b.color')).toBe('blue');
    expect(model.props.cols$.peek()).toEqual({
      a: { color: 'red' },
      b: { color: 'blue' },
      internal: { color: 'white' },
    });
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'cols', true);

    model.props.cols.a.color = 'black';
    expect(yBlock.get('prop:cols.a.color')).toBe('black');
    expect(model.props.cols$.value.a.color).toBe('black');

    onChange.mockClear();
    onColUpdated.mockClear();
    model.props.cols$.value = {
      a: { color: 'red' },
    };
    expect(yBlock.get('prop:cols.a.color')).toBe('red');
    expect(yBlock.get('prop:cols.internal.color')).toBe(undefined);
    expect(yBlock.get('prop:cols.b.color')).toBe(undefined);
    expect(model.props.cols).toEqual({
      a: { color: 'red' },
    });
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'cols', true);

    onChange.mockClear();
    onColUpdated.mockClear();
    delete (model.props.cols.a as Record<string, unknown>).color;
    expect(yBlock.get('prop:cols.a.color')).toBe(undefined);
    expect(model.props.cols.a).toEqual({});
    expect(model.props.cols$.value).toEqual({ a: {} });
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'cols', true);

    model.props.cols = {
      a: { color: 'red' },
      b: { color: 'blue' },
    };
    onChange.mockClear();
    onColUpdated.mockClear();
    delete (model.props as Record<string, unknown>).cols;
    expect(model.props.cols$.value).toBeUndefined();
    expect(yBlock.get('prop:cols.a.color')).toBe(undefined);
    expect(yBlock.get('prop:cols.b.color')).toBe(undefined);
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    onChange.mockClear();
    model.props.title.insert('test', 0);
    expect((yBlock.get('prop:title') as Y.Text).toJSON()).toBe('test');
    expect(model.props.title$.value.toDelta()).toEqual([{ insert: 'test' }]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'title', true);

    onChange.mockClear();
    model.props.labels.push('test');
    const getLabels = () => yBlock.get('prop:labels') as Y.Array<unknown>;
    expect(getLabels().toJSON()).toEqual(['test']);
    expect(model.props.labels$.value).toEqual(['test']);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'labels', true);

    onChange.mockClear();
    model.props.labels$.value = ['test2'];
    expect(getLabels().toJSON()).toEqual(['test2']);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'labels', true);

    onChange.mockClear();
    model.props.labels.splice(0, 1);
    expect(getLabels().toJSON()).toEqual([]);
    expect(model.props.labels$.value).toEqual([]);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'labels', true);

    model.props.textCols = {
      a: internalPrimitives.Text(),
    };
    onChange.mockClear();
    model.props.textCols.a.insert('test', 0);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'textCols', true);
    expect((yBlock.get('prop:textCols.a') as Y.Text).toJSON()).toBe('test');
    expect(model.props.textCols$.value.a.toDelta()).toEqual([
      { insert: 'test' },
    ]);

    onChange.mockClear();
    expect(model.props).not.toHaveProperty('optional');
    expect(model.props).toHaveProperty('optional$');
    model.props.optional$.value = 'test';
    expect(model.props.optional).toBe('test');
    expect(model.props.optional$.value).toBe('test');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(expect.anything(), 'optional', true);
    expect(yBlock.get('prop:optional')).toBe('test');
  });

  test('stash and pop', () => {
    const doc = createTestDoc();
    const yDoc = new Y.Doc();
    const yBlock = yDoc.getMap('yBlock') as YBlock;
    yBlock.set('sys:id', '0');
    yBlock.set('sys:flavour', 'flat-table');
    yBlock.set('sys:children', new Y.Array());
    const onColUpdated = vi.fn();

    const onChange = vi.fn();
    const block = new Block(doc.schema, yBlock, doc, { onChange });
    const model = block.model as FlatTableModel;

    model.props.cols$.subscribe(onColUpdated);

    onChange.mockClear();
    onColUpdated.mockClear();

    model.props.cols = {
      a: { color: 'red' },
    };
    expect(yBlock.get('prop:cols.a.color')).toBe('red');
    expect(model.props.cols$.value.a.color).toBe('red');
    expect(onColUpdated).toHaveBeenCalledTimes(1);

    onChange.mockClear();
    onColUpdated.mockClear();

    model.stash('cols');
    model.props.cols.a.color = 'blue';
    expect(yBlock.get('prop:cols.a.color')).toBe('red');
    expect(model.props.cols$.value.a.color).toBe('blue');
    expect(onColUpdated).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);

    model.pop('cols');
    expect(yBlock.get('prop:cols.a.color')).toBe('blue');
    expect(onColUpdated).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

test('a change inside a batch or an effect does not replace the whole prop', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'page');
  yBlock.set('sys:children', new Y.Array());
  const style = new Y.Map<Y.Map<unknown>>();
  yBlock.set('prop:style', style);
  const [one, two] = [1, 2].map(size => new Y.Map(Object.entries({ size })));
  style.set('one', one);
  style.set('two', two);
  const block = new Block(doc.schema, yBlock);
  const model = block.model as RootModel;
  /** As the edit of someone else. */
  const resize = (size: number) => {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(yDoc));
    const shared = other.getMap('yBlock').get('prop:style');
    (shared as Y.Map<Y.Map<number>>).get('one')?.set('size', size);
    Y.applyUpdate(yDoc, Y.encodeStateAsUpdate(other), 'remote');
  };
  const unchanged = () => {
    expect(yBlock.get('prop:style')).toBe(style);
    expect(style.get('one')).toBe(one);
    expect(style.get('two')).toBe(two);
    expect(model.props.style$.value).toEqual(model.props.style);
  };

  batch(() => resize(3));
  expect(model.props.style$.value).toEqual({
    one: { size: 3 },
    two: { size: 2 },
  });
  unchanged();

  const trigger = signal(0);
  const dispose = effect(() => {
    if (trigger.value) {
      resize(3 + trigger.value);
    }
  });
  trigger.value = 1;
  expect(one.get('size')).toBe(4);
  unchanged();
  dispose();

  // What the model itself sets still reaches the document.
  batch(() => {
    model.props.count$.value = 5;
    yBlock.set('prop:toggle', true);
  });
  expect(yBlock.get('prop:count')).toBe(5);
  expect(model.props.toggle).toBe(true);
  model.props.style$.value = { one: { size: 9 } };
  expect((yBlock.get('prop:style') as Y.Map<unknown>).toJSON()).toEqual({
    one: { size: 9 },
  });
});

test('deleting a prop removes it from the document and its signal', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'page');
  yBlock.set('sys:children', new Y.Array());
  yBlock.set('prop:count', 5);
  const model = new Block(doc.schema, yBlock).model as RootModel;
  expect(model.props.count$.value).toBe(5);
  delete (model.props as Partial<RootModel['props']>).count;
  expect(yBlock.has('prop:count')).toBe(false);
  expect(model.props.count).toBeUndefined();
  expect(model.props.count$.value).toBeUndefined();
});

test('many changes inside of a prop update its signal once', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'table');
  yBlock.set('sys:children', new Y.Array());
  const onChange = vi.fn();
  const block = new Block(doc.schema, yBlock, undefined, { onChange });
  const model = block.model as TableModel;
  const names = Array.from({ length: 50 }, (_, index) => `col-${index}`);
  model.props.cols = Object.fromEntries(
    names.map(name => [name, { color: 'white' }])
  );
  model.props.rows = names.map(() => ({ color: 'white' }));
  const undoManager = new Y.UndoManager([yBlock], {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });

  const seen = vi.fn();
  const dispose = effect(() => {
    // Reads both, which must agree whenever the signal tells of a change.
    expect(model.props.cols$.value).toEqual(model.props.cols);
    seen();
  });
  const paint = (color: string) => {
    names.forEach((name, index) => {
      model.props.cols[name].color = color;
      model.props.rows[index].color = color;
    });
  };
  const expectColor = (color: string) => {
    expect(seen).toHaveBeenCalledTimes(1);
    // Listeners still hear of each change.
    expect(onChange).toHaveBeenCalledTimes(names.length * 2);
    expect(Object.values(model.props.cols$.value)).toEqual(
      names.map(() => ({ color }))
    );
    expect(model.props.cols$.value).toEqual(model.props.cols);
    expect(model.props.rows$.value).toEqual(names.map(() => ({ color })));
    seen.mockClear();
    onChange.mockClear();
  };
  seen.mockClear();
  onChange.mockClear();

  yDoc.transact(() => paint('red'), 'user');
  expectColor('red');
  undoManager.undo();
  expectColor('white');
  undoManager.redo();
  expectColor('red');

  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(yDoc));
  other.transact(() => {
    const cols = other.getMap('yBlock').get('prop:cols') as Y.Map<
      Y.Map<string>
    >;
    const rows = other.getMap('yBlock').get('prop:rows') as Y.Array<
      Y.Map<string>
    >;
    cols.forEach(col => col.set('color', 'blue'));
    rows.forEach(row => row.set('color', 'blue'));
  });
  Y.applyUpdate(yDoc, Y.encodeStateAsUpdate(other), 'remote');
  expectColor('blue');
  dispose();
});

test('a prop follows changes inside of items that were inserted from outside', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'table');
  yBlock.set('sys:children', new Y.Array());
  const onChange = vi.fn();
  const block = new Block(doc.schema, yBlock, undefined, { onChange });
  const model = block.model as TableModel;
  model.props.rows = [{ color: 'white' }];
  const yRows = yBlock.get('prop:rows') as Y.Array<Y.Map<string>>;
  const undoManager = new Y.UndoManager([yBlock], {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  const expectColors = (...colors: string[]) => {
    const rows = colors.map(color => ({ color }));
    expect(yRows.toJSON()).toEqual(rows);
    expect(model.props.rows).toEqual(rows);
    expect(model.props.rows$.value).toEqual(rows);
  };
  const paint = (index: number, color: string) => {
    onChange.mockClear();
    model.props.rows[index].color = color;
    expect(onChange).toHaveBeenCalledTimes(1);
  };

  // Another device adds an item.
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(yDoc));
  const otherRows = other.getMap('yBlock').get('prop:rows') as Y.Array<
    Y.Map<string>
  >;
  otherRows.push([new Y.Map([['color', 'red']])]);
  Y.applyUpdate(yDoc, Y.encodeStateAsUpdate(other), 'remote');
  expectColors('white', 'red');
  paint(1, 'blue');
  expectColors('white', 'blue');
  Y.applyUpdate(other, Y.encodeStateAsUpdate(yDoc));
  otherRows.get(1).set('color', 'green');
  Y.applyUpdate(yDoc, Y.encodeStateAsUpdate(other), 'remote');
  expectColors('white', 'green');

  // Redo and Undo bring items back.
  yDoc.transact(() => model.props.rows.push({ color: 'black' }), 'user');
  undoManager.undo();
  undoManager.redo();
  expectColors('white', 'green', 'black');
  paint(2, 'grey');
  expectColors('white', 'green', 'grey');
  yDoc.transact(() => model.props.rows.splice(0, 1), 'user');
  expectColors('green', 'grey');
  undoManager.undo();
  expectColors('white', 'green', 'grey');
  paint(0, 'pink');
  expectColors('pink', 'green', 'grey');
});

test('the models of a block in two stores both follow changes inside of a prop', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'table');
  yBlock.set('sys:children', new Y.Array());
  const sides = [0, 1].map(() => {
    const onChange = vi.fn();
    const block = new Block(doc.schema, yBlock, undefined, { onChange });
    const { props } = block.model as TableModel;
    const seen = vi.fn();
    const stop = effect(() => seen(props.cols$.value, props.rows$.value));
    return { onChange, props, seen, stop };
  });
  const [first, second] = sides;
  const expectChange = (change: () => void, inside = true) => {
    sides.forEach(({ onChange, seen }) => {
      onChange.mockClear();
      seen.mockClear();
    });
    change();
    sides.forEach(({ onChange, props, seen }) => {
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(seen).toHaveBeenCalled();
      if (inside) {
        expect(seen).toHaveBeenCalledTimes(1);
      }
      expect(props.cols$.value).toEqual(yBlock.toJSON()['prop:cols']);
      expect(props.rows$.value).toEqual(yBlock.toJSON()['prop:rows']);
    });
  };

  expectChange(() => {
    second.props.cols.a = { color: 'white' };
  });
  // Also after either has replaced the prop.
  for (const { props } of [first, second, first]) {
    expectChange(() => {
      props.cols = { a: { color: 'white' } };
    }, false);
    expectChange(() => {
      props.rows = [{ color: 'white' }];
    }, false);
    for (const { props } of sides) {
      expectChange(() => {
        props.cols.a.color += '!';
      });
      expectChange(() => {
        props.rows[0].color += '!';
      });
      expectChange(() => {
        props.cols.b = { color: 'black' };
      });
    }
  }
  sides.forEach(({ stop }) => stop());
});

test('a change inside of a prop copies it once for the models of all stores', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlock = yDoc.getMap('yBlock') as YBlock;
  yBlock.set('sys:id', '0');
  yBlock.set('sys:flavour', 'table');
  yBlock.set('sys:children', new Y.Array());
  const models = Array.from(
    { length: 5 },
    () => new Block(doc.schema, yBlock).model as TableModel
  );
  const [{ props }] = models;
  const expectCopies = (change: () => void, count: number) => {
    const maps = vi.spyOn(Y.Map.prototype, 'entries');
    const arrays = vi.spyOn(Y.Array.prototype, 'toArray');
    change();
    const isProp = (target: unknown) =>
      target === yBlock.get('prop:cols') || target === yBlock.get('prop:rows');
    const copies = [maps, arrays].flatMap(({ mock }) =>
      (mock.contexts as unknown[]).filter(isProp)
    );
    maps.mockRestore();
    arrays.mockRestore();
    expect(copies).toHaveLength(count);
    models.forEach(({ props }) => {
      expect(props.cols$.value).toEqual(yBlock.toJSON()['prop:cols']);
      expect(props.rows$.value).toEqual(yBlock.toJSON()['prop:rows']);
    });
  };

  props.cols = { a: { color: 'white' } };
  props.rows = [{ color: 'white' }];
  for (const color of ['green', 'black']) {
    expectCopies(() => {
      props.cols.a.color = color;
    }, 1);
    expectCopies(() => {
      props.rows[0].color = color;
    }, 1);
    expectCopies(() => {
      yDoc.transact(() => {
        props.cols.b = { color };
        props.rows.push({ color });
        props.rows[0].color += '!';
      });
    }, 2);
  }
});

test('a failing effect of one prop does not keep changes from other blocks', () => {
  const doc = createTestDoc();
  const yDoc = new Y.Doc();
  const yBlocks = yDoc.getMap<YBlock>('blocks');
  const models = ['a', 'b'].map(id => {
    const yBlock = new Y.Map() as YBlock;
    yBlock.set('sys:id', id);
    yBlock.set('sys:flavour', 'table');
    yBlock.set('sys:children', new Y.Array());
    yBlocks.set(id, yBlock);
    const model = new Block(doc.schema, yBlock).model as TableModel;
    model.props.cols = { one: { color: 'white' } };
    return model;
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const dispose = effect(() => {
    if (models[0].props.cols$.value.one.color === 'red') {
      throw new Error('broken');
    }
  });
  yDoc.transact(() => {
    models.forEach(({ props }) => (props.cols.one.color = 'red'));
  });
  expect(error).toHaveBeenCalledTimes(1);
  expect(models[1].props.cols$.value).toEqual({ one: { color: 'red' } });
  error.mockRestore();
  dispose();
});
