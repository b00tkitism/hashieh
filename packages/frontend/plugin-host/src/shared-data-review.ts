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
  ui(lifetime).openPanel('Whose plugin data is this?', body => {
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
    const separate = button('Keep separate', () => {
      keepSharedDataSeparate(account.id);
      close();
    });
    const move = button('Use for this account', () => {
      separate.disabled = move.disabled = true;
      status.textContent = 'Moving plugin data…';
      moveSharedData(found)
        .then(left => {
          runtime.reviewSharedData = undefined;
          if (!left) {
            reload();
            return;
          }
          // Offering the rest at every start would never get anywhere.
          keepSharedDataSeparate(account.id);
          status.textContent = `${left} saved values stayed separate, because this account already has its own. Everything else was moved.`;
          footer.replaceChildren(button('Reload', reload));
        })
        .catch(error => {
          console.error('Could not move plugin data', error);
          status.textContent =
            'The data could not be moved. Nothing was lost. Try again.';
          separate.disabled = move.disabled = false;
        });
    });
    move.className = 'ext-accept';
    footer.append(separate, move);
    body.append(
      paragraph(
        'Plugins on this device used to share their settings and drafts between accounts. Each account now has its own.'
      ),
      paragraph(`Plugins with older data: ${names.join(', ')}`),
      paragraph(
        `Account: ${account.email ? `${account.label} (${account.email})` : account.label}`
      ),
      paragraph(
        'Use the older data for this account only if it is yours. Other accounts can no longer choose it afterwards. If you keep it separate, it stays on this device and you can decide later in Settings → Plugins.'
      ),
      status,
      footer
    );
    return { dispose: () => lifetime.dispose() };
  });
}
