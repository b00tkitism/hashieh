import { Entity, LiveData } from '@toeverything/infra';

export type SidebarTabOptions = {
  /**
   * Listed after all other tabs, whichever was added first, and shown only
   * when the user or the app chooses it.
   */
  trailing?: boolean;
};

export class SidebarTab extends Entity<{ id: string } & SidebarTabOptions> {
  readonly id = this.props.id;
  /** Its name, for the tooltip and for screen readers. */
  readonly title$ = new LiveData<string | undefined>(undefined);
  readonly trailing = this.props.trailing ?? false;
}
