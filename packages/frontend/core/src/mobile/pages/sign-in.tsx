import { notify } from '@affine/component';
import { SignInPanel } from '@affine/core/components/sign-in';
import type { AuthSessionStatus } from '@affine/core/modules/cloud/entities/session';
import { useI18n } from '@affine/i18n';
import { useCallback, useEffect } from 'react';
// oxlint-disable-next-line no-restricted-imports
import { useNavigate, useSearchParams } from 'react-router-dom';

import { MobileSignInLayout } from '../components/sign-in/layout';

export const Component = () => {
  const t = useI18n();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // For example the invitation that asked to sign in.
  const redirectUrl = searchParams.get('redirect_uri') ?? undefined;
  const error = searchParams.get('error');

  useEffect(() => {
    if (error) {
      notify.error({
        title: t['com.affine.auth.toast.title.failed'](),
        message: error,
      });
    }
  }, [error, t]);

  const leave = useCallback(
    (to = '/') => {
      Promise.resolve(navigate(to, { replace: true })).catch(console.error);
    },
    [navigate]
  );
  const onSkip = useCallback(() => leave(), [leave]);
  const onAuthenticated = useCallback(
    (status: AuthSessionStatus) => {
      if (status === 'authenticated') {
        leave(redirectUrl);
      }
    },
    [leave, redirectUrl]
  );

  return (
    <MobileSignInLayout>
      <SignInPanel
        onSkip={onSkip}
        onAuthenticated={onAuthenticated}
        redirectUrl={redirectUrl}
      />
    </MobileSignInLayout>
  );
};
