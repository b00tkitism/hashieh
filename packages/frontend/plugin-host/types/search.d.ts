export function addPluginContent(
  workspace: string,
  docId: string,
  blocks: {
    get(field: 'blockId' | 'blob'): string | string[] | undefined;
    insert(field: 'content', value: string): void;
  }[]
): Promise<void>;
