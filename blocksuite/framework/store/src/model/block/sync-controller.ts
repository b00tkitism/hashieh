import { BlockSuiteError, ErrorCode } from '@blocksuite/global/exceptions';
import { effect, type Signal, signal } from '@preact/signals-core';
import { createMutex } from 'lib0/mutex.js';
import * as Y from 'yjs';

import { holds } from '../../reactive/holds.js';
import {
  Boxed,
  createYProxy,
  native2Y,
  type ProxyOptions,
  type Text,
  type UnRecord,
  y2Native,
} from '../../reactive/index.js';
import type { Schema } from '../../schema/schema.js';
import type { Store } from '../store/store.js';
import { BlockModel } from './block-model.js';
import type { YBlock } from './types.js';
import { internalPrimitives } from './zod.js';

type PropListener = NonNullable<ProxyOptions<unknown>['onChange']>;

/**
 * A shared array or map has only one proxy, which the models of the same block
 * in several stores share, but each model has its own signals.
 */
type SharedProp = {
  listeners: Map<SyncController, PropListener>;
  /** For the signals of all models, until the next change. */
  copy?: { value: unknown };
};
const sharedProps = new WeakMap<object, SharedProp>();

/** One copy serves every model. Many stores of a note may be open or unused. */
function copyOf(value: unknown) {
  const shared =
    value instanceof Y.AbstractType ? sharedProps.get(value) : undefined;
  if (!shared) {
    return y2Native(value);
  }
  shared.copy ??= { value: y2Native(value) };
  return shared.copy.value;
}

/**
 * @internal
 * SyncController is responsible for syncing the block data with Yjs.
 * It creates a proxy model that syncs with Yjs and provides a reactive interface.
 * It also handles the stashing and popping of props.
 * It will also provide signals for block props.
 *
 */
export class SyncController {
  private _byPassProxy: boolean = false;

  private readonly _byPassUpdate = (fn: () => void) => {
    this._byPassProxy = true;
    fn();
    this._byPassProxy = false;
  };

  private readonly _mutex = createMutex();

  /** What the signals got from the document, which so has it already. */
  private readonly _synced = new Map<string, unknown>();

  /** Signals of props with changes that Yjs is still reporting. */
  private readonly _outdated = new Set<() => void>();

  private readonly _observeYBlockChanges = () => {
    // Runs when all changes inside of this block have been reported.
    this.yBlock.observeDeep(() => {
      const updates = [...this._outdated];
      this._outdated.clear();
      updates.forEach(update => {
        try {
          update();
        } catch (error) {
          // Other blocks still have to hear of this transaction.
          console.error('An error occurred while updating a prop:', error);
        }
      });
    });
    this.yBlock.observe(event => {
      if (this.model.isUnknown && !this.model.isFrame) {
        // Without a schema, only the document says which props exist.
        this.model.keys = [...this.yBlock.keys()]
          .filter(key => key.startsWith('prop:'))
          .map(key => key.replace('prop:', ''));
      }
      event.keysChanged.forEach(key => {
        const type = event.changes.keys.get(key);
        if (!type) {
          return;
        }
        const value = this.yBlock.get(key);
        const keyName = key.replace('prop:', '');
        // Told to read again: what the model has already is not news. A stashed
        // prop is apart from the shared data until it is popped.
        if (
          event.transaction.origin?.force &&
          (this._stashed.has(keyName) ||
            holds((this.model.props as UnRecord)[keyName], value))
        ) {
          return;
        }
        const isLocal =
          !this.yBlock.doc ||
          !event.transaction.origin ||
          event.transaction.origin instanceof Y.UndoManager ||
          event.transaction.origin.proxy
            ? true
            : event.transaction.origin === this.yBlock.doc.clientID;
        if (type.action === 'update' || type.action === 'add') {
          const proxy = this._getPropsProxy(keyName, value);
          this._byPassUpdate(() => {
            // @ts-expect-error allow magic props
            this.model.props[keyName] = proxy;
            this._setSignal(
              this.model.props as UnRecord,
              keyName,
              value instanceof Y.Text ? proxy : copyOf(value)
            );
          });
          this.onChange?.(keyName, isLocal);
          return;
        }
        if (type.action === 'delete') {
          this._byPassUpdate(() => {
            // @ts-expect-error allow magic props
            delete this.model.props[keyName];
            if (`${keyName}$` in this.model.props) {
              // @ts-expect-error allow magic props
              this.model.props[`${keyName}$`].value = undefined;
            }
          });
          this.onChange?.(keyName, isLocal);
          return;
        }
      });
    });
  };

  private readonly _stashed = new Set<string | number>();

  // See `texts` in ProxyOptions.
  private readonly _texts = new WeakMap<Y.Text, Text>();

  readonly flavour: string;

  readonly id: string;

  readonly model: BlockModel;

  readonly pop = (prop: string) => {
    if (!this._stashed.has(prop)) return;
    this._popProp(prop);
  };

  readonly stash = (prop: string) => {
    if (this._stashed.has(prop)) return;

    this._stashed.add(prop);
    this._stashProp(prop);
  };

  readonly version: number;

  readonly yChildren: Y.Array<string[]>;

  constructor(
    readonly schema: Schema,
    readonly yBlock: YBlock,
    readonly doc?: Store,
    readonly onChange?: (key: string, isLocal: boolean) => void
  ) {
    const { id, flavour, version, yChildren, props } = this._parseYBlock();

    this.id = id;
    this.flavour = flavour;
    this.yChildren = yChildren;
    this.version = version;

    this.model = this._createModel(props);

    this._observeYBlockChanges();
  }

  private _createModel(props: UnRecord) {
    const _mutex = this._mutex;
    const schema = this.schema.resolve(this.flavour);
    if (!schema) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        `schema for flavour: ${this.flavour} not found`
      );
    }

    const model = schema.model.toModel?.() ?? new BlockModel<object>();
    model.schema = schema;
    const signalWithProps = Object.entries(props).reduce(
      (acc, [key, value]) => {
        const data = signal(value);
        const dispose = effect(() => {
          const value = data.value;
          if (!this.model) return;
          // In a batch or another effect, this runs when the mutex is free
          // again. Writing the value back would replace all that is in it.
          if (this._synced.has(key) && this._synced.get(key) === value) return;
          this._synced.delete(key);
          _mutex(() => {
            // @ts-expect-error allow magic props
            this.model.props[key] = value;
          });
        });
        const subscription = model.deleted.subscribe(() => {
          subscription.unsubscribe();
          dispose();
        });
        return {
          ...acc,
          [`${key}$`]: data,
          [key]: value,
        };
      },
      {} as Record<string, unknown>
    );

    model.id = this.id;
    model.keys = Object.keys(props);
    model.yBlock = this.yBlock;
    model.stash = this.stash;
    model.pop = this.pop;
    if (this.doc) {
      model.store = this.doc;
    }

    const proxy = new Proxy(signalWithProps, {
      has: (target, p) => {
        return Reflect.has(target, p);
      },
      set: (target, p, value, receiver) => {
        if (
          !this._byPassProxy &&
          typeof p === 'string' &&
          model.keys.includes(p)
        ) {
          if (this._stashed.has(p)) {
            this._setSignal(target, p, value);
            const result = Reflect.set(target, p, value, receiver);
            this.onChange?.(p, true);
            return result;
          }

          const yValue = native2Y(value);
          if (this.yBlock.get(`prop:${p}`) === yValue) {
            return Reflect.set(target, p, value, receiver);
          }
          this.yBlock.set(`prop:${p}`, yValue);
          const proxy = this._getPropsProxy(p, yValue);
          this._setSignal(target, p, value);
          return Reflect.set(target, p, proxy, receiver);
        }

        return Reflect.set(target, p, value, receiver);
      },
      get: (target, p, receiver) => {
        return Reflect.get(target, p, receiver);
      },
      deleteProperty: (target, p) => {
        if (
          !this._byPassProxy &&
          typeof p === 'string' &&
          model.keys.includes(p)
        ) {
          this.yBlock.delete(`prop:${p}`);
          this._setSignal(target, p, undefined);
        }

        return Reflect.deleteProperty(target, p);
      },
    });
    model._props = proxy;

    return model;
  }

  private _setSignal(props: UnRecord, key: string, value: unknown) {
    this._mutex(() => {
      const data = props[`${key}$`] as Signal<unknown> | undefined;
      if (data) {
        this._synced.set(key, value);
        data.value = value;
      }
    });
  }

  private _getPropsProxy(name: string, value: unknown) {
    const update = () =>
      this._setSignal(this.model.props as UnRecord, name, copyOf(value));
    const onChange: PropListener = (_, isLocal, transaction) => {
      this.onChange?.(name, isLocal);
      if (!transaction || value instanceof Y.Text) {
        update();
        return;
      }
      // The signal gets a copy of the whole prop. One for each change inside
      // of it would freeze the app when many cells of a database change.
      (transaction.origin?.outdated ?? this._outdated).add(update);
    };
    if (
      !(value instanceof Y.Array || value instanceof Y.Map) ||
      Boxed.is(value)
    ) {
      return createYProxy(value, { texts: this._texts, onChange });
    }
    const shared: SharedProp = sharedProps.get(value) ?? {
      listeners: new Map(),
    };
    sharedProps.set(value, shared);
    shared.listeners.set(this, onChange);
    return createYProxy(value, {
      texts: this._texts,
      onChange: (...change) => {
        shared.copy = undefined;
        [...shared.listeners.values()].forEach(listener => listener(...change));
      },
    });
  }

  private _parseYBlock() {
    let id: string | undefined;
    let flavour: string | undefined;
    let version: number | undefined;
    let yChildren: Y.Array<string[]> | undefined;
    const props: Record<string, unknown> = {};

    this.yBlock.forEach((value, key) => {
      if (key.startsWith('prop:')) {
        const keyName = key.replace('prop:', '');
        props[keyName] = this._getPropsProxy(keyName, value);
        return;
      }
      if (key === 'sys:id' && typeof value === 'string') {
        id = value;
        return;
      }
      if (key === 'sys:flavour' && typeof value === 'string') {
        flavour = value;
        return;
      }
      if (key === 'sys:children' && value instanceof Y.Array) {
        yChildren = value;
        return;
      }
      if (key === 'sys:version' && typeof value === 'number') {
        version = value;
        return;
      }
    });

    if (!id) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        'block id is not found when creating model'
      );
    }
    if (!flavour) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        'block flavour is not found when creating model'
      );
    }
    if (!yChildren) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        'block children is not found when creating model'
      );
    }

    const schema = this.schema.resolve(flavour);
    if (!schema) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        `schema for flavour: ${flavour} not found`
      );
    }
    const defaultProps = schema.model.props?.(internalPrimitives);

    if (typeof version !== 'number') {
      // no version found in data, set to schema version
      version = schema.version;
    }

    // Set default props if not exists. Building a model must not write to the
    // document when the schema supplies its defaults on read.
    if (defaultProps) {
      Object.entries(defaultProps).forEach(([key, value]) => {
        if (key in props) return;

        const yValue = native2Y(value);
        if (value !== undefined && !schema.model.lazyDefaults) {
          this.yBlock.set(`prop:${key}`, yValue);
        }
        props[key] = this._getPropsProxy(key, yValue);
      });
    }

    return {
      id,
      flavour,
      version,
      props,
      yChildren,
    };
  }

  private _popProp(prop: string) {
    const model = this.model as BlockModel<Record<string, unknown>>;

    const value = model.props[prop];
    this._stashed.delete(prop);
    model.props[prop] = value;
  }

  private _stashProp(prop: string) {
    (this.model as BlockModel<Record<string, unknown>>).props[prop] = y2Native(
      this.yBlock.get(`prop:${prop}`),
      {
        transform: (value, origin) => {
          if (Boxed.is(origin)) {
            return value;
          }
          if (origin instanceof Y.Map) {
            return new Proxy(value as UnRecord, {
              get: (target, p, receiver) => {
                return Reflect.get(target, p, receiver);
              },
              set: (target, p, value, receiver) => {
                const result = Reflect.set(target, p, value, receiver);
                this.onChange?.(prop, true);
                return result;
              },
              deleteProperty: (target, p) => {
                const result = Reflect.deleteProperty(target, p);
                this.onChange?.(prop, true);
                return result;
              },
            });
          }
          if (origin instanceof Y.Array) {
            return new Proxy(value as unknown[], {
              get: (target, p, receiver) => {
                return Reflect.get(target, p, receiver);
              },
              set: (target, p, value, receiver) => {
                const index = Number(p);
                if (Number.isNaN(index)) {
                  return Reflect.set(target, p, value, receiver);
                }
                const result = Reflect.set(target, p, value, receiver);
                this.onChange?.(prop, true);
                return result;
              },
              deleteProperty: (target, p) => {
                const result = Reflect.deleteProperty(target, p);
                this.onChange?.(p as string, true);
                return result;
              },
            });
          }

          return value;
        },
      }
    );
  }
}
