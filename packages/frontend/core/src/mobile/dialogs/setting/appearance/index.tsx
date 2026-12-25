import { chooseDesktopPage } from '@affine/core/utils/desktop-page';
import { useI18n } from '@affine/i18n';

import { SettingGroup } from '../group';
import { RowLayout } from '../row.layout';
import { FontStyleSetting } from './font';
import { LanguageSetting } from './language';
import { ThemeSetting } from './theme';

export const AppearanceGroup = () => {
  const t = useI18n();
  return (
    <SettingGroup title={t['com.affine.mobile.setting.appearance.title']()}>
      <ThemeSetting />
      <FontStyleSetting />
      <LanguageSetting />
      {BUILD_CONFIG.isMobileWeb && environment.isSelfHosted ? (
        <RowLayout
          label={t['com.affine.mobile.setting.desktop-page']()}
          description={t['com.affine.mobile.setting.desktop-page.hint']()}
          onClick={() => chooseDesktopPage(true)}
        />
      ) : null}
    </SettingGroup>
  );
};
