export interface PluginAIIdentity {
  account: string;
  workspaceId: string;
  docId: string;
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

export interface PluginAIBridge {
  accountId(): string | undefined;
  /** Tools of plugins that have not started have no `outputSchema`. */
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
  }, id: string, revision: string, args: unknown): Promise<unknown>;
  subscribe(listener: () => void): () => void;
  proposal(id: string): {
    id: string;
    status: 'pending' | 'reviewing' | 'applying' | 'applied' | 'rejected' | 'stale' | 'expired' | 'failed';
    owner: { id: string; name: string; version: string };
    summary: string;
    document: { id: string; title: string };
    expiresAt: number;
  } | undefined;
  review(id: string): void;
  cancel(clientId: string, sessionId: string): void;
}

export function getPluginAI(): PluginAIBridge | undefined;
