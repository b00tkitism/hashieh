import { affineWorkspace } from './affine-workspace';
import type { Options, SearchHit } from './plugin';
import type { WorkspaceBinding } from './workspace';

export function documentSearch(
  binding: WorkspaceBinding
): NonNullable<Options['search']> {
  return async (ws, text, options) => {
    const [{ DocsSearchService }, { firstValueFrom }] = await Promise.all([
      import('../../core/src/modules/docs-search'),
      import('rxjs'),
    ]);
    const workspace = affineWorkspace(binding.require(ws));
    const prefer =
      (options as { prefer?: string } | undefined)?.prefer === 'remote'
        ? 'remote'
        : 'local';
    const results: SearchHit[] = await firstValueFrom(
      workspace.scope.get(DocsSearchService).search$(text, prefer)
    );
    return JSON.parse(JSON.stringify(results));
  };
}
