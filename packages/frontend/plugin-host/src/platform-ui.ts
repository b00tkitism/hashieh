import { nativeControls } from './controls';
import { invoke, type Lifetime } from './lifetime';
import type { Options } from './plugin';

type Theme = 'light' | 'dark';
type Appearance = {
  theme: Theme;
  locale: string;
  direction: 'rtl' | 'ltr';
  reducedMotion: boolean;
  coarsePointer: boolean;
};
const media = [
  '(prefers-color-scheme: dark)',
  '(prefers-reduced-motion: reduce)',
  '(pointer: coarse)',
];

export function platformUI(lifetime: Lifetime) {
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
      locale: root.lang || navigator.language,
      direction: getComputedStyle(root).direction === 'rtl' ? 'rtl' : 'ltr',
      reducedMotion: matchMedia(media[1]).matches,
      coarsePointer: matchMedia(media[2]).matches,
    };
  }
  function onAppearanceChange(callback: (value: Appearance) => void) {
    let previous = appearance();
    const changed = () => {
      if (lifetime.disposed) {
        return;
      }
      const next = appearance();
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        previous = next;
        invoke(() => callback({ ...next }), 'Appearance listener failed');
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
    });
  }
  function field<T extends HTMLInputElement | HTMLTextAreaElement>(
    control: T,
    label: string,
    value: string
  ) {
    lifetime.assertActive();
    control.className = 'ext-field';
    control.dir = 'auto';
    control.value = value;
    control.setAttribute('aria-label', label);
    return control;
  }
  return {
    appearance,
    onAppearanceChange,
    dismiss(element: HTMLElement) {
      lifetime.assertActive();
      const dialog = element.closest<HTMLDialogElement>(
        'dialog.affine-ext-panel[open]'
      );
      dialog?.close();
      return !!dialog;
    },
    controls: {
      ...nativeControls(lifetime),
      field(
        label: string,
        options: {
          value?: string;
          type?: 'text' | 'search' | 'url' | 'number';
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
        const button = document.createElement('button');
        button.textContent = label;
        button.type = options.submit ? 'submit' : 'button';
        button.className =
          options.kind === 'primary'
            ? 'ext-accept'
            : options.kind === 'danger'
              ? 'ext-danger'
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

function fileName(name: string) {
  const clean = name.replace(/[/\\:*?"<>|]|\p{Cc}/gu, '_').trim();
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('Expected a file name');
  }
  return clean;
}

export function platformFiles(
  lifetime: Lifetime,
  nativeSave?: Options['nativeSave']
) {
  return {
    clipboard: {
      async writeText(value: string) {
        lifetime.assertActive();
        if (!navigator.clipboard?.writeText) {
          throw new Error('Clipboard unavailable');
        }
        await navigator.clipboard.writeText(value);
        lifetime.assertActive();
      },
      async readText() {
        lifetime.assertActive();
        if (!navigator.clipboard?.readText) {
          throw new Error('Clipboard unavailable');
        }
        const text = await navigator.clipboard.readText();
        lifetime.assertActive();
        return text;
      },
    },
    files: {
      async pick(
        options: {
          accept?: string[];
          multiple?: boolean;
          signal?: AbortSignal;
        } = {}
      ) {
        lifetime.assertActive();
        const signal = options.signal
          ? AbortSignal.any([options.signal, lifetime.signal])
          : lifetime.signal;
        signal.throwIfAborted();
        return new Promise<File[]>((resolve, reject) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.hidden = true;
          input.accept = options.accept?.join(',') ?? '';
          input.multiple = options.multiple ?? false;
          const cleanup = () => {
            signal.removeEventListener('abort', abort);
            input.remove();
          };
          const abort = () => {
            cleanup();
            reject(signal.reason);
          };
          signal.addEventListener('abort', abort, { once: true });
          input.onchange = () => {
            const files = Array.from(input.files ?? []);
            cleanup();
            resolve(files);
          };
          input.oncancel = () => {
            cleanup();
            resolve([]);
          };
          try {
            document.body.append(input);
            // WebKit exposes showPicker but can silently skip file selection.
            input.click();
          } catch (error) {
            cleanup();
            reject(error);
          }
        });
      },
      async save(name: string, data: Blob) {
        lifetime.assertActive();
        const filename = fileName(name);
        if (nativeSave) {
          await nativeSave(data, filename, lifetime.signal);
          lifetime.assertActive();
          return;
        }
        const link = document.createElement('a');
        link.download = filename;
        const url = URL.createObjectURL(data);
        link.href = url;
        const cleanup = lifetime.add(() => {
          clearTimeout(timer);
          URL.revokeObjectURL(url);
        });
        const timer = setTimeout(cleanup.dispose, 10000);
        try {
          link.click();
        } catch (error) {
          cleanup.dispose();
          throw error;
        }
      },
      async share(name: string, data: Blob) {
        lifetime.assertActive();
        const files = [new File([data], fileName(name), { type: data.type })];
        if (!navigator.share || !navigator.canShare?.({ files })) {
          return 'unsupported' as const;
        }
        try {
          await navigator.share({ files });
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return 'cancelled' as const;
          }
          throw error;
        }
        lifetime.assertActive();
        return 'shared' as const;
      },
    },
  };
}
