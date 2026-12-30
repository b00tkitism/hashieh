import { I18n } from '@affine/i18n';

import type {
  BackupArchive,
  BackupPage,
  BackupRequest,
  SelectedBackup,
} from './desktop-backup-adapter';
import { currentLanguage } from './i18n';
import { Lifetime } from './lifetime';
import { type DecisionField, ui } from './ui';

type Review = {
  owner: { name: string; id: string };
  signal: AbortSignal;
};
const safe = (text: string) => text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
const bytes = (size: number) =>
  new Intl.NumberFormat(currentLanguage(), {
    style: 'unit',
    unit: 'byte',
    unitDisplay: 'short',
  }).format(size);
const summary = (item: BackupArchive) => {
  const date = new Intl.DateTimeFormat(currentLanguage(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(item.modified);
  return [safe(item.name), date, bytes(item.size)].filter(Boolean).join(' · ');
};

function button(label: string, press: () => void) {
  const item = document.createElement('button');
  item.className = 'ext-button';
  item.textContent = label;
  item.type = 'button';
  item.style.minHeight = '44px';
  item.onclick = event => {
    if (
      event.isTrusted &&
      !item.disabled &&
      item.isConnected &&
      item.closest('dialog[open]')
    )
      press();
  };
  return item;
}

async function choose(
  { owner, signal }: Review,
  read: (offset: number) => Promise<BackupPage>
) {
  const lifetime = new Lifetime();
  try {
    return await new Promise<BackupArchive | null>(resolve => {
      const shown = ui(lifetime).openPanel(
        I18n['com.affine.plugins.backup-choose'](),
        (body, panel) => {
          body.style.cssText =
            'display:flex;flex-direction:column;gap:12px;overflow:auto;overflow-wrap:anywhere';
          const title = document.createElement('bdi');
          title.textContent = safe(owner.name) + ' · ' + owner.id;
          const status = document.createElement('p');
          status.setAttribute('role', 'status');
          const items = document.createElement('div');
          items.style.cssText =
            'display:grid;gap:8px;overflow:auto;overscroll-behavior:contain';
          const footer = document.createElement('div');
          footer.className = 'ext-footer';
          footer.style.flexWrap = 'wrap';
          let offset = 0;
          const previous = button(
            I18n['com.affine.plugins.workspace-previous'](),
            () => {
              show(offset - 12).catch(panel.dispose);
            }
          );
          const next = button(
            I18n['com.affine.plugins.workspace-next'](),
            () => {
              show(offset + 12).catch(panel.dispose);
            }
          );
          const cancel = button(I18n.Cancel(), panel.dispose);
          cancel.autofocus = true;
          footer.append(previous, next, cancel);
          body.append(title, status, items, footer);
          const show = async (position: number) => {
            previous.disabled = next.disabled = true;
            items.replaceChildren();
            status.textContent = I18n['com.affine.plugins.backup-loading']();
            try {
              const page = await read(position);
              if (signal.aborted || panel.signal.aborted) return;
              offset = position;
              for (const archive of page.items) {
                const item = button('', () => {
                  resolve(archive);
                  panel.dispose();
                });
                const details = document.createElement('bdi');
                details.textContent = summary(archive);
                const id = document.createElement('bdi');
                id.dir = 'ltr';
                id.textContent = archive.id;
                item.style.cssText =
                  'display:grid;gap:4px;padding:12px;min-height:52px;height:auto;text-align:start;white-space:normal;overflow-wrap:anywhere';
                item.append(details, id);
                items.append(item);
              }
              status.textContent = page.items.length
                ? ''
                : I18n['com.affine.settings.workspace.backup.empty']();
              items.scrollTop = 0;
              previous.disabled = !offset;
              next.disabled = !page.more;
            } catch {
              if (!signal.aborted && !panel.signal.aborted)
                status.textContent = I18n['com.affine.plugins.backup-error']();
            }
          };
          show(0).catch(panel.dispose);
          return { dispose: () => resolve(null) };
        },
        { width: 580 }
      );
      signal.addEventListener('abort', shown.dispose, {
        once: true,
        signal: shown.signal,
      });
      if (signal.aborted) shown.dispose();
      else shown.focus();
    });
  } finally {
    lifetime.dispose();
  }
}

function labels(kind: BackupRequest['kind']) {
  switch (kind) {
    case 'export':
      return {
        title: I18n['com.affine.plugins.backup-export'](),
        message: I18n['com.affine.plugins.backup-export-detail'](),
        button: I18n.Save(),
      };
    case 'import':
      return {
        title: I18n['com.affine.plugins.backup-import'](),
        message: I18n['com.affine.plugins.backup-import-detail'](),
        button: I18n.Import(),
      };
    case 'recover':
      return {
        title: I18n['com.affine.plugins.backup-recover'](),
        message: I18n['com.affine.plugins.backup-recover-detail'](),
        button: I18n['com.affine.history.confirm-restore-modal.restore'](),
      };
  }
}

async function approve(
  { owner, signal }: Review,
  request: BackupRequest,
  selected: SelectedBackup
) {
  const lifetime = new Lifetime();
  try {
    const fields: DecisionField[] = [];
    if (request.kind === 'export')
      fields.push({
        label: I18n['com.affine.plugins.confirm.workspace'](),
        value: safe(request.name) || request.id,
        id: request.id,
      });
    if (request.kind === 'recover') {
      fields.push({
        label: I18n['com.affine.plugins.backup-archive'](),
        value: summary(request.archive),
        id: request.archive.id,
      });
    } else {
      fields.push({
        label: I18n['com.affine.plugins.backup-file'](),
        value: safe(selected.name),
        id: selected.size === undefined ? undefined : bytes(selected.size),
      });
    }
    fields.push({
      label: I18n['com.affine.plugins.confirm.plugin'](),
      value: safe(owner.name),
      id: owner.id,
    });
    const { title, message, button } = labels(request.kind);
    return await ui(lifetime, undefined, undefined, undefined, fields).confirm({
      title,
      message,
      confirmLabel: button,
      signal,
    });
  } finally {
    lifetime.dispose();
  }
}

export const backupReview = { choose, approve, labels };
