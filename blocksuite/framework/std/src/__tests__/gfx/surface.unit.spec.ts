import {
  createAutoIncrementIdGenerator,
  TestWorkspace,
} from '@blocksuite/store/test';
import { describe, expect, test, vi } from 'vitest';

import { effects } from '../../effects.js';
import { TestShapeElement } from '../test-gfx-element.js';
import {
  RootBlockSchemaExtension,
  type SurfaceBlockModel,
  SurfaceBlockSchemaExtension,
} from '../test-schema.js';

effects();

const extensions = [RootBlockSchemaExtension, SurfaceBlockSchemaExtension];

function createTestOptions() {
  const idGenerator = createAutoIncrementIdGenerator();
  return { id: 'test-collection', idGenerator };
}

const commonSetup = () => {
  const collection = new TestWorkspace(createTestOptions());

  collection.meta.initialize();
  const doc = collection.createDoc('home');
  const store = doc.getStore({ extensions });
  doc.load();

  const rootId = store.addBlock('test:page');
  const surfaceId = store.addBlock('test:surface', {}, rootId);

  const surfaceBlock = store.getBlock(surfaceId)!;

  return {
    surfaceId,
    surfaceModel: surfaceBlock.model as SurfaceBlockModel,
  };
};

describe('surface basic', () => {
  test('an element that comes back under its ID gets a new model', () => {
    const { surfaceModel } = commonSetup();
    const id = surfaceModel.addElement({
      type: 'testShape',
      xywh: '[0,0,10,10]',
    });
    const before = surfaceModel.getElementById(id)!;
    const events: string[] = [];
    surfaceModel.elementRemoved.subscribe(({ model }) => {
      expect(model).toBe(before);
      events.push('removed');
    });
    surfaceModel.elementAdded.subscribe(payload => {
      expect(payload).toEqual({ id, local: true });
      events.push('added');
    });
    // What another device sees of a deletion and its Undo at once.
    const elements = surfaceModel.elements.getValue()!;
    const copy = elements.get(id)!.clone();
    copy.set('xywh', '[50,50,10,10]');
    surfaceModel.store.spaceDoc.transact(() => {
      elements.delete(id);
      elements.set(id, copy);
    });
    expect(events).toEqual(['removed', 'added']);
    const after = surfaceModel.getElementById(id)!;
    expect(after).not.toBe(before);
    expect(after.xywh).toBe('[50,50,10,10]');
    expect(surfaceModel.getElementsByType('testShape')).toEqual([after]);
    surfaceModel.updateElement(id, { xywh: '[70,70,10,10]' });
    expect(copy.get('xywh')).toBe('[70,70,10,10]');
  });

  test('native element data stages without middleware, live models or document writes', () => {
    const { surfaceModel } = commonSetup();
    const changes = vi.fn();
    const middleware = vi.fn(() => {
      throw new Error('Editing preferences must not run while staging');
    });
    surfaceModel.store.spaceDoc.on('update', changes);
    surfaceModel.applyMiddlewares([middleware]);
    const data = surfaceModel.createElementData(
      { type: 'testShape', xywh: '[10,20,30,40]' },
      'draft-shape'
    );
    expect(data.doc).toBeNull();
    expect(surfaceModel.elementModels).toHaveLength(0);
    expect(changes).not.toHaveBeenCalled();
    expect(middleware).not.toHaveBeenCalled();
    surfaceModel.store.spaceDoc.transact(() => {
      surfaceModel.elements.getValue()?.set('draft-shape', data);
    });
    expect(changes).toHaveBeenCalledOnce();
    expect(surfaceModel.getElementById('draft-shape')?.xywh).toBe(
      '[10,20,30,40]'
    );
  });

  test('failed native drafts dispose temporary models and restore constructor state', () => {
    const { surfaceModel } = commonSetup();
    const destroyed = vi.spyOn(TestShapeElement.prototype, 'onDestroyed');
    expect(() =>
      surfaceModel.createElementData({ type: 'testShape', h: 20 })
    ).toThrow();
    expect(destroyed).toHaveBeenCalledOnce();
    class FailedShape extends TestShapeElement {
      constructor(...args: ConstructorParameters<typeof TestShapeElement>) {
        super(...args);
        throw new Error('Invalid staged shape');
      }
    }
    surfaceModel['_extendElement']({ failure: FailedShape });
    expect(() => surfaceModel.createElementData({ type: 'failure' })).toThrow(
      'Invalid staged shape'
    );
    expect(Reflect.get(FailedShape, '_decoratorState')).toBeUndefined();
    expect(surfaceModel['_decoratorState'].creating).toBe(false);
    expect(surfaceModel['_decoratorState'].skipField).toBe(false);
    expect(
      surfaceModel.createElementData({ type: 'testShape' }).doc
    ).toBeNull();
    expect(surfaceModel.elementModels).toHaveLength(0);
    destroyed.mockRestore();
  });
  test('addElement should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });

    expect(model.elementModels[0].id).toBe(id);
  });

  test('removeElement should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });

    model.deleteElement(id);

    expect(model.elementModels.length).toBe(0);
  });

  test('updateElement should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });

    model.updateElement(id, { xywh: '[10,10,200,200]' });

    expect(model.elementModels[0].xywh).toBe('[10,10,200,200]');
  });

  test('getElementById should return element', () => {
    const { surfaceModel: model } = commonSetup();

    const id = model.addElement({
      type: 'testShape',
    });

    expect(model.getElementById(id)).not.toBeNull();
  });

  test('getElementById should return null if not found', () => {
    const { surfaceModel: model } = commonSetup();

    expect(model.getElementById('not-found')).toBeNull();
  });

  test('created observer should be called', () => {
    const { surfaceModel } = commonSetup();

    let expectPayload;
    const elementAddedCallback = vi.fn(payload => (expectPayload = payload));

    surfaceModel.elementAdded.subscribe(elementAddedCallback);

    const shapeId = surfaceModel.addElement({
      type: 'testShape',
      rotate: 0,
      xywh: '[0, 0, 10, 10]',
    });

    expect(elementAddedCallback).toHaveBeenCalled();
    expect(expectPayload).toMatchObject({
      id: shapeId,
    });
  });

  test('update and props observer should be called', () => {
    const { surfaceModel } = commonSetup();

    const shapeId = surfaceModel.addElement({
      type: 'testShape',
      rotate: 0,
      xywh: '[0, 0, 10, 10]',
    });
    const shapeModel = surfaceModel.getElementById(shapeId)!;

    let expectPayload;
    const elementUpdatedCallback = vi.fn(payload => (expectPayload = payload));
    let propsUpdatedPayload;
    const propsUpdatedCallback = vi.fn(payload => {
      propsUpdatedPayload = payload;
    });

    surfaceModel.elementUpdated.subscribe(elementUpdatedCallback);
    shapeModel.propsUpdated.subscribe(propsUpdatedCallback);

    surfaceModel.updateElement(shapeId, {
      rotate: 10,
    });

    expect(elementUpdatedCallback).toHaveBeenCalled();
    expect(propsUpdatedCallback).toHaveBeenCalled();
    expect(expectPayload).toMatchObject({
      id: shapeId,
      props: {
        rotate: 10,
      },
      oldValues: {
        rotate: 0,
      },
    });
    expect(propsUpdatedPayload).toMatchObject({
      key: 'rotate',
    });
  });

  test('delete observer should be called', () => {
    const { surfaceModel } = commonSetup();

    const shapeId = surfaceModel.addElement({
      type: 'testShape',
      rotate: 0,
      xywh: '[0, 0, 10, 10]',
    });

    let expectPayload;
    const deletedCallback = vi.fn(payload => (expectPayload = payload));

    surfaceModel.elementRemoved.subscribe(deletedCallback);
    surfaceModel.deleteElement(shapeId);

    expect(deletedCallback).toHaveBeenCalled();
    expect(expectPayload).toMatchObject({
      id: shapeId,
      type: 'testShape',
    });
  });
});

describe('element model', () => {
  test('default value should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });

    const element = model.getElementById(id)! as TestShapeElement;

    expect(element.rotate).toBe(0);
    expect(element.xywh).toBe('[0,0,10,10]');
  });

  test('defined prop should not be overwritten by default value', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
      rotate: 20,
    });

    const element = model.getElementById(id)! as TestShapeElement;

    expect(element.rotate).toBe(20);
  });

  test('assign value to model property should update ymap directly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });

    const element = model.getElementById(id)! as TestShapeElement;

    expect(element.yMap.get('rotate')).toBe(0);
    element.rotate = 30;
    expect(element.yMap.get('rotate')).toBe(30);
  });
});

describe('stash/pop', () => {
  const { surfaceModel: model } = commonSetup();
  test('stash and pop should work correctly', () => {
    const id = model.addElement({
      type: 'testShape',
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    expect(elementModel.rotate).toBe(0);

    elementModel.stash('rotate');
    elementModel.rotate = 10;
    expect(elementModel.rotate).toBe(10);
    expect(elementModel.yMap.get('rotate')).toBe(0);

    elementModel.pop('rotate');
    expect(elementModel.rotate).toBe(10);
    expect(elementModel.yMap.get('rotate')).toBe(10);

    elementModel.rotate = 6;
    expect(elementModel.rotate).toBe(6);
    expect(elementModel.yMap.get('rotate')).toBe(6);
  });

  test('assign stashed property should emit event', () => {
    const id = model.addElement({
      type: 'testShape',
      rotate: 4,
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    elementModel.stash('rotate');

    const onchange = vi.fn();
    const subscription = model.elementUpdated.subscribe(({ id }) => {
      subscription.unsubscribe();
      onchange(id);
    });

    elementModel.rotate = 10;
    expect(onchange).toHaveBeenCalledWith(id);
  });

  test('stashed property should also trigger derive decorator', () => {
    const id = model.addElement({
      type: 'testShape',
      rotate: 20,
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    elementModel.stash('shapeType');
    elementModel.shapeType = 'triangle';

    // rotation should be 0 'cause of derive decorator
    expect(elementModel.rotate).toBe(0);
  });

  test('non-field property should not allow stash/pop, and should fail silently ', () => {
    const id = model.addElement({
      type: 'testShape',
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    // opacity is a local property, so it should not be stashed
    elementModel.stash('opacity');
    expect(elementModel['_stashed'].has('opacity')).toBe(false);

    // pop the `opacity` should not affect yMap
    elementModel.opacity = 0.5;
    elementModel.pop('opacity');
    expect(elementModel.yMap.has('opacity')).toBe(false);
  });
});

describe('derive decorator', () => {
  test('derived decorator should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
      rotate: 20,
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    elementModel.shapeType = 'triangle';

    expect(elementModel.rotate).toBe(0);
  });
});

describe('local decorator', () => {
  test('local decorator should work correctly', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    expect(elementModel.display).toBe(true);

    elementModel.display = false;
    expect(elementModel.display).toBe(false);

    elementModel.opacity = 0.5;
    expect(elementModel.opacity).toBe(0.5);
  });

  test('assign local property should emit event', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    const onchange = vi.fn();
    const subscription = model.elementUpdated.subscribe(({ id }) => {
      subscription.unsubscribe();
      onchange(id);
    });

    const onPropChange = vi.fn();
    elementModel.propsUpdated.subscribe(({ key }) => {
      onPropChange(key);
    });

    elementModel.display = false;

    expect(elementModel.display).toBe(false);
    expect(onchange).toHaveBeenCalledWith(id);
    expect(onPropChange).toHaveBeenCalledWith('display');
  });
});

describe('convert decorator', () => {
  test('convert decorator', () => {
    const { surfaceModel: model } = commonSetup();
    const id = model.addElement({
      type: 'testShape',
    });
    const elementModel = model.getElementById(id)! as TestShapeElement;

    // @ts-expect-error test needed
    elementModel.shapeType = 'otherImpossibleType';

    expect(elementModel.shapeType).toBe('rect');
  });
});

describe('surface group index cache', () => {
  test('syncGroupChildrenIndex should replace outdated parent mappings', () => {
    const { surfaceModel } = commonSetup();
    const model = surfaceModel as any;

    model._syncGroupChildrenIndex('group-1', ['a', 'b'], []);
    expect(model._parentGroupMap.get('a')).toBe('group-1');
    expect(model._parentGroupMap.get('b')).toBe('group-1');

    model._syncGroupChildrenIndex('group-1', ['b', 'c']);
    expect(model._parentGroupMap.has('a')).toBe(false);
    expect(model._parentGroupMap.get('b')).toBe('group-1');
    expect(model._parentGroupMap.get('c')).toBe('group-1');
  });

  test('removeGroupFromChildrenIndex should clear both child snapshot and reverse lookup', () => {
    const { surfaceModel } = commonSetup();
    const model = surfaceModel as any;

    model._syncGroupChildrenIndex('group-2', ['x', 'y'], []);
    model._removeGroupFromChildrenIndex('group-2');

    expect(model._groupChildIdsMap.has('group-2')).toBe(false);
    expect(model._parentGroupMap.has('x')).toBe(false);
    expect(model._parentGroupMap.has('y')).toBe(false);
  });

  test('a parent found by getGroup should be forgotten with the child', () => {
    const { surfaceModel } = commonSetup();
    const model = surfaceModel as any;
    const shapeId = surfaceModel.addElement({ type: 'testShape' });
    const children = new Set([shapeId]);
    const group = {
      id: 'group-3',
      hasChild: ({ id }: { id: string }) => children.has(id),
    };
    model._groupLikeModels.set(group.id, group);

    for (const previous of [undefined, []]) {
      children.add(shapeId);
      expect(surfaceModel.getGroup(shapeId)).toBe(group);
      children.clear();
      model._syncGroupChildrenIndex(group.id, [], previous);
      expect(surfaceModel.getGroup(shapeId)).toBeNull();
    }
  });

  test('getGroup should recover from stale cache and update reverse lookup', () => {
    const { surfaceModel } = commonSetup();
    const model = surfaceModel as any;

    const shapeId = surfaceModel.addElement({
      type: 'testShape',
    });
    const shape = surfaceModel.getElementById(shapeId)!;

    const fakeGroup = {
      id: 'group-fallback',
      hasChild: (element: { id: string }) => element.id === shapeId,
    };

    model._groupLikeModels.set(fakeGroup.id, fakeGroup);
    model._parentGroupMap.set(shapeId, 'stale-group-id');

    expect(surfaceModel.getGroup(shapeId)).toBe(fakeGroup);
    expect(model._parentGroupMap.get(shapeId)).toBe(fakeGroup.id);
    expect(model._parentGroupMap.has('stale-group-id')).toBe(false);

    const otherShapeId = surfaceModel.addElement({
      type: 'testShape',
    });
    model._parentGroupMap.set(otherShapeId, 'another-missing-group');
    expect(surfaceModel.getGroup(otherShapeId)).toBeNull();
    expect(model._parentGroupMap.has(otherShapeId)).toBe(false);

    // keep one explicit check on element-based lookup path
    expect(surfaceModel.getGroup(shape as any)).toBe(fakeGroup);
  });
});
