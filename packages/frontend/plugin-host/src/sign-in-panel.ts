import { I18n } from '@affine/i18n';

import type { Lifetime } from './lifetime';
import { ui } from './ui';

type SignIn = {
  plugin: string;
  host: string;
  /** False if the browser blocked the page. */
  opened: boolean;
  open: () => boolean;
  cancel: () => void;
};

/**
 * Shows that a plugin waits for a sign-in elsewhere. The app cannot tell when
 * people close the provider's page, so this is also their way to give up.
 */
export function signInPanel(lifetime: Lifetime, signIn: SignIn) {
  if (typeof document === 'undefined') {
    return;
  }
  const { plugin, host, opened, open, cancel } = signIn;
  return ui(lifetime).openPanel(
    I18n['com.affine.plugins.sign-in.title']({ host }),
    el => {
      const message = document.createElement('p');
      message.setAttribute('role', 'status');
      const describe = (shown: boolean) => {
        message.textContent = shown
          ? I18n['com.affine.plugins.sign-in.waiting']({ plugin })
          : I18n['com.affine.plugins.sign-in.blocked']({ plugin, host });
      };
      describe(opened);
      const again = document.createElement('button');
      again.type = 'button';
      again.className = 'ext-accept';
      again.textContent = I18n['com.affine.plugins.sign-in.open']();
      again.autofocus = !opened;
      again.onclick = () => describe(open());
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.textContent = I18n.Cancel();
      stop.onclick = cancel;
      const footer = document.createElement('div');
      footer.className = 'ext-footer';
      footer.append(stop, again);
      el.append(message, footer);
      return { dispose: cancel };
    }
  );
}
