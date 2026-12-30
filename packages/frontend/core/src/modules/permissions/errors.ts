import { UserFriendlyError } from '@affine/error';

/**
 * Whether the server answered that the user is not, or no longer, in the
 * workspace. Asking again gives the same answer.
 */
export function isWorkspaceRefusal(error: unknown) {
  const name = 'SPACE_ACCESS_DENIED';
  return (
    // Errors of realtime requests have no type, only a name and a message.
    (error instanceof Error && error.name === name) ||
    UserFriendlyError.fromAny(error).is(name)
  );
}
