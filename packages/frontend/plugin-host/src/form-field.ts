// A visible label, a description and an error around any control.
import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { randomId } from './random-id';

const labelable =
  'input:not([type=hidden]),select,textarea,button,meter,output,progress';

/**
 * What the label names and what carries the description and the error. A
 * wrapper with one form control stands for that control. A widget with several,
 * or with none, is a group.
 */
function targetOf(control: HTMLElement) {
  if (control.matches(labelable)) {
    return { named: control, described: control };
  }
  const inside = control.querySelectorAll<HTMLElement>(labelable);
  // A checkbox already has its own name beside it.
  if (control.tagName === 'LABEL' && inside.length === 1) {
    return { named: undefined, described: inside[0] };
  }
  const role = control.getAttribute('role');
  if (inside.length === 1 && !role) {
    return { named: inside[0], described: inside[0] };
  }
  return { named: undefined, described: control };
}

export function formFields(lifetime: Lifetime) {
  return function formField(
    label: string,
    control: HTMLElement,
    options: {
      description?: string;
      error?: string;
      required?: boolean;
    } = {}
  ) {
    lifetime.assertActive();
    if (
      typeof label !== 'string' ||
      !label.trim() ||
      !(control instanceof HTMLElement)
    ) {
      throw new PluginError(
        'invalid',
        'A form field needs a label and a control'
      );
    }
    installControlStyle();
    const id = 'field-' + randomId();
    const { named, described } = targetOf(control);
    const root = document.createElement('div');
    root.className = 'ext-form-field';
    const caption = document.createElement(named ? 'label' : 'div');
    caption.className = 'ext-label';
    caption.id = `${id}-label`;
    const text = document.createElement('bdi');
    text.textContent = label;
    caption.append(text);
    if (options.required) {
      const mark = document.createElement('span');
      mark.className = 'ext-required';
      mark.setAttribute('aria-hidden', 'true');
      mark.textContent = '*';
      caption.append(mark);
      if ('required' in described) {
        described.required = true;
      } else if (named) {
        described.setAttribute('aria-required', 'true');
      }
    }
    if (named) {
      named.id ||= id;
      (caption as HTMLLabelElement).htmlFor = named.id;
      // It wins over the aria-label of ui.controls.field.
      named.setAttribute('aria-labelledby', caption.id);
    } else {
      if (!control.hasAttribute('role')) {
        control.setAttribute('role', 'group');
      }
      control.setAttribute('aria-labelledby', caption.id);
    }
    root.append(caption, control);
    const own = described.getAttribute('aria-describedby')?.split(/\s+/) ?? [];
    let description: HTMLElement | undefined;
    if (options.description) {
      description = document.createElement('div');
      description.className = 'ext-description';
      description.dir = 'auto';
      description.id = `${id}-description`;
      description.textContent = options.description;
      root.append(description);
    }
    const error = document.createElement('div');
    error.className = 'ext-error';
    error.dir = 'auto';
    error.id = `${id}-error`;
    error.setAttribute('role', 'alert');
    root.append(error);
    function setError(message?: string) {
      error.textContent = message ?? '';
      if (message) {
        described.setAttribute('aria-invalid', 'true');
      } else {
        described.removeAttribute('aria-invalid');
      }
      const ids = [...own, description?.id, message ? error.id : undefined]
        .filter(Boolean)
        .join(' ');
      if (ids) {
        described.setAttribute('aria-describedby', ids);
      } else {
        described.removeAttribute('aria-describedby');
      }
    }
    setError(options.error);
    return Object.assign(root, { setError });
  };
}
