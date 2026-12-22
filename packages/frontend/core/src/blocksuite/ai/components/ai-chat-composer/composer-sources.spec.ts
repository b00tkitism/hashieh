/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { signal } from '@preact/signals-core';
import { Framework, MemoryMemento } from '@toeverything/infra';
import { deleteDB, openDB } from 'idb';
import { html } from 'lit';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import {
  type AIDraft,
  AIDraftService,
} from '../../../../modules/ai-button/services/ai-draft';
import { AIDraftStorage } from '../../../../modules/ai-button/services/ai-draft-storage';
import { AIPendingStorage } from '../../../../modules/ai-button/services/ai-pending-storage';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import type { AIRequestService } from '../../runtime/request';
import type { ChatChip } from '../ai-chat-chips';
import { ChatContextOwnership } from '../ai-chat-content/context-ownership';
import type { ChatContextValue } from '../ai-chat-content/type';
import { AIChatInput } from '../ai-chat-input/ai-chat-input';
import {
  pickDraftRecovery,
  reviewDraftRecovery,
} from '../ai-chat-input/draft-recovery-review';
import { AIChatComposer } from './ai-chat-composer';

vi.mock('../ai-chat-input/draft-recovery-review', () => ({
  pickDraftRecovery: vi.fn(),
  reviewDraftRecovery: vi.fn(),
}));
vi.unstubAllGlobals();

class SourceInput extends AIChatInput {
  override render() {
    return html`${this['renderSourceNotice']?.()}<textarea
        @input=${this['_handleInput']}
      ></textarea>`;
  }
}
customElements.define('sources-composer', AIChatComposer);
customElements.define('ai-chat-input', SourceInput);

const cleanups = new Set<() => void>();
const databases = new Set<string>();

type Library = {
  docs: Record<string, string>;
  tags: Record<string, { name: string; docIds: string[] }>;
  collections: Record<string, { name: string; docIds: string[] }>;
};

/** One device: its storage, its accounts and what the signed-in user can read. */
function device() {
  const databaseName = `composer-sources-${crypto.randomUUID()}`;
  databases.add(databaseName).add(`${databaseName}-pending`);
  const account = new BehaviorSubject<{ id: string } | null>({
    id: 'account-a',
  });
  const library: Library = {
    docs: { 'doc-one': 'Plan', 'doc-two': 'Notes' },
    tags: { 'tag-one': { name: 'Urgent', docIds: ['doc-one'] } },
    collections: { 'collection-one': { name: 'Work', docIds: ['doc-two'] } },
  };
  const isSourceAvailable = vi.fn(
    async (source: { kind: string; id: string }, _signal: AbortSignal) =>
      source.id in library[`${source.kind}s` as keyof Library]
  );
  const uploads: unknown[][] = [];
  const executeAction = vi.fn(
    async (
      _action: string,
      options: {
        attachments?: unknown[];
        onMessageCreated?: (id: string) => void;
      }
    ) => {
      uploads.push(options.attachments ?? []);
      options.onMessageCreated?.('message');
      return (async function* () {
        yield 'answer';
      })();
    }
  );
  const waitForSelectedSources = vi.fn().mockResolvedValue(undefined);

  const service = (serverId = 'server-a') => {
    const framework = new Framework();
    framework.service(AIDraftStorage, () => new AIDraftStorage(databaseName));
    framework.service(
      AIPendingStorage,
      () => new AIPendingStorage(`${databaseName}-pending`)
    );
    const provider = framework.provider();
    const storage = provider.get(AIDraftStorage);
    const pending = provider.get(AIPendingStorage);
    framework.service(
      AIDraftService,
      () =>
        new AIDraftService(
          storage,
          {
            server: {
              id: serverId,
              baseUrl: 'https://a.example.invalid',
              account$: account,
            },
          } as never,
          { globalState: new MemoryMemento() } as never,
          {} as never,
          pending
        )
    );
    const manager = framework.provider().get(AIDraftService);
    cleanups.add(() => {
      manager.dispose();
      storage.dispose();
      pending.dispose();
    });
    return manager;
  };

  /** A new page: nothing is shared with an earlier one except the storage. */
  const open = async (
    options: {
      workspaceId?: string;
      docId?: string;
      manager?: AIDraftService;
      beforeConnect?: (element: AIChatComposer) => void;
    } = {}
  ) => {
    const { workspaceId = 'workspace-a', docId = 'doc-a' } = options;
    const draft = (options.manager ?? service()).createDraft(
      workspaceId,
      docId
    );
    const runtime = new AIChatRuntime({
      scope: { kind: 'doc', workspaceId, docId },
      strategy: new DocAIChatSessionStrategy(),
      request: {
        getSessions: vi.fn().mockResolvedValue([]),
        getRecentSessions: vi.fn().mockResolvedValue([]),
        getSession: vi.fn().mockResolvedValue(null),
        createSessionWithHistory: vi.fn().mockResolvedValue({
          sessionId: 'session-a',
          workspaceId,
          docId,
          messages: [],
        }),
        getActiveEditorContext: vi.fn(),
        cancelActiveEditorWork: vi.fn(),
        histories: { ids: vi.fn().mockResolvedValue([]) },
        executeAction,
        waitForSelectedSources,
      } as unknown as AIRequestService,
    });
    const element = new AIChatComposer();
    const close = () => {
      element.remove();
      runtime.dispose();
    };
    cleanups.add(close);
    const ownership = new ChatContextOwnership();
    element.chatContextValue = {
      quote: '',
      markdown: '',
      messages: [],
      status: 'idle',
      error: null,
      images: [],
      abortController: null,
      snapshot: null,
      combinedElementsMarkdown: null,
      attachments: [],
      docs: [],
      html: null,
    };
    element.updateContext = context => {
      element.chatContextValue = ownership.update(
        element.chatContextValue as ChatContextValue,
        context
      );
    };
    element.updateImages = vi.fn();
    element.captureSendContext = () => {
      const captured = ownership.capture(
        element.chatContextValue as ChatContextValue
      );
      return {
        value: captured.value,
        isCurrent: () => draft.isCurrent(),
        isUnchanged: () =>
          captured.isUnchanged(element.chatContextValue as ChatContextValue),
        consume: () => {
          captured.consume(element.chatContextValue as ChatContextValue);
          return true;
        },
      };
    };
    const named = (list: Library['tags']) =>
      signal(Object.entries(list).map(([id, { name }]) => ({ id, name })));
    element.docDisplayConfig = {
      getTitle: (id: string) => library.docs[id] ?? '',
      getDocMeta: () => null,
      getTags: () => ({ signal: named(library.tags), cleanup: vi.fn() }),
      getTagTitle: (id: string) => library.tags[id]?.name ?? '',
      getTagPageIds: (id: string) => library.tags[id]?.docIds ?? [],
      getCollections: () => ({
        signal: named(library.collections),
        cleanup: vi.fn(),
      }),
      getCollectionTitle: (id: string) => library.collections[id]?.name ?? '',
      getCollectionPageIds: (id: string) =>
        library.collections[id]?.docIds ?? [],
      isSourceAvailable,
    } as unknown as AIChatComposer['docDisplayConfig'];
    element.notificationService = {
      toast: vi.fn(),
      confirm: vi.fn().mockResolvedValue(true),
    } as unknown as AIChatComposer['notificationService'];
    element.reasoningConfig = {
      enabled: signal(false),
    } as unknown as AIChatComposer['reasoningConfig'];
    element.aiToolsConfigService = {
      config: signal({}),
    } as unknown as AIChatComposer['aiToolsConfigService'];
    element.aiModelService = {
      setScope: vi.fn(),
      modelId: signal(undefined),
    } as unknown as AIChatComposer['aiModelService'];
    element.serverService = {
      server: { account$: account },
    } as unknown as AIChatComposer['serverService'];
    element.host = {} as AIChatComposer['host'];
    element.workspaceId = workspaceId;
    element.docId = docId;
    element.aiDraftService = draft;
    element.runtime = runtime;
    element.runtimeSnapshot = runtime.getSnapshot();
    const unsubscribe = runtime.subscribe(() => {
      element.runtimeSnapshot = runtime.getSnapshot();
    });
    cleanups.add(unsubscribe);
    options.beforeConnect?.(element);
    document.body.append(element);
    await element.updateComplete;
    const input = element.querySelector<SourceInput>('ai-chat-input')!;
    await input.updateComplete;
    return { element, input, runtime, draft, close };
  };
  return {
    account,
    library,
    isSourceAvailable,
    executeAction,
    waitForSelectedSources,
    uploads,
    databaseName,
    service,
    open,
  };
}

type Page = Awaited<ReturnType<ReturnType<typeof device>['open']>>;

const pdf = (text = 'file bytes', name = 'report.pdf') =>
  new File([text], name, { type: 'application/pdf' });
const add = async (page: Page, ...chips: ChatChip[]) => {
  for (const chip of chips) await page.element['addChip'](chip);
};
const everySource = (file = pdf()): ChatChip[] => [
  { docId: 'doc-one', state: 'finished' },
  { tagId: 'tag-one', state: 'finished' },
  { collectionId: 'collection-one', state: 'finished' },
  { file, state: 'finished' },
];
const label = (chip: ChatChip) =>
  'file' in chip
    ? `file:${chip.file.name}`
    : 'docId' in chip
      ? `doc:${chip.docId}`
      : 'tagId' in chip
        ? `tag:${chip.tagId}`
        : 'collectionId' in chip
          ? `collection:${chip.collectionId}`
          : 'other';
const labels = (page: Page) => page.element.chips.map(label);
const failed = (page: Page) =>
  page.element.chips.filter(chip => chip.state === 'failed').map(label);
const allLabels = [
  'doc:doc-one',
  'tag:tag-one',
  'collection:collection-one',
  'file:report.pdf',
];
const settled = async (draft: AIDraft) => {
  // The first read may be the restore itself, whose save starts after it. Draft
  // operations run in order, so the second one finishes after that save.
  await draft.getDraft();
  await draft.getDraft();
};
const type = async (page: Page, text: string) => {
  page.input.textarea.value = text;
  await page.input['_handleInput']();
};
const send = (page: Page) =>
  page.input['_onTextareaSend'](
    new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
  );

afterEach(async () => {
  document.body.replaceChildren();
  for (const cleanup of cleanups) cleanup();
  cleanups.clear();
  vi.restoreAllMocks();
  await Promise.all([...databases].map(name => deleteDB(name)));
  databases.clear();
});

test('selected documents, tags, collections and file bytes survive a reload without sending or uploading', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await settled(first.draft);
  first.close();

  const second = await user.open();
  await vi.waitFor(() => expect(labels(second)).toEqual(allLabels));
  const file = second.element.chips.find(chip => 'file' in chip)!;
  expect(await (file as { file: File }).file.text()).toBe('file bytes');
  expect((file as { file: File }).file.type).toBe('application/pdf');
  expect(failed(second)).toEqual([]);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(user.waitForSelectedSources).not.toHaveBeenCalled();
});

test('removing a selected source and its bytes survives a reload', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await settled(first.draft);
  await first.element['removeChip'](first.element.chips.at(-1)!);
  await first.element['removeChip'](first.element.chips[0]);
  await settled(first.draft);
  first.close();
  const second = await user.open();
  await vi.waitFor(() =>
    expect(labels(second)).toEqual(['tag:tag-one', 'collection:collection-one'])
  );
  const database = await openDB(user.databaseName);
  try {
    expect(await database.count('files')).toBe(0);
  } finally {
    database.close();
  }
});

test('files with equal names keep their own bytes and are written once', async () => {
  const user = device();
  const first = await user.open();
  const files = [pdf('first', 'same.pdf'), pdf('other', 'same.pdf')];
  const reads = files.map(file => vi.spyOn(file, 'arrayBuffer'));
  await add(
    first,
    ...files.map(file => ({ file, state: 'finished' }) as const)
  );
  await add(first, { docId: 'doc-one', state: 'finished' });
  await settled(first.draft);
  for (const read of reads) expect(read).toHaveBeenCalledOnce();
  first.close();
  const { draft } = await user.open();
  const { sources } = await draft.getDraft();
  expect(
    await Promise.all(
      sources!.flatMap(source =>
        source.kind === 'file' ? [source.file!.text()] : []
      )
    )
  ).toEqual(['first', 'other']);
});

test('typing while a source is saved keeps both', async () => {
  const user = device();
  const first = await user.open();
  await Promise.all([
    type(first, 'first words'),
    add(first, ...everySource()),
    type(first, 'first words and more'),
  ]);
  await settled(first.draft);
  expect(first.draft.issue.value).toBeUndefined();
  first.close();
  const second = await user.open();
  await vi.waitFor(() => expect(labels(second)).toEqual(allLabels));
  expect(second.input.textarea.value).toBe('first words and more');
});

test('remounting the same chat neither duplicates nor drops a selection', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await settled(page.draft);
  page.element.remove();
  document.body.append(page.element);
  await page.element.updateComplete;
  await settled(page.draft);
  await vi.waitFor(() => expect(labels(page)).toEqual(allLabels));
});

test('a new conversation in the same view keeps the selection and its saved copy', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await page.runtime.createSession();
  await page.runtime.dispatch({ type: 'createNewSession' });
  await settled(page.draft);
  expect(labels(page)).toEqual(allLabels);
  expect((await page.draft.getDraft()).sources).toHaveLength(4);
});

test('starting the chat again while sources are restored shows them once', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await settled(first.draft);
  first.close();
  const second = await user.open();
  await second.runtime.dispatch({ type: 'initialize' });
  await second.element.updateComplete;
  await settled(second.draft);
  await vi.waitFor(() => expect(labels(second)).toEqual(allLabels));
  expect((await second.draft.getDraft()).sources).toHaveLength(4);
});

const slowRestore = async (user: ReturnType<typeof device>) => {
  const reading = Promise.withResolvers<void>();
  const page = await user.open({
    beforeConnect: element => {
      const draft = element.aiDraftService!;
      const read = draft.getDraft;
      vi.spyOn(draft, 'getDraft').mockImplementationOnce(async () => {
        const saved = await read();
        await reading.promise;
        return saved;
      });
    },
  });
  return { page, finish: reading.resolve };
};

test('a source added before the restore finishes is kept with the saved ones', async () => {
  const user = device();
  const first = await user.open();
  await add(first, { docId: 'doc-one', state: 'finished' });
  await settled(first.draft);
  first.close();
  const { page, finish } = await slowRestore(user);
  await add(page, { docId: 'doc-two', state: 'finished' });
  expect((await page.draft.getDraft()).sources).toMatchObject([
    { id: 'doc-one' },
  ]);
  finish();
  await vi.waitFor(() =>
    expect(labels(page).toSorted()).toEqual(['doc:doc-one', 'doc:doc-two'])
  );
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toHaveLength(2);
});

test('a source removed during the restore does not come back', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await settled(first.draft);
  first.close();
  const { page, finish } = await slowRestore(user);
  await add(page, { docId: 'doc-one', state: 'finished' });
  await page.element['removeChip'](page.element.chips[0]);
  finish();
  await vi.waitFor(() => expect(labels(page)).toEqual(allLabels.slice(1)));
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toHaveLength(3);
});

test.each(['account', 'signed out'] as const)(
  'a change of %s during the restore shows and saves nothing of the previous owner',
  async change => {
    const user = device();
    const manager = user.service();
    const first = await user.open({ manager });
    await add(first, ...everySource());
    await settled(first.draft);
    first.close();
    const { page, finish } = await slowRestore(user);
    user.account.next(change === 'account' ? { id: 'account-b' } : null);
    finish();
    await page.element.updateComplete;
    expect(labels(page)).toEqual([]);
    expect(page.runtime.getSnapshot().composer.scopeSelection.items).toEqual(
      []
    );
    const other = await user.open({ manager });
    await settled(other.draft);
    expect(labels(other)).toEqual([]);
    await add(other, { docId: 'doc-two', state: 'finished' });
    await settled(other.draft);
    other.close();
    user.account.next({ id: 'account-a' });
    const back = await user.open({ manager });
    await vi.waitFor(() => expect(labels(back)).toEqual(allLabels));
  }
);

test('another document, workspace or server never sees the selection', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await settled(first.draft);
  for (const page of [
    await user.open({ docId: 'doc-b' }),
    await user.open({ workspaceId: 'workspace-b' }),
    await user.open({ manager: user.service('server-b') }),
  ]) {
    await settled(page.draft);
    expect(labels(page)).toEqual([]);
  }
});

test('two tabs never overwrite each other: the later one keeps its selection and reports the conflict', async () => {
  const user = device();
  const first = await user.open();
  const second = await user.open();
  await settled(first.draft);
  await settled(second.draft);
  await add(first, { docId: 'doc-one', state: 'finished' });
  await settled(first.draft);
  await add(second, { docId: 'doc-two', state: 'finished' });
  await vi.waitFor(() => expect(second.draft.issue.value).toBe('conflict'));
  expect(labels(second)).toEqual(['doc:doc-two']);
  await type(second, 'question');
  await send(second);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect((await first.draft.getDraft()).sources).toMatchObject([
    { id: 'doc-one' },
  ]);
  await second.input['handleDraftAction']('reload');
  expect(labels(second)).toEqual(['doc:doc-one']);
  expect(second.draft.issue.value).toBeUndefined();
});

test('a file that cannot be read blocks sending and leaves the saved draft alone', async () => {
  const user = device();
  const page = await user.open();
  await type(page, 'question');
  await add(page, { docId: 'doc-one', state: 'finished' });
  await settled(page.draft);
  const file = pdf();
  vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('unreadable'));
  await add(page, { file, state: 'finished' });
  await vi.waitFor(() => expect(page.draft.issue.value).toBe('storage'));
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  const other = await user.open();
  await vi.waitFor(() => expect(labels(other)).toEqual(['doc:doc-one']));
  expect(labels(page)).toEqual(['doc:doc-one', 'file:report.pdf']);
  await page.element['removeChip'](page.element.chips[1]);
  await vi.waitFor(() => expect(page.draft.issue.value).toBeUndefined());
});

test('unavailable sources stay visible, block sending and leave only when the user removes them', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource());
  await add(first, { docId: 'doc-two', state: 'finished' });
  await type(first, 'question');
  await settled(first.draft);
  first.close();
  delete user.library.docs['doc-one'];
  delete user.library.tags['tag-one'];
  delete user.library.collections['collection-one'];
  const database = await openDB(user.databaseName);
  await database.clear('files');
  database.close();

  const page = await user.open();
  await vi.waitFor(() =>
    expect(failed(page).toSorted()).toEqual(allLabels.toSorted())
  );
  expect(labels(page).toSorted()).toEqual(
    [...allLabels, 'doc:doc-two'].toSorted()
  );
  expect(
    page.element.chips.map(chip => 'savedName' in chip && chip.savedName)
  ).toEqual(expect.arrayContaining(['Plan', 'Urgent', 'Work', 'Notes']));
  await page.input.updateComplete;
  expect(page.input.textContent).toContain('no longer exist');
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.input.textarea.value).toBe('question');
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toHaveLength(5);

  page.input.sources!.removeUnavailable();
  expect(labels(page)).toEqual(['doc:doc-two']);
  await send(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
  expect(user.uploads).toEqual([[]]);
});

test('one missing file can be removed on its own', async () => {
  const user = device();
  const first = await user.open();
  await add(
    first,
    { file: pdf('a', 'a.pdf'), state: 'finished' },
    { file: pdf('b', 'b.pdf'), state: 'finished' }
  );
  await settled(first.draft);
  first.close();
  const database = await openDB(user.databaseName);
  await database.clear('files');
  database.close();
  const page = await user.open();
  await vi.waitFor(() => expect(failed(page)).toHaveLength(2));
  await page.element['removeChip'](page.element.chips[0]);
  expect(labels(page)).toEqual(['file:b.pdf']);
  expect(page.input.sources!.blocked).toBe(true);
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toMatchObject([
    { name: 'b.pdf' },
  ]);
});

test('a source that is available again can be used after checking again', async () => {
  const user = device();
  const page = await user.open();
  await add(page, { docId: 'doc-one', state: 'finished' });
  await type(page, 'question');
  delete user.library.docs['doc-one'];
  await send(page);
  expect(failed(page)).toEqual(['doc:doc-one']);
  expect(page.input.textarea.value).toBe('question');
  user.library.docs['doc-one'] = 'Plan';
  await page.input.sources!.recheck();
  expect(failed(page)).toEqual([]);
  await send(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
});

test('nothing is sent when the sources cannot be checked, and nothing is lost', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await type(page, 'question');
  user.isSourceAvailable.mockRejectedValue(new Error('offline'));
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.element.notificationService.toast).toHaveBeenCalledWith(
    expect.stringContaining('could not be checked')
  );
  expect(labels(page)).toEqual(allLabels);
  expect(failed(page)).toEqual([]);
  expect(page.input.textarea.value).toBe('question');
  expect((await page.draft.getDraft()).sources).toHaveLength(4);
});

test('removing a source while it is checked keeps it out of the message', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, { docId: 'doc-one', state: 'finished' });
  await type(page, 'question');
  const checking = Promise.withResolvers<boolean>();
  user.isSourceAvailable.mockReturnValueOnce(checking.promise);
  const sending = send(page);
  await vi.waitFor(() => expect(user.isSourceAvailable).toHaveBeenCalled());
  await page.element['removeChip'](page.element.chips[0]);
  checking.resolve(true);
  await sending;
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.input.textarea.value).toBe('question');
});

test('tags and collections use their documents at the time of sending', async () => {
  const user = device();
  const first = await user.open();
  await add(
    first,
    { tagId: 'tag-one', state: 'finished' },
    { collectionId: 'collection-one', state: 'finished' }
  );
  await type(first, 'question');
  await settled(first.draft);
  expect(JSON.stringify((await first.draft.getDraft()).sources)).not.toContain(
    'doc-'
  );
  first.close();
  const page = await user.open();
  await vi.waitFor(() => expect(labels(page)).toHaveLength(2));
  user.library.tags['tag-one'].docIds = ['tagged-later'];
  user.library.collections['collection-one'].docIds = ['collected-later'];
  await send(page);
  expect(user.waitForSelectedSources).toHaveBeenCalledExactlyOnceWith(
    ['tagged-later', 'collected-later'],
    expect.any(AbortSignal)
  );
  expect(user.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      scopeSelectors: [
        { kind: 'tag', id: 'tag-one', name: 'Urgent' },
        { kind: 'collection', id: 'collection-one', name: 'Work' },
      ],
    })
  );
});

test('a restored file is uploaded with its original bytes only when the user sends', async () => {
  const user = device();
  const first = await user.open();
  await add(first, { file: pdf('exact bytes'), state: 'finished' });
  await type(first, 'question');
  await settled(first.draft);
  first.close();
  const page = await user.open();
  await vi.waitFor(() => expect(labels(page)).toEqual(['file:report.pdf']));
  expect(user.uploads).toEqual([]);
  await send(page);
  expect(user.uploads).toHaveLength(1);
  const [[file]] = user.uploads as [[File]];
  expect(await file.text()).toBe('exact bytes');
  expect(file.name).toBe('report.pdf');
});

test('sent sources leave the draft as soon as the server has the message, later ones stay', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await type(page, 'question');
  const answering = Promise.withResolvers<void>();
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      await answering.promise;
      yield 'answer';
    })();
  });
  const sending = send(page);
  await vi.waitFor(() =>
    expect(page.runtime.getSnapshot().status).toBe('transmitting')
  );
  await vi.waitFor(async () =>
    expect((await page.draft.getDraft()).sources).toBeUndefined()
  );
  const reloaded = await user.open();
  await settled(reloaded.draft);
  expect(labels(reloaded)).toEqual([]);
  reloaded.close();
  await add(page, { docId: 'doc-two', state: 'finished' });
  answering.resolve();
  await sending;
  expect(labels(page)).toEqual(['doc:doc-two']);
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toMatchObject([
    { id: 'doc-two' },
  ]);
});

test('a message the server never received keeps its sources saved', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await type(page, 'question');
  user.executeAction.mockRejectedValueOnce(new Error('connection lost'));
  await send(page);
  expect(page.runtime.getSnapshot().status).toBe('error');
  await settled(page.draft);
  page.close();
  const next = await user.open();
  await vi.waitFor(() => expect(labels(next)).toEqual(allLabels));
  expect(next.input.textarea.value).toBe('question');
});

test('sources still selected after an interrupted answer are saved again', async () => {
  const user = device();
  const page = await user.open();
  await add(page, { docId: 'doc-one', state: 'finished' });
  await type(page, 'question');
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      throw new Error('interrupted');
    })();
  });
  await send(page);
  expect(labels(page)).toEqual(['doc:doc-one']);
  await vi.waitFor(async () =>
    expect((await page.draft.getDraft()).sources).toHaveLength(1)
  );
});

test('exported sources and file bytes come back through a reviewed import without sending', async () => {
  const user = device();
  const first = await user.open();
  await add(first, ...everySource(pdf('portable bytes')));
  await type(first, 'question');
  await settled(first.draft);
  const { sources } = await first.draft.getDraft();
  const exported = await first.draft.exportDraft({
    input: 'question',
    quote: '',
    markdown: '',
    images: [],
    sources,
  });
  const other = await user.open({ docId: 'doc-b' });
  await add(other, { docId: 'doc-two', state: 'finished' });
  await settled(other.draft);
  vi.mocked(pickDraftRecovery).mockResolvedValue(
    new File([exported], 'recovery.json')
  );
  vi.mocked(reviewDraftRecovery).mockResolvedValue(true);
  await other.input['handleDraftAction']('import');
  expect(vi.mocked(reviewDraftRecovery).mock.calls[0][0]).toMatchObject({
    before: { sources: [{ kind: 'doc', id: 'doc-two', name: 'Notes' }] },
    after: {
      sources: [
        { kind: 'doc', name: 'Plan', missing: false },
        { kind: 'tag', name: 'Urgent' },
        { kind: 'collection', name: 'Work' },
        { kind: 'file', name: 'report.pdf', size: 14, missing: false },
      ],
    },
  });
  expect(labels(other)).toEqual(allLabels);
  expect(other.input.textarea.value).toBe('question');
  other.close();
  const reloaded = await user.open({ docId: 'doc-b' });
  await vi.waitFor(() => expect(labels(reloaded)).toEqual(allLabels));
  const file = reloaded.element.chips.at(-1) as { file: File };
  expect(await file.file.text()).toBe('portable bytes');
  expect(user.executeAction).not.toHaveBeenCalled();
  // The draft it came from is untouched.
  expect((await first.draft.getDraft()).sources).toHaveLength(4);
});

test('a declined import keeps the selection', async () => {
  const user = device();
  const page = await user.open();
  await add(page, ...everySource());
  await settled(page.draft);
  const exported = await page.draft.exportDraft({
    input: 'other',
    quote: '',
    markdown: '',
    images: [],
  });
  vi.mocked(pickDraftRecovery).mockResolvedValue(
    new File([exported], 'recovery.json')
  );
  vi.mocked(reviewDraftRecovery).mockResolvedValue(false);
  await page.input['handleDraftAction']('import');
  expect(labels(page)).toEqual(allLabels);
  expect((await page.draft.getDraft()).sources).toHaveLength(4);
});

test.each(['host', 'initialize'] as const)(
  'a new %s keeps the selection and an unresolved conflict',
  async change => {
    const user = device();
    const page = await user.open();
    const other = await user.open();
    await add(page, { docId: 'doc-one', state: 'finished' });
    await settled(page.draft);
    await add(other, { docId: 'doc-two', state: 'finished' });
    await vi.waitFor(() => expect(other.draft.issue.value).toBe('conflict'));
    const read = vi.spyOn(other.draft, 'getDraft');
    if (change === 'host') other.element.host = {} as AIChatComposer['host'];
    else await other.runtime.dispatch({ type: 'initialize' });
    await other.element.updateComplete;
    expect(labels(other)).toEqual(['doc:doc-two']);
    expect(read).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(other.draft.issue.value).toBe('conflict'));
    expect((await page.draft.getDraft()).sources).toMatchObject([
      { id: 'doc-one' },
    ]);
  }
);

test('a remounted chat shows what another tab saved in the meantime', async () => {
  const user = device();
  const page = await user.open();
  const other = await user.open();
  await add(page, { docId: 'doc-one', state: 'finished' });
  await settled(page.draft);
  other.element.remove();
  document.body.append(other.element);
  await other.element.updateComplete;
  await vi.waitFor(() => expect(labels(other)).toEqual(['doc:doc-one']));
});

test('the next account never exports or reviews the previous selection', async () => {
  const user = device();
  const manager = user.service();
  const page = await user.open({ manager });
  await add(page, ...everySource());
  await settled(page.draft);
  user.account.next({ id: 'account-b' });
  const draft = manager.createDraft('workspace-a', 'doc-a');
  page.element.aiDraftService = draft;
  await page.element.updateComplete;
  await page.input.updateComplete;
  // The runtime has not started again yet and still holds the old selection.
  expect(page.runtime.getSnapshot().composer.scopeSelection.items).toHaveLength(
    4
  );
  expect(page.input.sources!.list()).toEqual([]);
  expect(page.input.sources!.missingFiles).toEqual([]);
  expect(page.input.sources!.capture()).toBeUndefined();
  await page.runtime.dispatch({ type: 'initialize' });
  await page.element.updateComplete;
  await settled(draft);
  expect(labels(page)).toEqual([]);
  expect((await draft.getDraft()).sources).toBeUndefined();
});
