import { Readable } from 'node:stream';

import type { Request } from 'express';

import { OneMB, readBufferWithLimit } from '../../base';
import type { PromptTools } from './providers/types';
import type { ToolsConfig } from './types';

export const MAX_EMBEDDABLE_SIZE = 50 * OneMB;

export function readStream(
  readable: Readable,
  maxSize = MAX_EMBEDDABLE_SIZE
): Promise<Buffer> {
  return readBufferWithLimit(readable, maxSize);
}

type RequestClosedCallback = (isAborted: boolean) => void;
type SignalReturnType = {
  signal: AbortSignal;
  onConnectionClosed: (cb: RequestClosedCallback) => void;
};

export function getSignal(req: Request): SignalReturnType {
  const controller = new AbortController();

  let hasEnded = req.socket.readableEnded;
  let callback: RequestClosedCallback | undefined = undefined;

  const onSocketEnd = () => {
    hasEnded = true;
  };
  const onSocketClose = (hadError: boolean) => {
    req.socket.off('end', onSocketEnd);
    req.socket.off('close', onSocketClose);
    // NOTE: the connection is considered abnormally interrupted:
    // 1. there is an error when the socket is closed.
    // 2. the connection is closed directly without going through the normal end process (the client disconnects actively).
    const aborted = hadError || !hasEnded;
    if (aborted) {
      controller.abort();
    }

    callback?.(aborted);
  };

  // NOTE: a socket that has already closed reports nothing here on purpose. The
  // caller has done nothing yet, and a chat that it stores and charges from now
  // on must also be answered. Check `req.socket.destroyed` to do nothing instead.
  req.socket.on('end', onSocketEnd);
  req.socket.on('close', onSocketClose);

  return {
    signal: controller.signal,
    onConnectionClosed: cb => {
      callback = cb;
    },
  };
}

/**
 * Aborts when the connection closes in any way, also if it had closed before
 * the handler started. For an answer that nobody can read later.
 */
export function getReaderSignal(req: Request): AbortSignal {
  const closed = new AbortController();
  if (req.socket.destroyed) closed.abort();
  getSignal(req).onConnectionClosed(() => closed.abort());
  return closed.signal;
}

export function getTools(
  tools?: PromptTools | null,
  toolsConfig?: ToolsConfig
) {
  if (toolsConfig?.enabled === false) {
    return [];
  }
  if (!tools || !toolsConfig) {
    return tools;
  }
  let result: PromptTools = tools;
  (Object.keys(toolsConfig) as Array<keyof ToolsConfig>).forEach(key => {
    const value = toolsConfig[key];
    switch (key) {
      case 'searchWorkspace':
        if (value === false) {
          result = result.filter(tool => {
            return tool !== 'docSearch';
          });
        }
        break;
      case 'readingDocs':
        if (value === false) {
          result = result.filter(tool => {
            return ![
              'docRead',
              'docCanvasRead',
              'frontendGetEditorState',
              'frontendReadSelection',
              'frontendReadNodes',
              'frontendSnapshotDocument',
              'frontendListPluginTools',
              'frontendInvokePluginTool',
            ].includes(tool);
          });
        }
        break;
    }
  });
  return result;
}
