export interface PluginAIIdentity {
  account: string;
  workspaceId: string;
  /** Missing on the page of the chat itself, which has no note. */
  docId?: string;
  sessionId: string;
  clientId: string;
  editorStateId: string;
}

/**
 * What must stay as it was when the model made its request. `session` is the
 * account, document and chat. `document` adds the blocks, `selection` adds what
 * is selected, and `editor` adds everything, also the viewport and focus.
 */
export type PluginAIScope = 'session' | 'document' | 'selection' | 'editor';

export type PluginAIOutcome = 'applied' | 'undone' | 'rejected' | 'stale' | 'expired' | 'failed';

export interface PluginAIProposal {
  id: string;
  status: 'pending' | 'reviewing' | 'applying' | PluginAIOutcome;
  owner: { id: string; name: string; version: string };
  summary: string;
  /** It changes no document. The plugin does something when confirmed. */
  isAction?: boolean;
  /** Missing if it is about several documents, or about none. */
  document?: { id: string; title: string };
  expiresAt: number;
  /** Why it still waits although the user has agreed, or what is not done. */
  notice?: 'offline' | 'timeout' | 'undo-failed' | 'incomplete';
}

/** Written by a plugin. `renderMarkdown` and `openDoc` make it harmless. */
export interface PluginAIDisplay {
  title?: string;
  markdown?: string;
  links?: { docId: string; blockId?: string; label: string }[];
}

/** A single captured composer. Its content never crosses this boundary. */
export interface PluginAIComposer {
  workspaceId: string;
  docId?: string;
  signal: AbortSignal;
  isCurrent(): boolean;
  append(kind: 'context'|'action', text: string): boolean;
}

export interface PluginAIBridge {
  hasInterface?(workspaceId: string): boolean;
  openInterface?(target: PluginAIComposer): Promise<void>;
  accountId(): string | undefined;
  /**
   * With a tool of the host that describes the installed plugins, also if none
   * runs. Tools of plugins that have not started have no `outputSchema`.
   */
  list(identity: PluginAIIdentity): unknown[];
  /**
   * Rejects with an error named "AIError". Its code is one of the SDK's
   * AIErrorCode and its message holds nothing private, so chat may see both.
   */
  invoke(identity: PluginAIIdentity & {
    requestId: string;
    signal: AbortSignal;
    /** Without an argument, the strictest scope. */
    current(scope?: PluginAIScope): boolean;
    /** Gets what the user should see beside the result. */
    show?(display: PluginAIDisplay): void;
  }, id: string, revision: string, args: unknown): Promise<unknown>;
  subscribe(listener: () => void): () => void;
  /**
   * Fills the element. No HTML of the text gets in, and links only lead to web
   * pages and notes. Shows the text as it is if no plugin can run.
   */
  renderMarkdown(element: Element, markdown: string): { dispose(): void };
  openDoc(docId: string, blockId?: string): void;
  /**
   * After a reload only the outcome is left. It is `unknown` for a proposal
   * that another device or account made, or whose outcome was never known.
   */
  proposal(id: string): PluginAIProposal | { id: string; status: PluginAIOutcome | 'unknown' };
  /** The last proposals of a chat and what became of them. The newest last. */
  outcomes(sessionId: string): { id: string; status: PluginAIProposal['status'] }[];
  review(id: string): void;
  /** The user leaves the chat, and with it all proposals that are still open. */
  endSession(sessionId: string): void;
}

/** Works without plugins too. Then it only tells chat that there are none. */
export function getPluginAI(): PluginAIBridge;
