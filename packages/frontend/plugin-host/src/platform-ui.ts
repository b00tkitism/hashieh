import { installControlStyle } from './control-style';
import { nativeControls } from './controls';
import { formControls } from './form-controls';
import { formFields } from './form-field';
import { currentLanguage } from './i18n';
import { invoke, type Lifetime } from './lifetime';
import { sharedControls, type SharedTargets } from './shared-controls';
import { sortables } from './sortable';
import { dismissed } from './ui';

export { platformFiles } from './files';

type Theme = 'light' | 'dark';
type Appearance = {
  theme: Theme;
  locale: string;
  direction: 'rtl' | 'ltr';
  reducedMotion: boolean;
  coarsePointer: boolean;
  contrast: 'default' | 'more' | 'less' | 'custom';
  forcedColors: boolean;
  reducedTransparency: boolean;
};
const media = [
  '(prefers-color-scheme: dark)',
  '(prefers-reduced-motion: reduce)',
  '(pointer: coarse)',
  '(prefers-contrast: more)',
  '(prefers-contrast: less)',
  '(prefers-contrast: custom)',
  '(forced-colors: active)',
  '(prefers-reduced-transparency: reduce)',
];

export function platformUI(lifetime: Lifetime, targets?: SharedTargets) {
  // Plugins use the theme variables from their first line on.
  installControlStyle();
  function appearance(): Appearance {
    lifetime.assertActive();
    const root = document.documentElement;
    const theme = root.dataset.theme;
    return {
      theme:
        theme === 'dark' || theme === 'light'
          ? theme
          : matchMedia(media[0]).matches
            ? 'dark'
            : 'light',
      locale: currentLanguage(),
      direction: getComputedStyle(root).direction === 'rtl' ? 'rtl' : 'ltr',
      reducedMotion: matchMedia(media[1]).matches,
      coarsePointer: matchMedia(media[2]).matches,
      contrast: matchMedia(media[3]).matches
        ? 'more'
        : matchMedia(media[4]).matches
          ? 'less'
          : matchMedia(media[5]).matches
            ? 'custom'
            : 'default',
      forcedColors: matchMedia(media[6]).matches,
      reducedTransparency: matchMedia(media[7]).matches,
    };
  }
  function onAppearanceChange(callback: (value: Appearance) => void) {
    const notify = lifetime.timed('event:ui.appearance', callback);
    let previous = appearance();
    const changed = () => {
      if (lifetime.disposed) {
        return;
      }
      const next = appearance();
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        previous = next;
        invoke(() => notify({ ...next }), 'Appearance listener failed');
      }
    };
    const observer = new MutationObserver(changed);
    observer.observe(document.documentElement, {
      attributeFilter: ['data-theme', 'lang', 'dir', 'class'],
    });
    const queries = media.map(query => matchMedia(query));
    for (const query of queries) {
      query.addEventListener('change', changed);
    }
    window.addEventListener('languagechange', changed);
    return lifetime.add(() => {
      observer.disconnect();
      window.removeEventListener('languagechange', changed);
      for (const query of queries) {
        query.removeEventListener('change', changed);
      }
    }, 'event:ui.appearance');
  }
  function field<T extends HTMLInputElement | HTMLTextAreaElement>(
    control: T,
    label: string,
    value: string
  ) {
    lifetime.assertActive();
    installControlStyle();
    control.className = 'ext-field';
    control.dir = 'auto';
    control.value = value;
    control.setAttribute('aria-label', label);
    return control;
  }
  return {
    sortable: sortables(lifetime),
    appearance,
    onAppearanceChange,
    dismiss(element: HTMLElement) {
      lifetime.assertActive();
      const dialog = element.closest<HTMLDialogElement>(
        'dialog.affine-ext-panel[open]'
      );
      dialog?.dispatchEvent(new Event(dismissed));
      dialog?.close();
      return !!dialog;
    },
    controls: {
      ...nativeControls(lifetime),
      ...formControls(lifetime),
      ...sharedControls(lifetime, targets),
      formField: formFields(lifetime),
      field(
        label: string,
        options: {
          value?: string;
          type?: 'text' | 'search' | 'url' | 'number' | 'password' | 'date';
        } = {}
      ) {
        const input = field(
          document.createElement('input'),
          label,
          options.value ?? ''
        );
        input.type = options.type ?? 'text';
        return input;
      },
      textarea(label: string, value = '') {
        return field(document.createElement('textarea'), label, value);
      },
      button(
        label: string,
        options: {
          kind?: 'primary' | 'danger' | 'default';
          submit?: boolean;
          onClick?: () => unknown;
        } = {}
      ) {
        lifetime.assertActive();
        installControlStyle();
        const button = document.createElement('button');
        button.textContent = label;
        button.type = options.submit ? 'submit' : 'button';
        button.className =
          options.kind === 'primary'
            ? 'ext-accept'
            : options.kind === 'danger'
              ? 'ext-button ext-danger'
              : 'ext-button';
        if (options.onClick) {
          button.onclick = () => {
            if (!lifetime.disposed) {
              invoke(() => options.onClick?.(), 'Button action failed');
            }
          };
        }
        return button;
      },
    },
  };
}
