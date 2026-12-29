import { I18n } from '@affine/i18n';

import type { Host } from './host';
import { Lifetime } from './lifetime';
import {
  findSharedData,
  hasKeptSeparate,
  keepSharedDataSeparate,
  moveSharedData,
  type SharedData,
} from './shared-data';
import { ui } from './ui';

type Account = { id: string; label: string; email?: string };

let reviewing: Lifetime | undefined;
/** Accounts that were asked since the page loaded. */
const asked = new Set<string>();

/**
 * Ask whether data from before accounts were separated belongs to this
 * account. Every workspace that opens calls this, but the user is asked once.
 * Closing the dialog asks again at the next start. Settings offers the same
 * choice for as long as such data exists.
 */
export async function offerSharedData(
  runtime: Host,
  account: Account,
  workspaces: readonly string[],
  reload: () => void
) {
  const found = await findSharedData(account.id, workspaces);
  // The user may have moved on to a workspace of another account meanwhile.
  if (runtime.dataAccount !== account.id) {
    return;
  }
  const review = found && (() => present(runtime, account, found, reload));
  runtime.reviewSharedData = review;
  runtime.update();
  if (review && !asked.has(account.id) && !hasKeptSeparate(account.id)) {
    asked.add(account.id);
    review();
  }
}

function present(
  runtime: Host,
  account: Account,
  found: SharedData,
  reload: () => void
) {
  reviewing?.dispose();
  const lifetime = new Lifetime();
  reviewing = lifetime;
  const names = [...new Set([...found.device, ...found.records.keys()])].map(
    id => runtime.entries.get(id)?.manifest.name ?? id
  );
  const title = I18n['com.affine.plugins.shared-data.title']();
  ui(lifetime).openPanel(title, body => {
    const paragraph = (text: string) => {
      const element = document.createElement('p');
      element.textContent = text;
      element.dir = 'auto';
      return element;
    };
    const status = paragraph('');
    status.setAttribute('role', 'status');
    const footer = document.createElement('div');
    footer.className = 'ext-footer';
    const button = (label: string, run: () => void) => {
      const element = document.createElement('button');
      element.textContent = label;
      element.onclick = run;
      return element;
    };
    const close = () => lifetime.dispose();
    const separate = button(
      I18n['com.affine.plugins.shared-data.separate'](),
      () => {
        keepSharedDataSeparate(account.id);
        close();
      }
    );
    const move = button(I18n['com.affine.plugins.shared-data.use'](), () => {
      separate.disabled = move.disabled = true;
      status.textContent = I18n['com.affine.plugins.shared-data.moving']();
      moveSharedData(found)
        .then(left => {
          runtime.reviewSharedData = undefined;
          if (!left) {
            reload();
            return;
          }
          // Offering the rest at every start would never get anywhere.
          keepSharedDataSeparate(account.id);
          status.textContent = I18n['com.affine.plugins.shared-data.left']({
            total: String(left),
          });
          footer.replaceChildren(
            button(I18n['com.affine.plugins.reload'](), reload)
          );
        })
        .catch(error => {
          console.error('Could not move plugin data', error);
          status.textContent = I18n['com.affine.plugins.shared-data.failed']();
          separate.disabled = move.disabled = false;
        });
    });
    move.className = 'ext-accept';
    footer.append(separate, move);
    body.append(
      paragraph(I18n['com.affine.plugins.shared-data.why']()),
      paragraph(
        I18n['com.affine.plugins.shared-data.plugins']({
          names: names.join(', '),
        })
      ),
      paragraph(
        I18n['com.affine.plugins.shared-data.account']({
          account: account.email
            ? `${account.label} (${account.email})`
            : account.label,
        })
      ),
      paragraph(I18n['com.affine.plugins.shared-data.consequence']()),
      status,
      footer
    );
    return { dispose: () => lifetime.dispose() };
  });
}
