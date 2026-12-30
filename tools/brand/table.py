"""Everything the brand changes in an AFFiNE tree. brand.py does the work.

A path that is missing, or a text that does not occur exactly as often as said
here, stops the command before it writes anything.
"""

NAME = "Hashieh"
NAME_FA = "حاشیه"
# The folder of the desktop app's data and its entry in the system's keyring.
# It keeps this name: with another one the app would start empty and signed out.
DATA_NAME = "BetterAFFiNE"

CORE = "packages/frontend/core/src/"
PUBLIC = "packages/frontend/core/public/"
COMPONENT = "packages/frontend/component/src/"
ADMIN = "packages/frontend/admin/src/"
SERVER = "packages/backend/server/src/"
ELECTRON = "packages/frontend/apps/electron/"
ANDROID = "packages/frontend/apps/android/App/app/src/main/"
IOS = "packages/frontend/apps/ios/App/App/"
SETTINGS = CORE + "desktop/dialogs/setting/"


def sub(old, new, count=1):
    """Replace old, which occurs count times (None: at least once)."""
    return ("sub", old, new, count)


def cut(start, end, new=""):
    """Replace everything from start through the next end. reviewed.txt has a
    digest of what was there, so a change inside it does not go unnoticed."""
    return ("cut", start, end, new)


# --------------------------------------------------------------- 1. the name
# Folders whose sources can put a text on a screen, in a mail or in a file name.
ROOTS = [
    "packages/frontend/core/src",
    "packages/frontend/component/src",
    "packages/frontend/admin/src",
    "packages/frontend/track/src",
    "packages/frontend/plugin-host/src",
    "packages/frontend/electron-api",
    "packages/frontend/apps",
    "packages/common",
    "packages/backend/server/src",
    "blocksuite/affine",
    "blocksuite/framework",
]

# AFFiNE in these texts is no name on a screen, but an identifier: another
# program or stored data expects it exactly so.
PROTECTED = {
    r"Chat With AFFiNE AI": "name of the AI prompt, in the protocol and in stored chats",
    r"scheme: 'AFFiNE'": "origin of the iOS web view: its storage hangs on it",
    r"!== 'AFFiNE Self-hosted'": "name that a server without the brand gives itself",
    r"[Bb]uilt on AFFiNE\.": "says where the program comes from",
    r"'BetterAFFiNE' : `BetterAFFiNE-\$\{buildType\}`": "data folder of the desktop app",
}

# The name can also stand in these. Nothing is replaced here by itself: a new
# place stops `apply`, and a person puts it into EDITS or accepts it.
WATCHED = [
    ("packages/backend/native", r"\.(rs|json|md|txt|toml)$"),
    ("packages/frontend", r"\.(css|scss|rs)$"),
    ("packages/common", r"\.(css|scss|rs)$"),
    ("blocksuite", r"\.(css|scss)$"),
]

# ------------------------------------------------------------ 2. translations
# In this order, in the texts (never the keys) of all languages.
GRAMMAR = {
    "en": [(r"\b([Aa])n AFFiNE\b", r"\1 " + NAME)],
    "ca": [(r"\bd'AFFiNE\b", "de " + NAME)],
    "fr": [(r"\bd'AFFiNE\b", "de " + NAME), (r"\bqu'AFFiNE\b", "que " + NAME)],
    "hi": [("एफ़िन", NAME)],
    "it": [(r"\bd'AFFiNE\b", "di " + NAME)],
    "fa": [(r"AFFiNE Cloud", "ابر " + NAME_FA), (r"AFFiNE Sync", "همگام‌سازی " + NAME_FA)],
    "tr": [(r"\bAFFiNE'(?=[ei]\b)", NAME + "'")],
}
TRANSLATIONS = [
    # A play on the old name.
    (r"affine your collaboration", "refine your collaboration"),
    (r"\bAFFiNE\.Pro\b", "AFFiNE"),
    (r"\bA(?:FFINE|ffine)\b(?=$|[ ,.])", "AFFiNE"),
    # No \b: Japanese, Korean and Chinese write words together.
    (r"(?<![A-Za-z])(?:Better)?AFFiNE(?![A-Za-z])", None),  # None: the name
]
# Texts that end with a link to AFFiNE's people, which the table takes out.
CUT_TEXTS = {
    "com.affine.settings.meetings.enable.description": r"\s*<1>[^<]*</1>\s*[.。۔]?$",
}
# These speak about buying a plan or a licence from the makers of AFFiNE, who
# still sell it. Our name there would claim their product as ours.
TRUE_NAME = (
    r"^com\.affine\.(payment\.(?!ai\.usage-|member-limit\.)"
    r"|settings\.workspace\.license\.)"
)

# ------------------------------------------------------------------ 3. links
UNUSED_CLOUD = "import { isUnusedCloud } from '@affine/core/modules/cloud/unused-cloud';\n"
EDITS = {
    # ---- page titles, link previews, the page for old browsers
    "tools/cli/src/rspack-shared/template.html": [
        sub("<title>AFFiNE</title>", f"<title>{NAME}</title>"),
        sub('    <meta name="twitter:url" content="https://app.affine.pro/" />\n', ""),
        sub('    <meta name="twitter:site" content="@AffineOfficial" />\n', ""),
        sub('    <meta name="twitter:image" content="https://affine.pro/og.jpeg" />\n', ""),
        sub('content="summary_large_image"', 'content="summary"'),
        sub('    <meta property="og:url" content="https://app.affine.pro/" />\n', ""),
        sub('    <meta property="og:image" content="https://affine.pro/og.jpeg" />\n', ""),
        sub("AFFiNE: There can be more than Notion and Miro.", NAME, 2),
    ],
    "tools/cli/src/rspack-shared/html-plugin.ts": [
        cut(
            "const DESCRIPTION = `",
            "`;",
            "const DESCRIPTION = `Notes, whiteboards and databases in one workspace.`;",
        ),
        # Without PUBLIC_PATH, a build would load its scripts from AFFiNE's servers.
        cut("  const domain =\n", "RELEASE_ASSET_PREFIX ?? ''}`;", "  return '/';"),
        sub("  const { BUILD_TYPE } = process.env;\n", ""),
    ],
    "tools/cli/src/rspack-shared/error-handler.js": [
        sub("      '<img src=\"https://cdn.affine.pro/error.png\" />',\n", ""),
        sub("It looks like AFFiNE cannot", f"It looks like {NAME} cannot"),
        cut("      'If the issue persists, visit our <a", "assistance.',\n"),
    ],
    PUBLIC + "manifest.json": [
        sub("AFFiNE: There can be more than Notion and Miro.", NAME),
        sub('"short_name": "AFFiNE"', f'"short_name": "{NAME}"'),
        cut('"description": "AFFiNE is', '",', '"description": "Notes, whiteboards and databases in one workspace.",'),
        # They show AFFiNE.
        cut('  "screenshots": [', "\n  ]", '  "screenshots": []'),
    ],
    PUBLIC + "robots.txt": [cut("# If you would like to crawl AFFiNE", "\n")],
    # Where the tests of the plugin host have the name from.
    "packages/frontend/plugin-host/test/product.mjs": [
        sub("product = 'AFFiNE'", f"product = '{NAME}'"),
        sub("productFa = 'AFFiNE'", f"productFa = '{NAME_FA}'"),
    ],
    "tools/extensions/stage.mjs": [sub("BetterAFFiNE", NAME, 3)],
    # ---- no telemetry: neither new events nor those an older version queued
    "packages/frontend/track/src/telemetry.ts": [
        sub(
            "export async function sendTelemetryEvent(event: TelemetryEvent) {\n",
            "export async function sendTelemetryEvent(event: TelemetryEvent) {\n"
            "  // The only receiver was AFFiNE's own server.\n"
            "  if (event) return { queued: false };\n",
        ),
    ],
    CORE + "modules/telemetry/services/telemetry.ts": [
        sub("officialEndpoint: getOfficialTelemetryEndpoint(channel)", "officialEndpoint: ''"),
        sub("import { getOfficialTelemetryEndpoint } from '../../cloud/constant';\n", ""),
    ],
    CORE + "components/telemetry/index.tsx": [
        sub("if (settings.enableTelemetry === false)", "if (settings)"),
    ],
    CORE + "bootstrap/telemetry.ts": [sub("let enabled = true;", "let enabled = false;"),
        sub("enabled = parsed.enableTelemetry;", "enabled = parsed === undefined;")],
    # ---- the names of the release channels were AFFiNE's too
    CORE + "utils/channel.ts": [
        sub("'AFFiNE Canary'", f"'{NAME}'"),
        sub("'AFFiNE Beta'", f"'{NAME}'"),
        sub("'AFFiNE Internal'", f"'{NAME}'"),
    ],
    # ---- settings
    SETTINGS + "general-setting/about/index.tsx": [
        sub("import { relatedLinks } from './config';\n", ""),
        cut("  const onSwitchTelemetry = useCallback(", "  );\n\n"),
        sub(
            "import { useAppUpdater } from",
            "import { Licenses } from '@affine/core/components/licenses';\nimport { useAppUpdater } from",
        ),
        # Update check, its two switches and the link to AFFiNE's changelog.
        sub("{BUILD_CONFIG.isElectron ? (", "{false ? ("),
        cut(
            "        <SettingRow\n          name={t['com.affine.telemetry.enable']()}",
            "        </SettingRow>\n",
        ),
        cut(
            "      <SettingWrapper title={t['com.affine.aboutAFFiNE.contact.title']()}>",
            "      </SettingWrapper>\n",
        ),
        cut(
            "      <SettingWrapper title={t['com.affine.aboutAFFiNE.community.title']()}>",
            "      </SettingWrapper>\n",
        ),
        cut(
            "      <SettingWrapper title={t['com.affine.aboutAFFiNE.legal.title']()}>",
            "      </SettingWrapper>\n",
            """      <Licenses>
        {open => (
          <SettingWrapper>
            <SettingRow
              name={t['com.affine.aboutAFFiNE.legal.title']()}
              desc="Licences"
              data-testid="open-licenses"
              style={{ cursor: 'pointer' }}
              onClick={open}
            >
              <ArrowRightSmallIcon />
            </SettingRow>
          </SettingWrapper>
        )}
      </Licenses>
""",
        ),
        sub("import { ArrowRightSmallIcon, OpenInNewIcon }", "import { ArrowRightSmallIcon }"),
    ],
    SETTINGS + "index.tsx": [
        # "Star us on GitHub, report an issue."
        cut("              <div className={style.footer}>", "              </div>\n"),
        cut("              <StarAFFiNEModal\n", "/>\n"),
        cut("              <IssueFeedbackModal\n", "/>\n"),
        cut("  const [openIssueFeedbackModal,", "  }, [setOpenStarAFFiNEModal]);\n\n", "\n"),
        sub("import { IssueFeedbackModal } from './issue-feedback-modal';\n", ""),
        sub("import { StarAFFiNEModal } from './star-affine-modal';\n", ""),
        sub("import { ContactWithUsIcon } from '@blocksuite/icons/rc';\n", ""),
        sub("import { Trans, useI18n, useTranslation }", "import { useI18n, useTranslation }"),
        # The plans of AFFiNE Cloud, in an app that does not use it.
        sub(
            "  useEffect(() => {\n    if (\n      isSelfhosted &&\n",
            "  useLayoutEffect(() => {\n    if (\n      isUnusedCloud(currentServer) &&\n"
            "      (settingState.activeTab === 'plans' ||\n"
            "        settingState.activeTab === 'billing')\n    ) {\n"
            "      setSettingState({ activeTab: 'appearance' });\n    }\n"
            "  }, [currentServer, settingState.activeTab]);\n\n"
            "  useEffect(() => {\n    if (\n      isSelfhosted &&\n",
        ),
        sub("import type { DialogComponentProps } from", UNUSED_CLOUD + "import type { DialogComponentProps } from"),
    ],
    SETTINGS + "general-setting/experimental-features/index.tsx": [
        sub("{!!flag.feedbackType && (", "{false && ("),
        cut("const feedbackLink: Record<", "};\n", "const feedbackLink: Record<string, string> = {};\n"),
    ],
    CORE + "modules/feature-flag/constant.ts": [
        cut("    feedbackLink:\n      'https://discord.com/channels/959027316334407691/1280014319865696351/", ",\n"),
        cut("    feedbackLink:\n      'https://discord.com/channels/959027316334407691/1280014319865696351'", ",\n"),
    ],
    SETTINGS + "general-setting/meetings/index.tsx": [
        cut("                <a\n", "                />\n", "                <span hidden />\n"),
    ],
    SETTINGS + "general-setting/meetings/welcome-page.tsx": [
        cut("          <a\n            className={styles.learnMoreLink}", "          </a>\n"),
        sub("import { DualLinkIcon } from '@blocksuite/icons/rc';\n", ""),
    ],
    CORE + "mobile/dialogs/setting/index.tsx": [
        cut("const AFFINE_MOBILE_STORE_URL =", "const DangerZoneGroup =", "const DangerZoneGroup ="),
        sub("      <SupportGroup />\n", ""),
        sub("      <OthersGroup />\n", ""),
        sub("import { OthersGroup } from './others';\n", ""),
        sub("import { notify } from '@affine/component';\n", ""),
        sub("import { UrlService } from '@affine/core/modules/url';\n", ""),
        sub("import { copyTextToClipboard } from '@affine/core/utils/clipboard';\n", ""),
        sub("import { useCallback, useEffect } from 'react';", "import { useEffect } from 'react';"),
        sub("import { RowLayout } from './row.layout';\n", ""),
    ],
    CORE + "mobile/dialogs/setting/about/index.tsx": [
        sub(
            "import { useI18n } from '@affine/i18n';\n",
            "import { Licenses } from '@affine/core/components/licenses';\nimport { useI18n } from '@affine/i18n';\n",
        ),
        sub(
            "    </SettingGroup>\n",
            """      <Licenses>
        {open => (
          <RowLayout
            label={t['com.affine.aboutAFFiNE.legal.title']()}
            onClick={open}
          />
        )}
      </Licenses>
    </SettingGroup>
""",
        ),
    ],
    CORE + "mobile/dialogs/setting/others/index.tsx": [
        cut("      <RowLayout\n", "    </SettingGroup>\n", "    </SettingGroup>\n"),
        sub("import { RowLayout } from '../row.layout';\n", ""),
    ],
    CORE + "mobile/dialogs/setting/subscription/index.tsx": [
        # The page that sells AFFiNE's team plan.
        sub("const AFFINE_TEAM_URL = 'https://affine.pro/teamhub';\n\n", ""),
        cut(
            "      <RowLayout\n        className={styles.planRow}\n        emphasized\n        prefix={<MultiPeopleIcon />}",
            "      />\n",
        ),
        sub("import { DiamondIcon, MultiPeopleIcon }", "import { DiamondIcon }"),
        sub("  const urlService = useService(UrlService);\n", ""),
        sub("import { UrlService } from '@affine/core/modules/url';\n", ""),
        sub(
            "  return (\n    <SettingGroup title",
            "  if (!nativePaywallProvider) return null;\n  return (\n    <SettingGroup title",
        ),
    ],
    # ---- help menu, commands, sidebar
    CORE + "commands/affine-help.tsx": [
        cut("  unsubs.push(\n    registerAffineCommand({\n      id: 'affine:help-whats-new'", "    })\n  );\n"),
        sub("  urlService,\n", ""),
        sub("  urlService: UrlService;\n", "  urlService?: UrlService;\n"),
        sub("import { ContactWithUsIcon, NewIcon }", "import { ContactWithUsIcon }"),
    ],
    CORE + "components/pure/help-island/index.tsx": [
        sub("const DEFAULT_SHOW_LIST: IslandItemNames[] = [\n  'whatNew',\n", "const DEFAULT_SHOW_LIST: IslandItemNames[] = [\n"),
        cut("                urlService.openPopupWindow(", ");\n"),
        sub("  const { globalContextService, urlService } =", "  const { globalContextService } ="),
    ],
    CORE + "components/root-app-sidebar/index.tsx": [
        cut("          <ExternalMenuLinkItem\n", "          />\n"),
        cut("import { ExternalMenuLinkItem }", ";\n"),
        sub("{BUILD_CONFIG.isElectron ? <UpdaterButton /> : <AppDownloadButton />}", "{BUILD_CONFIG.isElectron && <UpdaterButton />}"),
        sub("  AppDownloadButton,\n", ""),
        sub("  JournalIcon,\n", ""),
    ],
    CORE + "components/root-app-sidebar/updater-button.tsx": [
        sub("changelogUnread={appUpdater.changelogUnread}", "changelogUnread={false}"),
    ],
    CORE + "components/hooks/use-app-updater.ts": [
        sub("    urlService.openPopupWindow(BUILD_CONFIG.changelogUrl);\n", ""),
        sub("  }, [setChangelogUnread, urlService]);", "  }, [setChangelogUnread]);"),
        sub("  const urlService = useService(UrlService);\n", ""),
        sub("import { UrlService } from '@affine/core/modules/url';\n", ""),
        sub("import { appSettingAtom, useService }", "import { appSettingAtom }"),
    ],
    CORE + "modules/app-sidebar/views/app-updater-button/index.tsx": [
        cut("        urlService.openPopupWindow(\n", "        );\n"),
    ],
    CORE + "modules/app-sidebar/views/app-download-button/index.tsx": [
        cut("    const url = `https://affine.pro/download", "open(url, '_blank');\n"),
    ],
    CORE + "modules/app-sidebar/views/open-in-app-card/open-in-app-card.tsx": [
        cut("        <div className={styles.subtitleRow}>", "        </div>\n"),
        sub("import { Trans, useI18n }", "import { useI18n }"),
    ],
    CORE + "modules/open-in-app/views/open-in-app-page.tsx": [
        cut("const url =\n  'https://affine.pro/download'", ";\n"),
        cut("  const openDownloadLink = useCallback(", "}, []);\n"),
        cut("        <div className={styles.topNavLinks}>", "        </div>\n"),
        cut("        <Button onClick={openDownloadLink}>", "        </Button>\n"),
        sub("import { Button } from '@affine/component/ui/button';\n", ""),
    ],
    CORE + "modules/template-doc/view/template-list-menu.tsx": [
        cut("      <a\n        href=\"https://affine.pro/blog/how-to-use-template\"", "      </a>\n"),
        sub("  IconButton,\n", ""),
        sub("  DualLinkIcon,\n", ""),
    ],
    CORE + "blocksuite/view-extensions/editor-config/toolbar/copy-as-image.ts": [
        cut("      actions: [\n        {\n          key: 'download',", "      ],\n"),
    ],
    CORE + "components/affine/onboarding/articles/blog-link.tsx": [
        cut("  return (\n    <a", "  );\n", "  return null;\n"),
        sub("import { link } from './blocks.css';\n\n", ""),
    ],
    # ---- the introduction to AFFiNE AI
    CORE + "components/affine/ai-onboarding/general.dialog.tsx": [
        cut("    desc: (\n      <Trans", "      />\n    ),\n", "    desc: null,\n"),
        sub("import { Trans, useI18n }", "import { useI18n }"),
        cut("        <section\n          className={styles.privacy}", "        </section>\n"),
    ],
    CORE + "components/affine/ai-onboarding/local.dialog.tsx": [
        cut("      {\n        key: 'learn-more',", "        },\n      },\n"),
    ],
    # ---- signing in
    CORE + "components/sign-in/sign-in.tsx": [
        cut("            <div className={style.authMessage}>", "            </div>\n"),
        sub("import { Trans, useI18n } from '@affine/i18n';", "import { useI18n } from '@affine/i18n';"),
    ],
    CORE + "components/sign-in/add-selfhosted.tsx": [
        cut("        <div className={styles.authMessage}>", "        </div>\n"),
        # Back leads to the sign-in of AFFiNE Cloud, unless a server was chosen.
        sub(
            "        <Back changeState={changeState} />",
            "        {(!BUILD_CONFIG.isNative || state.server) && (\n          <Back changeState={changeState} />\n        )}",
        ),
        # What it asks of whoever signs in (a captcha, for example): not asked at the start.
        sub(
            "        normalizeURL(baseURL)\n      );\n      changeState(",
            "        normalizeURL(baseURL)\n      );\n      setCloudSignIn(server, true);\n      if (isUnusedCloud(server)) await server.refreshConfig();\n      changeState(",
        ),
        sub("import * as styles from './style.css';\n", ""),
        sub("import { Trans, useI18n } from '@affine/i18n';", "import { isUnusedCloud, setCloudSignIn } from '@affine/core/modules/cloud/unused-cloud';\nimport { useI18n } from '@affine/i18n';"),
    ],
    CORE + "components/sign-in/index.tsx": [
        sub(
            "    step: initStep\n",
            "    // The apps ask for the address of a server. They used to begin with\n"
            "    // AFFiNE Cloud, which still opens if its address is entered.\n"
            "    step: BUILD_CONFIG.isNative && !initialServerBaseUrl\n"
            "      ? 'addSelfhosted'\n      : initStep\n",
        ),
    ],
    CORE + "components/hooks/affine/use-selfhost-login-version-guard.tsx": [
        cut("        <a\n", "        </a>\n"),
    ],
    # AFFiNE Cloud in the apps: an account that is signed in keeps working,
    # everyone else neither sees it nor contacts it.
    CORE + "components/workspace-selector/user-with-workspace-list/workspace-list/index.tsx": [
        sub(
            "  }, [globalDialogService, server.baseUrl]);\n",
            "  }, [globalDialogService, server.baseUrl]);\n\n"
            "  if (!workspaces.length && isUnusedCloud(server)) return null;\n",
        ),
        sub("import { useSignOut } from", UNUSED_CLOUD + "import { useSignOut } from"),
    ],
    CORE + "mobile/components/workspace-selector/menu.tsx": [
        sub(
            "  }, [globalDialogService, server.baseUrl]);\n",
            "  }, [globalDialogService, server.baseUrl]);\n\n"
            "  if (!workspaces.length && isUnusedCloud(server)) return null;\n",
        ),
        sub("import { useI18n } from '@affine/i18n';\n", UNUSED_CLOUD + "import { useI18n } from '@affine/i18n';\n"),
    ],
    # In the browser there is one server, ours, and it is chosen.
    CORE + "desktop/dialogs/create-workspace/index.tsx": [
        sub(
            "  const [inputServerId, setInputServerId] = useState(\n    serverId ?? 'affine-cloud'\n  );\n\n"
            "  const serversService = useService(ServersService);\n",
            "  const serversService = useService(ServersService);\n"
            "  const [inputServerId, setInputServerId] = useState(\n    () =>\n      serverId ??\n"
            "      preferredServer(serversService.servers$.value)?.id ??\n      'local'\n  );\n\n",
        ),
        sub("import {\n  type DialogComponentProps,\n", UNUSED_CLOUD.replace("isUnusedCloud", "preferredServer") + "import {\n  type DialogComponentProps,\n"),
    ],
    CORE + "desktop/dialogs/create-workspace/server-selector.tsx": [
        sub("          {servers.map(server => (\n", "          {servers.filter(s => !isUnusedCloud(s)).map(server => (\n"),
        sub("import { useI18n } from '@affine/i18n';\n", UNUSED_CLOUD + "import { useI18n } from '@affine/i18n';\n"),
    ],
    CORE + "desktop/dialogs/enable-cloud/index.tsx": [
        sub(
            "  const serverList = useLiveData(serversService.servers$);\n",
            "  const serverList = useLiveData(serversService.servers$).filter(\n    s => !isUnusedCloud(s)\n  );\n",
        ),
        sub(
            "useState<Server>(serverList[0]);",
            "useState<Server>(\n    () => preferredServer(serverList) ?? serverList[0]\n  );",
        ),
        sub("import {\n  type DialogComponentProps,\n", UNUSED_CLOUD.replace("{ ", "{ preferredServer, ") + "import {\n  type DialogComponentProps,\n"),
    ],
    CORE + "modules/cloud/server-name.ts": [
        # Else an unbranded server is "Hashieh Self-hosted (AFFiNE Self-hosted)".
        sub(
            "  return serverName && serverName !== DEFAULT_SELF_HOSTED_SERVER_NAME\n",
            "  return serverName &&\n    serverName !== 'AFFiNE Self-hosted' &&\n    serverName !== DEFAULT_SELF_HOSTED_SERVER_NAME\n",
        ),
    ],
    CORE + "modules/cloud/constant.ts": [
        # In the browser this is the name of our own server until it has answered.
        sub("serverName: 'AFFiNE Cloud'", f"serverName: BUILD_CONFIG.isNative ? 'AFFiNE Cloud' : '{NAME}'", 5),
    ],
    CORE + "modules/cloud/entities/server.ts": [
        sub(
            "  readonly revalidateConfig = effect(\n    exhaustMap(() => {\n",
            "  readonly revalidateConfig = effect(\n    exhaustMap(() => {\n"
            "      if (isSilentCloud(this)) return EMPTY;\n",
        ),
        sub("import { exhaustMap, map, tap } from 'rxjs';", "import { EMPTY, exhaustMap, map, tap } from 'rxjs';"),
        sub("import type { ServerConfig, ServerMetadata } from '../types';\n", "import type { ServerConfig, ServerMetadata } from '../types';\nimport { isSilentCloud } from '../unused-cloud';\n"),
    ],
    CORE + "modules/cloud/services/graphql.ts": [
        sub(
            "    try {\n      return await this.rawGql(options);\n",
            "    if (isSilentCloud(this.framework.get(ServerService).server)) {\n"
            "      // What AFFiNE Cloud answers without an account, without asking it.\n"
            "      if (/^query [^{]*\\{\\s*currentUser\\b/.test(options.query.query)) {\n"
            "        return { currentUser: null } as QueryResponse<Query>;\n"
            "      }\n"
            "      throw new UserFriendlyError({\n"
            "        status: 401,\n"
            "        code: 'UNAUTHENTICATED',\n"
            "        type: 'AUTHENTICATION_REQUIRED',\n"
            "        name: 'AUTHENTICATION_REQUIRED',\n"
            "        message: 'You must sign in first to access this resource.',\n"
            "      });\n    }\n\n"
            "    try {\n      return await this.rawGql(options);\n",
        ),
        sub("import { AuthService } from './auth';\n", "import { isSilentCloud } from '../unused-cloud';\nimport { AuthService } from './auth';\n"),
        sub("import type { FetchService } from './fetch';\n", "import type { FetchService } from './fetch';\nimport { ServerService } from './server';\n"),
    ],
    SETTINGS + "general-setting/index.tsx": [
        # The plans of AFFiNE Cloud, in an app that does not use it.
        sub(
            "    serverService.server.features$.map(f => f?.payment)\n",
            "    serverService.server.features$.map(\n"
            "      f => f?.payment && !isUnusedCloud(serverService.server)\n    )\n",
        ),
        sub("import { useI18n } from '@affine/i18n';\n", UNUSED_CLOUD + "import { useI18n } from '@affine/i18n';\n"),
    ],
    # The links to them. Addresses like settings?tab=plans: see setting/index.tsx above.
    CORE + "blocksuite/database-block/properties/file/view.tsx": [
        sub(
            "            <a className={styles.upgradeLink} onClick={jumpToPricePlan}>\n              Upgrade to Pro\n            </a>\n",
            "            {isUnusedCloud(server) ? null : (\n"
            "              <a className={styles.upgradeLink} onClick={jumpToPricePlan}>\n"
            "                Upgrade to Pro\n              </a>\n            )}\n",
        ),
        sub(
            "  const workspaceDialogService = useService(WorkspaceDialogService);\n",
            "  const { server } = useService(ServerService);\n"
            "  const workspaceDialogService = useService(WorkspaceDialogService);\n",
        ),
        sub(
            "import { WorkspaceDialogService } from '../../../../modules/dialogs';\n",
            "import { ServerService } from '../../../../modules/cloud';\n"
            "import { isUnusedCloud } from '../../../../modules/cloud/unused-cloud';\n"
            "import { WorkspaceDialogService } from '../../../../modules/dialogs';\n",
        ),
    ],
    CORE + "blocksuite/view-extensions/editor-view/file-size-limit.ts": [
        # The button on a file that is too big. Without this function there is none.
        sub(
            "    onOverFileSize() {\n",
            "    onOverFileSize = isUnusedCloud(framework.get(ServerService).server)\n"
            "      ? undefined\n      : () => {\n",
        ),
        sub("      track.$.paywall.storage.viewPlans();\n    }\n", "      track.$.paywall.storage.viewPlans();\n    };\n"),
        sub(
            "import { WorkspaceDialogService } from",
            "import { ServerService } from '@affine/core/modules/cloud';\n" + UNUSED_CLOUD
            + "import { WorkspaceDialogService } from",
        ),
    ],
    CORE + "modules/cloud/services/auth.ts": [
        sub(
            "  private onServerStarted() {\n    this.session.revalidate();\n",
            "  private readonly revalidate = () => {\n"
            "    const { id } = this.serverService.server;\n"
            "    if (!isSilentCloud({ id, account$: this.session.account$ })) {\n"
            "      this.session.revalidate();\n    }\n  };\n\n"
            "  private onServerStarted() {\n    this.revalidate();\n",
        ),
        sub(
            "  private onApplicationFocused() {\n    this.session.revalidate();\n",
            "  private onApplicationFocused() {\n    this.revalidate();\n",
        ),
        sub("import type { AuthStore } from '../stores/auth';\n", "import type { AuthStore } from '../stores/auth';\nimport { isSilentCloud, setCloudSignIn } from '../unused-cloud';\n"),
        # Every way to sign in begins with this function.
        sub(
            "  private async assertSupportedServerVersion() {\n    const server = this.serverService.server;\n",
            "  private async assertSupportedServerVersion() {\n    const server = this.serverService.server;\n"
            "    setCloudSignIn(server, true);\n",
        ),
        sub(
            "        if (account === null) {\n",
            "        if (account === null) {\n          setCloudSignIn(this.serverService.server, false);\n",
        ),
    ],
    CORE + "blocksuite/view-extensions/link-preview-service/link-preview-service.ts": [
        sub("  const linkPreviewUrl = resolve", "  const linkPreviewUrl = isUnusedCloud(server) ? null : resolve"),
        sub("  const imageProxyUrl = resolve", "  const imageProxyUrl = isUnusedCloud(server) ? null : resolve"),
        sub(
            "import { ServerService } from '../../../modules/cloud/services/server';\n",
            "import { ServerService } from '../../../modules/cloud/services/server';\n"
            "import { isUnusedCloud } from '../../../modules/cloud/unused-cloud';\n",
        ),
    ],
    CORE + "blocksuite/block-suite-editor/blocksuite-editor.tsx": [
        sub(
            "      BUILD_CONFIG.imageProxyUrl,\n      server.baseUrl\n",
            "      BUILD_CONFIG.imageProxyUrl,\n      isUnusedCloud(server) ? location.origin : server.baseUrl\n",
        ),
        sub("import { ServerService } from '@affine/core/modules/cloud';\n", "import { ServerService } from '@affine/core/modules/cloud';\n" + UNUSED_CLOUD),
    ],
    "blocksuite/affine/shared/src/consts/index.ts": [
        # Exporting a page sent the addresses of its pictures to AFFiNE.
        sub("'https://affine-worker.toeverything.workers.dev/api/worker/image-proxy'", "'/api/worker/image-proxy'"),
    ],
    CORE + "mobile/components/share-import-controller/preview-route-owner.ts": [
        # The app asked AFFiNE's server for the preview of every shared link.
        sub(
            "this.setRoute(undefined, OFFICIAL_ENDPOINT, 'official');",
            "this.setRoute(undefined, undefined, 'official');",
        ),
    ],
    # ---- pages without a workspace: sign-in, invitation, errors, shared notes
    COMPONENT + "components/affine-other-page-layout/use-nav-config.ts": [
        cut("  const t = useI18n();", "  );\n", "  return useMemo((): { title: string; path: string }[] => [], []);\n"),
        sub("import { useI18n } from '@affine/i18n';\n", ""),
    ],
    COMPONENT + "components/affine-other-page-layout/mobile-navbar.tsx": [
        sub("  return (\n    <div className={styles.hideInWideScreen}>", "  if (!navConfig.length) return null;\n  return (\n    <div className={styles.hideInWideScreen}>"),
    ],
    COMPONENT + "components/affine-other-page-layout/layout.tsx": [
        cut("  const openDownloadLink = useCallback(", "}, []);\n"),
        cut("          <Button\n            onClick={openDownloadLink}", "          </Button>\n"),
        sub("import { Button } from '@affine/component/ui/button';\n", ""),
        sub("import { useI18n } from '@affine/i18n';\n", ""),
        sub("  const t = useI18n();\n\n", ""),
        sub("import { type ReactNode, useCallback } from 'react';", "import type { ReactNode } from 'react';"),
    ],
    COMPONENT + "components/auth-components/onboarding-page.tsx": [
        cut("      <footer className={styles.footer}>", "      </footer>\n"),
        sub("import { Divider } from '../../ui/divider';\n", ""),
    ],
    COMPONENT + "components/import-page/index.tsx": [
        cut("AFFiNE will gradually support", "        </a>\n", f"{NAME} will gradually support more and more file types for import.\n"),
    ],
    COMPONENT + "components/page-detail-skeleton/index.tsx": [
        cut("            <div className={styles.text} data-longer-loading={true}>\n              <Trans", "            </div>\n"),
        sub("import { Trans, useI18n } from '@affine/i18n';", "import { useI18n } from '@affine/i18n';"),
    ],
    CORE + "components/affine/affine-error-boundary/error-basic/error-detail.tsx": [
        cut("export function ContactUS() {\n", "\n}\n", "export function ContactUS() {\n  return null;\n}\n"),
        sub("import { Trans, useI18n } from '@affine/i18n';", "import { useI18n } from '@affine/i18n';"),
    ],
    CORE + "desktop/pages/workspace/share/share-footer.tsx": [
        cut("  const t = useI18n();", "\n  );\n", "  return null;\n"),
        cut("import { useI18n }", "share-footer.css';\n\n"),
    ],
    CORE + "desktop/pages/workspace/share/share-page.tsx": [
        sub('    <a\n      href="https://affine.pro"\n      target="_blank"\n', "    <span\n"),
        sub('      className={styles.link}\n      rel="noreferrer"\n', "      className={styles.link}\n"),
        sub("      <Logo1Icon fontSize={20} />\n    </a>", "      <Logo1Icon fontSize={20} />\n    </span>"),
    ],
    # ---- import window and error texts
    SETTINGS + "workspace-setting/integration/constants.tsx": [
        # A browser extension for AFFiNE's own website.
        cut("  {\n    id: 'web-clipper' as const,", "  },\n"),
        sub("import { AiIcon, Logo1Icon, TodayIcon }", "import { AiIcon, TodayIcon }"),
    ],
    CORE + "desktop/dialogs/import/index.tsx": [
        cut("      <div className={style.importModalTip}>", "      </div>\n"),
        cut(") : (\n        <p className={style.importStatusContent}>\n          {t['com.affine.import.status.success.message']", "        </p>\n      )}", ") : null}"),
        cut("        <Button\n          onClick={() => {\n            urlService.openPopupWindow(BUILD_CONFIG.discordUrl);", "        </Button>\n"),
        sub("  const urlService = useService(UrlService);\n", ""),
        sub("import { UrlService } from '@affine/core/modules/url';\n", ""),
    ],
    CORE + "blocksuite/ai/messages/error.ts": [
        cut("  const contactSupport = () => {", "  };\n\n"),
        sub("If this issue persists please let us know.", "please try again."),
        sub("props.actionText ?? 'Contact us'", "props.actionText ?? 'Retry'"),
        sub("props.actionTooltip ?? 'support@toeverything.info'", "props.actionTooltip ?? ''"),
        sub("props.onClick ?? contactSupport", "props.onClick ?? props.onRetry"),
        sub("props.showAction ?? true", "props.showAction ?? !!props.onClick"),
    ],
    CORE + "blocksuite/ai/widgets/ai-panel/components/state/error.ts": [
        cut("Please try again later. If this issue", "            </a>\n", "Please try again later.\n"),
    ],
    "blocksuite/affine/widgets/linked-doc/src/import-doc/import-doc.ts": [
        cut("          AFFiNE will gradually support", "          >\n", f"          {NAME} will gradually support more file formats for import.\n"),
    ],
    "blocksuite/framework/std/src/inline/components/v-element.ts": [
        cut("\n          Please go to https://github.com/toeverything", "to report it."),
    ],
    "blocksuite/framework/std/src/inline/components/v-line.ts": [
        cut("\n            Please go to https://github.com/toeverything", "to report it."),
    ],
    "blocksuite/affine/blocks/embed/src/embed-html-block/configs/tooltips.ts": [
        sub("@AFFiNEOfficial", f"@{NAME}"),
    ],
    "blocksuite/affine/blocks/embed/src/embed-github-block/configs/tooltips.ts": [
        sub("toeverything/", f"{NAME.lower()}/"),
    ],
    # ---- fonts and pictures came from AFFiNE's servers; the app has the fonts
    "blocksuite/affine/shared/src/services/font-loader/config.ts": [
        sub("https://cdn.affine.pro/fonts/", "/fonts/", 29),
    ],
    "blocksuite/affine/shared/src/adapters/pdf/fonts.ts": [
        sub("const PDF_FONT_CDN = 'https://cdn.affine.pro/fonts/';\n\n", ""),
        sub("const urls = [PDF_FONT_CDN + source.file];", "const urls: string[] = [];"),
    ],
    CORE + "modules/typst/renderer/runtime.ts": [
        sub("https://cdn.affine.pro/fonts/Inter-Regular.woff'", "/fonts/Inter-Regular.woff2'"),
        sub("https://cdn.affine.pro/fonts/Inter-SemiBold.woff'", "/fonts/Inter-SemiBold.woff2'"),
        sub("https://cdn.affine.pro/fonts/Inter-Italic.woff'", "/fonts/Inter-Italic.woff2'"),
        sub("https://cdn.affine.pro/fonts/Inter-SemiBoldItalic.woff'", "/fonts/Inter-SemiBoldItalic.woff2'"),
        sub("  'https://cdn.affine.pro/fonts/SarasaGothicCL-Regular.ttf',\n", ""),
    ],
    CORE + "blocksuite/ai/slides/template.ts": [
        sub(f"https://cdn.affine.pro/ppt-images/background/basic_{n}_selection_background.png", "/imgs/slide.png")
        for n in (2, 3, 4)
    ],
    # A page on AFFiNE's server showed the HTML of a code block. In the app
    # itself, without an origin, it is as far from the notes as it was there.
    CORE + "blocksuite/view-extensions/code-block-preview/iframe-container.ts": [
        cut("  // force reload iframe\n", "container.html';\n"),
        sub("    'allow-scripts',\n    'allow-same-origin'\n", "    'allow-scripts'\n"),
        cut("  iframe.onload = () => {\n", "  };\n",
            "  // Else a link to #part of the page would load the app itself in the frame.\n"
            "  // A page with a <base> of its own keeps it, for its pictures: the first one counts.\n"
            "  const page = new DOMParser().parseFromString(html, 'text/html');\n"
            "  iframe.srcdoc = page.querySelector('base[href]')\n"
            "    ? html\n"
            "    : html.replace(\n"
            "        /^(?:\\s|<!--[^]*?-->)*(?:<!doctype[^>]*>)?/i,\n"
            "        '$&<base href=\"about:srcdoc\">'\n"
            "      );\n"),
    ],
    # ---- the logo as a drawing in the code
    CORE + "blocksuite/ai/_common/icons.ts": [
        cut(
            '        <path\n          d="M30.6764',
            '        <path\n          d="M39.4552',
            '        <g transform="translate(14.5 8) scale(0.34) translate(-2 -4)" fill="none" stroke-linecap="round" stroke-linejoin="round">\n'
            '          <path d="M27 33H63C42 38 27 48 27 63C27 80 46 85 63 79" stroke=${color} stroke-width="11" />\n'
            '          <path d="M79 27V81" stroke="#ff6a45" stroke-width="6" />\n'
            '        </g>\n        <path\n          d="M39.4552',
        ),
        cut('        <path\n          d="M39.4552', "        />\n"),
    ],
    ADMIN + "modules/accounts/components/logo.tsx": [
        sub('viewBox="0 0 20 20"', 'viewBox="0 0 100 100"'),
        sub('      fill="none"\n', '      fill="none"\n      strokeLinecap="round"\n      strokeLinejoin="round"\n'),
        cut(
            "      <path\n",
            "      />\n",
            '      <g transform="translate(-2 -4)">\n'
            '        <path d="M27 33H63C42 38 27 48 27 63C27 80 46 85 63 79" stroke="currentColor" strokeWidth="11" />\n'
            '        <path d="M79 27V81" stroke="#ff6a45" strokeWidth="6" />\n      </g>\n',
        ),
    ],
    # ---- administration
    ADMIN + "modules/about/about.tsx": [
        sub("'AFFiNE Canary'", f"'{NAME}'"),
        sub("'AFFiNE Beta'", f"'{NAME}'"),
        sub("'AFFiNE Internal'", f"'{NAME}'"),
        cut("const links = [\n", "\n];\n", "const links = [\n  {\n    href: '/licenses.txt',\n    icon: <AlbumIcon size={20} />,\n    label: 'Licences',\n  },\n];\n"),
        cut("import {\n  AlbumIcon,", "lucide-react';\n", "import { AlbumIcon, ChevronRightIcon } from 'lucide-react';\n"),
    ],
    # ---- server
    SERVER + "core/config/resolver.ts": [
        # The question "is there a newer AFFiNE" went to affine.pro.
        cut("    if (!this.selfhosted) {\n      return null;\n    }\n", "      return null;\n    }\n  }\n}\n", "    return null;\n  }\n}\n"),
        cut("const RELEASE_CHANNEL_MAP =", "]);\n\n"),
        sub("  private readonly logger = new Logger(ServerConfigResolver.name);\n\n", ""),
        sub("import { Logger } from '@nestjs/common';\n", ""),
        sub("import { Config, hasNewerVersion, URLHelper }", "import { Config, URLHelper }"),
        sub("import { DeploymentType, Namespace }", "import { DeploymentType }"),
        sub("'AFFiNE Canary Cloud'", f"'{NAME}'"),
        sub("'AFFiNE Beta Cloud'", f"'{NAME}'"),
    ],
    SERVER + "core/doc-renderer/controller.ts": [
        sub("opts?.avatar ?? 'https://affine.pro/og.jpeg'", "opts?.avatar ??\n      `${(this.config.server.externalUrl ?? '').replace(/\\/$/, '')}/favicon-192.png`"),
        sub('    <meta name="twitter:site" content="@AffineOfficial" />\n', ""),
    ],
    SERVER + "mails/components/footer.tsx": [
        cut('      <Section align="center" width="auto" style={{', "      </Section>\n"),
        cut("          <td>One hyper-fused", "</td>\n", f"          <td>{NAME} · {NAME_FA}</td>\n"),
        cut('      <Section align="center" width="auto">\n        <Row style={TextStyles}>\n          <td>Copyright</td>', "      </Section>\n"),
        sub("import { Img } from '@react-email/img';\nimport { Link } from '@react-email/link';\n", ""),
    ],
    SERVER + "mails/components/template.tsx": [
        # A mail has no address of ours to load a picture from.
        cut('            <Link href="https://affine.pro">', "            </Link>\n", f"            <strong>{NAME}</strong>\n"),
        sub("import { Img } from '@react-email/img';\n", ""),
        sub("import { Link } from '@react-email/link';\n", ""),
    ],
    "packages/backend/native/src/llm/assets/prompts/built-in.json": [
        sub("Elite Editorial Specialist for AFFiNE", f"Elite Editorial Specialist for {NAME}"),
        sub("under direct commission from AFFiNE", f"under direct commission from {NAME}"),
        sub("The standards set by AFFiNE", f"The standards set by {NAME}"),
        sub('trademarks like \\"AFFiNE\\"', f'trademarks like \\"{NAME}\\"'),
        sub("(Per AFFiNE Contractual", f"(Per {NAME} Contractual"),
        sub("mandated by AFFiNE for", f"mandated by {NAME} for"),
        sub(
            "You are AFFiNE AI, a professional and humorous copilot within AFFiNE. Powered by the latest agentic model provided by OpenAI, Anthropic, Google and AFFiNE, you assist users within AFFiNE",
            f"You are {NAME} AI, a professional and humorous copilot within {NAME}. Powered by the latest agentic model provided by OpenAI, Anthropic, Google and others, you assist users within {NAME}",
        ),
        sub(
            "an open-source, all-in-one productivity tool, and AFFiNE is developed by Toeverything Pte. Ltd., a Singapore-registered company with a diverse international team. AFFiNE integrates",
            f"an all-in-one productivity tool that is built on the open-source project AFFiNE of Toeverything Pte. Ltd. {NAME} integrates",
        ),
    ],
    # How our server introduces itself where people sign in with another account.
    "packages/backend/native/src/runtime/backend_runtime/auth_session/oauth_http.rs": [
        sub('"AFFiNE-Server"', f'"{NAME}-Server"', 2),
    ],
    # ---- desktop app
    ELECTRON + "scripts/make-env.ts": [
        sub("const productName = stableBuild ? 'BetterAFFiNE' : `BetterAFFiNE-${buildType}`;",
            f"const productName = stableBuild ? '{NAME}' : `{NAME}-${{buildType}}`;\n"
            "// Names the data folder and the entry in the keyring. Changing it loses both.\n"
            f"const dataName = stableBuild ? '{DATA_NAME}' : `{DATA_NAME}-${{buildType}}`;"),
        sub("  buildType,\n  icnsPath,", "  buildType,\n  dataName,\n  icnsPath,"),
    ],
    ELECTRON + "forge.config.mjs": [
        sub("  buildType,\n  icnsPath,", "  buildType,\n  dataName,\n  icnsPath,"),
        sub(
            "      packageJson.productName = productName;\n",
            "      packageJson.productName = dataName;\n"
            "      // The desktop file the packages install, for the icon in the task bar.\n"
            "      packageJson.desktopName = `${productName.toLowerCase()}.desktop`;\n",
        ),
        sub(
            "'Allow BetterAFFiNE to capture",
            f"'Allow {NAME} to capture",
        ),
        sub(
            "    options: {\n        name: productName.toLowerCase(),\n".replace("    options", "  options"),
            "  options: {\n        name: productName.toLowerCase(),\n"
            "        genericName: 'Notes',\n"
            "        // The packager has no setting for these. It writes this one into a line.\n"
            "        priority:\n"
            "          'optional\\nConflicts: betteraffine\\nReplaces: betteraffine\\nProvides: betteraffine',\n"
            "        maintainer: productName,\n"
            "        description: 'Notes, whiteboards and databases in one workspace.',\n"
            "        productDescription:\n          'Notes, whiteboards and databases in one workspace. Built on AFFiNE.',\n",
        ),
    ],
    ELECTRON + "package.json": [
        sub('"author": "toeverything"', f'"author": "{NAME}"'),
        sub('"description": "AFFiNE Desktop App"', f'"description": "{NAME}"'),
        sub('  "homepage": "https://github.com/toeverything/AFFiNE",\n', ""),
    ],
    ELECTRON + "src/main/index.ts": [
        sub(
            "  .whenReady()\n",
            "  .whenReady()\n  .then(() => {\n"
            "    // Data folder and keyring were chosen by the old name and stay there.\n"
            "    // From here on, windows, menus and notifications say the new one.\n"
            "    for (const name of ['userData', 'sessionData', 'logs'] as const) {\n"
            "      app.setPath(name, app.getPath(name));\n    }\n"
            f"    app.setName('{NAME}');\n  }})\n",
        ),
    ],
    ELECTRON + "src/main/application-menu/create.ts": [
        cut("        {\n          label: 'Learn More',", "          },\n        },\n"),
        cut("        {\n          label: 'Check for Updates',", "          },\n        },\n"),
        cut("        {\n          label: 'Documentation',", "          },\n        },\n"),
        sub("import { checkForUpdates } from '../updater';\n", ""),
    ],
    ELECTRON + "resources/affine.metainfo.xml": [
        cut('  <url type="homepage">', '<url type="contribute">https://docs.affine.pro/contributing</url>\n'),
        cut("  <screenshots>", "  </screenshots>\n"),
        cut("      <url>https://github.com/toeverything/AFFiNE/releases", "</url>\n"),
        cut("    <p>AFFiNE is a workspace", "</p>", f"    <p>{NAME} is a workspace for notes, whiteboards and databases. It is built on AFFiNE.</p>"),
        sub('<launchable type="desktop-id">affine.desktop<', f'<launchable type="desktop-id">{NAME.lower()}.desktop<'),
        sub("#1e96eb", "#1b1d23"),
    ],
    # ---- Android
    ANDROID + "java/app/affine/pro/ai/chat/ui/Message.kt": [sub('"Affine AI"', f'"{NAME} AI"')],
    ANDROID + "java/app/affine/pro/components/Markdown.kt": [
        sub("https://affine.pro/_next/static/media/logo.1e7b6b7e.svg", "https://example.com/logo.svg"),
        sub("AFFiNE 官网](https://affine.pro)", "example](https://example.com)"),
    ],
    ANDROID + "res/values/styles.xml": [
        sub('<item name="windowSplashScreenBackground">#FFFFFF</item>', '<item name="windowSplashScreenBackground">#1B1D23</item>'),
    ],
}

# Kept on purpose. brand.py wants every other address of AFFiNE gone from ROOTS.
KEPT_ADDRESSES = [
    (r"/(payment|license|billing|plans|upgrade-success|ai-upgrade-success|upgrade-to-team)/", "selling and licensing of AFFiNE's plans; not touched"),
    (r"^packages/frontend/core/src/modules/cloud/constant\.ts$", "AFFiNE Cloud, for accounts that are signed in to it"),
    (r"preview-route-owner\.ts$", "link previews in a workspace of AFFiNE Cloud"),
    (r"^packages/frontend/apps/electron/src/main/(protocol|security/redirect-proxy)\.ts$", "which origins may talk to the app; nobody is sent there"),
    (r"affine-update-provider\.ts$", "not in use: the update server comes from BETTERAFFINE_UPDATE_URL"),
    (r"/navigation/utils\.ts$", "recognises a link into a workspace"),
    (r"embed-iframe-block/configs/providers/generic\.ts$", "pages that may not be embedded"),
    (r"^packages/frontend/plugin-host/src/embeds\.ts$", "pages a plugin may not embed"),
    (r"(helpers/url|utils/redirect-allowlist)\.ts$", "allowed targets of a redirect"),
    (r"^packages/backend/server/src/core/(auth/dev|features/service)\.ts$", "accounts of AFFiNE's own staff and test data"),
    (r"^packages/backend/server/src/mails/", "example data of the mail preview, never sent"),
    (r"^packages/frontend/apps/ios/", "iOS is not built or tested by this project"),
    (r"^packages/frontend/apps/android/", "package names of the Kotlin code"),
    (r"^packages/frontend/apps/electron/(package\.json|resources/affine\.metainfo\.xml)$", "source and licence of AFFiNE"),
]

# --------------------------------------------------------------- 4. pictures
ICONS = ELECTRON + "resources/icons/"
APPICON = IOS + "Assets.xcassets/"
ASSETS = {
    **{PUBLIC + f"favicon-{n}.png": f"icon-{n}.png" for n in (32, 36, 48, 72, 96, 144, 192)},
    PUBLIC + "favicon.ico": "icon.ico",
    PUBLIC + "apple-touch-icon.png": "square-512.png",
    PUBLIC + "imgs/affine-text-logo.png": "icon-192.png",
    **{PUBLIC + f"imgs/app-icon-{c}.ico": "icon.ico" for c in ("stable", "beta", "canary", "internal")},
    COMPONENT + "components/affine-other-page-layout/assets/other-page.light.png": "other-page.light.png",
    COMPONENT + "components/affine-other-page-layout/assets/other-page.dark.png": "other-page.dark.png",
    # Shortened, so that they end before the old name comes into the picture.
    **{PUBLIC + f"onboarding/ai-onboarding.general.{n}.mp4": f"intro-{n}.mp4" for n in (1, 2, 5)},
    ADMIN + "modules/auth/logo.svg": "mark.svg",
    ADMIN + "modules/setup/logo.svg": "mark.svg",
    **{f"tools/extensions/icons/{n}.png": f"icon-{n}.png" for n in (16, 32, 36, 48, 64, 72, 96, 144, 180, 192, 512, 1024)},
    "tools/extensions/icons/app.ico": "icon.ico",
    "tools/extensions/icons/app.icns": "icon.icns",
    **{ICONS + f"icon{c}.{e}": f"icon.{e}" for c in ("", "_beta", "_canary", "_internal") for e in ("ico", "icns")},
    **{ICONS + f"icon{c}.png": "icon-1024.png" for c in ("", "_beta", "_canary")},
    **{ICONS + f"icon_{c}_{n}x{n}.png": f"icon-{n}.png" for c in ("stable", "beta", "canary", "internal") for n in (64, 512)},
    ICONS + "tray-icon.png": "tray.png",
    ICONS + "dmg-background.png": "dmg.png",
    ICONS + "dmg-background@2x.png": "dmg@2x.png",
    ICONS + "nsis-sidebar.bmp": "nsis-sidebar.bmp",
    ICONS + "affine_installing.gif": "installing.gif",
    ANDROID + "ic_launcher-playstore.png": "square-512.png",
    ANDROID + "res/drawable/ic_launcher_background.xml": "ic_launcher_background.xml",
    ANDROID + "res/drawable/ic_launcher_foreground.xml": "ic_launcher_foreground.xml",
    **{
        ANDROID + f"res/mipmap-{d}/ic_launcher{r}.webp": f"launcher{r.replace('_', '-')}-{n}.webp"
        for d, n in (("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192))
        for r in ("", "_round")
    },
    **{APPICON + f"AppIcon.appiconset/{n}.png": "square-1024.png" for n in ("light", "dark@1024", "dark@trans")},
    APPICON + "NativeLoginLogo.imageset/native-login-logo.png": "mark-128.png",
    **{APPICON + f"Splash.imageset/affine@png-{i}.png": f"mark-{n}.png" for i, n in ((1, 512), (2, 512), (3, 128))},
    **{APPICON + f"Splash.imageset/dark@{n}.png": f"mark-dark-{m}.png" for n, m in ((128, 128), (256, 512), (512, 512))},
}
NEW_FILES = {
    PUBLIC + "imgs/slide.png": "slide.png",
    COMPONENT + "components/brand/index.tsx": "logo.tsx.in",
    CORE + "components/licenses/index.tsx": "licenses.tsx.in",
    CORE + "modules/cloud/unused-cloud.ts": "unused-cloud.ts.in",
    CORE + "modules/cloud/unused-cloud.spec.ts": "unused-cloud.spec.ts.in",
}
STICKERS = "packages/frontend/templates/stickers/"
# A magic wand. Only its name, which the sticker panel shows, was AFFiNE's.
RENAMED = {
    STICKERS + f"Paper/{part}/AFFiNE AI.svg": STICKERS + f"Paper/{part}/Magic.svg" for part in ("Content", "Cover")
}
REMOVED = [
    SETTINGS + "general-setting/about/config.tsx",
    STICKERS + "Contorted Stickers/Content/AFFiNE.svg",
    STICKERS + "Contorted Stickers/Cover/AFFiNE.svg",
    PUBLIC + "imgs/screenshot1.png",
    PUBLIC + "imgs/screenshot2.png",
    PUBLIC + "imgs/screenshot3.png",
    # Pictures of AFFiNE's first notes. Nothing shows them any more.
    *(
        PUBLIC + f"static/{name}.gif"
        for name in (
            "1326bc48553a572c6756d9ee1b30a0dfdda26222fc2d2c872b14e609",
            "27f983d0765289c19d10ee0b51c00c3c7665236a1a82406370d46e0a",
            "28516717d63e469cd98729ff46be6595711898bab3dc43302319a987",
            "9288be57321c8772d04e05dbb69a22742372b3534442607a2d6a9998",
            "c820edeeba50006b531883903f5bb0b96bf523c9a6b3ce5868f03db5",
            "e93536e1be97e3b5206d43bf0793fdef24e60044d174f0abdefebe08",
        )
    ),
    PUBLIC + "static/githubStar.mp4",
    PUBLIC + "static/newIssue.mp4",
]
# Pictures with such names are looked at by a person once: a new one, or one
# that AFFiNE draws anew, stops the command until reviewed.txt knows it.
PICTURE = (
    r"(?i)^(?!blocksuite/(playground|docs-site)/|tools/brand/)(?!.*/stickers/[^/]+/[^/]+/(?!affine))"
    r".*(logo|icon|brand|splash|launcher|affine|onboarding|public/)[^\n]*\.(png|ico|icns|svg|webp|gif|jpe?g|bmp|mp4|zip)$"
)

# ------------------------------------------------------------- 5. licences
LICENSES = PUBLIC + "licenses.txt"
LICENSE_FILES = ["LICENSE", "LICENSE-MIT", "packages/backend/server/LICENSE", "packages/common/native/LICENSE"]

# ---------------------------------------------------------- 6. sample notes
AI_NOTES = CORE + "blocksuite/ai/components/ai-chat-messages/templates/"
ZIPS = {
    # The note a new person sees first.
    "packages/frontend/templates/onboarding/onboarding.zip": {
        "text": [
            sub("Welcome to AFFiNE!", f"Welcome to {NAME}!"),
            sub("Observe what AFFiNE can do", f"Observe what {NAME} can do"),
            sub('"Visit AFFiNE "', '"Write the first note"'),
            sub("https://github.com/toeverything/AFFiNE\"\n", "https://en.wikipedia.org/wiki/Hyperlink\"\n", None),
        ],
        "unlink": ["E20TZ-px4z", "2Uj5HS1HnO"],
        # Self-hosting, GitHub and Discord, the web clipper, the free trial,
        # AFFiNE's video and its website, each with the sticker beside it.
        "remove": ["GDvzsmI0Hl", "INhjz-fwp5", "BVi5t_MBgj", "pd8j0iZapB", "p3ZYfmcbvS", "vQQ85-UQQQ", "rVhzMQZX0w", "tVMuqJU6mu"],
        "pictures": {
            "DZCQ5HoYfKNMdXmV-InmqflwfVWzJ0Eol4ayoEGz0cA=": "note-tag.png",
            "hC5Z-gYeVnIOEvaGieVzneKIBUfJs2PRxBxLmR6tYf8=": "note-folder.png",
            "JHrcbru2ztXmKH4JUuYL5ws7uQEvyfhtewbtRiTJY0I=": "note-share.png",
            "Qc7GmuDZmGIxbQkYlKi-rA1lcn7-ZbLTzbim0Ww_Oaw=": "note-ai.png",
        },
    },
    AI_NOTES + "freelyCommunicateWithAI.zip": {
        "text": [
            sub("Powered by the latest GPT model from OpenAI and AFFiNE, AFFiNE AI assists", "It assists"),
            sub("AFFiNE", NAME, None),
        ],
        "pictures": {
            "yt-73uXOtu6nTdGl1UMGTm6fJtK9HmXIcpQfwekI5yU=": "note-chat.png",
            "UI84lc-NR4zmqmCiAhRjdSK6cJ1lwHGvA_B6a9BadtA=": "note-chat-side.png",
            "dMDt1SHwfD7VUoymlzsb695IrgqaLo_TuPvU1CjFvCg=": "note-chat-full.png",
            "Ar05RPwLjmt3KaGay0vk4Kt4ROwUIvsesAXmKMonCdM=": "note-chat-empty.png",
        },
    },
    AI_NOTES + "TidyMindMapV3.zip": {
        "text": [
            # Two pictures of a bookmark came through a server of AFFiNE.
            sub("https://affine.fail/api/worker/image-proxy?url=https%3A%2F%2Fwww.loveandlemons.com%2Ffavicon.ico", ""),
            sub("https://affine.fail/api/worker/image-proxy?url=https%3A%2F%2Fwww.loveandlemons.com%2Fwp-content%2Fuploads%2F2020%2F04%2Fhard-boiled-eggs.jpg", ""),
        ],
        "pictures": {"Rh149JZeG_t7vPjn_OfI7k39KQweZG2-3S3NDFToIlk=": "note-mindmap.png"},
    },
    AI_NOTES + "redHat.zip": {
        "pictures": {"cLtzXGjvsFBzKc1mKsOBTWOLalMb88ryAFT17fblmu8=": "note-illustrate.png"},
    },
    AI_NOTES + "readAforeign.zip": {
        "pictures": {"VSyLhU7XyZc4tx82gh9_toQENF9SR_qBEGXoZuA7a28=": "note-foreign.png"},
    },
}

# These files keep the name AFFiNE: they are about what AFFiNE itself sells.
TRUE_NAME_FILES = (
    r"^packages/frontend/core/src/modules/cloud/constant\.ts$"
    r"|/general-setting/(billing|plans)/"
    r"|^packages/frontend/apps/ios/.*(Paywall|NativeSignInView)"
)
PROTECTED[r"AFFiNE Self-Hosted Team Workspace license"] = "a licence that AFFiNE sells"
