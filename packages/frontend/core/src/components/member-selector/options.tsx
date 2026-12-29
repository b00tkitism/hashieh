import { Avatar } from '@affine/component';

import * as styles from './styles.css';

type Person = { id: string; name: string; avatarUrl?: string | null };

/** Shared by the inline multi-selector and the single-member dialog. */
export function MemberOptions<T extends Person>({
  items,
  focused,
  onFocus,
  onSelect,
  listId,
}: {
  items: T[];
  focused: number;
  onFocus: (index: number) => void;
  onSelect: (member: T) => void;
  listId?: string;
}) {
  return items.map((member, index) => {
    const active = focused === index;
    const { id, name, avatarUrl } = member;
    const props = listId
      ? {
          id: listId + '-' + index,
          role: 'option',
          'aria-label': name,
          'aria-selected': active,
          'aria-description': id,
          style: { height: 48 },
        }
      : {
          ...(active ? { focused: 'true' } : {}),
          'data-testid': 'tag-selector-item',
          'data-member-id': id,
          'data-member-name': name,
        };
    return (
      <div
        key={id}
        {...props}
        className={styles.memberSelectorItem}
        data-focused={active}
        onMouseEnter={() => onFocus(index)}
        onClick={() => onSelect(member)}
      >
        <div className={styles.memberItemListMode}>
          <Avatar
            url={avatarUrl}
            name={name ?? ''}
            size={listId ? 28 : 20}
            className={styles.memberItemAvatar}
          />
          <div className={styles.memberItemLabel} dir="auto">
            {name}
          </div>
        </div>
        {listId && (
          <bdi
            dir="ltr"
            title={id}
            style={{
              marginInlineStart: 'auto',
              fontSize: 12,
              opacity: 0.76,
              flexShrink: 0,
            }}
          >
            {id.length > 10 ? '…' + id.slice(-8) : id}
          </bdi>
        )}
      </div>
    );
  });
}
