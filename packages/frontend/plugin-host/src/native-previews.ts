import { z } from 'zod';

import type { AccessContext } from './access-session';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import { previewSession } from './native-preview-access';
import { previewRecords } from './native-preview-record';
import {
  capturePreview,
  type PreviewTarget,
  previewTarget,
} from './native-preview-target';
import { readNote } from './note-reader';
import { outlineIndex } from './outline-index';
import { liveReferences, type ReferenceData } from './record-references-live';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const stale = () => new PluginError('stale', 'Preview target changed');
const unavailable = () => new PluginError('unavailable', 'Preview unavailable');

export function nativePreviewsAPI(context: AccessContext, data: ReferenceData) {
  const {
    entry,
    host: { binding },
  } = context;
  const records = previewRecords(context);
  return {
    registerRecord: records.registerRecord,
    async open(
      workspace: WorkspaceInfo,
      raw: PreviewTarget,
      input: z.infer<typeof options> = {}
    ) {
      context.check('workbench.navigate');
      const target = parse<PreviewTarget>(previewTarget, raw);
      const ws = { id: workspace?.id };
      if (target.kind !== 'structured') checkId(ws, target.docId);
      const { signal: caller } = parse(options, input);
      caller?.throwIfAborted();
      const provider =
        target.kind === 'record' ? records.get(target.key) : undefined;
      const id = crypto.randomUUID();
      const request = previewSession(
        context,
        ws,
        target.kind === 'structured' ? undefined : target.docId,
        caller,
        provider?.signal
      );
      const { session, track, end } = request;
      const { signal } = session;
      const timeout = setTimeout(
        () =>
          end('expired', new PluginError('timeout', 'Preview did not open')),
        20000
      );
      try {
        const bind = binding.preview;
        const origin = binding.workbench;
        if (!bind || !origin) throw unavailable();
        const pane = origin();
        const surface = bind();
        const changed = () => end('changed', stale());
        track(pane.watch(changed));
        const check = () => {
          request.check();
          if (binding.preview !== bind || binding.workbench !== origin)
            throw stale();
          pane.check();
        };
        if (binding.waitForNavigation)
          await awaitTables(signal, binding.waitForNavigation);
        check();
        await request.watch();
        if (target.kind === 'structured') {
          const live = await liveReferences(context, data, ws, signal, () =>
            end('expired', stale())
          );
          track(surface.watch(end));
          const { version, ...card } = await live.read(target);
          const verify = () => {
            check();
            live.check();
          };
          verify();
          const mounted = await surface.open({
            id,
            target,
            card,
            owner: entry.manifest.name,
            check: verify,
            signal,
          });
          await live.read(target, version);
          mounted();
          verify();
          live.watch([{ reference: target, version }]);
        } else
          await readNote(context, session, ws, target.docId, async note => {
            const { docId } = target;
            await request.authorize(note);
            check();
            track(surface.watch(end));
            const bound = binding.bindDocument(ws, docId, entry.lifetime);
            if (!bound || bound.document.spaceDoc !== note.body) throw stale();
            // A record card has no editor to hold its source in memory. Keep
            // this single note open for all three kinds until dismissal.
            track(bound.use());
            const source = capturePreview(note, target, entry.manifest.id);
            const verify = () => {
              check();
              source.check();
            };
            const inspect = () => {
              try {
                source.check();
              } catch {
                changed();
              }
            };
            note.body.on('afterTransaction', inspect);
            track(() => note.body.off('afterTransaction', inspect));
            verify();
            const card =
              provider && (await provider.render(source.record(), signal));
            if (provider) await request.authorize(note);
            verify();
            const row =
              target.kind === 'block'
                ? outlineIndex(note.body, target.blockId).target
                : undefined;
            if (target.kind === 'block' && !row) throw unavailable();
            const mounted = await surface.open({
              id,
              target,
              owner: entry.manifest.name,
              note,
              card,
              row,
              check: verify,
              signal,
            });
            await request.authorize(note);
            mounted();
            verify();
          });
        check();
        return {
          id,
          closed: request.closed,
          close: () => end('cancelled'),
        };
      } catch (error) {
        const failure = signal.aborted ? signal.reason : error;
        end('expired');
        caller?.throwIfAborted();
        if (failure instanceof PluginError) throw failure;
        throw unavailable();
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
