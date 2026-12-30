import type { LinkPreviewData } from '@blocksuite/affine-model';

export const emptyPreview: LinkPreviewData = {
  title: null,
  description: null,
  icon: null,
  image: null,
};

/** The same native bookmark may be retargeted while a preview is pending.
 * Even a cached response can outlive its request and ignore cancellation. */
export function bookmarkPreview({
  url,
  readonly,
  query,
  write,
  local,
  status,
}: {
  url: () => string;
  readonly: () => boolean;
  query: (
    url: string,
    signal: AbortSignal
  ) => Promise<Partial<LinkPreviewData>>;
  write: (data: LinkPreviewData) => void;
  local: (data: LinkPreviewData) => void;
  status: (loading: boolean, error: boolean) => void;
}) {
  let pending: AbortController | undefined;

  function clear() {
    pending?.abort();
    pending = undefined;
    local(emptyPreview);
    status(false, false);
  }

  async function refresh() {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    const source = url();
    const localOnly = readonly();
    const current = () => controller === pending && source === url();
    local(emptyPreview);
    status(true, false);
    let error = false;
    try {
      const result = await query(source, controller.signal);
      if (!current()) return;
      const data = {
        title: result.title ?? null,
        description: result.description ?? null,
        icon: result.icon ?? null,
        image: result.image ?? null,
      };
      error = !Object.values(data).some(Boolean);
      if (localOnly || readonly()) local(data);
      else write(data);
    } catch (cause) {
      if (!current() || (cause instanceof Error && cause.name === 'AbortError'))
        return;
      error = true;
      throw cause;
    } finally {
      if (pending === controller) {
        pending = undefined;
        status(false, error);
      }
    }
  }

  return { refresh, clear };
}
