/**
 * @vitest-environment happy-dom
 */
import 'fake-indexeddb/auto';

import { signal } from '@preact/signals-core';
import { Framework, MemoryMemento } from '@toeverything/infra';
import { deleteDB, openDB } from 'idb';
import { html, render } from 'lit';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import {
  type AIDraft,
  AIDraftService,
} from '../../../../modules/ai-button/services/ai-draft';
import { DRAFT_RECOVERY_LIMITS } from '../../../../modules/ai-button/services/ai-draft-recovery';
import { AIDraftStorage } from '../../../../modules/ai-button/services/ai-draft-storage';
import { AIPendingStorage } from '../../../../modules/ai-button/services/ai-pending-storage';
import { AIChatErrorRenderer, AIErrorWrapper } from '../../messages/error';
import type { AIError } from '../../provider/error';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import type { AIRequestService } from '../../runtime/request';
import type { ChatChip } from '../ai-chat-chips';
import { ChatPanelChip } from '../ai-chat-chips/chip';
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
  static complete = false;
  override render() {
    if (SourceInput.complete) return super.render();
    return html`${this['renderSourceNotice']?.()}<textarea
        @input=${this['_handleInput']}
      ></textarea>`;
  }
}
customElements.define('sources-composer', AIChatComposer);
customElements.define('ai-chat-input', SourceInput);
customElements.define('chat-panel-chip', ChatPanelChip);
customElements.define('ai-error-wrapper', AIErrorWrapper);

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
        stopAnswer: vi.fn().mockResolvedValue(undefined),
        keepMessage: vi.fn().mockResolvedValue('kept'),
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
    element.updateContext = (context, change) => {
      element.chatContextValue = ownership.update(
        element.chatContextValue as ChatContextValue,
        context,
        change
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
        holds: captured.holds,
        consume: sent => {
          const update = captured.consume(
            element.chatContextValue as ChatContextValue,
            sent
          );
          if (update) element.chatContextValue = update.value;
          return !!update;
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
      findSource: ({ kind, id }: { kind: string; id: string }) => {
        const found = library[`${kind}s` as keyof Library][id];
        if (found === undefined) return 'missing';
        return { name: typeof found === 'string' ? found : found.name };
      },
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
    element.searchMenuConfig = {
      addContextAvailable: true,
    } as unknown as AIChatComposer['searchMenuConfig'];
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
  localStorage.clear();
  for (const cleanup of cleanups) cleanup();
  cleanups.clear();
  SourceInput.complete = false;
  vi.useRealTimers();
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

const saved = async (user: ReturnType<typeof device>) => {
  const database = await openDB(user.databaseName);
  try {
    const [record] = await database.getAll('drafts');
    return {
      sources: ((record?.sources ?? []) as { name: string }[]).map(
        source => source.name
      ),
      files: await database.count('files'),
    };
  } finally {
    database.close();
  }
};
const failFileSaves = (times = Infinity) => {
  const original = IDBObjectStore.prototype.put;
  const attempts = vi.fn();
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(
    function (this: IDBObjectStore, value, key) {
      if (this.name === 'files') {
        attempts();
        if (attempts.mock.calls.length <= times)
          throw new DOMException('Quota', 'QuotaExceededError');
      }
      return original.call(this, value, key);
    }
  );
  return attempts;
};
const doc = (docId: string): ChatChip => ({ docId, state: 'finished' });
const button = (container: ParentNode, name: string) => {
  const found = [...container.querySelectorAll('button')].find(
    item =>
      (item.getAttribute('aria-label') ?? item.textContent)?.trim() === name
  );
  expect(found, name).toBeDefined();
  return found!;
};

test('a finished answer never deletes the sources another tab saved meanwhile', async () => {
  const user = device();
  const first = await user.open();
  await add(first, doc('doc-one'));
  await type(first, 'question');
  await settled(first.draft);
  const second = await user.open();
  await vi.waitFor(() => expect(labels(second)).toEqual(['doc:doc-one']));
  await add(second, { file: pdf(), state: 'finished' });
  await vi.waitFor(async () =>
    expect(await saved(user)).toEqual({
      sources: ['Plan', 'report.pdf'],
      files: 1,
    })
  );
  const answering = Promise.withResolvers<void>();
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      await answering.promise;
    })();
  });
  const sending = send(first);
  await vi.waitFor(() => expect(first.draft.issue.value).toBe('conflict'));
  await vi.waitFor(async () =>
    expect((await second.draft.getDraft()).input).toBe('')
  );
  answering.resolve();
  await sending;
  expect(labels(first)).toEqual([]);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(await saved(user)).toEqual({
    sources: ['Plan', 'report.pdf'],
    files: 1,
  });
  expect(first.draft.issue.value).toBe('conflict');
});

test('typing after a conflict does not let the next change overwrite the other tab', async () => {
  const user = device();
  const first = await user.open();
  const second = await user.open();
  await settled(first.draft);
  await settled(second.draft);
  await add(second, { file: pdf(), state: 'finished' });
  await settled(second.draft);
  await add(first, doc('doc-one'));
  await vi.waitFor(() => expect(first.draft.issue.value).toBe('conflict'));
  await type(first, 'a');
  await add(first, doc('doc-two'));
  await type(first, 'ab');
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(await saved(user)).toEqual({ sources: ['report.pdf'], files: 1 });
  expect(first.draft.issue.value).toBe('conflict');
  await first.input['handleDraftAction']('reload');
  expect(labels(first)).toEqual(['file:report.pdf']);
});

test('a source save that failed once is repeated with the next save', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  failFileSaves(1);
  await add(page, { file: pdf(), state: 'finished' });
  await vi.waitFor(() => expect(page.draft.issue.value).toBe('storage'));
  await type(page, 'question');
  await vi.waitFor(() => expect(page.draft.issue.value).toBeUndefined());
  expect(await saved(user)).toEqual({ sources: ['report.pdf'], files: 1 });
});

test('a new host repeats a failed source save', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  failFileSaves(1);
  await add(page, { file: pdf(), state: 'finished' });
  await vi.waitFor(() => expect(page.draft.issue.value).toBe('storage'));
  page.element.host = {} as AIChatComposer['host'];
  await page.element.updateComplete;
  await vi.waitFor(() => expect(page.draft.issue.value).toBeUndefined());
  expect(labels(page)).toEqual(['file:report.pdf']);
  expect(await saved(user)).toEqual({ sources: ['report.pdf'], files: 1 });
});

test('a file that does not fit in browser storage can be saved again or sent as it is', async () => {
  SourceInput.complete = true;
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  const attempts = failFileSaves();
  await add(page, { file: pdf('large file'), state: 'finished' });
  await vi.waitFor(() => expect(page.draft.issue.value).toBe('storage'));
  for (const text of ['q', 'qu', 'que', 'question']) await type(page, text);
  await page.input.updateComplete;
  expect(page.input.textContent).toContain('could not be saved on this device');
  // Large files are not written again for every key.
  expect(attempts.mock.calls.length).toBeLessThan(4);
  const before = attempts.mock.calls.length;
  button(page.input, 'Try saving again').click();
  await vi.waitFor(() =>
    expect(attempts.mock.calls.length).toBeGreaterThan(before)
  );
  expect(labels(page)).toEqual(['file:report.pdf']);
  await vi.waitFor(() => expect(page.input['draftActionPending']).toBe(false));
  expect(page.input['isSendDisabled']).toBe(false);
  await send(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
  const [[file]] = user.uploads as [[File]];
  expect(await file.text()).toBe('large file');
  await vi.waitFor(() => expect(page.draft.issue.value).toBeUndefined());
});

test('a draft with files above the export limit still exports everything else', async () => {
  const user = device();
  const page = await user.open();
  await type(page, 'important text');
  const large = {
    kind: 'file' as const,
    id: 'large',
    name: 'large.pdf',
    size: DRAFT_RECOVERY_LIMITS.imageBytes + 1,
    type: 'application/pdf',
  };
  const file = new File([new Uint8Array(large.size)], large.name, {
    type: large.type,
  });
  await add(
    page,
    doc('doc-one'),
    { file, state: 'finished' },
    { file: pdf(), state: 'finished' }
  );
  await settled(page.draft);
  const blob = await page.draft.exportDraft({
    input: 'important text',
    quote: '',
    markdown: '',
    images: [],
    sources: [...page.input.sources!.list()],
  });
  const { draft, sources } = JSON.parse(await blob.text());
  expect(draft.input).toBe('important text');
  expect(
    sources.map((source: any) => [source.name, source.missing ?? false])
  ).toEqual([
    ['Plan', false],
    ['large.pdf', true],
    ['report.pdf', false],
  ]);
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  await page.input['handleDraftAction']('export-current');
  expect(create).toHaveBeenCalledOnce();
  expect(
    page.element.notificationService.toast
  ).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('large.pdf'));
});

const loseConnection = (user: ReturnType<typeof device>) =>
  user.executeAction.mockRejectedValueOnce(new Error('connection lost'));
const retry = (page: Page) =>
  page.runtime.dispatch({ type: 'retry', messageId: '' });

test('Retry does not send a source that became unavailable', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  user.executeAction.mockClear();
  user.isSourceAvailable.mockClear();
  delete user.library.docs['doc-one'];
  await retry(page);
  expect(user.isSourceAvailable).toHaveBeenCalled();
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().status).toBe('error');
  expect(failed(page)).toEqual(['doc:doc-one']);
  user.library.docs['doc-one'] = 'Plan';
  await retry(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
  expect(failed(page)).toEqual([]);
});

test('Retry leaves out everything the user removed after the failure', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'), doc('doc-two'), {
    file: pdf(),
    state: 'finished',
  });
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  user.executeAction.mockClear();
  user.waitForSelectedSources.mockClear();
  delete user.library.docs['doc-one'];
  await page.input.sources!.recheck();
  page.input.sources!.removeUnavailable();
  await page.element['removeChip'](page.element.chips.at(-1)!);
  expect(labels(page)).toEqual(['doc:doc-two']);
  await retry(page);
  expect(user.executeAction).toHaveBeenCalledExactlyOnceWith(
    'chat',
    expect.objectContaining({
      input: 'question',
      attachments: [],
      scopeSelectors: [{ kind: 'document', id: 'doc-two', name: 'Notes' }],
      contexts: expect.objectContaining({
        docs: [expect.objectContaining({ docId: 'doc-two' })],
      }),
    })
  );
  expect(user.waitForSelectedSources).toHaveBeenCalledExactlyOnceWith(
    ['doc-two'],
    expect.any(AbortSignal)
  );
});

test('Retry reads the current documents of a tag, also after the view was bound again', async () => {
  const user = device();
  const page = await user.open();
  await add(page, { tagId: 'tag-one', state: 'finished' });
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  user.waitForSelectedSources.mockClear();
  user.library.tags['tag-one'].docIds = ['tagged-later'];
  page.element.host = {} as AIChatComposer['host'];
  await page.element.updateComplete;
  await retry(page);
  expect(user.waitForSelectedSources).toHaveBeenCalledExactlyOnceWith(
    ['tagged-later'],
    expect.any(AbortSignal)
  );
});

test('a message the server already knows is not repeated with sources the user removed', async () => {
  const user = device();
  const page = await user.open();
  const withdraw = vi.fn().mockResolvedValue('unsupported');
  page.runtime['options'].request.withdrawMessage = withdraw;
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    throw new Error('connection lost');
  });
  await send(page);
  user.executeAction.mockClear();
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().status).toBe('error');
});

test('a document deleted while another one is checked stops the message', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  const slow = Promise.withResolvers<boolean>();
  user.isSourceAvailable.mockImplementation(async ({ id }) =>
    id === 'doc-two' ? slow.promise : true
  );
  const sending = send(page);
  await vi.waitFor(() =>
    expect(user.isSourceAvailable).toHaveBeenCalledTimes(2)
  );
  delete user.library.docs['doc-one'];
  slow.resolve(true);
  await sending;
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(failed(page)).toEqual(['doc:doc-one']);
  expect(page.input.textarea.value).toBe('question');
});

test('a document deleted while the message is prepared is not sent', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'));
  await type(page, 'question');
  user.waitForSelectedSources.mockImplementationOnce(async () => {
    delete user.library.docs['doc-one'];
  });
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().status).toBe('error');
  expect(failed(page)).toEqual(['doc:doc-one']);
  expect(page.input.textarea.value).toBe('question');
  await settled(page.draft);
  expect((await page.draft.getDraft()).sources).toHaveLength(1);
});

test('documents of the draft context are checked, shown and removable like selected ones', async () => {
  const user = device();
  const page = await user.open();
  await type(page, 'question');
  page.element.updateContext({ docs: ['unreadable', 'doc-two'] });
  await page.element.updateComplete;
  await vi.waitFor(() => expect(failed(page)).toEqual(['doc:unreadable']));
  await page.input.updateComplete;
  expect(page.input['isSendDisabled']).toBe(true);
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  page.input.sources!.removeUnavailable();
  expect(labels(page)).toEqual(['doc:doc-two']);
  await page.element.updateComplete;
  delete user.library.docs['doc-two'];
  await send(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(failed(page)).toEqual(['doc:doc-two']);
  user.library.docs['doc-two'] = 'Notes';
  await page.input.sources!.recheck();
  await send(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
});

test('a reviewed pending request with an unavailable document is refused with its name', async () => {
  const user = device();
  const page = await user.open();
  await page.input.send('pending', undefined, {
    payload: {
      input: 'pending',
      quote: '',
      markdown: '',
      images: [],
      docs: ['gone'],
    },
    signal: new AbortController().signal,
    onAccepted: vi.fn(),
    onBeforeStream: vi.fn(),
    onDelivered: vi.fn(),
  });
  expect(user.isSourceAvailable).toHaveBeenCalledOnce();
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().messages).toEqual([]);
  expect(page.element.notificationService.toast).toHaveBeenCalledWith(
    expect.stringContaining('gone')
  );
});

test('the import review shows the real document, its id and whether it can be used', async () => {
  const actual = await vi.importActual<{
    reviewDraftRecovery: typeof reviewDraftRecovery;
  }>('../ai-chat-input/draft-recovery-review');
  vi.mocked(reviewDraftRecovery).mockImplementation(actual.reviewDraftRecovery);
  const user = device();
  const page = await user.open();
  const exported = await page.draft.exportDraft({
    input: 'question',
    quote: '',
    markdown: '',
    images: [],
    docs: ['unreadable-reference'],
    sources: [
      { kind: 'doc', id: 'doc-two', name: 'Shopping list' },
      { kind: 'doc', id: 'unreadable', name: 'Agenda' },
      { kind: 'tag', id: 'tag-one', name: 'Urgent' },
    ],
  });
  vi.mocked(pickDraftRecovery).mockResolvedValue(
    new File([exported], 'recovery.json')
  );
  const importing = page.input['handleDraftAction']('import');
  await vi.waitFor(() =>
    expect(document.querySelector('dialog')).not.toBeNull()
  );
  const lines = [
    ...document.querySelectorAll('dialog [aria-label="Selected sources"] li'),
  ].map(line => line.textContent);
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(/^Document: Notes — .*Shopping list.* — doc-two$/);
  expect(lines[1]).toMatch(/Unavailable.*Agenda.*unreadable/);
  expect(lines[2]).toBe('Tag: Urgent — tag-one');
  expect(
    document.querySelector('dialog [aria-label="Document references"]')
      ?.textContent
  ).toMatch(/Unavailable.*unreadable-reference/);
  button(document.querySelector('dialog')!, 'Import reviewed draft').click();
  await importing;
  await settled(page.draft);
  expect((await saved(user)).sources).toContain('Notes');
  await vi.waitFor(() => expect(failed(page)).toEqual(['doc:unreadable']));
  page.input.sources!.removeUnavailable();
  await send(page);
  expect(user.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      scopeSelectors: [
        { kind: 'document', id: 'doc-two', name: 'Notes' },
        { kind: 'tag', id: 'tag-one', name: 'Urgent' },
      ],
    })
  );
});

test('a renamed source is sent under its current name', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'));
  await type(page, 'question');
  user.library.docs['doc-one'] = 'New plan';
  await send(page);
  expect(user.executeAction).toHaveBeenCalledWith(
    'chat',
    expect.objectContaining({
      scopeSelectors: [{ kind: 'document', id: 'doc-one', name: 'New plan' }],
    })
  );
});

test('a slow source check is announced and can be stopped', async () => {
  SourceInput.complete = true;
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'));
  await type(page, 'question');
  user.isSourceAvailable.mockReturnValueOnce(new Promise(() => {}));
  const sending = send(page);
  await vi.waitFor(() => expect(user.isSourceAvailable).toHaveBeenCalled());
  await page.input.updateComplete;
  expect(
    [...page.input.querySelectorAll('[role=status]')].map(item =>
      item.textContent?.trim()
    )
  ).toContain('Checking the selected sources…');
  const stop = button(page.input, 'Stop generating');
  stop.focus();
  stop.click();
  await sending;
  await page.input.updateComplete;
  expect(document.activeElement).toBe(page.input.textarea);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.element.notificationService.toast).not.toHaveBeenCalled();
  expect(page.input.textarea.value).toBe('question');
  await send(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
});

test('checking again ends when nothing answers and names the source', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'), doc('doc-two'));
  await settled(page.draft);
  vi.useFakeTimers();
  user.isSourceAvailable.mockImplementation(({ id }) =>
    id === 'doc-two' ? new Promise(() => {}) : Promise.resolve(true)
  );
  page.input['recheckSources']();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(
    page.element.notificationService.toast
  ).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/could not be checked.*Notes/)
  );
  expect(
    vi.mocked(page.element.notificationService.toast).mock.calls[0][0]
  ).not.toContain('Plan');
});

test('each unavailable source is named and can be removed with the keyboard', async () => {
  const user = device();
  const page = await user.open();
  await add(
    page,
    doc('doc-one'),
    { tagId: 'tag-one', state: 'finished' },
    { file: pdf(), state: 'finished' }
  );
  delete user.library.docs['doc-one'];
  delete user.library.tags['tag-one'];
  await page.input.sources!.recheck();
  await page.input.updateComplete;
  const notice = () =>
    page.input.querySelector('[data-testid=chat-sources-unavailable]');
  expect(
    [...notice()!.querySelectorAll('li')].map(item => item.textContent)
  ).toEqual([
    expect.stringContaining('Document: Plan'),
    expect.stringContaining('Tag: Urgent'),
  ]);
  button(notice()!, 'Check again').click();
  await vi.waitFor(() =>
    expect(page.input.textContent).toContain('still unavailable')
  );
  const remove = button(notice()!, 'Remove Plan');
  remove.focus();
  remove.click();
  await page.element.updateComplete;
  await page.input.updateComplete;
  await vi.waitFor(() =>
    expect(notice()!.contains(document.activeElement)).toBe(true)
  );
  expect(labels(page)).toEqual(['tag:tag-one', 'file:report.pdf']);
  const all = button(notice()!, 'Remove unavailable sources');
  all.focus();
  all.click();
  await vi.waitFor(() => {
    expect(notice()).toBeNull();
    expect(document.activeElement).toBe(page.input.textarea);
  });
  expect(labels(page)).toEqual(['file:report.pdf']);
});

test('a source chip has a named remove button and says that it is unavailable', async () => {
  const chip = new ChatPanelChip();
  chip.name = 'Plan';
  chip.state = 'failed';
  chip.tooltip = 'Unavailable. Remove it.';
  chip.closeable = true;
  chip.onChipDelete = vi.fn();
  document.body.append(chip);
  await chip.updateComplete;
  button(chip, 'Remove Plan').click();
  expect(chip.onChipDelete).toHaveBeenCalledOnce();
  expect(chip.querySelector('.chip-card-state')?.textContent).toContain(
    'Unavailable'
  );
});

test('many sources are checked a few at a time and only once per view', async () => {
  const user = device();
  const ids = Array.from({ length: 40 }, (_, index) => `many-${index}`);
  for (const id of ids) user.library.docs[id] = id;
  const first = await user.open();
  await settled(first.draft);
  await add(first, ...ids.map(doc));
  await settled(first.draft);
  first.close();
  expect(user.isSourceAvailable).not.toHaveBeenCalled();
  let active = 0;
  let peak = 0;
  user.isSourceAvailable.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    await Promise.resolve();
    active--;
    return true;
  });
  const page = await user.open();
  await vi.waitFor(() =>
    expect(user.isSourceAvailable).toHaveBeenCalledTimes(40)
  );
  expect(user.isSourceAvailable.mock.calls[0]).toContainEqual({ cached: true });
  for (let index = 0; index < 3; index++) {
    page.element.host = {} as AIChatComposer['host'];
    await page.element.updateComplete;
  }
  await settled(page.draft);
  expect(user.isSourceAvailable).toHaveBeenCalledTimes(40);
  await type(page, 'question');
  await send(page);
  expect(user.isSourceAvailable).toHaveBeenCalledTimes(80);
  expect(user.isSourceAvailable.mock.lastCall).not.toContainEqual({
    cached: true,
  });
  expect(peak).toBeLessThanOrEqual(8);
  expect(user.executeAction).toHaveBeenCalledOnce();
});

test('a slow connection has time for every source as long as answers arrive', async () => {
  const user = device();
  const page = await user.open();
  await add(
    page,
    ...Array.from({ length: 24 }, (_, index) => doc(`s${index}`))
  );
  for (let index = 0; index < 24; index++) user.library.docs[`s${index}`] = 's';
  await type(page, 'question');
  await settled(page.draft);
  vi.useFakeTimers();
  user.isSourceAvailable.mockImplementation(
    () => new Promise(resolve => setTimeout(() => resolve(true), 6_000))
  );
  const sending = send(page);
  await vi.advanceTimersByTimeAsync(60_000);
  await sending;
  expect(user.executeAction).toHaveBeenCalledOnce();
});

test('a removed file is not kept after the view was bound again', async () => {
  const user = device();
  const page = await user.open();
  await add(page, { file: pdf(), state: 'finished' });
  await settled(page.draft);
  page.element.host = {} as AIChatComposer['host'];
  await page.element.updateComplete;
  await page.element['removeChip'](page.element.chips[0]);
  await settled(page.draft);
  const sources = page.input.sources!;
  expect(sources.carried?.sources).toEqual([]);
  expect(sources['inherited']?.sources ?? []).toEqual([]);
});

const sent = (user: ReturnType<typeof device>) => {
  const options = user.executeAction.mock.lastCall![1] as {
    scopeSelectors?: { id: string }[];
    attachments?: (File | string)[];
    messageId?: string;
  };
  return {
    docs: (options.scopeSelectors ?? []).map(({ id }) => id),
    files: (options.attachments ?? []).map(file =>
      file instanceof File ? file.name : file
    ),
    messageId: options.messageId,
  };
};
const retryNotice = (page: Page) =>
  page.input.querySelector('[data-testid=chat-retry-sources]');
const retrySources = (page: Page) =>
  [...(retryNotice(page)?.querySelectorAll('li') ?? [])].map(item =>
    item.querySelector('span')?.textContent?.trim()
  );

test('Retry keeps the documents of the question after another selection opened the chat', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  page.element.updateContext({
    docs: ['doc-one'],
    attachments: [{ sourceId: 'blob-one', name: 'scan.pdf' }],
  });
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  page.element.updateContext({ docs: ['doc-two'], attachments: [] });
  await page.element.updateComplete;
  await page.input.updateComplete;
  expect(labels(page)).toEqual(['doc:doc-two']);
  const listed = retrySources(page);
  await retry(page);
  expect(sent(user)).toMatchObject({ docs: ['doc-one'], files: ['blob-one'] });
  expect(listed).toEqual(['Document: Plan', 'File: scan.pdf']);
  await page.input.updateComplete;
  expect(retryNotice(page)).toBeNull();
  // The other selection still belongs to the next question.
  expect(labels(page)).toEqual(['doc:doc-two']);
});

test('Retry keeps the file of the question after the saved draft was loaded again', async () => {
  const user = device();
  const page = await user.open();
  const other = await user.open();
  await settled(page.draft);
  await settled(other.draft);
  await add(
    page,
    doc('doc-one'),
    { tagId: 'tag-one', state: 'finished' },
    { file: pdf(), state: 'finished' }
  );
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await settled(page.draft);
  await other.input['handleDraftAction']('reload');
  while (other.element.chips.length)
    await other.element['removeChip'](other.element.chips[0]);
  await add(other, doc('doc-two'));
  await settled(other.draft);
  await page.input['handleDraftAction']('reload');
  expect(labels(page)).toEqual(['doc:doc-two']);
  await page.input.updateComplete;
  const listed = retrySources(page);
  await retry(page);
  expect(sent(user)).toMatchObject({
    docs: ['doc-one', 'tag-one'],
    files: ['report.pdf'],
  });
  expect(listed).toEqual(['Document: Plan', 'Tag: Urgent', 'File: report.pdf']);
  expect(labels(page)).toEqual(['doc:doc-two']);
});

test('a source of the unanswered question can be removed where Retry lists it', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  page.element.updateContext({ docs: ['doc-one', 'doc-two'] });
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  page.element.updateContext({ docs: [] });
  await page.element.updateComplete;
  delete user.library.docs['doc-one'];
  user.executeAction.mockClear();
  await retry(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  await page.input.updateComplete;
  // Nothing in the composer shows it, so only this list can offer a way out.
  expect(labels(page)).toEqual([]);
  expect(retrySources(page)).toEqual([
    expect.stringMatching(/^Document: .*Unavailable$/),
    'Document: Notes',
  ]);
  const remove = retryNotice(page)!.querySelector('button')!;
  expect(remove.getAttribute('aria-label')).toMatch(/^Remove /);
  remove.focus();
  remove.click();
  await page.input.updateComplete;
  await vi.waitFor(() =>
    expect(retryNotice(page)!.contains(document.activeElement)).toBe(true)
  );
  expect(retrySources(page)).toEqual(['Document: Notes']);
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-two']);
});

test('a source removed by mistake returns to the unanswered question when it is added again', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await page.element['removeChip'](page.element.chips[0]);
  await page.input.updateComplete;
  expect(retrySources(page)).toEqual(['Document: Notes']);
  await add(page, doc('doc-one'));
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-one', 'doc-two']);
});

test('removing every kind of chip takes exactly that source out of the unanswered question', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), { file: pdf(), state: 'finished' });
  page.element.updateContext({
    docs: ['doc-one', 'doc-two'],
    attachments: [
      { sourceId: 'blob-one', name: 'scan.pdf' },
      { sourceId: 'blob-two', name: 'photo.pdf' },
    ],
  });
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  const remove = (name: string, origin?: 'selection') =>
    page.element['removeChip'](
      page.element.chips.find(
        chip =>
          chip.origin === origin &&
          ('sourceId' in chip ? chip.name === name : label(chip) === name)
      )!
    );
  // It is still selected in the other way, so it still belongs to the question.
  await remove('doc:doc-one');
  await remove('doc:doc-two', 'selection');
  await remove('scan.pdf', 'selection');
  await page.input.updateComplete;
  expect(retrySources(page)).toEqual([
    'Document: Plan',
    'File: report.pdf',
    'File: photo.pdf',
  ]);
  await remove('file:report.pdf');
  await retry(page);
  expect(sent(user)).toMatchObject({ docs: ['doc-one'], files: ['blob-two'] });
});

test('changing the composer does not change a reviewed request that failed', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'));
  loseConnection(user);
  await page.input.send('pending', undefined, {
    payload: {
      input: 'pending',
      quote: '',
      markdown: '',
      images: [],
      docs: ['doc-one'],
    },
    signal: new AbortController().signal,
    onAccepted: vi.fn(),
    onBeforeStream: vi.fn(),
    onDelivered: vi.fn(),
  });
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-one']);
});

test('a question the server cannot take back is sent as a new message with the remaining sources', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  page.runtime['options'].request.withdrawMessage = vi
    .fn()
    .mockResolvedValue('unsupported');
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    throw new Error('connection lost');
  });
  await send(page);
  await type(page, 'next question');
  user.executeAction.mockClear();
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().error).toMatchObject({
    type: 'SentSourcesChanged',
  });
  await page.runtime.dispatch({ type: 'retry', messageId: '', asNew: true });
  expect(user.executeAction).toHaveBeenCalledOnce();
  expect(sent(user)).toEqual({
    docs: ['doc-two'],
    files: [],
    messageId: undefined,
  });
  const { messages, status } = page.runtime.getSnapshot();
  expect(status).toBe('success');
  expect(
    messages.filter(({ role }) => role === 'user').map(({ content }) => content)
  ).toEqual(['question', 'question']);
  expect(page.input.textarea.value).toBe('next question');
});

test('a reviewed request the server cannot take back can also be sent as a new message', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  page.runtime['options'].request.withdrawMessage = vi
    .fn()
    .mockResolvedValue('unsupported');
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    throw new Error('connection lost');
  });
  // The inbox only accepts the message it handed over the first time.
  const onBeforeStream = vi.fn();
  const onDelivered = vi.fn();
  await page.input.send('pending', undefined, {
    payload: {
      input: 'pending',
      quote: '',
      markdown: '',
      images: [],
      docs: ['doc-one', 'doc-two'],
    },
    signal: new AbortController().signal,
    onAccepted: vi.fn(),
    onBeforeStream,
    onDelivered,
  });
  await page.input.updateComplete;
  button(
    retryNotice(page)!,
    'Remove Plan from the unanswered question'
  ).click();
  await retry(page);
  expect(page.runtime.getSnapshot().error).toMatchObject({
    type: 'SentSourcesChanged',
  });
  await page.runtime.dispatch({ type: 'retry', messageId: '', asNew: true });
  expect(sent(user)).toMatchObject({ docs: ['doc-two'], messageId: undefined });
  expect(user.executeAction.mock.lastCall![1]).toMatchObject({
    onBeforeStream: undefined,
  });
  expect(page.runtime.getSnapshot().status).toBe('success');
  expect(onDelivered).not.toHaveBeenCalled();
});

test('one check that fails does not hide other unavailable sources', async () => {
  const user = device();
  const page = await user.open();
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  await settled(page.draft);
  user.isSourceAvailable.mockImplementation(async ({ id }) => {
    if (id === 'doc-one') throw new Error('server error');
    await new Promise(resolve => setTimeout(resolve, 5));
    return false;
  });
  await expect(page.input.sources!.recheck()).rejects.toMatchObject({
    sources: [{ kind: 'doc', id: 'doc-one' }],
  });
  expect(failed(page)).toEqual(['doc:doc-two']);
  expect(page.input.sources!.blocking.map(({ name }) => name)).toEqual([
    'Notes',
  ]);
  page.input.sources!.blocking[0].remove();
  expect(labels(page)).toEqual(['doc:doc-one']);
  await add(page, doc('doc-two'));
  await send(page);
  expect(failed(page)).toEqual(['doc:doc-two']);
  expect(user.executeAction).not.toHaveBeenCalled();
});

test('checks that never answer do not hide a source behind them', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(
    page,
    ...Array.from({ length: 8 }, (_, index) => doc(`slow-${index}`)),
    doc('doc-two')
  );
  vi.useFakeTimers();
  user.isSourceAvailable.mockImplementation(({ id }) =>
    id === 'doc-two' ? Promise.resolve(false) : new Promise(() => {})
  );
  const checking = page.input.sources!.recheck();
  const failure = expect(checking).rejects.toThrow('could not be checked');
  await vi.advanceTimersByTimeAsync(30_000);
  await failure;
  expect(failed(page)).toEqual(['doc:doc-two']);
});

test('a check that was replaced by a newer one does not end the newer one', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), doc('doc-two'));
  delete user.library.docs['doc-one'];
  await page.input.sources!.recheck();
  user.isSourceAvailable.mockReturnValue(new Promise(() => {}));
  page.input['recheckSources']();
  // Removing a source ends the announced check, so another one can start.
  page.input['removeSources'](page.input.sources!.removeUnavailable);
  const answer = Promise.withResolvers<boolean>();
  user.isSourceAvailable.mockReturnValue(answer.promise);
  page.input['recheckSources']();
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(page.input['sourceCheckStatus']).toBe('checking');
  answer.resolve(true);
  await vi.waitFor(() =>
    expect(page.input['sourceCheckStatus']).toBe('available')
  );
});

test.each(['restored view', 'unanswered send'])(
  'an answer that arrives late is still shown (%s)',
  async state => {
    const user = device();
    const first = await user.open();
    await add(first, doc('doc-one'));
    await type(first, 'question');
    await settled(first.draft);
    first.close();
    const answer = Promise.withResolvers<boolean>();
    user.isSourceAvailable.mockReturnValueOnce(answer.promise);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = await user.open();
    await vi.waitFor(() =>
      expect(user.isSourceAvailable).toHaveBeenCalledOnce()
    );
    if (state === 'unanswered send') {
      user.isSourceAvailable.mockReturnValue(new Promise(() => {}));
      await vi.waitFor(() =>
        expect(page.input.textarea.value).toBe('question')
      );
      const sending = send(page);
      await vi.advanceTimersByTimeAsync(20_000);
      await sending;
      expect(page.element.notificationService.toast).toHaveBeenCalledWith(
        expect.stringContaining('could not be checked')
      );
    } else await vi.advanceTimersByTimeAsync(20_000);
    expect(failed(page)).toEqual([]);
    answer.resolve(false);
    await vi.waitFor(() => expect(failed(page)).toEqual(['doc:doc-one']));
    expect(user.executeAction).not.toHaveBeenCalled();
  }
);

test('an idle source status takes no space and stays available to screen readers', async () => {
  SourceInput.complete = true;
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'));
  await page.input.updateComplete;
  const status = page.input.querySelector<HTMLElement>(
    '[data-testid=chat-source-status]'
  )!;
  expect(status.getAttribute('role')).toBe('status');
  const isSpaced = () =>
    [status, ...status.querySelectorAll('*')].some(item =>
      item.matches('.chat-draft-notice')
    );
  expect(status.textContent?.trim()).toBe('');
  expect(isSpaced()).toBe(false);
  page.input['recheckSources']();
  await vi.waitFor(() =>
    expect(status.textContent).toContain('available again')
  );
  expect(status.isConnected).toBe(true);
  expect(isSpaced()).toBe(true);
});

test('a draft whose images exceed the export limit names the images it leaves out', async () => {
  const user = device();
  const page = await user.open();
  await type(page, 'important text');
  await settled(page.draft);
  const image = (name: string, size: number) =>
    new File([new Uint8Array(size)], name, { type: 'image/png' });
  // Each of them fits alone. The one that is left out is never encoded.
  page.element.updateContext({
    images: [
      image('one.png', 1024),
      image('two.png', DRAFT_RECOVERY_LIMITS.imageBytes),
    ],
  });
  await page.element.updateComplete;
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  await page.input['handleDraftAction']('export-current');
  expect(create).toHaveBeenCalledOnce();
  const toast = vi.mocked(page.element.notificationService.toast);
  expect(toast).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('two.png')
  );
  expect(toast.mock.calls[0][0]).not.toContain('one.png');
});

const outcome = (
  page: Page,
  result: 'accepted' | 'unsupported' | 'withdrawn'
) => {
  const withdraw = vi.fn().mockResolvedValue(result);
  page.runtime['options'].request.withdrawMessage = withdraw;
  return withdraw;
};
const failAfterCreation = (user: ReturnType<typeof device>) =>
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    throw new Error('provider error');
  });
const removeFromRetry = async (page: Page, name: string) => {
  await page.input.updateComplete;
  button(
    retryNotice(page)!,
    `Remove ${name} from the unanswered question`
  ).click();
  await page.input.updateComplete;
};
const regenerated = (user: ReturnType<typeof device>) =>
  user.executeAction.mock.calls.filter(
    ([, options]) => (options as { retry?: boolean }).retry
  );

test.each(['Retry list', 'composer'])(
  'Retry does not use a source that was removed in the %s after the server accepted the question',
  async place => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    outcome(page, 'accepted');
    await add(page, doc('doc-one'), doc('doc-two'));
    await type(page, 'question');
    failAfterCreation(user);
    await send(page);
    if (place === 'composer')
      await page.element['removeChip'](page.element.chips[0]);
    else await removeFromRetry(page, 'Plan');
    user.executeAction.mockClear();
    await retry(page);
    expect(user.executeAction).not.toHaveBeenCalled();
    expect(page.runtime.getSnapshot().error).toMatchObject({
      type: 'SentSourcesChanged',
    });
    await page.input.updateComplete;
    expect(retrySources(page)).toEqual(['Document: Notes']);
    await page.runtime.dispatch({ type: 'retry', messageId: '', asNew: true });
    expect(user.executeAction).toHaveBeenCalledOnce();
    expect(regenerated(user)).toEqual([]);
    expect(sent(user)).toEqual({
      docs: ['doc-two'],
      files: [],
      messageId: undefined,
    });
    expect(page.runtime.getSnapshot().status).toBe('success');
  }
);

test('an accepted question is answered again only while its sources are the ones it was sent with', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  const withdraw = outcome(page, 'accepted');
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  failAfterCreation(user);
  await send(page);
  user.executeAction.mockClear();
  // The answer fails again before it starts, so the question still waits.
  loseConnection(user);
  await retry(page);
  expect(regenerated(user)).toHaveLength(1);
  await page.input.updateComplete;
  expect(retrySources(page)).toEqual(['Document: Plan', 'Document: Notes']);
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect(user.executeAction).toHaveBeenCalledOnce();
  expect(page.runtime.getSnapshot().status).toBe('error');
  await add(page, doc('doc-one'));
  await retry(page);
  expect(regenerated(user)).toHaveLength(2);
  expect(page.runtime.getSnapshot().status).toBe('success');
  // The server already decided, so it is not asked again.
  expect(withdraw).toHaveBeenCalledOnce();
  await page.input.updateComplete;
  expect(retryNotice(page)).toBeNull();
});

test('a question whose file was exchanged for another one has changed', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  outcome(page, 'accepted');
  const files = [pdf('one', 'one.pdf'), pdf('two', 'two.pdf')];
  await add(page, ...files.map(file => ({ file, state: 'finished' }) as const));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await page.element['removeChip'](page.element.chips[0]);
  failAfterCreation(user);
  await retry(page);
  expect(sent(user).files).toEqual(['two.pdf']);
  await page.element['removeChip'](page.element.chips[0]);
  await add(page, { file: files[0], state: 'finished' });
  user.executeAction.mockClear();
  await retry(page);
  expect(user.executeAction).not.toHaveBeenCalled();
  expect(page.runtime.getSnapshot().error).toMatchObject({
    type: 'SentSourcesChanged',
  });
});

test.each([false, true])(
  'a source added again while Retry checks the others is checked too (available: %s)',
  async available => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    await add(page, doc('doc-one'), doc('doc-two'));
    await type(page, 'question');
    loseConnection(user);
    await send(page);
    await page.element['removeChip'](page.element.chips[0]);
    const slow = Promise.withResolvers<boolean>();
    user.executeAction.mockClear();
    user.isSourceAvailable.mockClear();
    user.isSourceAvailable.mockImplementation(async ({ id }) =>
      id === 'doc-two' ? slow.promise : available
    );
    const retrying = retry(page);
    await vi.waitFor(() => expect(user.isSourceAvailable).toHaveBeenCalled());
    await add(page, doc('doc-one'));
    slow.resolve(true);
    await retrying;
    if (available) expect(sent(user).docs).toEqual(['doc-one', 'doc-two']);
    else {
      expect(user.executeAction).not.toHaveBeenCalled();
      expect(failed(page)).toEqual(['doc:doc-one']);
    }
    expect(page.runtime.getSnapshot().status).toBe(
      available ? 'success' : 'error'
    );
  }
);

test.each(['first attempt', 'Retry'])(
  'a source removed while the documents are prepared is not sent (%s)',
  async attempt => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    await add(page, doc('doc-one'), doc('doc-two'));
    await type(page, 'question');
    if (attempt === 'Retry') {
      loseConnection(user);
      await send(page);
      user.executeAction.mockClear();
    }
    user.waitForSelectedSources.mockImplementationOnce(async () => {
      await page.element['removeChip'](page.element.chips[0]);
    });
    await (attempt === 'Retry' ? retry(page) : send(page));
    expect(user.executeAction).toHaveBeenCalledOnce();
    expect(sent(user).docs).toEqual(['doc-two']);
  }
);

test('what was removed only from the Retry list stays selected and saved', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), { file: pdf(), state: 'finished' });
  page.element.updateContext({
    docs: ['context-one', 'context-two'],
    attachments: [
      { sourceId: 'blob-one', name: 'scan.pdf' },
      { sourceId: 'blob-two', name: 'photo.pdf' },
    ],
  });
  user.library.docs['context-one'] = 'First';
  user.library.docs['context-two'] = 'Second';
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await removeFromRetry(page, 'report.pdf');
  await removeFromRetry(page, 'Second');
  await removeFromRetry(page, 'photo.pdf');
  await retry(page);
  expect(sent(user)).toMatchObject({
    docs: ['doc-one', 'context-one'],
    files: ['blob-one'],
  });
  await page.element.updateComplete;
  await settled(page.draft);
  expect(labels(page)).toEqual(['file:report.pdf', 'doc:context-two', 'other']);
  expect(page.element.chatContextValue.attachments).toEqual([
    { sourceId: 'blob-two', name: 'photo.pdf' },
  ]);
  const { sources } = await page.draft.getDraft();
  expect(sources?.map(({ name }) => name)).toEqual(['report.pdf']);
  // It is part of the next question.
  await type(page, 'next question');
  await send(page);
  expect(sent(user)).toMatchObject({
    docs: ['context-two'],
    files: ['report.pdf', 'blob-two'],
  });
  await page.element.updateComplete;
  expect(labels(page)).toEqual([]);
});

const savedNames = async (page: Page) => {
  await settled(page.draft);
  return ((await page.draft.getDraft()).sources ?? []).map(({ name }) => name);
};
/** The next question must not get anything the last one was sent with. */
const expectNothingLeft = async (
  user: ReturnType<typeof device>,
  page: Page
) => {
  await page.element.updateComplete;
  expect(page.runtime.getSnapshot().status).toBe('success');
  expect(labels(page)).toEqual([]);
  expect(await savedNames(page)).toEqual([]);
  await type(page, 'unrelated question');
  await send(page);
  expect(sent(user)).toMatchObject({ docs: [], files: [] });
};
const interruptAnswer = (user: ReturnType<typeof device>) =>
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      throw new Error('interrupted');
    })();
  });

test.each(['before it started', 'after it started'])(
  'Retry of an answer that failed %s takes the sent sources out of the composer',
  async moment => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    outcome(page, 'accepted');
    await add(page, doc('doc-one'), { file: pdf(), state: 'finished' });
    await type(page, 'question');
    if (moment === 'before it started') failAfterCreation(user);
    else interruptAnswer(user);
    await send(page);
    expect(labels(page)).toEqual(['doc:doc-one', 'file:report.pdf']);
    // Selected while the question waits, so it is for the next one.
    await add(page, doc('doc-two'));
    await retry(page);
    expect(regenerated(user)).toHaveLength(1);
    expect(labels(page)).toEqual(['doc:doc-two']);
    expect(await savedNames(page)).toEqual(['Notes']);
    await page.element['removeChip'](page.element.chips[0]);
    await expectNothingLeft(user, page);
  }
);

const errorAction = async (page: Page) => {
  const target = document.createElement('div');
  document.body.append(target);
  const { error, status } = page.runtime.getSnapshot();
  if (status !== 'error') return;
  const retried = vi.fn(async (asNew = false) => {
    await page.runtime.dispatch({ type: 'retry', messageId: '', asNew });
  });
  render(
    AIChatErrorRenderer(error as AIError, undefined, asNew => {
      retried(asNew).catch(() => {});
    }),
    target
  );
  const wrapper = target.querySelector<AIErrorWrapper>('ai-error-wrapper')!;
  await wrapper.updateComplete;
  const action = wrapper.shadowRoot!.querySelector<HTMLButtonElement>(
    '[data-testid="ai-error-action-button"]'
  )!;
  return {
    name: action.textContent?.trim(),
    click: async () => {
      action.click();
      await retried.mock.results[0].value;
    },
  };
};
const userMessages = (page: Page) =>
  page.runtime
    .getSnapshot()
    .messages.filter(({ role }) => role === 'user')
    .map(({ content }) => content);

test.each(['accepted', 'unsupported'] as const)(
  'Retry is offered again when the sources match those of the %s question again',
  async result => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    outcome(page, result);
    await add(page, doc('doc-one'), doc('doc-two'));
    await type(page, 'question');
    failAfterCreation(user);
    await send(page);
    await page.element['removeChip'](page.element.chips[0]);
    await retry(page);
    expect((await errorAction(page))?.name).toBe('Send as new message');
    await add(page, doc('doc-one'));
    expect(page.runtime.getSnapshot().error?.message).toBe('provider error');
    // The server still has other sources than these.
    await page.element['removeChip'](page.element.chips[0]);
    await retry(page);
    expect((await errorAction(page))?.name).toBe('Send as new message');
    await add(page, doc('doc-two'));
    const action = await errorAction(page);
    expect(action?.name).toBe('Retry');
    await action?.click();
    expect(userMessages(page)).toEqual(['question']);
    await expectNothingLeft(user, page);
  }
);

test('Retry is offered again when a source the question was sent without is removed again', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  outcome(page, 'accepted');
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await page.element['removeChip'](page.element.chips[0]);
  failAfterCreation(user);
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-two']);
  await add(page, doc('doc-one'));
  await retry(page);
  expect((await errorAction(page))?.name).toBe('Send as new message');
  await removeFromRetry(page, 'Plan');
  const action = await errorAction(page);
  expect(action?.name).toBe('Retry');
  await action?.click();
  expect(regenerated(user)).toHaveLength(1);
  // It was not sent, so it is still there for the next question.
  expect(labels(page)).toEqual(['doc:doc-one']);
});

test('a refused Retry of a stopped question leaves no error once the sources match again', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  outcome(page, 'accepted');
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  const created = Promise.withResolvers<void>();
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    created.resolve();
    return new Promise<never>(() => {});
  });
  send(page).catch(() => {});
  await created.promise;
  await page.runtime.dispatch({ type: 'stop' });
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect((await errorAction(page))?.name).toBe('Send as new message');
  await add(page, doc('doc-one'));
  expect(page.runtime.getSnapshot()).toMatchObject({
    status: 'success',
    error: null,
  });
  await retry(page);
  await expectNothingLeft(user, page);
});

test.each([
  ['Retry', 'documents'],
  ['Retry', 'attachments'],
  ['first attempt', 'documents'],
  ['first attempt', 'attachments'],
])(
  'removing one of the selected context sources before the %s keeps none of the sent %s',
  async (attempt, kind) => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    page.element.updateContext({
      docs: ['doc-one', 'doc-two'],
      attachments: [
        { sourceId: 'blob-one', name: 'scan.pdf' },
        { sourceId: 'blob-two', name: 'photo.pdf' },
      ],
    });
    await page.element.updateComplete;
    await type(page, 'question');
    const remove = () =>
      page.element['removeChip'](
        page.element.chips.find(chip =>
          kind === 'documents'
            ? 'docId' in chip && chip.docId === 'doc-one'
            : 'sourceId' in chip && chip.sourceId === 'blob-one'
        )!
      );
    if (attempt === 'Retry') {
      loseConnection(user);
      await send(page);
      await remove();
      await retry(page);
    } else {
      user.waitForSelectedSources.mockImplementationOnce(remove);
      await send(page);
    }
    expect(sent(user)).toMatchObject(
      kind === 'documents'
        ? { docs: ['doc-two'], files: ['blob-one', 'blob-two'] }
        : { docs: ['doc-one', 'doc-two'], files: ['blob-two'] }
    );
    expect(page.element.chatContextValue).toMatchObject({
      docs: [],
      attachments: [],
    });
    await expectNothingLeft(user, page);
  }
);

test.each(['Retry', 'sources are checked', 'documents are prepared'])(
  'a source removed and added again before %s leaves the composer once it was sent',
  async moment => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    const file = pdf();
    // One of them was selected in another way than it is added again.
    page.element.updateContext({ docs: ['doc-two'] });
    await page.element.updateComplete;
    await add(page, doc('doc-one'), { file, state: 'finished' });
    await type(page, 'question');
    const exchange = async () => {
      while (page.element.chips.length)
        await page.element['removeChip'](page.element.chips[0]);
      await add(
        page,
        { file, state: 'finished' },
        doc('doc-one'),
        doc('doc-two')
      );
    };
    if (moment === 'Retry') {
      loseConnection(user);
      await send(page);
      await exchange();
      await retry(page);
    } else {
      if (moment === 'documents are prepared')
        user.waitForSelectedSources.mockImplementationOnce(exchange);
      else
        user.isSourceAvailable.mockImplementationOnce(async () => {
          await exchange();
          return true;
        });
      await send(page);
    }
    expect(sent(user)).toMatchObject({
      docs: ['doc-one', 'doc-two'],
      files: ['report.pdf'],
    });
    await expectNothingLeft(user, page);
  }
);

test('a sent source that was added again leaves the draft as soon as the server has the message', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await page.element['removeChip'](page.element.chips[0]);
  await add(page, doc('doc-one'));
  const answering = Promise.withResolvers<void>();
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      await answering.promise;
    })();
  });
  const retrying = retry(page);
  await vi.waitFor(() =>
    expect(page.runtime.getSnapshot().status).toBe('transmitting')
  );
  await vi.waitFor(async () => expect(await savedNames(page)).toEqual([]));
  // The answer has started, so from here on it is for the next question.
  await page.element['removeChip'](page.element.chips[0]);
  await add(page, doc('doc-one'));
  answering.resolve();
  await retrying;
  expect(labels(page)).toEqual(['doc:doc-one']);
  expect(await savedNames(page)).toEqual(['Plan']);
});

test('a source added back too late to be sent stays for the next question', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-one'), doc('doc-two'));
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  await page.element['removeChip'](page.element.chips[0]);
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    options.onMessageCreated?.('message');
    await add(page, doc('doc-one'));
    return (async function* () {
      yield 'answer';
    })();
  });
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-two']);
  expect(labels(page)).toEqual(['doc:doc-one']);
  expect(await savedNames(page)).toEqual(['Plan']);
});

/** Like `answer`, but the page can be closed before the answer is complete. */
const holdAnswer = (user: ReturnType<typeof device>) => {
  const answering = Promise.withResolvers<void>();
  user.executeAction.mockImplementationOnce(async (_action, options) => {
    // Like the real request, this only reports a message that it created.
    const { retry, messageId } = options as {
      retry?: boolean;
      messageId?: string;
    };
    if (!retry && !messageId) options.onMessageCreated?.('message');
    return (async function* () {
      yield 'partial';
      await answering.promise;
    })();
  });
  return answering;
};

test.each([
  ['accepted', 'before it started', false],
  ['accepted', 'after it started', false],
  ['withdrawn', 'before it started', false],
  ['unsupported', 'before it started', false],
  ['unsupported', 'before it started', true],
] as const)(
  'closing the page while a question is answered again keeps none of its sources (%s, failed %s, as new: %s)',
  async (result, moment, asNew) => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    outcome(page, result);
    await add(page, doc('doc-one'), { file: pdf(), state: 'finished' });
    await type(page, 'question');
    if (moment === 'before it started') failAfterCreation(user);
    else interruptAnswer(user);
    await send(page);
    expect(await savedNames(page)).toEqual(['Plan', 'report.pdf']);
    await add(page, doc('doc-two'));
    const answering = holdAnswer(user);
    const retrying = page.runtime.dispatch({
      type: 'retry',
      messageId: '',
      asNew,
    });
    await vi.waitFor(() =>
      expect(page.runtime.getSnapshot().status).toBe('transmitting')
    );
    // What was selected for the next question stays.
    expect(await savedNames(page)).toEqual(['Notes']);
    page.close();
    answering.resolve();
    await retrying;
    const next = await user.open();
    await vi.waitFor(() => expect(labels(next)).toEqual(['doc:doc-two']));
    await next.element['removeChip'](next.element.chips[0]);
    await type(next, 'unrelated question');
    await send(next);
    expect(sent(user)).toMatchObject({ docs: [], files: [] });
  }
);

test('sources of a question that is answered again are saved until the server has it', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  const deciding = Promise.withResolvers<string>();
  outcome(page, 'withdrawn').mockReturnValue(deciding.promise);
  await add(page, doc('doc-one'));
  await type(page, 'question');
  failAfterCreation(user);
  await send(page);
  const retrying = retry(page);
  expect(page.runtime.getSnapshot().status).toBe('loading');
  expect(await savedNames(page)).toEqual(['Plan']);
  loseConnection(user);
  deciding.resolve('withdrawn');
  await retrying;
  expect(page.runtime.getSnapshot().status).toBe('error');
  expect(await savedNames(page)).toEqual(['Plan']);
  // The answer stops again, so the sources are still selected and saved.
  interruptAnswer(user);
  await retry(page);
  expect(labels(page)).toEqual(['doc:doc-one']);
  expect(await savedNames(page)).toEqual(['Plan']);
});

test.each(['withdrawn', 'accepted', 'unsupported'] as const)(
  'a source added for the next question and removed again stays in the unanswered one (%s)',
  async result => {
    const user = device();
    const page = await user.open();
    await settled(page.draft);
    outcome(page, result);
    page.element.updateContext({
      docs: ['doc-one', 'doc-two'],
      attachments: [{ sourceId: 'blob-one', name: 'scan.pdf' }],
    });
    await page.element.updateComplete;
    await type(page, 'question');
    failAfterCreation(user);
    await send(page);
    await page.element.updateComplete;
    expect(labels(page)).toEqual([]);
    const question = ['Document: Plan', 'Document: Notes', 'File: scan.pdf'];
    const removeAll = async () => {
      while (page.element.chips.length)
        await page.element['removeChip'](page.element.chips[0]);
      await page.input.updateComplete;
    };
    await add(page, doc('doc-one'));
    await removeAll();
    expect(retrySources(page)).toEqual(question);
    // The same for another selection that has the same sources.
    page.element.updateContext({
      docs: ['doc-one'],
      attachments: [{ sourceId: 'blob-one', name: 'scan.pdf' }],
    });
    await page.element.updateComplete;
    await removeAll();
    expect(retrySources(page)).toEqual(question);
    // Also where the composer names what cannot be used.
    delete user.library.docs['doc-one'];
    await add(page, doc('doc-one'));
    page.input.sources!.markUnavailable([{ kind: 'doc', id: 'doc-one' }]);
    page.input.sources!.removeUnavailable();
    user.library.docs['doc-one'] = 'Plan';
    await page.input.updateComplete;
    expect(labels(page)).toEqual([]);
    expect(retrySources(page)).toEqual(question);
    user.executeAction.mockClear();
    await retry(page);
    expect(page.runtime.getSnapshot()).toMatchObject({
      status: 'success',
      error: null,
    });
    expect(user.executeAction).toHaveBeenCalledOnce();
    if (result === 'accepted') expect(regenerated(user)).toHaveLength(1);
    else
      expect(sent(user)).toMatchObject({
        docs: ['doc-one', 'doc-two'],
        files: ['blob-one'],
      });
  }
);

test('removing a source of another selection does not change a question that was never received', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  await add(page, doc('doc-two'));
  page.element.updateContext({ docs: ['doc-one'] });
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  page.element.updateContext({ docs: ['doc-one', 'doc-two'] });
  await page.element.updateComplete;
  const remove = (name: string, origin?: 'selection') =>
    page.element['removeChip'](
      page.element.chips.find(
        chip => chip.origin === origin && label(chip) === name
      )!
    );
  await remove('doc:doc-one', 'selection');
  await page.input.updateComplete;
  expect(retrySources(page)).toEqual(['Document: Notes', 'Document: Plan']);
  // This chip is the one the question was sent with.
  await remove('doc:doc-two');
  await page.input.updateComplete;
  expect(retrySources(page)).toEqual(['Document: Plan']);
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-one']);
  expect(labels(page)).toEqual(['doc:doc-two']);
});

test('a context document removed after the view was bound again leaves the unanswered question', async () => {
  const user = device();
  const page = await user.open();
  await settled(page.draft);
  page.element.updateContext({ docs: ['doc-one', 'doc-two'] });
  await page.element.updateComplete;
  await type(page, 'question');
  loseConnection(user);
  await send(page);
  page.element.host = {} as AIChatComposer['host'];
  await page.element.updateComplete;
  await page.element['removeChip'](page.element.chips[0]);
  await retry(page);
  expect(sent(user).docs).toEqual(['doc-two']);
});
