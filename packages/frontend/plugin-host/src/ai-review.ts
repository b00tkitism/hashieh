import { I18n } from '@affine/i18n';

import { diagramPreview } from './ai-diagram';
import type { AIProposalState, AIReview } from './ai-proposals';
import { Lifetime } from './lifetime';
import { ui } from './ui';

export const presentAIReview: AIReview = (initial, preview, controls) => {
  const lifetime = new Lifetime();
  const panel = ui(lifetime).openPanel(
    I18n['com.affine.plugins.ai.review'](),
    body => {
      body.style.display = 'flex';
      body.style.flexDirection = 'column';
      body.style.overflow = 'hidden';
      const details = document.createElement('div');
      details.className = 'ext-ai-details';
      details.tabIndex = 0;
      details.setAttribute('role', 'region');
      details.setAttribute(
        'aria-label',
        I18n['com.affine.plugins.ai.review']()
      );
      details.style.overflow = 'auto';
      details.style.minHeight = '0';
      details.style.flex = '1 1 auto';
      const identity = document.createElement('p');
      const ownerName = document.createElement('bdi');
      ownerName.textContent = initial.owner.name;
      const ownerId = document.createElement('bdi');
      ownerId.dir = 'ltr';
      ownerId.textContent = `${initial.owner.id} · ${initial.owner.version}`;
      identity.append(
        ownerName,
        document.createTextNode(' ('),
        ownerId,
        document.createTextNode(')')
      );
      const title = document.createElement('p');
      title.textContent = `${preview.document.title} (${preview.document.id})`;
      const summary = document.createElement('p');
      summary.textContent = preview.summary;
      summary.dir = 'auto';
      const status = document.createElement('p');
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      status.style.flexShrink = '0';
      const changes = document.createElement('div');
      for (const change of preview.changes) {
        const field = document.createElement('fieldset');
        const legend = document.createElement('legend');
        legend.textContent = change.target;
        field.append(legend);
        for (const [label, value] of [
          [I18n['com.affine.plugins.ai.before'](), change.before],
          [I18n['com.affine.plugins.ai.after'](), change.after],
        ] as const) {
          const heading = document.createElement('h4');
          heading.textContent = label;
          const content = document.createElement('pre');
          content.textContent =
            typeof value === 'string' ? value : JSON.stringify(value, null, 2);
          content.dir = 'auto';
          content.style.whiteSpace = 'pre-wrap';
          content.style.overflowWrap = 'anywhere';
          field.append(heading, content);
        }
        changes.append(field);
      }
      const actions = document.createElement('div');
      actions.className = 'ext-options';
      actions.style.flexShrink = '0';
      const reject = document.createElement('button');
      reject.textContent = I18n['com.affine.plugins.ai.reject']();
      reject.setAttribute('autofocus', '');
      reject.style.minHeight = '44px';
      const apply = document.createElement('button');
      apply.textContent = I18n['com.affine.plugins.ai.apply']();
      apply.className = 'ext-accept';
      apply.style.minHeight = '44px';
      apply.onclick = event => {
        if (event.isTrusted && !apply.disabled) {
          void controls.confirm().catch(() => {
            apply.disabled = true;
            status.textContent = I18n['com.affine.plugins.ai.status.failed']();
          });
        }
      };
      reject.onclick = () => {
        lifetime.dispose();
      };
      const render = (state: AIProposalState) => {
        status.textContent =
          I18n[`com.affine.plugins.ai.status.${state.status}`]();
        apply.disabled = state.status !== 'reviewing';
        reject.disabled = state.status === 'applying';
        reject.textContent = ['pending', 'reviewing', 'applying'].includes(
          state.status
        )
          ? I18n['com.affine.plugins.ai.reject']()
          : I18n['com.affine.plugins.close']();
      };
      render(initial);
      const off = controls.subscribe(render);
      actions.append(reject, apply);
      details.append(identity, title, summary);
      if (preview.diagram) details.append(diagramPreview(preview.diagram));
      details.append(changes);
      body.append(status, details, actions);
      return {
        dispose() {
          off();
          controls.reject();
          lifetime.dispose();
        },
      };
    },
    { width: 720 }
  );
  panel.focus();
  return { dispose: () => lifetime.dispose() };
};
