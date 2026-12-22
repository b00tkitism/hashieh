import { useLiveData, useService } from '@toeverything/infra';
import { useMemo } from 'react';

import { AIDraftService } from '../services/ai-draft';

export function useAIDraft(workspaceId: string, docId?: string) {
  const service = useService(AIDraftService);
  const owner = useLiveData(service.owner$);
  return useMemo(
    () => service.createDraft(workspaceId, docId, owner.accountId),
    [service, workspaceId, docId, owner]
  );
}
