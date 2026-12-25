import type { Request, Response } from 'express';
import isMobile from 'is-mobile';

import { getRequestCookie } from '../../base/utils/request';

/** "Open the desktop page" in the settings of the phone page sets it. */
const DESKTOP_PAGE_COOKIE = 'affine_desktop_page';

/** Whether the answer to this request is the page for phones. */
export function isMobilePageRequest(
  req: Request,
  res: Response,
  basePath: string
): boolean {
  if (!env.selfhosted && !env.namespaces.canary) {
    return false;
  }

  res.vary('Cookie, User-Agent');
  if (getRequestCookie(req, DESKTOP_PAGE_COOKIE)) {
    // Safari forgets after a week what a page has set, but not what a server has.
    res.cookie(DESKTOP_PAGE_COOKIE, '1', {
      path: basePath || '/',
      maxAge: 365 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
    });
    return false;
  }
  return isMobile({ ua: req.headers['user-agent'] ?? undefined });
}
