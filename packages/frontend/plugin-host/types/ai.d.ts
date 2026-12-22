export interface PluginAIIdentity {
  account: string;
  workspaceId: string;
  docId: string;
  sessionId: string;
  clientId: string;
  editorStateId: string;
}

export interface PluginAIBridge {
  accountId(): string | undefined;
  list(identity: PluginAIIdentity): unknown[];
  invoke(identity: PluginAIIdentity & {
    requestId: string;
    signal: AbortSignal;
    current(): boolean;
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
