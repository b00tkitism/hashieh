import {
  FOOTNOTE_DEFINITION_PREFIX,
  InlineDeltaToMarkdownAdapterExtension,
} from '@blocksuite/affine-shared/adapters';
import type { PhrasingContent } from 'mdast';

export const footnoteReferenceDeltaToMarkdownAdapterMatcher =
  InlineDeltaToMarkdownAdapterExtension({
    name: 'footnote-reference',
    match: delta => !!delta.attributes?.footnote,
    toAST: (delta, context) => {
      const mdast: PhrasingContent = {
        type: 'text',
        value: delta.insert,
      };
      const footnote = delta.attributes?.footnote;
      if (!footnote) {
        return mdast;
      }
      const { configs } = context;
      const ref = { ...footnote.reference };
      if (ref.url) ref.url = encodeURIComponent(ref.url);
      if (ref.favicon) ref.favicon = encodeURIComponent(ref.favicon);

      // Markdown identifiers are unique per document and case-insensitive.
      // Keep the author's label separately whenever a disambiguation is needed.
      const base = /^[a-z0-9_-]{1,128}$/.test(footnote.label)
        ? footnote.label
        : 'source';
      let identifier = base;
      let suffix = configs.size + 1;
      for (;;) {
        const key = FOOTNOTE_DEFINITION_PREFIX + identifier;
        const value = JSON.stringify(
          identifier === footnote.label
            ? ref
            : {
                ...ref,
                displayLabel: encodeURIComponent(
                  footnote.label.replace(/[\ud800-\udfff]/gu, '\ufffd')
                )
                  .replaceAll('*', '%2A')
                  .replaceAll('_', '%5F'),
              }
        );
        const existing = configs.get(key);
        if (!existing || existing === value) {
          if (!existing) configs.set(key, value);
          break;
        }
        identifier = base + '-' + suffix++;
      }
      return {
        type: 'footnoteReference',
        label: identifier,
        identifier,
      };
    },
  });
