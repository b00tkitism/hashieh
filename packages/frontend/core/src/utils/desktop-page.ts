import { navigateApp } from '../bootstrap/app-leave';

/** The server reads it to choose between its pages. Nothing else does. */
const COOKIE = 'affine_desktop_page';

export const hasChosenDesktopPage = () =>
  document.cookie.split('; ').includes(`${COOKIE}=1`);

/** Opens the desktop page on a phone from now on, or the page for phones. */
export function chooseDesktopPage(desktop: boolean) {
  const path = environment.subPath || '/';
  const age = desktop ? 365 * 24 * 60 * 60 : 0;
  document.cookie = `${COOKIE}=1; path=${path}; max-age=${age}; samesite=lax`;
  // Not every address of one page is known to the other.
  navigateApp(() => location.assign(path));
}
