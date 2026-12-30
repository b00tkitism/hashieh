import type { I18nString } from '@affine/i18n';

export interface QuickSearchOptions {
  /** Only the workspace-wide palette can share queries with extensions. */
  globalSearch?: boolean;
  label?: I18nString;
  placeholder?: I18nString;
  defaultQuery?: string;
}
