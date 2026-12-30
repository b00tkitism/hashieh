type StorageConnection = {
  connect(): void;
  waitForConnected(): Promise<void>;
  disconnect(): void;
};

type Account = { id: string } | null;
type Accounts = {
  readonly value: Account;
  subscribe(next: (account: Account) => void): { unsubscribe(): void };
};

/** Release both native store connections on a failed open, rejected
 * initializer or write, before the new workspace is published. */
export async function withCreationStores(
  first: StorageConnection,
  second: StorageConnection,
  initialize: () => Promise<void>
) {
  try {
    first.connect();
    await first.waitForConnected();
    try {
      second.connect();
      await second.waitForConnected();
      await initialize();
    } finally {
      second.disconnect();
    }
  } finally {
    first.disconnect();
  }
}

/** A cloud mutation is committed before the local workspace is initialized.
 * Keep its owner fixed even if the account changes during a storage write.
 * Never publish the resulting ID into somebody else's active list. */
export async function createForAccount(
  accounts: Accounts,
  create: () => Promise<string>,
  initialize: (id: string, owner: string, check: () => void) => Promise<void>,
  refresh: (owner: string) => Promise<void>
) {
  const owner = accounts.value?.id;
  if (!owner) throw new Error('Sign in before creating a workspace');
  let switched = false;
  const subscription = accounts.subscribe(account => {
    if (account?.id !== owner) switched = true;
  });
  const check = () => {
    if (switched || accounts.value?.id !== owner)
      throw new Error('Workspace account changed');
  };
  try {
    check();
    const id = await create();
    try {
      check();
      await initialize(id, owner, check);
    } finally {
      // If the original user has left, the provider's AccountChanged
      // listener refreshes their workspace list when they sign in again.
      if (accounts.value?.id === owner) await refresh(owner);
    }
    check();
    return id;
  } finally {
    subscription.unsubscribe();
  }
}
