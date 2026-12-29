import { I18n } from '@affine/i18n';

import { changelogText } from './changelog';
import type { Host, ProposedChange } from './host';
import { Lifetime } from './lifetime';
import { beforeSdk, type Manifest } from './manifest';
import {
  changes as requirementChanges,
  newPermissions,
  type PermissionText,
  permissionTexts,
  technicalName,
} from './permissions';
import { type Change, classifyChange } from './revisions';
import {
  keyFingerprint,
  type Publisher,
  type PublisherStatus,
  publisherStatus,
} from './signature';
import { ui } from './ui';

/** One plugin as the user reviews it. */
export type ReviewItem = {
  id: string;
  because: ProposedChange['because'];
  /** Not ticked until the user does so. */
  optional?: boolean;
  manifest: Manifest;
  approval: string;
  /** Where its files come from. */
  base: string;
  /** The version that the user approved before. */
  previous?: Manifest;
  change: Change;
  /** It stays turned off. */
  off?: boolean;
  /** Permissions that the user turned on are off after it. */
  resets?: boolean;
  /** Who signed this version. */
  publisher?: Publisher;
  /** The key that the account remembers for this plugin. */
  knownKey?: string;
};

export type Review = {
  title: string;
  confirmLabel: string;
  items: ReviewItem[];
  /** Problems and consequences of the plugins that are ticked. */
  check: (ids: string[]) => { issues: string[]; warnings: string[] };
  /** More that the host has to say about all of them. */
  note?: string;
  /** A refusal that lasts, unlike closing the dialog. */
  decline?: { label: string; run: () => void };
};

function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  text = '',
  className = ''
) {
  const node = document.createElement(name);
  node.textContent = text;
  if (className) {
    node.className = className;
  }
  return node;
}

/** Text that the plugin's publisher chose never flows into the host's own. */
function foreign<K extends keyof HTMLElementTagNameMap>(name: K, text: string) {
  const node = element(name, text);
  node.dir = 'auto';
  return node;
}

export function changeLabel(change: Change) {
  switch (change) {
    case 'install':
      return I18n['com.affine.plugins.review.install']();
    case 'enable':
      return I18n['com.affine.plugins.review.enable']();
    case 'upgrade':
      return I18n['com.affine.plugins.review.upgrade']();
    case 'downgrade':
      return I18n['com.affine.plugins.review.downgrade']();
    case 'rebuild':
      return I18n['com.affine.plugins.review.rebuild']();
  }
}

/**
 * A version in a sentence about it and the one that is `current`. Both can have
 * the same number, and then something else has to tell them apart.
 */
export function versionName(
  version: string,
  current: string | undefined,
  approvedAt?: number
) {
  if (version !== current) {
    return version;
  }
  return approvedAt === undefined
    ? I18n['com.affine.plugins.update.other-files']({ version })
    : I18n['com.affine.plugins.update.installed-on']({
        version,
        date: new Date(approvedAt).toLocaleString(I18n.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }),
      });
}

function reasonLabel(because: ProposedChange['because']) {
  switch (because) {
    case 'chosen':
      return '';
    case 'required':
      return I18n['com.affine.plugins.review.required']();
    case 'dependent':
      return I18n['com.affine.plugins.review.dependent']();
    case 'restored':
      return I18n['com.affine.plugins.review.restored']();
  }
}

export function publisherLabel(status: PublisherStatus | undefined) {
  switch (status) {
    case 'first':
      return I18n['com.affine.plugins.publisher.first']();
    case 'same':
      return I18n['com.affine.plugins.publisher.same']();
    case 'changed':
      return I18n['com.affine.plugins.publisher.changed']();
    case 'unsigned':
      return I18n['com.affine.plugins.publisher.unsigned']();
    case 'unchecked':
      return I18n['com.affine.plugins.publisher.cannot-check']();
    default:
      return I18n['com.affine.plugins.publisher.not-signed']();
  }
}

/** What the manifest says about its author and source, label and value. */
export function publisherFacts({
  author,
  homepage,
  repository,
  license,
}: Manifest): [string, string, string?][] {
  const facts: [string, string | undefined, string?][] = [
    [I18n['com.affine.plugins.publisher.author'](), author?.name, author?.url],
    [I18n['com.affine.plugins.publisher.homepage'](), homepage, homepage],
    [I18n['com.affine.plugins.publisher.repository'](), repository, repository],
    [I18n['com.affine.plugins.publisher.license'](), license],
  ];
  return facts.filter((fact): fact is [string, string, string?] => !!fact[1]);
}

function list(title: string, items: string[]) {
  const box = element('div', '', 'ext-review-list');
  const entries = element('ul');
  entries.append(...items.map(item => foreign('li', item)));
  box.append(element('b', title), entries);
  return box;
}

/** The same words as in Settings, where some of it can be changed later. */
function permissionList(items: (PermissionText & { asks: boolean })[]) {
  const box = element('div', '', 'ext-review-list');
  const entries = element('ul', '', 'ext-review-permissions');
  for (const { permission, name, text, shown, details, asks } of items) {
    const entry = element('li');
    const heading = element('b', name);
    entry.append(
      heading,
      element('p', text),
      ...shown.map(line => foreign('p', line))
    );
    if (asks) {
      const state = I18n['com.affine.plugins.permission.asks-first']();
      // The space is for screen readers.
      heading.after(' ', element('small', state));
    }
    const more = [...details, ...technicalName(permission)];
    if (more.length) {
      const fold = element('details');
      const summary = element(
        'summary',
        I18n['com.affine.plugins.permission.details']()
      );
      summary.setAttribute(
        'aria-label',
        I18n['com.affine.plugins.details']({ name })
      );
      fold.append(summary, ...more.map(line => foreign('p', line)));
      entry.append(fold);
    }
    entries.append(entry);
  }
  box.append(element('b', I18n['com.affine.plugins.permissions']()), entries);
  return box;
}

function describe(item: ReviewItem, name: HTMLElement) {
  const { manifest, previous, change } = item;
  const box = element('section', '', 'ext-review-item');
  const version = element(
    'span',
    previous ? `${previous.version} → ${manifest.version}` : manifest.version
  );
  // An arrow between two versions would point the wrong way.
  version.dir = 'ltr';
  const heading = element('div', '', 'ext-review-name');
  heading.append(name, version);
  const kind = element('p', changeLabel(change));
  const isEarlier = previous?.sdkVersion === beforeSdk;
  if (change === 'downgrade' || (change === 'rebuild' && !isEarlier)) {
    kind.className = 'ext-review-warning';
  }
  box.append(heading, kind);
  if (isEarlier) {
    box.append(element('p', I18n['com.affine.plugins.review.earlier']()));
  }
  const reason = reasonLabel(item.because);
  if (reason) {
    box.append(element('p', reason));
  }
  if (item.off) {
    box.append(element('p', I18n['com.affine.plugins.review.stays-off']()));
  }
  const added = newPermissions(previous, manifest);
  if (added.length) {
    const warning = list(
      I18n['com.affine.plugins.review.new-permissions'](),
      added
    );
    warning.classList.add('ext-review-warning');
    box.append(warning);
  }
  if (item.resets) {
    box.append(element('p', I18n['com.affine.plugins.review.resets']()));
  }
  box.append(permissionList(permissionTexts(manifest)));
  const differences = requirementChanges(previous, manifest);
  if (differences.length) {
    box.append(
      list(I18n['com.affine.plugins.review.requirements'](), differences)
    );
  }
  const facts = element('dl');
  const fact = (label: string, value: string) => {
    const text = element('dd');
    const code = element('code', value);
    code.dir = 'ltr';
    text.append(code);
    facts.append(element('dt', label), text);
  };
  fact(I18n['com.affine.plugins.review.id'](), manifest.id);
  fact(I18n['com.affine.plugins.review.tier'](), manifest.tier);
  if (manifest.requiredFeatures)
    fact(
      I18n['com.affine.plugins.compatibility.required'](),
      manifest.requiredFeatures.join(', ')
    );
  fact(I18n['com.affine.plugins.review.source'](), item.base);
  fact(I18n['com.affine.plugins.review.fingerprint'](), item.approval);
  const { publisher, knownKey } = item;
  if (publisher) {
    fact(I18n['com.affine.plugins.publisher.key'](), '');
    const code = facts.lastElementChild?.firstElementChild;
    keyFingerprint(publisher.key)
      .then(print => code && (code.textContent = print))
      .catch(console.warn);
  }
  box.append(facts);
  const status = publisherStatus(knownKey, publisher);
  // Nothing to say about a plugin that was never signed.
  if (status) {
    const signed = element('p', publisherLabel(status));
    if (status === 'changed' || status === 'unsigned') {
      signed.className = 'ext-review-warning';
    }
    box.append(signed);
  }

  const words = [
    manifest.description,
    changelogText(manifest, previous?.version),
    ...publisherFacts(manifest).map(
      ([label, value, url]) =>
        `${label}: ${url && url !== value ? `${value} (${url})` : value}`
    ),
  ].filter(text => !!text);
  if (words.length) {
    const details = element('details', '', 'ext-review-publisher');
    details.append(
      element('summary', I18n['com.affine.plugins.review.publisher']()),
      ...words.map(text => foreign('p', text as string))
    );
    box.append(details);
  }
  return box;
}

const style = `
.ext-review { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere }
.ext-review :is(p, ul, dl, dd) { margin: 0 }
.ext-review ul { padding-inline-start: 18px }
.ext-review b { font-weight: 600 }
.ext-review-item { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr); padding: 12px 14px; border: 1px solid var(--ext-line); border-radius: 10px }
.ext-review-name { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; font-weight: 600 }
.ext-review-name label { display: inline-flex; gap: 8px; align-items: center; min-height: 28px }
.ext-review-name > span { font-weight: 400; color: var(--ext-muted) }
.ext-review-item dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 12px }
.ext-review-item dt { color: var(--ext-muted) }
.ext-review-item code { font: 12px/1.6 var(--affine-font-code-family, monospace) }
.ext-review ul.ext-review-permissions { list-style: none; padding: 0; margin-block-start: 8px; display: grid; gap: 10px }
.ext-review-permissions :is(p, small, summary) { color: var(--ext-muted) }
.ext-review-permissions small { margin-inline-start: 8px; padding: 1px 6px; border: 1px solid var(--ext-line); border-radius: 6px }
.ext-review-permissions summary { cursor: pointer; width: fit-content }
.ext-review-publisher { border-inline-start: 3px solid var(--ext-line); padding-inline-start: 12px }
.ext-review-publisher summary { cursor: pointer }
.ext-review-publisher p { white-space: pre-wrap; margin-block-start: 8px; max-height: 30dvh; overflow: auto }
.affine-ext-panel .ext-review-footer { position: sticky; bottom: -22px; flex-wrap: wrap; margin: 0 -22px -22px; padding: 14px 22px 22px; background: var(--ext-surface) }
.ext-review-problems { flex: 1 0 100%; max-height: 25dvh; overflow: auto; overflow-wrap: anywhere }
.ext-review-problems p { margin: 0 0 6px }
.ext-review .ext-review-warning, .ext-review-problems { color: var(--affine-v2-status-error, #c64a4a) }
@media (pointer: coarse) { .ext-review-name label, .ext-review-publisher summary { min-height: 44px; align-content: center } }
`;

/**
 * Ask the user to approve plugins. What the host says comes first. What the
 * publisher wrote is marked as such and stays in a place of its own, so it
 * cannot pass for the host's words. Resolves to the approved IDs, or to
 * undefined if the user closes the dialog.
 */
export function reviewPlugins({
  title,
  confirmLabel,
  items,
  check,
  note,
  decline,
}: Review): Promise<string[] | undefined> {
  // The host asks, so this does not count as a panel of a plugin.
  const lifetime = new Lifetime();
  return new Promise(resolve => {
    const ticked = new Set(
      items.filter(({ optional }) => !optional).map(({ id }) => id)
    );
    const selected = () =>
      items.flatMap(({ id }) => (ticked.has(id) ? [id] : []));
    ui(lifetime).openPanel(
      title,
      body => {
        const content = element('div', '', 'ext-review');
        const problems = element('div', '', 'ext-review-problems');
        problems.setAttribute('role', 'status');
        const footer = element('div', '', 'ext-footer ext-review-footer');
        const cancel = element('button', I18n.Cancel());
        const accept = element('button', confirmLabel, 'ext-accept');
        cancel.type = accept.type = 'button';
        // Enter must not approve what nobody has read.
        cancel.autofocus = true;
        cancel.onclick = () => lifetime.dispose();
        accept.onclick = () => {
          resolve(selected());
          lifetime.dispose();
        };
        const update = () => {
          const ids = selected();
          const { issues, warnings } = check(ids);
          problems.replaceChildren(
            ...[...issues, ...warnings].map(text => foreign('p', text))
          );
          accept.disabled = !ids.length || issues.length > 0;
        };
        const rows = items.map(item => {
          const name = foreign('bdi', item.manifest.name);
          if (items.length === 1) {
            return describe(item, name);
          }
          const label = element('label');
          const box = element('input');
          box.type = 'checkbox';
          box.className = 'ext-check';
          box.checked = ticked.has(item.id);
          box.onchange = () => {
            if (box.checked) {
              ticked.add(item.id);
            } else {
              ticked.delete(item.id);
            }
            update();
          };
          label.append(box, name);
          return describe(item, label);
        });
        content.append(
          element('style', style),
          element(
            'p',
            items.every(item => item.manifest.tier === 'isolated')
              ? I18n['com.affine.plugins.isolated.description']()
              : I18n['com.affine.plugins.trust']()
          ),
          ...(note ? [element('p', note)] : []),
          ...rows
        );
        // Next to the button that they disable, wherever the user has scrolled.
        footer.append(problems);
        if (decline) {
          const refuse = element('button', decline.label);
          refuse.type = 'button';
          refuse.onclick = () => {
            decline.run();
            lifetime.dispose();
          };
          footer.append(refuse);
        }
        footer.append(cancel, accept);
        body.append(content, footer);
        update();
        return {
          dispose() {
            resolve(undefined);
            lifetime.dispose();
          },
        };
      },
      { width: 560 }
    );
  });
}

/** Everything that has to change with these plugins, ready to review. */
export function reviewItems(
  host: Host,
  proposed: readonly ProposedChange[]
): ReviewItem[] {
  return proposed.flatMap(({ id, update, enable, because, optional }) => {
    const entry = host.entries.get(id);
    if (!entry) {
      return [];
    }
    const { source, manifest } = entry;
    const next =
      update && source.alternate?.action === 'Update'
        ? source.alternate
        : undefined;
    const previous = next ? manifest : source.previousManifest;
    const isKnown = source.installed && !next;
    return [
      {
        id,
        because,
        optional,
        manifest: next?.manifest ?? manifest,
        approval: next?.approval ?? source.approval,
        base: source.base,
        publisher: (next ?? source).publisher,
        knownKey: host.publisherKey(id),
        previous,
        change: isKnown
          ? 'enable'
          : classifyChange(
              previous?.version,
              (next?.manifest ?? manifest).version
            ),
        off: !enable,
        resets: host.grants.isResetBy(
          next?.manifest ?? manifest,
          next?.approval ?? source.approval
        ),
      } satisfies ReviewItem,
    ];
  });
}

/** Let the user review these plugins, and approve what they tick. */
export async function reviewChanges(
  host: Host,
  proposed: ProposedChange[],
  title: string,
  confirmLabel: string
) {
  const ids = await reviewPlugins({
    title,
    confirmLabel,
    note: I18n['com.affine.plugins.review.may-reload'](),
    items: reviewItems(host, proposed),
    check(ids) {
      const { issues, broken } = host.checkChanges(
        proposed.filter(({ id }) => ids.includes(id))
      );
      return {
        issues,
        warnings: broken.map(({ entry, provider, range }) =>
          I18n['com.affine.plugins.review.breaks']({
            name: entry.manifest.name,
            provider: provider.name,
            range,
            version: provider.version,
          })
        ),
      };
    },
  });
  return proposed.filter(({ id }) => ids?.includes(id));
}
