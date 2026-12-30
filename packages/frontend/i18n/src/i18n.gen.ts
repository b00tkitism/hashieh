// @ts-nocheck
/* oxlint-disable */
import { createElement, useMemo, type ComponentType, type JSX } from "react";
import { useTranslation, Trans, type TransProps } from "react-i18next";
type TypedTransProps<Value, Components, Context extends string | undefined = undefined> = Omit<TransProps<string, never, never, Context>, "values" | "ns" | "i18nKey"> & ({} extends Value ? {} : {
    values: Value;
}) & {
    components: Components;
};
function createProxy(initValue: (key: string) => any) {
    function define(key: string) {
        const value = initValue(key);
        Object.defineProperty(container, key, { value, configurable: true });
        return value;
    }
    const container = {
        __proto__: new Proxy({ __proto__: null }, {
            get(_, key) {
                if (typeof key === "symbol")
                    return undefined;
                return define(key);
            },
        }),
    };
    return new Proxy(container, {
        getPrototypeOf: () => null,
        setPrototypeOf: (_, v) => v === null,
        getOwnPropertyDescriptor: (_, key) => {
            if (typeof key === "symbol")
                return undefined;
            if (!(key in container))
                define(key);
            return Object.getOwnPropertyDescriptor(container, key);
        },
    });
}
export function useAFFiNEI18N(): {
    /**
      * `Back to my Content`
      */
    ["404.back"](): string;
    /**
      * `Sorry, you do not have access or this content does not exist...`
      */
    ["404.hint"](): string;
    /**
      * `Sign in to another account`
      */
    ["404.signOut"](): string;
    /**
      * `AFFiNE Cloud`
      */
    ["AFFiNE Cloud"](): string;
    /**
      * `All docs`
      */
    ["All pages"](): string;
    /**
      * `App version`
      */
    ["App Version"](): string;
    /**
      * `Available offline`
      */
    ["Available Offline"](): string;
    /**
      * `Bold`
      */
    Bold(): string;
    /**
      * `Cancel`
      */
    Cancel(): string;
    /**
      * `Click to replace photo`
      */
    ["Click to replace photo"](): string;
    /**
      * `Collections`
      */
    Collections(): string;
    /**
      * `Complete`
      */
    Complete(): string;
    /**
      * `Confirm`
      */
    Confirm(): string;
    /**
      * `Continue`
      */
    Continue(): string;
    /**
      * `Convert to `
      */
    ["Convert to "](): string;
    /**
      * `Copied link to clipboard`
      */
    ["Copied link to clipboard"](): string;
    /**
      * `Copied to clipboard`
      */
    ["Copied to clipboard"](): string;
    /**
      * `Copy`
      */
    Copy(): string;
    /**
      * `Create`
      */
    Create(): string;
    /**
      * `Created`
      */
    Created(): string;
    /**
      * `Customise`
      */
    Customize(): string;
    /**
      * `Colors`
      */
    Colors(): string;
    /**
      * `Database file already loaded`
      */
    DB_FILE_ALREADY_LOADED(): string;
    /**
      * `Invalid database file`
      */
    DB_FILE_INVALID(): string;
    /**
      * `Database file migration failed`
      */
    DB_FILE_MIGRATION_FAILED(): string;
    /**
      * `Database file path invalid`
      */
    DB_FILE_PATH_INVALID(): string;
    /**
      * `Date`
      */
    Date(): string;
    /**
      * `Delete`
      */
    Delete(): string;
    /**
      * `Deleted`
      */
    Deleted(): string;
    /**
      * `Disable`
      */
    Disable(): string;
    /**
      * `Disable public sharing`
      */
    ["Disable Public Sharing"](): string;
    /**
      * `Disable snapshot`
      */
    ["Disable Snapshot"](): string;
    /**
      * `Divider`
      */
    Divider(): string;
    /**
      * `Edgeless`
      */
    Edgeless(): string;
    /**
      * `Edit`
      */
    Edit(): string;
    /**
      * `Editor version`
      */
    ["Editor Version"](): string;
    /**
      * `Enable`
      */
    Enable(): string;
    /**
      * `Enable AFFiNE Sync`
      */
    ["Enable AFFiNE Cloud"](): string;
    /**
      * `Your workspace will be synced and backed up with AFFiNE Sync.`
      */
    ["Enable AFFiNE Cloud Description"](): string;
    /**
      * `Some features need AFFiNE Sync. Web workspaces are saved in this browser and may be removed automatically when disk space is low. Enable AFFiNE Sync to keep this workspace safer and available across devices.`
      */
    ["Enable cloud hint"](): string;
    /**
      * `Full Backup`
      */
    ["Full Backup"](): string;
    /**
      * `Export a complete workspace backup`
      */
    ["Full Backup Description"](): string;
    /**
      * `Sync all cloud data and export a complete workspace backup`
      */
    ["Full Backup Hint"](): string;
    /**
      * `Quick Export`
      */
    ["Quick Export"](): string;
    /**
      * `Skip cloud synchronization and quickly export current data(some attachments or docs may be missing)`
      */
    ["Quick Export Description"](): string;
    /**
      * `Export failed`
      */
    ["Export failed"](): string;
    /**
      * `Export success`
      */
    ["Export success"](): string;
    /**
      * `Export to HTML`
      */
    ["Export to HTML"](): string;
    /**
      * `Export to Markdown`
      */
    ["Export to Markdown"](): string;
    /**
      * `Export to PNG`
      */
    ["Export to PNG"](): string;
    /**
      * `File already exists`
      */
    FILE_ALREADY_EXISTS(): string;
    /**
      * `Favourite`
      */
    Favorite(): string;
    /**
      * `Favourited`
      */
    Favorited(): string;
    /**
      * `Favourites`
      */
    Favorites(): string;
    /**
      * `Feedback`
      */
    Feedback(): string;
    /**
      * `Found 0 results`
      */
    ["Find 0 result"](): string;
    /**
      * `Go back`
      */
    ["Go Back"](): string;
    /**
      * `Go forward`
      */
    ["Go Forward"](): string;
    /**
      * `Got it`
      */
    ["Got it"](): string;
    /**
      * `Heading {{number}}`
      */
    Heading(options: {
        readonly number: string;
    }): string;
    /**
      * `Image`
      */
    Image(): string;
    /**
      * `Import`
      */
    Import(): string;
    /**
      * `Info`
      */
    Info(): string;
    /**
      * `Invitation sent`
      */
    ["Invitation sent"](): string;
    /**
      * `Invited members have been notified with email to join this Workspace.`
      */
    ["Invitation sent hint"](): string;
    /**
      * `Invite`
      */
    Invite(): string;
    /**
      * `Invite members`
      */
    ["Invite Members"](): string;
    /**
      * `Invited members will collaborate with you in current workspace`
      */
    ["Invite Members Message"](): string;
    /**
      * `Insufficient team seat`
      */
    ["insufficient-team-seat"](): string;
    /**
      * `Joined workspace`
      */
    ["Joined Workspace"](): string;
    /**
      * `Leave`
      */
    Leave(): string;
    /**
      * `Hyperlink (with selected text)`
      */
    Link(): string;
    /**
      * `Loading...`
      */
    Loading(): string;
    /**
      * `Local`
      */
    Local(): string;
    /**
      * `Member`
      */
    Member(): string;
    /**
      * `Members`
      */
    Members(): string;
    /**
      * `Manage members here, invite new member by email.`
      */
    ["Members hint"](): string;
    /**
      * `New doc`
      */
    ["New Page"](): string;
    /**
      * `Owner`
      */
    Owner(): string;
    /**
      * `Page`
      */
    Page(): string;
    /**
      * `Pen`
      */
    Pen(): string;
    /**
      * `Pending`
      */
    Pending(): string;
    /**
      * `Collaborator`
      */
    Collaborator(): string;
    /**
      * `Under Review`
      */
    ["Under-Review"](): string;
    /**
      * `Need More Seats`
      */
    ["Need-More-Seats"](): string;
    /**
      * `Allocating Seat`
      */
    ["Allocating Seat"](): string;
    /**
      * `Admin`
      */
    Admin(): string;
    /**
      * `Publish`
      */
    Publish(): string;
    /**
      * `Published to web`
      */
    ["Published to Web"](): string;
    /**
      * `Quick search`
      */
    ["Quick Search"](): string;
    /**
      * `Search`
      */
    ["Quick search"](): string;
    /**
      * `Recent`
      */
    Recent(): string;
    /**
      * `Remove from workspace`
      */
    ["Remove from workspace"](): string;
    /**
      * `Remove photo`
      */
    ["Remove photo"](): string;
    /**
      * `Remove special filter`
      */
    ["Remove special filter"](): string;
    /**
      * `Removed successfully`
      */
    ["Removed successfully"](): string;
    /**
      * `Rename`
      */
    Rename(): string;
    /**
      * `Retry`
      */
    Retry(): string;
    /**
      * `Save`
      */
    Save(): string;
    /**
      * `Select`
      */
    Select(): string;
    /**
      * `Sign in to AFFiNE`
      */
    ["Sign in"](): string;
    /**
      * `Sign in and enable`
      */
    ["Sign in and Enable"](): string;
    /**
      * `Sign out of AFFiNE`
      */
    ["Sign out"](): string;
    /**
      * `Snapshot`
      */
    Snapshot(): string;
    /**
      * `Storage`
      */
    Storage(): string;
    /**
      * `Storage and export`
      */
    ["Storage and Export"](): string;
    /**
      * `Successfully deleted`
      */
    ["Successfully deleted"](): string;
    /**
      * `Successfully joined!`
      */
    ["Successfully joined!"](): string;
    /**
      * `Switch`
      */
    Switch(): string;
    /**
      * `Switch view`
      */
    switchView(): string;
    /**
      * `Sync`
      */
    Sync(): string;
    /**
      * `Tags`
      */
    Tags(): string;
    /**
      * `Text`
      */
    Text(): string;
    /**
      * `Theme`
      */
    Theme(): string;
    /**
      * `Title`
      */
    Title(): string;
    /**
      * `Trash`
      */
    Trash(): string;
    /**
      * `Unknown error`
      */
    UNKNOWN_ERROR(): string;
    /**
      * `Undo`
      */
    Undo(): string;
    /**
      * `Unpin`
      */
    Unpin(): string;
    /**
      * `Untitled`
      */
    Untitled(): string;
    /**
      * `Update workspace name success`
      */
    ["Update workspace name success"](): string;
    /**
      * `Updated`
      */
    Updated(): string;
    /**
      * `Upload`
      */
    Upload(): string;
    /**
      * `Users`
      */
    Users(): string;
    /**
      * `Version`
      */
    Version(): string;
    /**
      * `Visit workspace`
      */
    ["Visit Workspace"](): string;
    /**
      * `Workspace name`
      */
    ["Workspace Name"](): string;
    /**
      * `Workspace Owner`
      */
    ["Workspace Owner"](): string;
    /**
      * `Workspace profile`
      */
    ["Workspace Profile"](): string;
    /**
      * `Workspace settings`
      */
    ["Workspace Settings"](): string;
    /**
      * `{{name}}'s settings`
      */
    ["Workspace Settings with name"](options: {
        readonly name: string;
    }): string;
    /**
      * `{{name}} is saved locally`
      */
    ["Workspace saved locally"](options: {
        readonly name: string;
    }): string;
    /**
      * `Zoom in`
      */
    ["Zoom in"](): string;
    /**
      * `Zoom out`
      */
    ["Zoom out"](): string;
    /**
      * `Unknown User`
      */
    ["Unknown User"](): string;
    /**
      * `Deleted User`
      */
    ["Deleted User"](): string;
    /**
      * `all`
      */
    all(): string;
    /**
      * `current`
      */
    current(): string;
    /**
      * `created at {{time}}`
      */
    ["created at"](options: {
        readonly time: string;
    }): string;
    /**
      * `last updated at {{time}}`
      */
    ["updated at"](options: {
        readonly time: string;
    }): string;
    /**
      * `Automatically check for new updates periodically.`
      */
    ["com.affine.aboutAFFiNE.autoCheckUpdate.description"](): string;
    /**
      * `Check for updates automatically`
      */
    ["com.affine.aboutAFFiNE.autoCheckUpdate.title"](): string;
    /**
      * `Automatically download updates (to this device).`
      */
    ["com.affine.aboutAFFiNE.autoDownloadUpdate.description"](): string;
    /**
      * `Download updates automatically`
      */
    ["com.affine.aboutAFFiNE.autoDownloadUpdate.title"](): string;
    /**
      * `View the AFFiNE Changelog.`
      */
    ["com.affine.aboutAFFiNE.changelog.description"](): string;
    /**
      * `Discover what's new`
      */
    ["com.affine.aboutAFFiNE.changelog.title"](): string;
    /**
      * `Check for update`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.button.check"](): string;
    /**
      * `Download update`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.button.download"](): string;
    /**
      * `Restart to update`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.button.restart"](): string;
    /**
      * `Retry`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.button.retry"](): string;
    /**
      * `New version is ready`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.description"](): string;
    /**
      * `Manually check for updates.`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.check"](): string;
    /**
      * `Checking for updates...`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.checking"](): string;
    /**
      * `Downloading the latest version...`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.downloading"](): string;
    /**
      * `Unable to connect to the update server.`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.error"](): string;
    /**
      * `You've got the latest version of AFFiNE.`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.latest"](): string;
    /**
      * `Restart to apply update.`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.restart"](): string;
    /**
      * `New update available ({{version}})`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.subtitle.update-available"](options: {
        readonly version: string;
    }): string;
    /**
      * `Check for updates`
      */
    ["com.affine.aboutAFFiNE.checkUpdate.title"](): string;
    /**
      * `Communities`
      */
    ["com.affine.aboutAFFiNE.community.title"](): string;
    /**
      * `AFFiNE community`
      */
    ["com.affine.aboutAFFiNE.contact.community"](): string;
    /**
      * `Contact us`
      */
    ["com.affine.aboutAFFiNE.contact.title"](): string;
    /**
      * `Official website`
      */
    ["com.affine.aboutAFFiNE.contact.website"](): string;
    /**
      * `Privacy`
      */
    ["com.affine.aboutAFFiNE.legal.privacy"](): string;
    /**
      * `Legal Info`
      */
    ["com.affine.aboutAFFiNE.legal.title"](): string;
    /**
      * `Terms of use`
      */
    ["com.affine.aboutAFFiNE.legal.tos"](): string;
    /**
      * `Information about AFFiNE`
      */
    ["com.affine.aboutAFFiNE.subtitle"](): string;
    /**
      * `About AFFiNE`
      */
    ["com.affine.aboutAFFiNE.title"](): string;
    /**
      * `App version`
      */
    ["com.affine.aboutAFFiNE.version.app"](): string;
    /**
      * `Editor version`
      */
    ["com.affine.aboutAFFiNE.version.editor.title"](): string;
    /**
      * `Version`
      */
    ["com.affine.aboutAFFiNE.version.title"](): string;
    /**
      * `Get started`
      */
    ["com.affine.ai-onboarding.edgeless.get-started"](): string;
    /**
      * `Lets you think bigger, create faster, work smarter and save time for every project.`
      */
    ["com.affine.ai-onboarding.edgeless.message"](): string;
    /**
      * `Upgrade to unlimited usage`
      */
    ["com.affine.ai-onboarding.edgeless.purchase"](): string;
    /**
      * `Right-clicking to select content AI`
      */
    ["com.affine.ai-onboarding.edgeless.title"](): string;
    /**
      * `Lets you think bigger, create faster, work smarter and save time for every project.`
      */
    ["com.affine.ai-onboarding.general.1.description"](): string;
    /**
      * `Meet AFFiNE AI`
      */
    ["com.affine.ai-onboarding.general.1.title"](): string;
    /**
      * `Answer questions, draft docs, visualize ideas - AFFiNE AI can save you time at every possible step. Powered by GPT's most powerful model.`
      */
    ["com.affine.ai-onboarding.general.2.description"](): string;
    /**
      * `Chat with AFFiNE AI`
      */
    ["com.affine.ai-onboarding.general.2.title"](): string;
    /**
      * `Get insightful answer to any question, instantly.`
      */
    ["com.affine.ai-onboarding.general.3.description"](): string;
    /**
      * `Edit inline with AFFiNE AI`
      */
    ["com.affine.ai-onboarding.general.3.title"](): string;
    /**
      * `Expand thinking. Untangle complexity. Breakdown and visualise your content with crafted mindmap and presentable slides with one click.`
      */
    ["com.affine.ai-onboarding.general.4.description"](): string;
    /**
      * `Make mind-map and presents with AI`
      */
    ["com.affine.ai-onboarding.general.4.title"](): string;
    /**
      * `AFFiNE AI is ready`
      */
    ["com.affine.ai-onboarding.general.5.title"](): string;
    /**
      * `Get started`
      */
    ["com.affine.ai-onboarding.general.get-started"](): string;
    /**
      * `Next`
      */
    ["com.affine.ai-onboarding.general.next"](): string;
    /**
      * `Back`
      */
    ["com.affine.ai-onboarding.general.prev"](): string;
    /**
      * `Get unlimited usage`
      */
    ["com.affine.ai-onboarding.general.purchase"](): string;
    /**
      * `Remind me later`
      */
    ["com.affine.ai-onboarding.general.skip"](): string;
    /**
      * `Try for free`
      */
    ["com.affine.ai-onboarding.general.try-for-free"](): string;
    /**
      * `Dismiss`
      */
    ["com.affine.ai-onboarding.local.action-dismiss"](): string;
    /**
      * `Get started`
      */
    ["com.affine.ai-onboarding.local.action-get-started"](): string;
    /**
      * `Learn more`
      */
    ["com.affine.ai-onboarding.local.action-learn-more"](): string;
    /**
      * `Lets you think bigger, create faster, work smarter and save time for every project.`
      */
    ["com.affine.ai-onboarding.local.message"](): string;
    /**
      * `Meet AFFiNE AI`
      */
    ["com.affine.ai-onboarding.local.title"](): string;
    /**
      * `New`
      */
    ["com.affine.ai-scroll-tip.tag"](): string;
    /**
      * `Meet AFFiNE AI`
      */
    ["com.affine.ai-scroll-tip.title"](): string;
    /**
      * `View`
      */
    ["com.affine.ai-scroll-tip.view"](): string;
    /**
      * `Please switch to edgeless mode`
      */
    ["com.affine.ai.action.edgeless-only.dialog-title"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.ai.login-required.dialog-cancel"](): string;
    /**
      * `Sign in`
      */
    ["com.affine.ai.login-required.dialog-confirm"](): string;
    /**
      * `To use AFFiNE AI, please sign in to your AFFiNE Cloud account.`
      */
    ["com.affine.ai.login-required.dialog-content"](): string;
    /**
      * `Sign in to continue`
      */
    ["com.affine.ai.login-required.dialog-title"](): string;
    /**
      * `Failed to insert template, please try again.`
      */
    ["com.affine.ai.template-insert.failed"](): string;
    /**
      * `AFFiNE AI`
      */
    ["com.affine.ai.chat-panel.title"](): string;
    /**
      * `AFFiNE AI is loading history...`
      */
    ["com.affine.ai.chat-panel.loading-history"](): string;
    /**
      * `Chat history is unavailable. Check your connection and account, then try again.`
      */
    ["com.affine.ai.chat-panel.history-unavailable"](): string;
    /**
      * `Loading model options…`
      */
    ["com.affine.ai.chat-panel.model-options-loading"](): string;
    /**
      * `Some saved attachments are unavailable. Reload to check again or explicitly remove them before sending.`
      */
    ["com.affine.ai.chat-panel.draft-missing"](): string;
    /**
      * `The saved draft changed in another view. Your edits are still here; copy any unsaved text before reloading.`
      */
    ["com.affine.ai.chat-panel.draft-conflict"](): string;
    /**
      * `The draft could not be saved or restored. Keep this view open and copy any unsaved text before retrying.`
      */
    ["com.affine.ai.chat-panel.draft-failed"](): string;
    /**
      * `The selected sources could not be saved on this device, usually because its storage is full. You can still send this message. They are lost if you close this view first.`
      */
    ["com.affine.ai.chat-panel.draft-sources-unsaved"](): string;
    /**
      * `Try saving again`
      */
    ["com.affine.ai.chat-panel.draft-save-again"](): string;
    /**
      * `Reload saved draft`
      */
    ["com.affine.ai.chat-panel.draft-reload"](): string;
    /**
      * `Remove unavailable attachments`
      */
    ["com.affine.ai.chat-panel.draft-remove-missing"](): string;
    /**
      * `An older, unassigned draft remains on this device. It is not loaded into this conversation or sent to AI.`
      */
    ["com.affine.ai.chat-panel.draft-legacy"](): string;
    /**
      * `Export older draft`
      */
    ["com.affine.ai.chat-panel.draft-export"](): string;
    /**
      * `This older draft has no account or workspace ownership information. Export it only if you own it. The download may contain private text and attachments. The original stays untouched and nothing is sent to AI.`
      */
    ["com.affine.ai.chat-panel.draft-export-confirm"](): string;
    /**
      * `Replace the unsaved draft in this view with its saved copy? Copy any unsaved text or attachments you want to keep first.`
      */
    ["com.affine.ai.chat-panel.draft-reload-confirm"](): string;
    /**
      * `Remove unavailable attachments from this saved draft? Other text and available attachments will be kept. This does not recover the missing bytes.`
      */
    ["com.affine.ai.chat-panel.draft-remove-confirm"](): string;
    /**
      * `Continue`
      */
    ["com.affine.ai.chat-panel.draft-confirm"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.ai.chat-panel.draft-cancel"](): string;
    /**
      * `Send again`
      */
    ["com.affine.ai.chat-panel.pending-send"](): string;
    /**
      * `Delete`
      */
    ["com.affine.ai.chat-panel.pending-discard"](): string;
    /**
      * `Delete this question?`
      */
    ["com.affine.ai.chat-panel.pending-discard-title"](): string;
    /**
      * `You cannot get it back. Your docs do not change.`
      */
    ["com.affine.ai.chat-panel.pending-discard-message"](): string;
    /**
      * `This question will be sent after the current answer.`
      */
    ["com.affine.ai.chat-panel.pending-waiting"](): string;
    /**
      * `What you selected is being prepared. Your question is sent after that.`
      */
    ["com.affine.ai.chat-panel.pending-preparing"](): string;
    /**
      * `This question was not sent yet. If you send it now, only the text of what you selected goes with it.`
      */
    ["com.affine.ai.chat-panel.pending-partial"](): string;
    /**
      * `This question did not get an answer.`
      */
    ["com.affine.ai.chat-panel.pending-unanswered"](): string;
    /**
      * `This question can no longer be sent. Copy its text if you still need it.`
      */
    ["com.affine.ai.chat-panel.pending-unsendable"](): string;
    /**
      * `This question was not sent, because a picture in it could not be read. Copy its text and ask again.`
      */
    ["com.affine.ai.chat-panel.pending-picture"](): string;
    /**
      * `Details`
      */
    ["com.affine.ai.chat-panel.pending-details"](): string;
    /**
      * `Asked about this text:`
      */
    ["com.affine.ai.chat-panel.pending-selection"](): string;
    /**
      * `Docs: {{docs}}. Files and pictures: {{files}}.`
      */
    ["com.affine.ai.chat-panel.pending-sources"](options: Readonly<{
        docs: string;
        files: string;
    }>): string;
    /**
      * `Save as a file`
      */
    ["com.affine.ai.chat-panel.pending-save-file"](): string;
    /**
      * `Unsent message`
      */
    ["com.affine.ai.chat-panel.draft-file"](): string;
    /**
      * `Try again`
      */
    ["com.affine.ai.chat-panel.pending-retry"](): string;
    /**
      * `This question may already have been answered. Look in the chat before you send it again.`
      */
    ["com.affine.ai.chat-panel.pending-uncertain"](): string;
    /**
      * `This question had already arrived. You find it in the chat.`
      */
    ["com.affine.ai.chat-panel.pending-delivered"](): string;
    /**
      * `It is not known whether this question arrived. Look in the chat. If it is not there, ask it again.`
      */
    ["com.affine.ai.chat-panel.pending-unverifiable"](): string;
    /**
      * `That did not work. Nothing was lost. Try again in a moment.`
      */
    ["com.affine.ai.chat-panel.pending-operation-failed"](): string;
    /**
      * `Your question was not sent. Copy your text from here, then try again.`
      */
    ["com.affine.ai.chat-panel.pending-refused"](): string;
    /**
      * `It is not saved on this device. Do not close this page before it is sent.`
      */
    ["com.affine.ai.chat-panel.pending-unsaved"](): string;
    /**
      * `Questions in other docs that were not sent: {{count}}. Open those docs before you close this page.`
      */
    ["com.affine.ai.chat-panel.pending-elsewhere"](options: {
        readonly count: string;
    }): string;
    /**
      * `This AI model cannot look at pictures, so it answered from the text alone.`
      */
    ["com.affine.ai.chat-panel.pictures-left-out"](): string;
    /**
      * `The server could not be told that you stopped this answer. It may still finish it.`
      */
    ["com.affine.ai.chat-panel.stop-unheard"](): string;
    /**
      * `Discard unsaved AI requests?`
      */
    ["com.affine.ai.unsaved-requests.title"](): string;
    /**
      * `Some AI requests could not be saved and exist only in this tab. If you continue, they will be lost. To keep them, open AI chat and save or export them first.`
      */
    ["com.affine.ai.unsaved-requests.message"](): string;
    /**
      * `Keep open`
      */
    ["com.affine.ai.unsaved-requests.keep"](): string;
    /**
      * `Discard and continue`
      */
    ["com.affine.ai.unsaved-requests.discard"](): string;
    /**
      * `Save as a file`
      */
    ["com.affine.ai.chat-panel.draft-export-current"](): string;
    /**
      * `Download the draft currently visible here, including unsaved text, available images, selected sources with their files and known missing attachments? The file may contain private content. Nothing is changed or sent to AI.`
      */
    ["com.affine.ai.chat-panel.draft-export-current-confirm"](): string;
    /**
      * `The draft was exported without the contents of these images or files, because a recovery file holds at most 32 MiB of images and files: {{names}}. Everything else is included.`
      */
    ["com.affine.ai.chat-panel.draft-export-omitted"](options: {
        readonly names: string;
    }): string;
    /**
      * `Open from a file`
      */
    ["com.affine.ai.chat-panel.draft-import"](): string;
    /**
      * `Review recovered draft`
      */
    ["com.affine.ai.chat-panel.draft-import-review"](): string;
    /**
      * `Import replaces both the saved draft and the draft visible in the account and conversation shown below. Export unsaved changes first if you want to keep them. Missing attachments remain marked unavailable. Nothing is sent to AI.`
      */
    ["com.affine.ai.chat-panel.draft-import-explanation"](): string;
    /**
      * `Import reviewed draft`
      */
    ["com.affine.ai.chat-panel.draft-import-apply"](): string;
    /**
      * `Currently saved`
      */
    ["com.affine.ai.chat-panel.draft-review-before"](): string;
    /**
      * `Currently visible`
      */
    ["com.affine.ai.chat-panel.draft-review-visible"](): string;
    /**
      * `Remove image: {{name}}`
      */
    ["com.affine.ai.chat-panel.remove-image"](options: {
        readonly name: string;
    }): string;
    /**
      * `Recovered draft`
      */
    ["com.affine.ai.chat-panel.draft-review-after"](): string;
    /**
      * `Message`
      */
    ["com.affine.ai.chat-panel.draft-field-input"](): string;
    /**
      * `Quoted selection`
      */
    ["com.affine.ai.chat-panel.draft-field-quote"](): string;
    /**
      * `Selected Markdown`
      */
    ["com.affine.ai.chat-panel.draft-field-markdown"](): string;
    /**
      * `Selection snapshot`
      */
    ["com.affine.ai.chat-panel.draft-field-snapshot"](): string;
    /**
      * `Selected elements Markdown`
      */
    ["com.affine.ai.chat-panel.draft-field-elements"](): string;
    /**
      * `Selected HTML (text only)`
      */
    ["com.affine.ai.chat-panel.draft-field-html"](): string;
    /**
      * `Document references`
      */
    ["com.affine.ai.chat-panel.draft-field-docs"](): string;
    /**
      * `Attachment references (not file contents)`
      */
    ["com.affine.ai.chat-panel.draft-field-references"](): string;
    /**
      * `Attachments`
      */
    ["com.affine.ai.chat-panel.draft-field-images"](): string;
    /**
      * `Selected sources`
      */
    ["com.affine.ai.chat-panel.draft-field-sources"](): string;
    /**
      * `Document`
      */
    ["com.affine.ai.chat-panel.draft-source-doc"](): string;
    /**
      * `Tag`
      */
    ["com.affine.ai.chat-panel.draft-source-tag"](): string;
    /**
      * `Collection`
      */
    ["com.affine.ai.chat-panel.draft-source-collection"](): string;
    /**
      * `File`
      */
    ["com.affine.ai.chat-panel.draft-source-file"](): string;
    /**
      * `saved as “{{name}}”`
      */
    ["com.affine.ai.chat-panel.draft-source-saved-name"](options: {
        readonly name: string;
    }): string;
    /**
      * `Could not be checked`
      */
    ["com.affine.ai.chat-panel.draft-source-unchecked"](): string;
    /**
      * `Some selected sources no longer exist or you can no longer read them. Remove them or check again before sending.`
      */
    ["com.affine.ai.chat-panel.sources-unavailable"](): string;
    /**
      * `Check again`
      */
    ["com.affine.ai.chat-panel.sources-check"](): string;
    /**
      * `Checking the selected sources…`
      */
    ["com.affine.ai.chat-panel.sources-checking"](): string;
    /**
      * `Checked again. Some selected sources are still unavailable.`
      */
    ["com.affine.ai.chat-panel.sources-still-unavailable"](): string;
    /**
      * `The selected sources are available again.`
      */
    ["com.affine.ai.chat-panel.sources-available"](): string;
    /**
      * `Remove unavailable sources`
      */
    ["com.affine.ai.chat-panel.sources-remove"](): string;
    /**
      * `Remove {{name}}`
      */
    ["com.affine.ai.chat-panel.source-remove"](options: {
        readonly name: string;
    }): string;
    /**
      * `Remove`
      */
    ["com.affine.ai.chat-panel.source-remove-short"](): string;
    /**
      * `Retry sends the unanswered question with these sources`
      */
    ["com.affine.ai.chat-panel.retry-sources"](): string;
    /**
      * `Remove {{name}} from the unanswered question`
      */
    ["com.affine.ai.chat-panel.retry-source-remove"](options: {
        readonly name: string;
    }): string;
    /**
      * `Unavailable. Remove it or check again before sending.`
      */
    ["com.affine.ai.chat-panel.source-unavailable"](): string;
    /**
      * `These sources could not be checked: {{names}}. Nothing was sent and your message is still here. Check your connection and try again.`
      */
    ["com.affine.ai.chat-panel.sources-check-failed"](options: {
        readonly names: string;
    }): string;
    /**
      * `Nothing was sent. These sources no longer exist or you can no longer read them: {{names}}.`
      */
    ["com.affine.ai.chat-panel.sources-request-unavailable"](options: {
        readonly names: string;
    }): string;
    /**
      * `{{names}} and {{count}} more`
      */
    ["com.affine.ai.chat-panel.sources-more"](options: Readonly<{
        names: string;
        count: string;
    }>): string;
    /**
      * `Unavailable`
      */
    ["com.affine.ai.chat-panel.draft-image-unavailable"](): string;
    /**
      * `Signed out`
      */
    ["com.affine.ai.chat-panel.draft-signed-out"](): string;
    /**
      * `Workspace chat`
      */
    ["com.affine.ai.chat-panel.draft-workspace-chat"](): string;
    /**
      * `Preparing draft recovery…`
      */
    ["com.affine.ai.chat-panel.draft-recovery-pending"](): string;
    /**
      * `Cancel recovery`
      */
    ["com.affine.ai.chat-panel.draft-recovery-cancel"](): string;
    /**
      * `The saved draft changed while you were reviewing. Nothing was imported. Review the recovery file again.`
      */
    ["com.affine.ai.chat-panel.draft-import-stale"](): string;
    /**
      * `The recovery operation could not complete. The saved draft was not replaced. Use a valid recovery file up to 64 MiB with at most 64 images, 32 MiB of image and file data and 8 million text characters, then review it again.`
      */
    ["com.affine.ai.chat-panel.draft-recovery-failed"](): string;
    /**
      * `Model options unavailable. Retry`
      */
    ["com.affine.ai.chat-panel.model-options-retry"](): string;
    /**
      * `New chat`
      */
    ["com.affine.ai.chat-panel.new-chat"](): string;
    /**
      * `Pin this chat`
      */
    ["com.affine.ai.chat-panel.pin"](): string;
    /**
      * `Unpin this chat`
      */
    ["com.affine.ai.chat-panel.unpin"](): string;
    /**
      * `Chat history`
      */
    ["com.affine.ai.chat-panel.history"](): string;
    /**
      * `Close chat history`
      */
    ["com.affine.ai.chat-panel.close-history"](): string;
    /**
      * `Empty history`
      */
    ["com.affine.ai.chat-panel.empty-history"](): string;
    /**
      * `Current document`
      */
    ["com.affine.ai.chat-panel.current-document"](): string;
    /**
      * `Last 7 days`
      */
    ["com.affine.ai.chat-panel.last-7-days"](): string;
    /**
      * `Last 30 days`
      */
    ["com.affine.ai.chat-panel.last-30-days"](): string;
    /**
      * `Older`
      */
    ["com.affine.ai.chat-panel.older"](): string;
    /**
      * `Delete chat: {{title}}`
      */
    ["com.affine.ai.chat-panel.delete-chat"](options: {
        readonly title: string;
    }): string;
    /**
      * `Open document: {{title}}`
      */
    ["com.affine.ai.chat-panel.open-doc"](options: {
        readonly title: string;
    }): string;
    /**
      * `Close chat tab: {{title}}`
      */
    ["com.affine.ai.chat-panel.close-tab"](options: {
        readonly title: string;
    }): string;
    /**
      * `Message to AI`
      */
    ["com.affine.ai.chat-panel.message"](): string;
    /**
      * `What are your thoughts?`
      */
    ["com.affine.ai.chat-panel.input-placeholder"](): string;
    /**
      * `Send message`
      */
    ["com.affine.ai.chat-panel.send"](): string;
    /**
      * `Show all quoted text`
      */
    ["com.affine.ai.chat-panel.expand-quote"](): string;
    /**
      * `Collapse quoted text`
      */
    ["com.affine.ai.chat-panel.collapse-quote"](): string;
    /**
      * `Stop generating`
      */
    ["com.affine.ai.chat-panel.stop"](): string;
    /**
      * `Remove quoted selection`
      */
    ["com.affine.ai.chat-panel.remove-quote"](): string;
    /**
      * `Add context`
      */
    ["com.affine.ai.chat-panel.add-context"](): string;
    /**
      * `AI preferences`
      */
    ["com.affine.ai.chat-panel.preferences"](): string;
    /**
      * `Embedding {{done}}/{{total}}`
      */
    ["com.affine.ai.chat-panel.embedding-progress"](options: Readonly<{
        done: string;
        total: string;
    }>): string;
    /**
      * `Local workspaces don't support attachments or references.`
      */
    ["com.affine.ai.chat-panel.local-workspace-context-unavailable"](): string;
    /**
      * `Reading canvas`
      */
    ["com.affine.ai.chat-panel.tool.canvas.reading"](): string;
    /**
      * `Read canvas of "{{title}}"`
      */
    ["com.affine.ai.chat-panel.tool.canvas.read"](options: {
        readonly title: string;
    }): string;
    /**
      * `Read canvas`
      */
    ["com.affine.ai.chat-panel.tool.canvas.read-untitled"](): string;
    /**
      * `Canvas read failed`
      */
    ["com.affine.ai.chat-panel.tool.canvas.failed"](): string;
    /**
      * `Canvas content`
      */
    ["com.affine.ai.chat-panel.tool.canvas.content"](): string;
    /**
      * `Current document`
      */
    ["com.affine.ai.chat-panel.tool.live.current-document"](): string;
    /**
      * `Checking editor state`
      */
    ["com.affine.ai.chat-panel.tool.live.state-checking"](): string;
    /**
      * `Checked editor state`
      */
    ["com.affine.ai.chat-panel.tool.live.state-checked"](): string;
    /**
      * `Reading selection`
      */
    ["com.affine.ai.chat-panel.tool.live.selection-reading"](): string;
    /**
      * `Read selection`
      */
    ["com.affine.ai.chat-panel.tool.live.selection-read"](): string;
    /**
      * `Reading editor content`
      */
    ["com.affine.ai.chat-panel.tool.live.content-reading"](): string;
    /**
      * `Read editor content`
      */
    ["com.affine.ai.chat-panel.tool.live.content-read"](): string;
    /**
      * `Reading outline of "{{title}}"`
      */
    ["com.affine.ai.chat-panel.tool.live.outline-reading"](options: {
        readonly title: string;
    }): string;
    /**
      * `Read outline of "{{title}}"`
      */
    ["com.affine.ai.chat-panel.tool.live.outline-read"](options: {
        readonly title: string;
    }): string;
    /**
      * `Reading canvas of "{{title}}"`
      */
    ["com.affine.ai.chat-panel.tool.live.canvas-reading"](options: {
        readonly title: string;
    }): string;
    /**
      * `Read canvas of "{{title}}"`
      */
    ["com.affine.ai.chat-panel.tool.live.canvas-read"](options: {
        readonly title: string;
    }): string;
    /**
      * `This view is not available in the current editor mode`
      */
    ["com.affine.ai.chat-panel.tool.live.view-unavailable"](): string;
    /**
      * `Live editor read failed`
      */
    ["com.affine.ai.chat-panel.tool.live.failed"](): string;
    /**
      * `{{mode}} mode`
      */
    ["com.affine.ai.chat-panel.tool.live.mode"](options: {
        readonly mode: string;
    }): string;
    /**
      * `{{count}} blocks`
      */
    ["com.affine.ai.chat-panel.tool.live.blocks"](options: {
        readonly count: string;
    }): string;
    /**
      * `{{count}} elements`
      */
    ["com.affine.ai.chat-panel.tool.live.elements"](options: {
        readonly count: string;
    }): string;
    /**
      * `Looking up what your plugins can do`
      */
    ["com.affine.ai.chat-panel.tool.plugin.discovering"](): string;
    /**
      * `Looked up what your plugins can do ({{count}})`
      */
    ["com.affine.ai.chat-panel.tool.plugin.discovered"](options: {
        readonly count: string;
    }): string;
    /**
      * `Using a plugin`
      */
    ["com.affine.ai.chat-panel.tool.plugin.running"](): string;
    /**
      * `Used a plugin`
      */
    ["com.affine.ai.chat-panel.tool.plugin.returned"](): string;
    /**
      * `Looked up your plugins`
      */
    ["com.affine.ai.chat-panel.tool.plugin.listed"](): string;
    /**
      * `The plugin could not do this`
      */
    ["com.affine.ai.chat-panel.tool.plugin.failed"](): string;
    /**
      * `Review changes`
      */
    ["com.affine.plugins.ai.review"](): string;
    /**
      * `Suggested by {{name}}`
      */
    ["com.affine.plugins.ai.owner"](options: {
        readonly name: string;
    }): string;
    /**
      * `Picture of the drawing`
      */
    ["com.affine.plugins.ai.diagram"](): string;
    /**
      * `Shapes with a dashed outline are already there.`
      */
    ["com.affine.plugins.ai.diagram-note"](): string;
    /**
      * `Before`
      */
    ["com.affine.plugins.ai.before"](): string;
    /**
      * `After`
      */
    ["com.affine.plugins.ai.after"](): string;
    /**
      * `Apply changes`
      */
    ["com.affine.plugins.ai.apply"](): string;
    /**
      * `Do not change anything`
      */
    ["com.affine.plugins.ai.reject"](): string;
    /**
      * `Review action`
      */
    ["com.affine.plugins.ai.review-action"](): string;
    /**
      * `Do it`
      */
    ["com.affine.plugins.ai.confirm"](): string;
    /**
      * `Do not do this`
      */
    ["com.affine.plugins.ai.reject-action"](): string;
    /**
      * `Undo changes`
      */
    ["com.affine.plugins.ai.undo"](): string;
    /**
      * `Add`
      */
    ["com.affine.plugins.ai.add"](): string;
    /**
      * `Change`
      */
    ["com.affine.plugins.ai.change"](): string;
    /**
      * `Move`
      */
    ["com.affine.plugins.ai.move"](): string;
    /**
      * `Remove`
      */
    ["com.affine.plugins.ai.remove"](): string;
    /**
      * `Details`
      */
    ["com.affine.plugins.ai.details"](): string;
    /**
      * `See "Details" for the exact values.`
      */
    ["com.affine.plugins.ai.more"](): string;
    /**
      * `Empty`
      */
    ["com.affine.plugins.ai.empty"](): string;
    /**
      * `Yes`
      */
    ["com.affine.plugins.ai.yes"](): string;
    /**
      * `No`
      */
    ["com.affine.plugins.ai.no"](): string;
    /**
      * `Shape`
      */
    ["com.affine.plugins.ai.shape"](): string;
    /**
      * `Arrow from “{{from}}” to “{{to}}”`
      */
    ["com.affine.plugins.ai.arrow"](options: Readonly<{
        from: string;
        to: string;
    }>): string;
    /**
      * `Goes before “{{text}}”`
      */
    ["com.affine.plugins.ai.place.before"](options: {
        readonly text: string;
    }): string;
    /**
      * `Goes after “{{text}}”`
      */
    ["com.affine.plugins.ai.place.after"](options: {
        readonly text: string;
    }): string;
    /**
      * `Goes into “{{text}}”`
      */
    ["com.affine.plugins.ai.place.parent"](options: {
        readonly text: string;
    }): string;
    /**
      * `Goes to another place in this note`
      */
    ["com.affine.plugins.ai.place.other"](): string;
    /**
      * `Text`
      */
    ["com.affine.plugins.ai.field.text"](): string;
    /**
      * `Title`
      */
    ["com.affine.plugins.ai.field.title"](): string;
    /**
      * `Position and size`
      */
    ["com.affine.plugins.ai.field.bounds"](): string;
    /**
      * `Look`
      */
    ["com.affine.plugins.ai.field.style"](): string;
    /**
      * `Done`
      */
    ["com.affine.plugins.ai.field.checked"](): string;
    /**
      * `Favorite`
      */
    ["com.affine.plugins.ai.field.favorite"](): string;
    /**
      * `Tags`
      */
    ["com.affine.plugins.ai.field.tags"](): string;
    /**
      * `Link`
      */
    ["com.affine.plugins.ai.field.url"](): string;
    /**
      * `The server could not be reached, so nothing has been changed. Try again when you are online.`
      */
    ["com.affine.plugins.ai.notice.offline"](): string;
    /**
      * `The server took too long to answer, so nothing has been changed. Try again.`
      */
    ["com.affine.plugins.ai.notice.timeout"](): string;
    /**
      * `The changes could not be undone. Nothing else has been changed.`
      */
    ["com.affine.plugins.ai.notice.undo-failed"](): string;
    /**
      * `The changes in your notes were applied, but then an error stopped the rest.`
      */
    ["com.affine.plugins.ai.notice.incomplete"](): string;
    /**
      * `Nothing has been done yet.`
      */
    ["com.affine.plugins.ai.action.pending"](): string;
    /**
      * `Nothing has been done yet. Read what the plugin will do.`
      */
    ["com.affine.plugins.ai.action.reviewing"](): string;
    /**
      * `The plugin is working…`
      */
    ["com.affine.plugins.ai.action.applying"](): string;
    /**
      * `Done.`
      */
    ["com.affine.plugins.ai.action.applied"](): string;
    /**
      * `Undone.`
      */
    ["com.affine.plugins.ai.action.undone"](): string;
    /**
      * `Nothing was done.`
      */
    ["com.affine.plugins.ai.action.rejected"](): string;
    /**
      * `The plugin or your account changed meanwhile, so nothing was done. Ask again.`
      */
    ["com.affine.plugins.ai.action.stale"](): string;
    /**
      * `Nothing was done. This suggestion is no longer open. Ask again.`
      */
    ["com.affine.plugins.ai.action.expired"](): string;
    /**
      * `The plugin could not finish this action.`
      */
    ["com.affine.plugins.ai.action.failed"](): string;
    /**
      * `It is not certain whether the changes were made. Check the note.`
      */
    ["com.affine.plugins.ai.status.unknown"](): string;
    /**
      * `The changes were taken back.`
      */
    ["com.affine.plugins.ai.status.undone"](): string;
    /**
      * `Nothing has changed yet. Look at the changes first.`
      */
    ["com.affine.plugins.ai.status.pending"](): string;
    /**
      * `Nothing has changed yet.`
      */
    ["com.affine.plugins.ai.status.reviewing"](): string;
    /**
      * `Making the changes…`
      */
    ["com.affine.plugins.ai.status.applying"](): string;
    /**
      * `The changes were made.`
      */
    ["com.affine.plugins.ai.status.applied"](): string;
    /**
      * `Done. You can undo the changes.`
      */
    ["com.affine.plugins.ai.status.applied-undo"](): string;
    /**
      * `Nothing was changed.`
      */
    ["com.affine.plugins.ai.status.rejected"](): string;
    /**
      * `The note or your rights changed meanwhile, so nothing was done. Ask again.`
      */
    ["com.affine.plugins.ai.status.stale"](): string;
    /**
      * `Nothing was changed. This suggestion is no longer open. Ask again.`
      */
    ["com.affine.plugins.ai.status.expired"](): string;
    /**
      * `The changes could not be made.`
      */
    ["com.affine.plugins.ai.status.failed"](): string;
    /**
      * `Document`
      */
    ["com.affine.ai.chat-panel.scope.document"](): string;
    /**
      * `Tag`
      */
    ["com.affine.ai.chat-panel.scope.tag"](): string;
    /**
      * `Collection`
      */
    ["com.affine.ai.chat-panel.scope.collection"](): string;
    /**
      * `Favorites`
      */
    ["com.affine.ai.chat-panel.scope.favorite"](): string;
    /**
      * `Attachment`
      */
    ["com.affine.ai.chat-panel.scope.artifact"](): string;
    /**
      * `{{count}} sources`
      */
    ["com.affine.ai.chat-panel.scope.sources"](options: {
        readonly count: string;
    }): string;
    /**
      * `Your selected sources are still processing. Try again shortly.`
      */
    ["com.affine.ai.error.selectedSourcesProcessing"](): string;
    /**
      * `Some selected sources could not be processed. Try again; if the problem continues, remove them and send a new message.`
      */
    ["com.affine.ai.error.selectedSourcesFailed"](): string;
    /**
      * `One or more selected sources are unavailable. Check the sources or workspace AI indexing settings, then retry.`
      */
    ["com.affine.ai.error.selectedSourcesUnavailable"](): string;
    /**
      * `The server already has this question with its original sources and cannot take it back, so Retry cannot change them. Send it as a new message to use only the sources that are left. The chat can then show the question twice.`
      */
    ["com.affine.ai.error.sentSourcesChanged"](): string;
    /**
      * `Send as new message`
      */
    ["com.affine.ai.error.sendAsNew"](): string;
    /**
      * `Too many sources or too much content was selected. Select fewer sources and send a new message.`
      */
    ["com.affine.ai.error.selectedSourcesLimitExceeded"](): string;
    /**
      * `AI is turned off on this server. The person who runs the server can turn it on.`
      */
    ["com.affine.ai.error.off"](): string;
    /**
      * `AI needs a key from an AI provider that works. Add or check one in Settings, under Integrations: AI BYOK.`
      */
    ["com.affine.ai.error.noProvider"](): string;
    /**
      * `AI is not ready in this workspace yet. Ask the owner of the workspace to set it up.`
      */
    ["com.affine.ai.error.noProvider.member"](): string;
    /**
      * `AI is not set up for a workspace that is only on this device.`
      */
    ["com.affine.ai.error.noProvider.local"](): string;
    /**
      * `The AI provider does not accept the key. Check the key in Settings, under Integrations: AI BYOK.`
      */
    ["com.affine.ai.error.key"](): string;
    /**
      * `AI does not work right now, because its key is not accepted. Ask the owner of the workspace to check it.`
      */
    ["com.affine.ai.error.key.member"](): string;
    /**
      * `The credit at the AI provider is used up. Add credit to your account there, then try again.`
      */
    ["com.affine.ai.error.credit"](): string;
    /**
      * `AI does not work right now, because its credit is used up. Ask the owner of the workspace to add more.`
      */
    ["com.affine.ai.error.credit.member"](): string;
    /**
      * `The AI provider gets too many questions at the moment. Wait a minute, then try again.`
      */
    ["com.affine.ai.error.limit"](): string;
    /**
      * `The AI provider has a problem right now. Wait a few minutes, then try again.`
      */
    ["com.affine.ai.error.unavailable"](): string;
    /**
      * `The AI provider does not have this AI model. Check the name of the model in Settings, under Integrations: AI BYOK.`
      */
    ["com.affine.ai.error.model"](): string;
    /**
      * `AI does not work right now, because the AI provider does not have the model that is set. Ask the owner of the workspace to check it.`
      */
    ["com.affine.ai.error.model.member"](): string;
    /**
      * `The AI provider did not accept this question. Try a shorter one, or ask it in a new chat.`
      */
    ["com.affine.ai.error.request"](): string;
    /**
      * `The AI provider did not accept this question. Try a shorter one. If this goes on, tell the owner of the workspace.`
      */
    ["com.affine.ai.error.request.member"](): string;
    /**
      * `This AI model cannot look at pictures. Remove the picture and send your question again, or choose another AI model.`
      */
    ["com.affine.ai.error.pictures"](): string;
    /**
      * `The server cannot reach the AI provider. Try again. If this goes on, check the server's internet connection and the provider in Settings, under Integrations: AI BYOK.`
      */
    ["com.affine.ai.error.unreachable"](): string;
    /**
      * `AI cannot be reached right now. Wait a few minutes, then try again. If this goes on, tell the owner of the workspace.`
      */
    ["com.affine.ai.error.unreachable.member"](): string;
    /**
      * `The connection to the server was lost. Check your internet connection, then try again.`
      */
    ["com.affine.ai.error.connection"](): string;
    /**
      * `No answer came. Try again.`
      */
    ["com.affine.ai.error.timeout"](): string;
    /**
      * `There is no answer, because you did not have access at that moment. Try again. If this goes on, ask the owner of the workspace.`
      */
    ["com.affine.ai.error.noAccess"](): string;
    /**
      * `This question has no answer yet. Try again.`
      */
    ["com.affine.ai.error.noAnswer"](): string;
    /**
      * `This question was sent or deleted in another tab.`
      */
    ["com.affine.ai.error.moved"](): string;
    /**
      * `Open AI settings`
      */
    ["com.affine.ai.error.openSettings"](): string;
    /**
      * `Ask the administrator of this server to turn on AI.`
      */
    ["com.affine.ai.error.askAdmin"](): string;
    /**
      * `Retry`
      */
    ["com.affine.ai.error.retry"](): string;
    /**
      * `Working… · {{count}} actions`
      */
    ["com.affine.ai.chat-panel.tool-group.running"](options: {
        readonly count: string;
    }): string;
    /**
      * `Completed {{count}} actions`
      */
    ["com.affine.ai.chat-panel.tool-group.completed"](options: {
        readonly count: string;
    }): string;
    /**
      * `Completed {{count}} actions · {{failed}} failed`
      */
    ["com.affine.ai.chat-panel.tool-group.failed"](options: Readonly<{
        count: string;
        failed: string;
    }>): string;
    /**
      * `Delete this history?`
      */
    ["com.affine.ai.chat-panel.session.delete.confirm.title"](): string;
    /**
      * `Do you want to delete this AI conversation history? Once deleted, it cannot be recovered.`
      */
    ["com.affine.ai.chat-panel.session.delete.confirm.message"](): string;
    /**
      * `History deleted`
      */
    ["com.affine.ai.chat-panel.session.delete.toast.success"](): string;
    /**
      * `Failed to delete history`
      */
    ["com.affine.ai.chat-panel.session.delete.toast.failed"](): string;
    /**
      * `All docs`
      */
    ["com.affine.all-pages.header"](): string;
    /**
      * `Learn more`
      */
    ["com.affine.app-sidebar.learn-more"](): string;
    /**
      * `Star us`
      */
    ["com.affine.app-sidebar.star-us"](): string;
    /**
      * `Download update`
      */
    ["com.affine.appUpdater.downloadUpdate"](): string;
    /**
      * `Downloading`
      */
    ["com.affine.appUpdater.downloading"](): string;
    /**
      * `Restart to install update`
      */
    ["com.affine.appUpdater.installUpdate"](): string;
    /**
      * `Open download page`
      */
    ["com.affine.appUpdater.openDownloadPage"](): string;
    /**
      * `Update available`
      */
    ["com.affine.appUpdater.updateAvailable"](): string;
    /**
      * `Discover what's new!`
      */
    ["com.affine.appUpdater.whatsNew"](): string;
    /**
      * `Customise the appearance of the client.`
      */
    ["com.affine.appearanceSettings.clientBorder.description"](): string;
    /**
      * `Client border style`
      */
    ["com.affine.appearanceSettings.clientBorder.title"](): string;
    /**
      * `Choose your colour mode`
      */
    ["com.affine.appearanceSettings.color.description"](): string;
    /**
      * `Colour mode`
      */
    ["com.affine.appearanceSettings.color.title"](): string;
    /**
      * `Edit all AFFiNE theme variables here`
      */
    ["com.affine.appearanceSettings.customize-theme.description"](): string;
    /**
      * `Customize Theme`
      */
    ["com.affine.appearanceSettings.customize-theme.title"](): string;
    /**
      * `Images`
      */
    ["com.affine.appearanceSettings.images.title"](): string;
    /**
      * `Smooth image rendering`
      */
    ["com.affine.appearanceSettings.images.antialiasing.title"](): string;
    /**
      * `When disabled, images are rendered using nearest-neighbor scaling for crisp pixels.`
      */
    ["com.affine.appearanceSettings.images.antialiasing.description"](): string;
    /**
      * `Reset all`
      */
    ["com.affine.appearanceSettings.customize-theme.reset"](): string;
    /**
      * `Open Theme Editor`
      */
    ["com.affine.appearanceSettings.customize-theme.open"](): string;
    /**
      * `Choose your font style`
      */
    ["com.affine.appearanceSettings.font.description"](): string;
    /**
      * `Font style`
      */
    ["com.affine.appearanceSettings.font.title"](): string;
    /**
      * `Mono`
      */
    ["com.affine.appearanceSettings.fontStyle.mono"](): string;
    /**
      * `Sans`
      */
    ["com.affine.appearanceSettings.fontStyle.sans"](): string;
    /**
      * `Serif`
      */
    ["com.affine.appearanceSettings.fontStyle.serif"](): string;
    /**
      * `Select the language for the interface.`
      */
    ["com.affine.appearanceSettings.language.description"](): string;
    /**
      * `Display language`
      */
    ["com.affine.appearanceSettings.language.title"](): string;
    /**
      * `Use background noise effect on the sidebar.`
      */
    ["com.affine.appearanceSettings.noisyBackground.description"](): string;
    /**
      * `Noise background on the sidebar`
      */
    ["com.affine.appearanceSettings.noisyBackground.title"](): string;
    /**
      * `Sidebar`
      */
    ["com.affine.appearanceSettings.sidebar.title"](): string;
    /**
      * `Customize your AFFiNE appearance`
      */
    ["com.affine.appearanceSettings.subtitle"](): string;
    /**
      * `Menubar`
      */
    ["com.affine.appearanceSettings.menubar.title"](): string;
    /**
      * `Enable menubar app`
      */
    ["com.affine.appearanceSettings.menubar.toggle"](): string;
    /**
      * `Display the menubar app in the tray for quick access to AFFiNE or meeting recordings.`
      */
    ["com.affine.appearanceSettings.menubar.description"](): string;
    /**
      * `Window behavior`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.title"](): string;
    /**
      * `Quick open from tray icon`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.openOnLeftClick.toggle"](): string;
    /**
      * `Open AFFiNE when left‑clicking the tray icon.`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.openOnLeftClick.description"](): string;
    /**
      * `Minimize to tray`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.minimizeToTray.toggle"](): string;
    /**
      * `Minimize AFFiNE to the system tray.`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.minimizeToTray.description"](): string;
    /**
      * `Close to tray`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.closeToTray.toggle"](): string;
    /**
      * `Close AFFiNE to the system tray.`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.closeToTray.description"](): string;
    /**
      * `Start minimized`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.startMinimized.toggle"](): string;
    /**
      * `Start AFFiNE minimized to the system tray.`
      */
    ["com.affine.appearanceSettings.menubar.windowBehavior.startMinimized.description"](): string;
    /**
      * `Open Journal`
      */
    ["com.affine.tray.open-journal"](): string;
    /**
      * `New Page`
      */
    ["com.affine.tray.new-page"](): string;
    /**
      * `New Edgeless`
      */
    ["com.affine.tray.new-edgeless"](): string;
    /**
      * `Meetings are disabled`
      */
    ["com.affine.tray.meetings-disabled"](): string;
    /**
      * `Required permissions not granted`
      */
    ["com.affine.tray.meetings-permissions-missing"](): string;
    /**
      * `Start Recording Meeting`
      */
    ["com.affine.tray.start-recording"](): string;
    /**
      * `System audio (all audio will be recorded)`
      */
    ["com.affine.tray.record-system-audio"](): string;
    /**
      * `Recording`
      */
    ["com.affine.tray.recording"](): string;
    /**
      * `Recording ({{appName}})`
      */
    ["com.affine.tray.recording-app"](options: {
        readonly appName: string;
    }): string;
    /**
      * `Stop`
      */
    ["com.affine.tray.stop-recording"](): string;
    /**
      * `Meetings Settings...`
      */
    ["com.affine.tray.meetings-settings"](): string;
    /**
      * `Open AFFiNE`
      */
    ["com.affine.tray.open-affine"](): string;
    /**
      * `Menubar settings...`
      */
    ["com.affine.tray.menubar-settings"](): string;
    /**
      * `About {{appName}}`
      */
    ["com.affine.tray.about"](options: {
        readonly appName: string;
    }): string;
    /**
      * `Quit AFFiNE Completely...`
      */
    ["com.affine.tray.quit"](): string;
    /**
      * `Theme`
      */
    ["com.affine.appearanceSettings.theme.title"](): string;
    /**
      * `Appearance settings`
      */
    ["com.affine.appearanceSettings.title"](): string;
    /**
      * `Use transparency effect on the sidebar.`
      */
    ["com.affine.appearanceSettings.translucentUI.description"](): string;
    /**
      * `Translucent UI on the sidebar`
      */
    ["com.affine.appearanceSettings.translucentUI.title"](): string;
    /**
      * `Show linked doc in sidebar`
      */
    ["com.affine.appearanceSettings.showLinkedDocInSidebar.title"](): string;
    /**
      * `Control whether to show the structure of linked docs in the sidebar.`
      */
    ["com.affine.appearanceSettings.showLinkedDocInSidebar.description"](): string;
    /**
      * `Your current email is {{email}}. We'll send a confirmation link there first so you can securely switch to a new email address.`
      */
    ["com.affine.auth.change.email.message"](options: {
        readonly email: string;
    }): string;
    /**
      * `Please enter your new email address below. We will send a verification link to this email address to complete the process.`
      */
    ["com.affine.auth.change.email.page.subtitle"](): string;
    /**
      * `Congratulations! You have successfully updated the email address associated with your AFFiNE account.`
      */
    ["com.affine.auth.change.email.page.success.subtitle"](): string;
    /**
      * `Email address updated!`
      */
    ["com.affine.auth.change.email.page.success.title"](): string;
    /**
      * `Change email address`
      */
    ["com.affine.auth.change.email.page.title"](): string;
    /**
      * `Forgot password`
      */
    ["com.affine.auth.forget"](): string;
    /**
      * `Later`
      */
    ["com.affine.auth.later"](): string;
    /**
      * `Open AFFiNE`
      */
    ["com.affine.auth.open.affine"](): string;
    /**
      * `Download app`
      */
    ["com.affine.auth.open.affine.download-app"](): string;
    /**
      * `Try again`
      */
    ["com.affine.auth.open.affine.try-again"](): string;
    /**
      * `Still have problems?`
      */
    ["com.affine.auth.open.affine.still-have-problems"](): string;
    /**
      * `Continue with Browser`
      */
    ["com.affine.auth.open.affine.continue-with-browser"](): string;
    /**
      * `Download Latest Client`
      */
    ["com.affine.auth.open.affine.download-latest-client"](): string;
    /**
      * `Open here instead`
      */
    ["com.affine.auth.open.affine.doc.open-here"](): string;
    /**
      * `Edit settings`
      */
    ["com.affine.auth.open.affine.doc.edit-settings"](): string;
    /**
      * `Requires AFFiNE desktop app version 0.18 or later.`
      */
    ["com.affine.auth.open.affine.doc.footer-text"](): string;
    /**
      * `Please set a password of {{min}}-{{max}} characters with both letters and numbers to continue signing up with `
      */
    ["com.affine.auth.page.sent.email.subtitle"](options: Readonly<{
        min: string;
        max: string;
    }>): string;
    /**
      * `Welcome to AFFiNE, you're almost there!`
      */
    ["com.affine.auth.page.sent.email.title"](): string;
    /**
      * `Password`
      */
    ["com.affine.auth.password"](): string;
    /**
      * `Invalid password`
      */
    ["com.affine.auth.password.error"](): string;
    /**
      * `Set password failed`
      */
    ["com.affine.auth.password.set-failed"](): string;
    /**
      * `Reset password`
      */
    ["com.affine.auth.reset.password"](): string;
    /**
      * `You will receive an email with a link to reset your password. Please check your inbox.`
      */
    ["com.affine.auth.reset.password.message"](): string;
    /**
      * `Password reset successful`
      */
    ["com.affine.auth.reset.password.page.success"](): string;
    /**
      * `Reset your AFFiNE password`
      */
    ["com.affine.auth.reset.password.page.title"](): string;
    /**
      * `Send reset link`
      */
    ["com.affine.auth.send.reset.password.link"](): string;
    /**
      * `Send set link`
      */
    ["com.affine.auth.send.set.password.link"](): string;
    /**
      * `Send verification link`
      */
    ["com.affine.auth.send.verify.email.hint"](): string;
    /**
      * `Verification code`
      */
    ["com.affine.auth.sign.auth.code"](): string;
    /**
      * `Invalid verification code`
      */
    ["com.affine.auth.sign.auth.code.invalid"](): string;
    /**
      * `Continue with code`
      */
    ["com.affine.auth.sign.auth.code.continue"](): string;
    /**
      * `Resend code`
      */
    ["com.affine.auth.sign.auth.code.resend"](): string;
    /**
      * `Resend in {{second}}s`
      */
    ["com.affine.auth.sign.auth.code.resend.hint"](options: {
        readonly second: string;
    }): string;
    /**
      * `Sent`
      */
    ["com.affine.auth.sent"](): string;
    /**
      * `The verification link failed to be sent, please try again later.`
      */
    ["com.affine.auth.sent.change.email.fail"](): string;
    /**
      * `Verification link has been sent.`
      */
    ["com.affine.auth.sent.change.email.hint"](): string;
    /**
      * `Reset password link has been sent.`
      */
    ["com.affine.auth.sent.change.password.hint"](): string;
    /**
      * `Your password has been updated! You can sign in to AFFiNE with the new password.`
      */
    ["com.affine.auth.sent.reset.password.success.message"](): string;
    /**
      * `Set password link has been sent.`
      */
    ["com.affine.auth.sent.set.password.hint"](): string;
    /**
      * `Your password has been saved! You can sign in to AFFiNE with email and password.`
      */
    ["com.affine.auth.sent.set.password.success.message"](): string;
    /**
      * `Verification link has been sent.`
      */
    ["com.affine.auth.sent.verify.email.hint"](): string;
    /**
      * `Save Email`
      */
    ["com.affine.auth.set.email.save"](): string;
    /**
      * `Set password`
      */
    ["com.affine.auth.set.password"](): string;
    /**
      * `Please set a password of {{min}}-{{max}} characters with both letters and numbers to continue signing up with `
      */
    ["com.affine.auth.set.password.message"](options: Readonly<{
        min: string;
        max: string;
    }>): string;
    /**
      * `Maximum {{max}} characters`
      */
    ["com.affine.auth.set.password.message.maxlength"](options: {
        readonly max: string;
    }): string;
    /**
      * `Minimum {{min}} characters`
      */
    ["com.affine.auth.set.password.message.minlength"](options: {
        readonly min: string;
    }): string;
    /**
      * `Password set successful`
      */
    ["com.affine.auth.set.password.page.success"](): string;
    /**
      * `Set your AFFiNE password`
      */
    ["com.affine.auth.set.password.page.title"](): string;
    /**
      * `Set a password at least {{min}} letters long`
      */
    ["com.affine.auth.set.password.placeholder"](options: {
        readonly min: string;
    }): string;
    /**
      * `Confirm password`
      */
    ["com.affine.auth.set.password.placeholder.confirm"](): string;
    /**
      * `Save password`
      */
    ["com.affine.auth.set.password.save"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.auth.sign-out.confirm-modal.cancel"](): string;
    /**
      * `Sign Out`
      */
    ["com.affine.auth.sign-out.confirm-modal.confirm"](): string;
    /**
      * `After signing out, synced workspaces associated with this account will be removed from this device. Signing in again will add them back.`
      */
    ["com.affine.auth.sign-out.confirm-modal.description"](): string;
    /**
      * `Sign out?`
      */
    ["com.affine.auth.sign-out.confirm-modal.title"](): string;
    /**
      * `If you haven't received the email, please check your spam folder.`
      */
    ["com.affine.auth.sign.auth.code.message"](): string;
    /**
      * `Sign in with magic link`
      */
    ["com.affine.auth.sign.auth.code.send-email.sign-in"](): string;
    /**
      * `Terms of conditions`
      */
    ["com.affine.auth.sign.condition"](): string;
    /**
      * `Continue with email`
      */
    ["com.affine.auth.sign.email.continue"](): string;
    /**
      * `Invalid email`
      */
    ["com.affine.auth.sign.email.error"](): string;
    /**
      * `Enter your email address`
      */
    ["com.affine.auth.sign.email.placeholder"](): string;
    /**
      * `Sign in to AFFiNE`
      */
    ["com.affine.auth.sign.in"](): string;
    /**
      * `Confirm your email`
      */
    ["com.affine.auth.sign.in.sent.email.subtitle"](): string;
    /**
      * `Self-hosted AFFiNE`
      */
    ["com.affine.auth.sign.add-selfhosted.title"](): string;
    /**
      * `Connect to your AFFiNE server`
      */
    ["com.affine.auth.sign.add-selfhosted"](): string;
    /**
      * `AFFiNE Server URL`
      */
    ["com.affine.auth.sign.add-selfhosted.baseurl"](): string;
    /**
      * `Connect`
      */
    ["com.affine.auth.sign.add-selfhosted.connect-button"](): string;
    /**
      * `Unable to connect to the server.`
      */
    ["com.affine.auth.sign.add-selfhosted.error"](): string;
    /**
      * `This app only connects to servers on your local network over http. Use an https:// address, or the server's local IP address or .local name.`
      */
    ["com.affine.auth.sign.add-selfhosted.public-http"](): string;
    /**
      * `Privacy policy`
      */
    ["com.affine.auth.sign.policy"](): string;
    /**
      * `Sign up`
      */
    ["com.affine.auth.sign.up"](): string;
    /**
      * `Create your account`
      */
    ["com.affine.auth.sign.up.sent.email.subtitle"](): string;
    /**
      * `The app will automatically open or redirect to the web version. If you encounter any issues, you can also click the button below to manually open the AFFiNE app.`
      */
    ["com.affine.auth.sign.up.success.subtitle"](): string;
    /**
      * `Your account has been created and you're now signed in!`
      */
    ["com.affine.auth.sign.up.success.title"](): string;
    /**
      * `You have successfully signed in. The app will automatically open or redirect to the web version. if you encounter any issues, you can also click the button below to  manually open the AFFiNE app.`
      */
    ["com.affine.auth.signed.success.subtitle"](): string;
    /**
      * `You're almost there!`
      */
    ["com.affine.auth.signed.success.title"](): string;
    /**
      * `Server error, please try again later.`
      */
    ["com.affine.auth.toast.message.failed"](): string;
    /**
      * `You have signed in to AFFiNE.`
      */
    ["com.affine.auth.toast.message.signed-in"](): string;
    /**
      * `Unable to sign in`
      */
    ["com.affine.auth.toast.title.failed"](): string;
    /**
      * `Signed in`
      */
    ["com.affine.auth.toast.title.signed-in"](): string;
    /**
      * `Your current email is {{email}}. We'll send a verification link to this email so you can confirm it belongs to you.`
      */
    ["com.affine.auth.verify.email.message"](options: {
        readonly email: string;
    }): string;
    /**
      * `Back`
      */
    ["com.affine.backButton"](): string;
    /**
      * `Your workspace is saved in this browser. When disk space is low, the browser may remove it automatically. Enable AFFiNE Sync to keep it safer.`
      */
    ["com.affine.banner.local-warning"](): string;
    /**
      * `AFFiNE Cloud`
      */
    ["com.affine.brand.affineCloud"](): string;
    /**
      * `Jan,Feb,Mar,Apr,May,Jun,Jul,Aug,Sep,Oct,Nov,Dec`
      */
    ["com.affine.calendar-date-picker.month-names"](): string;
    /**
      * `Today`
      */
    ["com.affine.calendar-date-picker.today"](): string;
    /**
      * `Su,Mo,Tu,We,Th,Fr,Sa`
      */
    ["com.affine.calendar-date-picker.week-days"](): string;
    /**
      * `Host by AFFiNE.Pro, Save, sync, and backup all your data.`
      */
    ["com.affine.cloud-scroll-tip.caption"](): string;
    /**
      * `AFFiNE Cloud`
      */
    ["com.affine.cloud-scroll-tip.title"](): string;
    /**
      * `Collections`
      */
    ["com.affine.cmdk.affine.category.affine.collections"](): string;
    /**
      * `Create`
      */
    ["com.affine.cmdk.affine.category.affine.creation"](): string;
    /**
      * `Edgeless`
      */
    ["com.affine.cmdk.affine.category.affine.edgeless"](): string;
    /**
      * `General`
      */
    ["com.affine.cmdk.affine.category.affine.general"](): string;
    /**
      * `Help`
      */
    ["com.affine.cmdk.affine.category.affine.help"](): string;
    /**
      * `Layout controls`
      */
    ["com.affine.cmdk.affine.category.affine.layout"](): string;
    /**
      * `Navigation`
      */
    ["com.affine.cmdk.affine.category.affine.navigation"](): string;
    /**
      * `Docs`
      */
    ["com.affine.cmdk.affine.category.affine.pages"](): string;
    /**
      * `Recent`
      */
    ["com.affine.cmdk.affine.category.affine.recent"](): string;
    /**
      * `Settings`
      */
    ["com.affine.cmdk.affine.category.affine.settings"](): string;
    /**
      * `Tags`
      */
    ["com.affine.cmdk.affine.category.affine.tags"](): string;
    /**
      * `Updates`
      */
    ["com.affine.cmdk.affine.category.affine.updates"](): string;
    /**
      * `Edgeless commands`
      */
    ["com.affine.cmdk.affine.category.editor.edgeless"](): string;
    /**
      * `Insert object`
      */
    ["com.affine.cmdk.affine.category.editor.insert-object"](): string;
    /**
      * `Doc Commands`
      */
    ["com.affine.cmdk.affine.category.editor.page"](): string;
    /**
      * `Results`
      */
    ["com.affine.cmdk.affine.category.results"](): string;
    /**
      * `Change client border style to`
      */
    ["com.affine.cmdk.affine.client-border-style.to"](): string;
    /**
      * `Change colour mode to`
      */
    ["com.affine.cmdk.affine.color-mode.to"](): string;
    /**
      * `Contact us`
      */
    ["com.affine.cmdk.affine.contact-us"](): string;
    /**
      * `Create "{{keyWord}}" doc and insert`
      */
    ["com.affine.cmdk.affine.create-new-doc-and-insert"](options: {
        readonly keyWord: string;
    }): string;
    /**
      * `New "{{keyWord}}" edgeless`
      */
    ["com.affine.cmdk.affine.create-new-edgeless-as"](options: {
        readonly keyWord: string;
    }): string;
    /**
      * `New "{{keyWord}}" page`
      */
    ["com.affine.cmdk.affine.create-new-page-as"](options: {
        readonly keyWord: string;
    }): string;
    /**
      * `Change display language to`
      */
    ["com.affine.cmdk.affine.display-language.to"](): string;
    /**
      * `Add to favourites`
      */
    ["com.affine.cmdk.affine.editor.add-to-favourites"](): string;
    /**
      * `Start presentation`
      */
    ["com.affine.cmdk.affine.editor.edgeless.presentation-start"](): string;
    /**
      * `Remove from favourites`
      */
    ["com.affine.cmdk.affine.editor.remove-from-favourites"](): string;
    /**
      * `Restore from trash`
      */
    ["com.affine.cmdk.affine.editor.restore-from-trash"](): string;
    /**
      * `Reveal doc history modal`
      */
    ["com.affine.cmdk.affine.editor.reveal-page-history-modal"](): string;
    /**
      * `This doc has been moved to the trash, you can either restore or permanently delete it.`
      */
    ["com.affine.cmdk.affine.editor.trash-footer-hint"](): string;
    /**
      * `Change font style to`
      */
    ["com.affine.cmdk.affine.font-style.to"](): string;
    /**
      * `Change full width layout to`
      */
    ["com.affine.cmdk.affine.full-width-layout.to"](): string;
    /**
      * `Change default width for new pages in to standard`
      */
    ["com.affine.cmdk.affine.default-page-width-layout.standard"](): string;
    /**
      * `Change default width for new pages in to full width`
      */
    ["com.affine.cmdk.affine.default-page-width-layout.full-width"](): string;
    /**
      * `Change current page width to standard`
      */
    ["com.affine.cmdk.affine.current-page-width-layout.standard"](): string;
    /**
      * `Change current page width to full width`
      */
    ["com.affine.cmdk.affine.current-page-width-layout.full-width"](): string;
    /**
      * `Getting started`
      */
    ["com.affine.cmdk.affine.getting-started"](): string;
    /**
      * `Import workspace`
      */
    ["com.affine.cmdk.affine.import-workspace"](): string;
    /**
      * `Insert this link to the current doc`
      */
    ["com.affine.cmdk.affine.insert-link"](): string;
    /**
      * `Collapse left sidebar`
      */
    ["com.affine.cmdk.affine.left-sidebar.collapse"](): string;
    /**
      * `Expand left sidebar`
      */
    ["com.affine.cmdk.affine.left-sidebar.expand"](): string;
    /**
      * `Go to all docs`
      */
    ["com.affine.cmdk.affine.navigation.goto-all-pages"](): string;
    /**
      * `Go to edgeless list`
      */
    ["com.affine.cmdk.affine.navigation.goto-edgeless-list"](): string;
    /**
      * `Go to page list`
      */
    ["com.affine.cmdk.affine.navigation.goto-page-list"](): string;
    /**
      * `Go to trash`
      */
    ["com.affine.cmdk.affine.navigation.goto-trash"](): string;
    /**
      * `Go to workspace`
      */
    ["com.affine.cmdk.affine.navigation.goto-workspace"](): string;
    /**
      * `Go to account settings`
      */
    ["com.affine.cmdk.affine.navigation.open-account-settings"](): string;
    /**
      * `Go to Settings`
      */
    ["com.affine.cmdk.affine.navigation.open-settings"](): string;
    /**
      * `New edgeless`
      */
    ["com.affine.cmdk.affine.new-edgeless-page"](): string;
    /**
      * `New page`
      */
    ["com.affine.cmdk.affine.new-page"](): string;
    /**
      * `New workspace`
      */
    ["com.affine.cmdk.affine.new-workspace"](): string;
    /**
      * `Change noise background on the sidebar to`
      */
    ["com.affine.cmdk.affine.noise-background-on-the-sidebar.to"](): string;
    /**
      * `Restart to upgrade`
      */
    ["com.affine.cmdk.affine.restart-to-upgrade"](): string;
    /**
      * `OFF`
      */
    ["com.affine.cmdk.affine.switch-state.off"](): string;
    /**
      * `ON`
      */
    ["com.affine.cmdk.affine.switch-state.on"](): string;
    /**
      * `Change translucent UI on the sidebar to`
      */
    ["com.affine.cmdk.affine.translucent-ui-on-the-sidebar.to"](): string;
    /**
      * `What's new`
      */
    ["com.affine.cmdk.affine.whats-new"](): string;
    /**
      * `Search docs or paste link...`
      */
    ["com.affine.cmdk.docs.placeholder"](): string;
    /**
      * `Insert links`
      */
    ["com.affine.cmdk.insert-links"](): string;
    /**
      * `No results found`
      */
    ["com.affine.cmdk.no-results"](): string;
    /**
      * `No results found for`
      */
    ["com.affine.cmdk.no-results-for"](): string;
    /**
      * `Type a command or search anything...`
      */
    ["com.affine.cmdk.placeholder"](): string;
    /**
      * `Switch to $t(com.affine.edgelessMode)`
      */
    ["com.affine.cmdk.switch-to-edgeless"](): string;
    /**
      * `Switch to $t(com.affine.pageMode)`
      */
    ["com.affine.cmdk.switch-to-page"](): string;
    /**
      * `Delete`
      */
    ["com.affine.collection-bar.action.tooltip.delete"](): string;
    /**
      * `Edit`
      */
    ["com.affine.collection-bar.action.tooltip.edit"](): string;
    /**
      * `Pin to sidebar`
      */
    ["com.affine.collection-bar.action.tooltip.pin"](): string;
    /**
      * `Unpin`
      */
    ["com.affine.collection-bar.action.tooltip.unpin"](): string;
    /**
      * `Do you want to add a document to the current collection? If it is filtered based on rules, this will add a set of included rules.`
      */
    ["com.affine.collection.add-doc.confirm.description"](): string;
    /**
      * `Add new doc to this collection`
      */
    ["com.affine.collection.add-doc.confirm.title"](): string;
    /**
      * `Doc already exists`
      */
    ["com.affine.collection.addPage.alreadyExists"](): string;
    /**
      * `Added successfully`
      */
    ["com.affine.collection.addPage.success"](): string;
    /**
      * `Add docs`
      */
    ["com.affine.collection.addPages"](): string;
    /**
      * `Add rules`
      */
    ["com.affine.collection.addRules"](): string;
    /**
      * `All collections`
      */
    ["com.affine.collection.allCollections"](): string;
    /**
      * `Empty collection`
      */
    ["com.affine.collection.emptyCollection"](): string;
    /**
      * `Collection is a smart folder where you can manually add docs or automatically add docs through rules.`
      */
    ["com.affine.collection.emptyCollectionDescription"](): string;
    /**
      * `HELP INFO`
      */
    ["com.affine.collection.helpInfo"](): string;
    /**
      * `Edit collection`
      */
    ["com.affine.collection.menu.edit"](): string;
    /**
      * `Rename`
      */
    ["com.affine.collection.menu.rename"](): string;
    /**
      * `Removed successfully`
      */
    ["com.affine.collection.removePage.success"](): string;
    /**
      * `No collections`
      */
    ["com.affine.collections.empty.message"](): string;
    /**
      * `New collection`
      */
    ["com.affine.collections.empty.new-collection-button"](): string;
    /**
      * `Collections`
      */
    ["com.affine.collections.header"](): string;
    /**
      * `Couldn't copy image`
      */
    ["com.affine.copy.asImage.notAvailable.title"](): string;
    /**
      * `The 'Copy as image' feature is only available on our desktop app. Please download and install the client to access this feature.`
      */
    ["com.affine.copy.asImage.notAvailable.message"](): string;
    /**
      * `Download Client`
      */
    ["com.affine.copy.asImage.notAvailable.action"](): string;
    /**
      * `Image copied`
      */
    ["com.affine.copy.asImage.success"](): string;
    /**
      * `Image copy failed`
      */
    ["com.affine.copy.asImage.failed"](): string;
    /**
      * `Copy as Markdown`
      */
    ["com.affine.export.copy-markdown"](): string;
    /**
      * `Copied as Markdown`
      */
    ["com.affine.export.copied-as-markdown"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.confirmModal.button.cancel"](): string;
    /**
      * `Ok`
      */
    ["com.affine.confirmModal.button.ok"](): string;
    /**
      * `Current year`
      */
    ["com.affine.currentYear"](): string;
    /**
      * `Deleting {{count}} tags cannot be undone, please proceed with caution.`
      */
    ["com.affine.delete-tags.confirm.multi-tag-description"](options: {
        readonly count: string;
    }): string;
    /**
      * `Delete tag?`
      */
    ["com.affine.delete-tags.confirm.title"](): string;
    /**
      * `{{count}} tag deleted`
    
      * - com.affine.delete-tags.count_one: `{{count}} tag deleted`
    
      * - com.affine.delete-tags.count_other: `{{count}} tags deleted`
      */
    ["com.affine.delete-tags.count"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `{{count}} tag deleted`
      */
    ["com.affine.delete-tags.count_one"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `{{count}} tags deleted`
      */
    ["com.affine.delete-tags.count_other"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `Delete workspace from this device and optionally delete all data.`
      */
    ["com.affine.deleteLeaveWorkspace.description"](): string;
    /**
      * `Leave workspace`
      */
    ["com.affine.deleteLeaveWorkspace.leave"](): string;
    /**
      * `After you leave, you will not be able to access content within this workspace.`
      */
    ["com.affine.deleteLeaveWorkspace.leaveDescription"](): string;
    /**
      * `Docs`
      */
    ["com.affine.docs.header"](): string;
    /**
      * `Draw with a blank whiteboard`
      */
    ["com.affine.draw_with_a_blank_whiteboard"](): string;
    /**
      * `Earlier`
      */
    ["com.affine.earlier"](): string;
    /**
      * `Edgeless mode`
      */
    ["com.affine.edgelessMode"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.editCollection.button.cancel"](): string;
    /**
      * `Create`
      */
    ["com.affine.editCollection.button.create"](): string;
    /**
      * `Create collection`
      */
    ["com.affine.editCollection.createCollection"](): string;
    /**
      * `Filters`
      */
    ["com.affine.editCollection.filters"](): string;
    /**
      * `This collection changed elsewhere. Your draft is still here. Reset to review the latest version.`
      */
    ["com.affine.editCollection.changed"](): string;
    /**
      * `Docs`
      */
    ["com.affine.editCollection.pages"](): string;
    /**
      * `Clear selected`
      */
    ["com.affine.editCollection.pages.clear"](): string;
    /**
      * `Rename collection`
      */
    ["com.affine.editCollection.renameCollection"](): string;
    /**
      * `Rules`
      */
    ["com.affine.editCollection.rules"](): string;
    /**
      * `No results`
      */
    ["com.affine.editCollection.rules.empty.noResults"](): string;
    /**
      * `No docs meet the filtering rules`
      */
    ["com.affine.editCollection.rules.empty.noResults.tips"](): string;
    /**
      * `No rules`
      */
    ["com.affine.editCollection.rules.empty.noRules"](): string;
    /**
      * `Add selected doc`
      */
    ["com.affine.editCollection.rules.include.add"](): string;
    /**
      * `is`
      */
    ["com.affine.editCollection.rules.include.is"](): string;
    /**
      * `is-not`
      */
    ["com.affine.editCollection.rules.include.is-not"](): string;
    /**
      * `Doc`
      */
    ["com.affine.editCollection.rules.include.page"](): string;
    /**
      * `“Selected docs” refers to manually adding docs rather than automatically adding them through rule matching. You can manually add docs through the “Add selected docs” option or by dragging and dropping.`
      */
    ["com.affine.editCollection.rules.include.tips"](): string;
    /**
      * `What is "Selected docs"？`
      */
    ["com.affine.editCollection.rules.include.tipsTitle"](): string;
    /**
      * `Selected docs`
      */
    ["com.affine.editCollection.rules.include.title"](): string;
    /**
      * `Preview`
      */
    ["com.affine.editCollection.rules.preview"](): string;
    /**
      * `Reset`
      */
    ["com.affine.editCollection.rules.reset"](): string;
    /**
      * `automatically`
      */
    ["com.affine.editCollection.rules.tips.highlight"](): string;
    /**
      * `Save`
      */
    ["com.affine.editCollection.save"](): string;
    /**
      * `Save as new collection`
      */
    ["com.affine.editCollection.saveCollection"](): string;
    /**
      * `Search doc...`
      */
    ["com.affine.editCollection.search.placeholder"](): string;
    /**
      * `Untitled collection`
      */
    ["com.affine.editCollection.untitledCollection"](): string;
    /**
      * `Update collection`
      */
    ["com.affine.editCollection.updateCollection"](): string;
    /**
      * `Collection is a smart folder where you can manually add docs or automatically add docs through rules.`
      */
    ["com.affine.editCollectionName.createTips"](): string;
    /**
      * `Name`
      */
    ["com.affine.editCollectionName.name"](): string;
    /**
      * `Collection name`
      */
    ["com.affine.editCollectionName.name.placeholder"](): string;
    /**
      * `Default to Edgeless mode`
      */
    ["com.affine.editorDefaultMode.edgeless"](): string;
    /**
      * `Default to Page mode`
      */
    ["com.affine.editorDefaultMode.page"](): string;
    /**
      * `Add docs`
      */
    ["com.affine.empty.collection-detail.action.add-doc"](): string;
    /**
      * `Add rules`
      */
    ["com.affine.empty.collection-detail.action.add-rule"](): string;
    /**
      * `Collection is a smart folder where you can manually add docs or automatically add docs through rules.`
      */
    ["com.affine.empty.collection-detail.description"](): string;
    /**
      * `Empty collection`
      */
    ["com.affine.empty.collection-detail.title"](): string;
    /**
      * `Add collection`
      */
    ["com.affine.empty.collections.action.new-collection"](): string;
    /**
      * `Create your first collection here.`
      */
    ["com.affine.empty.collections.description"](): string;
    /**
      * `Collection management`
      */
    ["com.affine.empty.collections.title"](): string;
    /**
      * `New doc`
      */
    ["com.affine.empty.docs.action.new-doc"](): string;
    /**
      * `Create your first doc here.`
      */
    ["com.affine.empty.docs.all-description"](): string;
    /**
      * `Docs management`
      */
    ["com.affine.empty.docs.title"](): string;
    /**
      * `Deleted docs will appear here.`
      */
    ["com.affine.empty.docs.trash-description"](): string;
    /**
      * `Create a new tag for your documents.`
      */
    ["com.affine.empty.tags.description"](): string;
    /**
      * `Tag management`
      */
    ["com.affine.empty.tags.title"](): string;
    /**
      * `There's no doc here yet`
      */
    ["com.affine.emptyDesc"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.enableAffineCloudModal.button.cancel"](): string;
    /**
      * `Enable AFFiNE Sync for {{workspaceName}}`
      */
    ["com.affine.enableAffineCloudModal.custom-server.title"](options: {
        readonly workspaceName: string;
    }): string;
    /**
      * `Choose where this workspace will sync.`
      */
    ["com.affine.enableAffineCloudModal.custom-server.description"](): string;
    /**
      * `Enable AFFiNE Sync`
      */
    ["com.affine.enableAffineCloudModal.custom-server.enable"](): string;
    /**
      * `Hide error`
      */
    ["com.affine.error.hide-error"](): string;
    /**
      * `Doc content is missing`
      */
    ["com.affine.error.no-page-root.title"](): string;
    /**
      * `It takes longer to load the doc content.`
      */
    ["com.affine.error.loading-timeout-error"](): string;
    /**
      * `Refetch`
      */
    ["com.affine.error.refetch"](): string;
    /**
      * `Reload AFFiNE`
      */
    ["com.affine.error.reload"](): string;
    /**
      * `Refresh`
      */
    ["com.affine.error.retry"](): string;
    /**
      * `Something is wrong...`
      */
    ["com.affine.error.unexpected-error.title"](): string;
    /**
      * `Please request a new reset password link.`
      */
    ["com.affine.expired.page.subtitle"](): string;
    /**
      * `Please request a new link.`
      */
    ["com.affine.expired.page.new-subtitle"](): string;
    /**
      * `This link has expired...`
      */
    ["com.affine.expired.page.title"](): string;
    /**
      * `Please try it again later.`
      */
    ["com.affine.export.error.message"](): string;
    /**
      * `Export failed due to an unexpected error`
      */
    ["com.affine.export.error.title"](): string;
    /**
      * `Print`
      */
    ["com.affine.export.print"](): string;
    /**
      * `Please open the download folder to check.`
      */
    ["com.affine.export.success.message"](): string;
    /**
      * `Exported successfully`
      */
    ["com.affine.export.success.title"](): string;
    /**
      * `Add to favourites`
      */
    ["com.affine.favoritePageOperation.add"](): string;
    /**
      * `Remove from favourites`
      */
    ["com.affine.favoritePageOperation.remove"](): string;
    /**
      * `Filter`
      */
    ["com.affine.filter"](): string;
    /**
      * `Add Filter Rule`
      */
    ["com.affine.filter.add-filter"](): string;
    /**
      * `after`
      */
    ["com.affine.filter.after"](): string;
    /**
      * `before`
      */
    ["com.affine.filter.before"](): string;
    /**
      * `contains all`
      */
    ["com.affine.filter.contains all"](): string;
    /**
      * `contains one of`
      */
    ["com.affine.filter.contains one of"](): string;
    /**
      * `does not contains all`
      */
    ["com.affine.filter.does not contains all"](): string;
    /**
      * `does not contains one of`
      */
    ["com.affine.filter.does not contains one of"](): string;
    /**
      * `Empty`
      */
    ["com.affine.filter.empty-tag"](): string;
    /**
      * `Empty`
      */
    ["com.affine.filter.empty"](): string;
    /**
      * `false`
      */
    ["com.affine.filter.false"](): string;
    /**
      * `is`
      */
    ["com.affine.filter.is"](): string;
    /**
      * `is empty`
      */
    ["com.affine.filter.is empty"](): string;
    /**
      * `is not empty`
      */
    ["com.affine.filter.is not empty"](): string;
    /**
      * `Favourited`
      */
    ["com.affine.filter.is-favourited"](): string;
    /**
      * `Shared`
      */
    ["com.affine.filter.is-public"](): string;
    /**
      * `between`
      */
    ["com.affine.filter.between"](): string;
    /**
      * `last 3 days`
      */
    ["com.affine.filter.last 3 days"](): string;
    /**
      * `last 7 days`
      */
    ["com.affine.filter.last 7 days"](): string;
    /**
      * `last 15 days`
      */
    ["com.affine.filter.last 15 days"](): string;
    /**
      * `last 30 days`
      */
    ["com.affine.filter.last 30 days"](): string;
    /**
      * `this week`
      */
    ["com.affine.filter.this week"](): string;
    /**
      * `this month`
      */
    ["com.affine.filter.this month"](): string;
    /**
      * `this quarter`
      */
    ["com.affine.filter.this quarter"](): string;
    /**
      * `this year`
      */
    ["com.affine.filter.this year"](): string;
    /**
      * `last`
      */
    ["com.affine.filter.last"](): string;
    /**
      * `Save view`
      */
    ["com.affine.filter.save-view"](): string;
    /**
      * `true`
      */
    ["com.affine.filter.true"](): string;
    /**
      * `Add filter`
      */
    ["com.affine.filterList.button.add"](): string;
    /**
      * `Display`
      */
    ["com.affine.explorer.display-menu.button"](): string;
    /**
      * `Grouping`
      */
    ["com.affine.explorer.display-menu.grouping"](): string;
    /**
      * `Remove group`
      */
    ["com.affine.explorer.display-menu.grouping.remove"](): string;
    /**
      * `Ordering`
      */
    ["com.affine.explorer.display-menu.ordering"](): string;
    /**
      * `View in Page mode`
      */
    ["com.affine.header.mode-switch.page"](): string;
    /**
      * `View in Edgeless Canvas`
      */
    ["com.affine.header.mode-switch.edgeless"](): string;
    /**
      * `Read only`
      */
    ["com.affine.header.readonly-toggle.read-only"](): string;
    /**
      * `Editing`
      */
    ["com.affine.header.readonly-toggle.editing"](): string;
    /**
      * `Add tag`
      */
    ["com.affine.header.option.add-tag"](): string;
    /**
      * `Duplicate`
      */
    ["com.affine.header.option.duplicate"](): string;
    /**
      * `Open in desktop app`
      */
    ["com.affine.header.option.open-in-desktop"](): string;
    /**
      * `View all frames`
      */
    ["com.affine.header.option.view-frame"](): string;
    /**
      * `View table of contents`
      */
    ["com.affine.header.option.view-toc"](): string;
    /**
      * `Table of contents`
      */
    ["com.affine.header.menu.toc"](): string;
    /**
      * `Contact us`
      */
    ["com.affine.helpIsland.contactUs"](): string;
    /**
      * `Getting started`
      */
    ["com.affine.helpIsland.gettingStarted"](): string;
    /**
      * `Help and feedback`
      */
    ["com.affine.helpIsland.helpAndFeedback"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.history-vision.tips-modal.cancel"](): string;
    /**
      * `Enable AFFiNE Sync`
      */
    ["com.affine.history-vision.tips-modal.confirm"](): string;
    /**
      * `Version history can't work with local workspace. Enable AFFiNE Sync for this workspace to use version history.`
      */
    ["com.affine.history-vision.tips-modal.description"](): string;
    /**
      * `Version history needs AFFiNE Sync`
      */
    ["com.affine.history-vision.tips-modal.title"](): string;
    /**
      * `Back to doc`
      */
    ["com.affine.history.back-to-page"](): string;
    /**
      * `You are about to restore the current version of the doc to the latest version available. This action will overwrite any changes made prior to the latest version.`
      */
    ["com.affine.history.confirm-restore-modal.hint"](): string;
    /**
      * `Load more`
      */
    ["com.affine.history.confirm-restore-modal.load-more"](): string;
    /**
      * `LIMITED DOC HISTORY`
      */
    ["com.affine.history.confirm-restore-modal.plan-prompt.limited-title"](): string;
    /**
      * `HELP INFO`
      */
    ["com.affine.history.confirm-restore-modal.plan-prompt.title"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.history.confirm-restore-modal.pro-plan-prompt.upgrade"](): string;
    /**
      * `Restore`
      */
    ["com.affine.history.confirm-restore-modal.restore"](): string;
    /**
      * `This document is such a spring chicken, it hasn't sprouted a single historical sprig yet!`
      */
    ["com.affine.history.empty-prompt.description"](): string;
    /**
      * `Empty`
      */
    ["com.affine.history.empty-prompt.title"](): string;
    /**
      * `Restore current version`
      */
    ["com.affine.history.restore-current-version"](): string;
    /**
      * `Version history`
      */
    ["com.affine.history.version-history"](): string;
    /**
      * `View history version`
      */
    ["com.affine.history.view-history-version"](): string;
    /**
      * `Create into a New Workspace`
      */
    ["com.affine.import-template.dialog.createDocToNewWorkspace"](): string;
    /**
      * `Create doc to "{{workspace}}"`
      */
    ["com.affine.import-template.dialog.createDocToWorkspace"](options: {
        readonly workspace: string;
    }): string;
    /**
      * `Create doc with "{{templateName}}" template`
      */
    ["com.affine.import-template.dialog.createDocWithTemplate"](options: {
        readonly templateName: string;
    }): string;
    /**
      * `Failed to import template, please try again.`
      */
    ["com.affine.import-template.dialog.errorImport"](): string;
    /**
      * `Failed to load template, please try again.`
      */
    ["com.affine.import-template.dialog.errorLoad"](): string;
    /**
      * `Create into a New Workspace`
      */
    ["com.affine.import-clipper.dialog.createDocToNewWorkspace"](): string;
    /**
      * `Create doc to "{{workspace}}"`
      */
    ["com.affine.import-clipper.dialog.createDocToWorkspace"](options: {
        readonly workspace: string;
    }): string;
    /**
      * `Create doc from Web Clipper`
      */
    ["com.affine.import-clipper.dialog.createDocFromClipper"](): string;
    /**
      * `Failed to import content, please try again.`
      */
    ["com.affine.import-clipper.dialog.errorImport"](): string;
    /**
      * `Failed to load content, please try again.`
      */
    ["com.affine.import-clipper.dialog.errorLoad"](): string;
    /**
      * `Support Markdown/Notion`
      */
    ["com.affine.import_file"](): string;
    /**
      * `AFFiNE workspace data`
      */
    ["com.affine.import.affine-workspace-data"](): string;
    /**
      * `Bear (.bear2bk) (Experimental)`
      */
    ["com.affine.import.bear"](): string;
    /**
      * `Import your Bear note backup. Tags will be converted to AFFiNE tags and folders.`
      */
    ["com.affine.import.bear.tooltip"](): string;
    /**
      * `Docx`
      */
    ["com.affine.import.docx"](): string;
    /**
      * `Import your .docx file.`
      */
    ["com.affine.import.docx.tooltip"](): string;
    /**
      * `HTML`
      */
    ["com.affine.import.html-files"](): string;
    /**
      * `This is an experimental feature that is not perfect and may cause your data to be missing after import.`
      */
    ["com.affine.import.html-files.tooltip"](): string;
    /**
      * `Markdown files (.md)`
      */
    ["com.affine.import.markdown-files"](): string;
    /**
      * `Markdown with media files (.zip)`
      */
    ["com.affine.import.markdown-with-media-files"](): string;
    /**
      * `Please upload a markdown zip file with attachments, experimental function, there may be data loss.`
      */
    ["com.affine.import.markdown-with-media-files.tooltip"](): string;
    /**
      * `If you'd like to request support for additional file types, feel free to let us know on`
      */
    ["com.affine.import.modal.tip"](): string;
    /**
      * `Notion (Experimental)`
      */
    ["com.affine.import.notion"](): string;
    /**
      * `Import your Notion data. Supported import formats: HTML with subpages.`
      */
    ["com.affine.import.notion.tooltip"](): string;
    /**
      * `OneNote (Experimental)`
      */
    ["com.affine.import.onenote"](): string;
    /**
      * `Import a OneNote .one, .onetoc2, or .onepkg file. Available in the desktop app.`
      */
    ["com.affine.import.onenote.tooltip"](): string;
    /**
      * `This format importer is available in the AFFiNE desktop app.`
      */
    ["com.affine.import.onenote.desktop-only"](): string;
    /**
      * `Obsidian Vault (Experimental)`
      */
    ["com.affine.import.obsidian"](): string;
    /**
      * `Import an Obsidian vault. Select a folder to import all notes, images, and assets with wikilinks resolved.`
      */
    ["com.affine.import.obsidian.tooltip"](): string;
    /**
      * `Snapshot`
      */
    ["com.affine.import.snapshot"](): string;
    /**
      * `Import your AFFiNE workspace and page snapshot file.`
      */
    ["com.affine.import.snapshot.tooltip"](): string;
    /**
      * `.affine file`
      */
    ["com.affine.import.dotaffinefile"](): string;
    /**
      * `Import your AFFiNE db file (.affine)`
      */
    ["com.affine.import.dotaffinefile.tooltip"](): string;
    /**
      * `Import failed, please try again.`
      */
    ["com.affine.import.status.failed.message"](): string;
    /**
      * `No file selected`
      */
    ["com.affine.import.status.failed.message.no-file-selected"](): string;
    /**
      * `Import failure`
      */
    ["com.affine.import.status.failed.title"](): string;
    /**
      * `Importing your workspace data, please wait patiently.`
      */
    ["com.affine.import.status.importing.message"](): string;
    /**
      * `Importing...`
      */
    ["com.affine.import.status.importing.title"](): string;
    /**
      * `Your document has been imported successfully, thank you for choosing AFFiNE. Any questions please feel free to feedback to us`
      */
    ["com.affine.import.status.success.message"](): string;
    /**
      * `Import completed`
      */
    ["com.affine.import.status.success.title"](): string;
    /**
      * `Some items were skipped or only partly imported:`
      */
    ["com.affine.import.status.warning.message"](): string;
    /**
      * `Import completed with warnings`
      */
    ["com.affine.import.status.warning.title"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.inviteModal.button.cancel"](): string;
    /**
      * `Maybe later`
      */
    ["com.affine.issue-feedback.cancel"](): string;
    /**
      * `Create issue on GitHub`
      */
    ["com.affine.issue-feedback.confirm"](): string;
    /**
      * `Got feedback? We're all ears! Create an issue on GitHub to let us know your thoughts and suggestions`
      */
    ["com.affine.issue-feedback.description"](): string;
    /**
      * `Share your feedback on GitHub`
      */
    ["com.affine.issue-feedback.title"](): string;
    /**
      * `Journals`
      */
    ["com.affine.journal.app-sidebar-title"](): string;
    /**
      * `{{count}} more articles`
      */
    ["com.affine.journal.conflict-show-more"](options: {
        readonly count: string;
    }): string;
    /**
      * `Created`
      */
    ["com.affine.journal.created-today"](): string;
    /**
      * `You haven't created anything yet`
      */
    ["com.affine.journal.daily-count-created-empty-tips"](): string;
    /**
      * `You haven't updated anything yet`
      */
    ["com.affine.journal.daily-count-updated-empty-tips"](): string;
    /**
      * `Updated`
      */
    ["com.affine.journal.updated-today"](): string;
    /**
      * `No journal for this day`
      */
    ["com.affine.journal.placeholder.title"](): string;
    /**
      * `Create one to start writing.`
      */
    ["com.affine.journal.placeholder.description"](): string;
    /**
      * `Create journal`
      */
    ["com.affine.journal.placeholder.create"](): string;
    /**
      * `Just now`
      */
    ["com.affine.just-now"](): string;
    /**
      * `Align center`
      */
    ["com.affine.keyboardShortcuts.alignCenter"](): string;
    /**
      * `Align left`
      */
    ["com.affine.keyboardShortcuts.alignLeft"](): string;
    /**
      * `Align right`
      */
    ["com.affine.keyboardShortcuts.alignRight"](): string;
    /**
      * `Append to daily note`
      */
    ["com.affine.keyboardShortcuts.appendDailyNote"](): string;
    /**
      * `Body text`
      */
    ["com.affine.keyboardShortcuts.bodyText"](): string;
    /**
      * `Bold`
      */
    ["com.affine.keyboardShortcuts.bold"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.keyboardShortcuts.cancel"](): string;
    /**
      * `Code block`
      */
    ["com.affine.keyboardShortcuts.codeBlock"](): string;
    /**
      * `Copy private link`
      */
    ["com.affine.keyboardShortcuts.copy-private-link"](): string;
    /**
      * `Connector`
      */
    ["com.affine.keyboardShortcuts.connector"](): string;
    /**
      * `Divider`
      */
    ["com.affine.keyboardShortcuts.divider"](): string;
    /**
      * `Expand/collapse sidebar`
      */
    ["com.affine.keyboardShortcuts.expandOrCollapseSidebar"](): string;
    /**
      * `Go back`
      */
    ["com.affine.keyboardShortcuts.goBack"](): string;
    /**
      * `Go forward`
      */
    ["com.affine.keyboardShortcuts.goForward"](): string;
    /**
      * `Group`
      */
    ["com.affine.keyboardShortcuts.group"](): string;
    /**
      * `Group as database`
      */
    ["com.affine.keyboardShortcuts.groupDatabase"](): string;
    /**
      * `Hand`
      */
    ["com.affine.keyboardShortcuts.hand"](): string;
    /**
      * `Heading {{number}}`
      */
    ["com.affine.keyboardShortcuts.heading"](options: {
        readonly number: string;
    }): string;
    /**
      * `Image`
      */
    ["com.affine.keyboardShortcuts.image"](): string;
    /**
      * `Increase indent`
      */
    ["com.affine.keyboardShortcuts.increaseIndent"](): string;
    /**
      * `Inline code`
      */
    ["com.affine.keyboardShortcuts.inlineCode"](): string;
    /**
      * `Italic`
      */
    ["com.affine.keyboardShortcuts.italic"](): string;
    /**
      * `Hyperlink (with selected text)`
      */
    ["com.affine.keyboardShortcuts.link"](): string;
    /**
      * `Move down`
      */
    ["com.affine.keyboardShortcuts.moveDown"](): string;
    /**
      * `Move up`
      */
    ["com.affine.keyboardShortcuts.moveUp"](): string;
    /**
      * `New doc`
      */
    ["com.affine.keyboardShortcuts.newPage"](): string;
    /**
      * `Note`
      */
    ["com.affine.keyboardShortcuts.note"](): string;
    /**
      * `Pen`
      */
    ["com.affine.keyboardShortcuts.pen"](): string;
    /**
      * `Quick search`
      */
    ["com.affine.keyboardShortcuts.quickSearch"](): string;
    /**
      * `Redo`
      */
    ["com.affine.keyboardShortcuts.redo"](): string;
    /**
      * `Reduce indent`
      */
    ["com.affine.keyboardShortcuts.reduceIndent"](): string;
    /**
      * `Select`
      */
    ["com.affine.keyboardShortcuts.select"](): string;
    /**
      * `Select all`
      */
    ["com.affine.keyboardShortcuts.selectAll"](): string;
    /**
      * `Shape`
      */
    ["com.affine.keyboardShortcuts.shape"](): string;
    /**
      * `Strikethrough`
      */
    ["com.affine.keyboardShortcuts.strikethrough"](): string;
    /**
      * `Check keyboard shortcuts quickly`
      */
    ["com.affine.keyboardShortcuts.subtitle"](): string;
    /**
      * `Switch view`
      */
    ["com.affine.keyboardShortcuts.switch"](): string;
    /**
      * `Text`
      */
    ["com.affine.keyboardShortcuts.text"](): string;
    /**
      * `Keyboard shortcuts`
      */
    ["com.affine.keyboardShortcuts.title"](): string;
    /**
      * `Ungroup`
      */
    ["com.affine.keyboardShortcuts.unGroup"](): string;
    /**
      * `Underline`
      */
    ["com.affine.keyboardShortcuts.underline"](): string;
    /**
      * `Undo`
      */
    ["com.affine.keyboardShortcuts.undo"](): string;
    /**
      * `Zoom in`
      */
    ["com.affine.keyboardShortcuts.zoomIn"](): string;
    /**
      * `Zoom out`
      */
    ["com.affine.keyboardShortcuts.zoomOut"](): string;
    /**
      * `Zoom to 100%`
      */
    ["com.affine.keyboardShortcuts.zoomTo100"](): string;
    /**
      * `Zoom to fit`
      */
    ["com.affine.keyboardShortcuts.zoomToFit"](): string;
    /**
      * `Zoom to selection`
      */
    ["com.affine.keyboardShortcuts.zoomToSelection"](): string;
    /**
      * `Last 30 days`
      */
    ["com.affine.last30Days"](): string;
    /**
      * `Last 7 days`
      */
    ["com.affine.last7Days"](): string;
    /**
      * `Last month`
      */
    ["com.affine.lastMonth"](): string;
    /**
      * `Last week`
      */
    ["com.affine.lastWeek"](): string;
    /**
      * `Last year`
      */
    ["com.affine.lastYear"](): string;
    /**
      * `Loading`
      */
    ["com.affine.loading"](): string;
    /**
      * `Loading document content, please wait a moment.`
      */
    ["com.affine.loading.description"](): string;
    /**
      * `Rename`
      */
    ["com.affine.menu.rename"](): string;
    /**
      * `No results found`
      */
    ["com.affine.mobile.search.empty"](): string;
    /**
      * `App version`
      */
    ["com.affine.mobile.setting.about.appVersion"](): string;
    /**
      * `Editor version`
      */
    ["com.affine.mobile.setting.about.editorVersion"](): string;
    /**
      * `About`
      */
    ["com.affine.mobile.setting.about.title"](): string;
    /**
      * `Log In / Sign Up`
      */
    ["com.affine.mobile.setting.account.sign-in"](): string;
    /**
      * `Account & Data`
      */
    ["com.affine.mobile.setting.account.title"](): string;
    /**
      * `Font style`
      */
    ["com.affine.mobile.setting.appearance.font"](): string;
    /**
      * `Display language`
      */
    ["com.affine.mobile.setting.appearance.language"](): string;
    /**
      * `Color mode`
      */
    ["com.affine.mobile.setting.appearance.theme"](): string;
    /**
      * `Appearance`
      */
    ["com.affine.mobile.setting.appearance.title"](): string;
    /**
      * `Open the desktop page`
      */
    ["com.affine.mobile.setting.desktop-page"](): string;
    /**
      * `It has all settings, import, history and new workspaces.`
      */
    ["com.affine.mobile.setting.desktop-page.hint"](): string;
    /**
      * `Back to the phone page`
      */
    ["com.affine.mobile.setting.desktop-page.back"](): string;
    /**
      * `Experimental features`
      */
    ["com.affine.mobile.setting.experimental.features"](): string;
    /**
      * `Experimental`
      */
    ["com.affine.mobile.setting.experimental.title"](): string;
    /**
      * `Settings`
      */
    ["com.affine.mobile.setting.header-title"](): string;
    /**
      * `Star us on GitHub`
      */
    ["com.affine.mobile.setting.others.github"](): string;
    /**
      * `Discord group`
      */
    ["com.affine.mobile.setting.others.discord"](): string;
    /**
      * `Privacy`
      */
    ["com.affine.mobile.setting.others.privacy"](): string;
    /**
      * `Terms of use`
      */
    ["com.affine.mobile.setting.others.terms"](): string;
    /**
      * `Privacy & others`
      */
    ["com.affine.mobile.setting.others.title"](): string;
    /**
      * `Official website`
      */
    ["com.affine.mobile.setting.others.website"](): string;
    /**
      * `Delete Account`
      */
    ["com.affine.mobile.setting.others.delete-account"](): string;
    /**
      * `Danger Zone`
      */
    ["com.affine.mobile.setting.danger-zone.title"](): string;
    /**
      * `Plans`
      */
    ["com.affine.mobile.setting.plans.title"](): string;
    /**
      * `Collaborate in Cloud or Self-Hosted.`
      */
    ["com.affine.mobile.setting.promo.description"](): string;
    /**
      * `AFFiNE for teams`
      */
    ["com.affine.mobile.setting.promo.title"](): string;
    /**
      * `Failed to load quota`
      */
    ["com.affine.mobile.setting.storage.load-failed"](): string;
    /**
      * `More cloud storage and advanced features.`
      */
    ["com.affine.mobile.setting.subscription.description"](): string;
    /**
      * `AFFiNE Pro`
      */
    ["com.affine.mobile.setting.subscription.title"](): string;
    /**
      * `Invite a friend`
      */
    ["com.affine.mobile.setting.support.invite"](): string;
    /**
      * `Check out AFFiNE for notes, whiteboards, docs, and AI.`
      */
    ["com.affine.mobile.setting.support.invite-message"](): string;
    /**
      * `Rate AFFiNE`
      */
    ["com.affine.mobile.setting.support.rate"](): string;
    /**
      * `Support us`
      */
    ["com.affine.mobile.setting.support.title"](): string;
    /**
      * `Want to keep data local?`
      */
    ["com.affine.mobile.sign-in.skip.hint"](): string;
    /**
      * `Start AFFiNE without an account`
      */
    ["com.affine.mobile.sign-in.skip.link"](): string;
    /**
      * `Older than a month`
      */
    ["com.affine.moreThan30Days"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.moveToTrash.confirmModal.cancel"](): string;
    /**
      * `Delete`
      */
    ["com.affine.moveToTrash.confirmModal.confirm"](): string;
    /**
      * `{{title}} will be moved to trash`
      */
    ["com.affine.moveToTrash.confirmModal.description"](options: {
        readonly title: string;
    }): string;
    /**
      * `{{ number }} docs will be moved to Trash`
      */
    ["com.affine.moveToTrash.confirmModal.description.multiple"](options: {
        readonly number: string;
    }): string;
    /**
      * `Delete doc?`
      */
    ["com.affine.moveToTrash.confirmModal.title"](): string;
    /**
      * `Delete {{ number }} docs?`
      */
    ["com.affine.moveToTrash.confirmModal.title.multiple"](options: {
        readonly number: string;
    }): string;
    /**
      * `Move to trash`
      */
    ["com.affine.moveToTrash.title"](): string;
    /**
      * `New tab`
      */
    ["com.affine.multi-tab.new-tab"](): string;
    /**
      * `AFFiNE Sync keeps your workspace backed up, available across devices, and ready for collaboration and publishing.`
      */
    ["com.affine.nameWorkspace.affine-cloud.description"](): string;
    /**
      * `Sync across devices with AFFiNE Sync`
      */
    ["com.affine.nameWorkspace.affine-cloud.title"](): string;
    /**
      * `In the web app, workspaces are saved in this browser. If disk space runs low, the browser may remove them automatically. For fully local storage, use the desktop app.`
      */
    ["com.affine.nameWorkspace.affine-cloud.web-tips"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.nameWorkspace.button.cancel"](): string;
    /**
      * `Create`
      */
    ["com.affine.nameWorkspace.button.create"](): string;
    /**
      * `A workspace is your virtual space to capture, create and plan as just one person or together as a team.`
      */
    ["com.affine.nameWorkspace.description"](): string;
    /**
      * `Set a workspace name`
      */
    ["com.affine.nameWorkspace.placeholder"](): string;
    /**
      * `Workspace name`
      */
    ["com.affine.nameWorkspace.subtitle.workspace-name"](): string;
    /**
      * `Workspace type`
      */
    ["com.affine.nameWorkspace.subtitle.workspace-type"](): string;
    /**
      * `Name your workspace`
      */
    ["com.affine.nameWorkspace.title"](): string;
    /**
      * `New page`
      */
    ["com.affine.new.page-mode"](): string;
    /**
      * `New edgeless`
      */
    ["com.affine.new_edgeless"](): string;
    /**
      * `Import`
      */
    ["com.affine.new_import"](): string;
    /**
      * `Next week`
      */
    ["com.affine.nextWeek"](): string;
    /**
      * `Back home`
      */
    ["com.affine.notFoundPage.backButton"](): string;
    /**
      * `Page not found`
      */
    ["com.affine.notFoundPage.title"](): string;
    /**
      * `AFFiNE Community`
      */
    ["com.affine.other-page.nav.affine-community"](): string;
    /**
      * `Blog`
      */
    ["com.affine.other-page.nav.blog"](): string;
    /**
      * `Contact us`
      */
    ["com.affine.other-page.nav.contact-us"](): string;
    /**
      * `Download app`
      */
    ["com.affine.other-page.nav.download-app"](): string;
    /**
      * `Official website`
      */
    ["com.affine.other-page.nav.official-website"](): string;
    /**
      * `Open AFFiNE`
      */
    ["com.affine.other-page.nav.open-affine"](): string;
    /**
      * `Add linked doc`
      */
    ["com.affine.page-operation.add-linked-page"](): string;
    /**
      * `{{ count }} more properties`
      */
    ["com.affine.page-properties.more-property.more"](options: {
        readonly count: string;
    }): string;
    /**
      * `{{ count }} more property`
      */
    ["com.affine.page-properties.more-property.one"](options: {
        readonly count: string;
    }): string;
    /**
      * `hide {{ count }} property`
      */
    ["com.affine.page-properties.hide-property.one"](options: {
        readonly count: string;
    }): string;
    /**
      * `hide {{ count }} properties`
      */
    ["com.affine.page-properties.hide-property.more"](options: {
        readonly count: string;
    }): string;
    /**
      * `Add property`
      */
    ["com.affine.page-properties.add-property"](): string;
    /**
      * `Create property`
      */
    ["com.affine.page-properties.add-property.menu.create"](): string;
    /**
      * `Properties`
      */
    ["com.affine.page-properties.add-property.menu.header"](): string;
    /**
      * `Config properties`
      */
    ["com.affine.page-properties.config-properties"](): string;
    /**
      * `Backlinks`
      */
    ["com.affine.page-properties.backlinks"](): string;
    /**
      * `Type`
      */
    ["com.affine.page-properties.create-property.menu.header"](): string;
    /**
      * `Added`
      */
    ["com.affine.page-properties.create-property.added"](): string;
    /**
      * `Icons`
      */
    ["com.affine.page-properties.icons"](): string;
    /**
      * `Local user`
      */
    ["com.affine.page-properties.local-user"](): string;
    /**
      * `Outgoing links`
      */
    ["com.affine.page-properties.outgoing-links"](): string;
    /**
      * `Info`
      */
    ["com.affine.page-properties.page-info"](): string;
    /**
      * `View Info`
      */
    ["com.affine.page-properties.page-info.view"](): string;
    /**
      * `No Record`
      */
    ["com.affine.page-properties.property-user-avatar-no-record"](): string;
    /**
      * `Local User`
      */
    ["com.affine.page-properties.property-user-local"](): string;
    /**
      * `Empty`
      */
    ["com.affine.page-properties.property-value-placeholder"](): string;
    /**
      * `Always hide`
      */
    ["com.affine.page-properties.property.always-hide"](): string;
    /**
      * `Always show`
      */
    ["com.affine.page-properties.property.always-show"](): string;
    /**
      * `Checkbox`
      */
    ["com.affine.page-properties.property.checkbox"](): string;
    /**
      * `Created by`
      */
    ["com.affine.page-properties.property.createdBy"](): string;
    /**
      * `Date`
      */
    ["com.affine.page-properties.property.date"](): string;
    /**
      * `Hide in view`
      */
    ["com.affine.page-properties.property.hide-in-view"](): string;
    /**
      * `Hide in view when empty`
      */
    ["com.affine.page-properties.property.hide-in-view-when-empty"](): string;
    /**
      * `Hide when empty`
      */
    ["com.affine.page-properties.property.hide-when-empty"](): string;
    /**
      * `Number`
      */
    ["com.affine.page-properties.property.number"](): string;
    /**
      * `Progress`
      */
    ["com.affine.page-properties.property.progress"](): string;
    /**
      * `Remove property`
      */
    ["com.affine.page-properties.property.remove-property"](): string;
    /**
      * `Required`
      */
    ["com.affine.page-properties.property.required"](): string;
    /**
      * `Show in view`
      */
    ["com.affine.page-properties.property.show-in-view"](): string;
    /**
      * `Tags`
      */
    ["com.affine.page-properties.property.tags"](): string;
    /**
      * `Doc mode`
      */
    ["com.affine.page-properties.property.docPrimaryMode"](): string;
    /**
      * `Person`
      */
    ["com.affine.page-properties.property.person"](): string;
    /**
      * `Single choice`
      */
    ["com.affine.page-properties.property.select"](): string;
    /**
      * `Multiple choices`
      */
    ["com.affine.page-properties.property.multiSelect"](): string;
    /**
      * `Date range`
      */
    ["com.affine.page-properties.property.dateRange"](): string;
    /**
      * `Duration (ms)`
      */
    ["com.affine.page-properties.property.duration"](): string;
    /**
      * `Web address`
      */
    ["com.affine.page-properties.property.url"](): string;
    /**
      * `First choice`
      */
    ["com.affine.page-properties.property.option-one"](): string;
    /**
      * `Second choice`
      */
    ["com.affine.page-properties.property.option-two"](): string;
    /**
      * `Start date`
      */
    ["com.affine.page-properties.property.start-date"](): string;
    /**
      * `End date`
      */
    ["com.affine.page-properties.property.end-date"](): string;
    /**
      * `Check this value before saving.`
      */
    ["com.affine.page-properties.property.invalid-value"](): string;
    /**
      * `Overlaps`
      */
    ["com.affine.page-properties.property.overlap"](): string;
    /**
      * `Rename choice`
      */
    ["com.affine.page-properties.property.rename-choice"](): string;
    /**
      * `Text`
      */
    ["com.affine.page-properties.property.text"](): string;
    /**
      * `Journal`
      */
    ["com.affine.page-properties.property.journal"](): string;
    /**
      * `Duplicated`
      */
    ["com.affine.page-properties.property.journal-duplicated"](): string;
    /**
      * `Remove journal mark`
      */
    ["com.affine.page-properties.property.journal-remove"](): string;
    /**
      * `Last edited by`
      */
    ["com.affine.page-properties.property.updatedBy"](): string;
    /**
      * `Created`
      */
    ["com.affine.page-properties.property.createdAt"](): string;
    /**
      * `Updated`
      */
    ["com.affine.page-properties.property.updatedAt"](): string;
    /**
      * `Edgeless theme`
      */
    ["com.affine.page-properties.property.edgelessTheme"](): string;
    /**
      * `Page width`
      */
    ["com.affine.page-properties.property.pageWidth"](): string;
    /**
      * `Template`
      */
    ["com.affine.page-properties.property.template"](): string;
    /**
      * `Add relevant identifiers or categories to the doc. Useful for organizing content, improving searchability, and grouping related docs together.`
      */
    ["com.affine.page-properties.property.tags.tooltips"](): string;
    /**
      * `Indicates that this doc is a journal entry or daily note. Facilitates easy capture of ideas, quick logging of thoughts, and ongoing personal reflection.`
      */
    ["com.affine.page-properties.property.journal.tooltips"](): string;
    /**
      * `Use a checkbox to indicate whether a condition is true or false. Useful for confirming options, toggling features, or tracking task states.`
      */
    ["com.affine.page-properties.property.checkbox.tooltips"](): string;
    /**
      * `Use a date field to select or display a specific date. Useful for scheduling, setting deadlines, or recording important events.`
      */
    ["com.affine.page-properties.property.date.tooltips"](): string;
    /**
      * `Upload images to display or manage them. Useful for showcasing visual content, adding illustrations, or organizing a gallery.`
      */
    ["com.affine.page-properties.property.image.tooltips"](): string;
    /**
      * `Select one or more options. Useful for categorizing items, filtering data, or managing tags.`
      */
    ["com.affine.page-properties.property.multiSelect.tooltips"](): string;
    /**
      * `Enter a numeric value. Useful for quantities, measurements, or ranking items.`
      */
    ["com.affine.page-properties.property.number.tooltips"](): string;
    /**
      * `Set a progress value between 0 and 100. Useful for tracking completion status, visualizing progress, or managing goals.`
      */
    ["com.affine.page-properties.property.progress.tooltips"](): string;
    /**
      * `Choose one option. Useful for selecting a single preference, categorizing items, or making decisions.`
      */
    ["com.affine.page-properties.property.select.tooltips"](): string;
    /**
      * `Enter a link to websites or AFFiNE docs. Useful for connecting to external resources and referencing internal docs.`
      */
    ["com.affine.page-properties.property.link.tooltips"](): string;
    /**
      * `Enter text. Useful for descriptions, comments, notes, or any other free-form text input.`
      */
    ["com.affine.page-properties.property.text.tooltips"](): string;
    /**
      * `Displays the author of the current doc. Useful for tracking doc ownership, accountability, and collaboration.`
      */
    ["com.affine.page-properties.property.createdBy.tooltips"](): string;
    /**
      * `Displays the last editor of the current doc. Useful for tracking recent changes.`
      */
    ["com.affine.page-properties.property.updatedBy.tooltips"](): string;
    /**
      * `Record the last modification timestamp. Useful for tracking changes, identifying recent updates, or monitoring content freshness.`
      */
    ["com.affine.page-properties.property.updatedAt.tooltips"](): string;
    /**
      * `Track when a doc was first created. Useful for maintaining record history, sorting by creation date, or auditing content chronologically.`
      */
    ["com.affine.page-properties.property.createdAt.tooltips"](): string;
    /**
      * `Select the doc mode from Page Mode, Edgeless Mode, or Auto. Useful for choosing the best display for your content.`
      */
    ["com.affine.page-properties.property.docPrimaryMode.tooltips"](): string;
    /**
      * `Select the doc theme from Light, Dark, or System. Useful for precise control over content viewing style.`
      */
    ["com.affine.page-properties.property.edgelessTheme.tooltips"](): string;
    /**
      * `Control the width of this page to fit content display needs.`
      */
    ["com.affine.page-properties.property.pageWidth.tooltips"](): string;
    /**
      * `Mark this doc as a template, which can be used to create new docs.`
      */
    ["com.affine.page-properties.property.template.tooltips"](): string;
    /**
      * `Created by {{userName}}`
      */
    ["com.affine.page-properties.property.createdBy.tip"](options: {
        readonly userName: string;
    }): string;
    /**
      * `Last edited by {{userName}}`
      */
    ["com.affine.page-properties.property.updatedBy.tip"](options: {
        readonly userName: string;
    }): string;
    /**
      * `Properties`
      */
    ["com.affine.propertySidebar.property-list.section"](): string;
    /**
      * `Add more properties`
      */
    ["com.affine.propertySidebar.add-more.section"](): string;
    /**
      * `customize properties`
      */
    ["com.affine.page-properties.settings.title"](): string;
    /**
      * `Open tag page`
      */
    ["com.affine.page-properties.tags.open-tags-page"](): string;
    /**
      * `Select tag or create one`
      */
    ["com.affine.page-properties.tags.selector-header-title"](): string;
    /**
      * `Display`
      */
    ["com.affine.page.display"](): string;
    /**
      * `Display properties`
      */
    ["com.affine.page.display.display-properties"](): string;
    /**
      * `Body notes`
      */
    ["com.affine.page.display.display-properties.body-notes"](): string;
    /**
      * `Grouping`
      */
    ["com.affine.page.display.grouping"](): string;
    /**
      * `Favourites`
      */
    ["com.affine.page.display.grouping.group-by-favourites"](): string;
    /**
      * `Tag`
      */
    ["com.affine.page.display.grouping.group-by-tag"](): string;
    /**
      * `Untagged`
      */
    ["com.affine.page.display.grouping.group-by-tag.untagged"](): string;
    /**
      * `No grouping`
      */
    ["com.affine.page.display.grouping.no-grouping"](): string;
    /**
      * `List option`
      */
    ["com.affine.page.display.list-option"](): string;
    /**
      * `Clear selection`
      */
    ["com.affine.page.group-header.clear"](): string;
    /**
      * `Favourited`
      */
    ["com.affine.page.group-header.favourited"](): string;
    /**
      * `Not favourited`
      */
    ["com.affine.page.group-header.not-favourited"](): string;
    /**
      * `Select all`
      */
    ["com.affine.page.group-header.select-all"](): string;
    /**
      * `Created by {{name}}`
      */
    ["com.affine.page.toolbar.created_by"](options: {
        readonly name: string;
    }): string;
    /**
      * `Doc mode`
      */
    ["com.affine.pageMode"](): string;
    /**
      * `all`
      */
    ["com.affine.pageMode.all"](): string;
    /**
      * `Edgeless`
      */
    ["com.affine.pageMode.edgeless"](): string;
    /**
      * `Page`
      */
    ["com.affine.pageMode.page"](): string;
    /**
      * `Congratulations on your successful purchase of AFFiNE AI! You're now empowered to refine your content, generate images, and craft comprehensive mindmaps directly within AFFiNE AI, dramatically enhancing your productivity.`
      */
    ["com.affine.payment.ai-upgrade-success-page.text"](): string;
    /**
      * `Purchase successful!`
      */
    ["com.affine.payment.ai-upgrade-success-page.title"](): string;
    /**
      * `Cancel subscription`
      */
    ["com.affine.payment.ai.action.cancel.button-label"](): string;
    /**
      * `Keep AFFiNE AI`
      */
    ["com.affine.payment.ai.action.cancel.confirm.cancel-text"](): string;
    /**
      * `Cancel subscription`
      */
    ["com.affine.payment.ai.action.cancel.confirm.confirm-text"](): string;
    /**
      * `If you end your subscription now, you can still use AFFiNE AI until the end of this billing period.`
      */
    ["com.affine.payment.ai.action.cancel.confirm.description"](): string;
    /**
      * `Cancel subscription`
      */
    ["com.affine.payment.ai.action.cancel.confirm.title"](): string;
    /**
      * `Login`
      */
    ["com.affine.payment.ai.action.login.button-label"](): string;
    /**
      * `Resume`
      */
    ["com.affine.payment.ai.action.resume.button-label"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.payment.ai.action.resume.confirm.cancel-text"](): string;
    /**
      * `Confirm`
      */
    ["com.affine.payment.ai.action.resume.confirm.confirm-text"](): string;
    /**
      * `Are you sure you want to resume the subscription for AFFiNE AI? This means your payment method will be charged automatically at the end of each billing cycle, starting from the next billing cycle.`
      */
    ["com.affine.payment.ai.action.resume.confirm.description"](): string;
    /**
      * `You will be charged in the next billing cycle.`
      */
    ["com.affine.payment.ai.action.resume.confirm.notify.msg"](): string;
    /**
      * `Subscription updated`
      */
    ["com.affine.payment.ai.action.resume.confirm.notify.title"](): string;
    /**
      * `Resume auto-renewal?`
      */
    ["com.affine.payment.ai.action.resume.confirm.title"](): string;
    /**
      * `Write with you`
      */
    ["com.affine.payment.ai.benefit.g1"](): string;
    /**
      * `Create quality content from sentences to articles on topics you need`
      */
    ["com.affine.payment.ai.benefit.g1-1"](): string;
    /**
      * `Rewrite like the professionals`
      */
    ["com.affine.payment.ai.benefit.g1-2"](): string;
    /**
      * `Change the tones / fix spelling & grammar`
      */
    ["com.affine.payment.ai.benefit.g1-3"](): string;
    /**
      * `Draw with you`
      */
    ["com.affine.payment.ai.benefit.g2"](): string;
    /**
      * `Visualize your mind, magically`
      */
    ["com.affine.payment.ai.benefit.g2-1"](): string;
    /**
      * `Turn your outline into beautiful, engaging presentations`
      */
    ["com.affine.payment.ai.benefit.g2-2"](): string;
    /**
      * `Summarize your content into structured mind-map`
      */
    ["com.affine.payment.ai.benefit.g2-3"](): string;
    /**
      * `Plan with you`
      */
    ["com.affine.payment.ai.benefit.g3"](): string;
    /**
      * `Memorize and tidy up your knowledge`
      */
    ["com.affine.payment.ai.benefit.g3-1"](): string;
    /**
      * `Auto-sorting and auto-tagging`
      */
    ["com.affine.payment.ai.benefit.g3-2"](): string;
    /**
      * `Open source & Privacy ensured`
      */
    ["com.affine.payment.ai.benefit.g3-3"](): string;
    /**
      * `You have purchased AFFiNE AI. The expiration date is {{end}}.`
      */
    ["com.affine.payment.ai.billing-tip.end-at"](options: {
        readonly end: string;
    }): string;
    /**
      * `You have purchased AFFiNE AI. The next payment date is {{due}}.`
      */
    ["com.affine.payment.ai.billing-tip.next-bill-at"](options: {
        readonly due: string;
    }): string;
    /**
      * `Your recent payment failed, the next payment date is {{due}}.`
      */
    ["com.affine.payment.billing-tip.past-due"](options: {
        readonly due: string;
    }): string;
    /**
      * `You are currently on the Free plan.`
      */
    ["com.affine.payment.ai.pricing-plan.caption-free"](): string;
    /**
      * `You have purchased AFFiNE AI`
      */
    ["com.affine.payment.ai.pricing-plan.caption-purchased"](): string;
    /**
      * `Learn about AFFiNE AI`
      */
    ["com.affine.payment.ai.pricing-plan.learn"](): string;
    /**
      * `AFFiNE AI`
      */
    ["com.affine.payment.ai.pricing-plan.title"](): string;
    /**
      * `Turn all your ideas into reality`
      */
    ["com.affine.payment.ai.pricing-plan.title-caption-1"](): string;
    /**
      * `A true multimodal AI copilot.`
      */
    ["com.affine.payment.ai.pricing-plan.title-caption-2"](): string;
    /**
      * `Billed annually`
      */
    ["com.affine.payment.ai.subscribe.billed-annually"](): string;
    /**
      * `You have purchased AFFiNE AI.`
      */
    ["com.affine.payment.ai.usage-description-purchased"](): string;
    /**
      * `AFFiNE AI usage`
      */
    ["com.affine.payment.ai.usage-title"](): string;
    /**
      * `Change plan`
      */
    ["com.affine.payment.ai.usage.change-button-label"](): string;
    /**
      * `Purchase`
      */
    ["com.affine.payment.ai.usage.purchase-button-label"](): string;
    /**
      * `Times used`
      */
    ["com.affine.payment.ai.usage.used-caption"](): string;
    /**
      * `{{used}}/{{limit}} times`
      */
    ["com.affine.payment.ai.usage.used-detail"](options: Readonly<{
        used: string;
        limit: string;
    }>): string;
    /**
      * `Active`
      */
    ["com.affine.payment.subscription-status.active"](): string;
    /**
      * `Past-due bill`
      */
    ["com.affine.payment.subscription-status.past-due"](): string;
    /**
      * `Trialing`
      */
    ["com.affine.payment.subscription-status.trialing"](): string;
    /**
      * `Unlimited local workspaces`
      */
    ["com.affine.payment.benefit-1"](): string;
    /**
      * `Unlimited login devices`
      */
    ["com.affine.payment.benefit-2"](): string;
    /**
      * `Unlimited blocks`
      */
    ["com.affine.payment.benefit-3"](): string;
    /**
      * `{{capacity}} of cloud storage`
      */
    ["com.affine.payment.benefit-4"](options: {
        readonly capacity: string;
    }): string;
    /**
      * `{{capacity}} of maximum file size`
      */
    ["com.affine.payment.benefit-5"](options: {
        readonly capacity: string;
    }): string;
    /**
      * `Number of members per workspace ≤ {{capacity}}`
      */
    ["com.affine.payment.benefit-6"](options: {
        readonly capacity: string;
    }): string;
    /**
      * `{{capacity}}-days version history`
      */
    ["com.affine.payment.benefit-7"](options: {
        readonly capacity: string;
    }): string;
    /**
      * `AFFiNE AI`
      */
    ["com.affine.payment.billing-setting.ai-plan"](): string;
    /**
      * `Purchase`
      */
    ["com.affine.payment.billing-setting.ai.purchase"](): string;
    /**
      * `Start free trial`
      */
    ["com.affine.payment.billing-setting.ai.start-free-trial"](): string;
    /**
      * `One-time payment`
      */
    ["com.affine.payment.billing-setting.believer.price-caption"](): string;
    /**
      * `AFFiNE Cloud`
      */
    ["com.affine.payment.billing-setting.believer.title"](): string;
    /**
      * `Cancel subscription`
      */
    ["com.affine.payment.billing-setting.cancel-subscription"](): string;
    /**
      * `Once you canceled subscription you will no longer enjoy the plan benefits.`
      */
    ["com.affine.payment.billing-setting.cancel-subscription.description"](): string;
    /**
      * `Change plan`
      */
    ["com.affine.payment.billing-setting.change-plan"](): string;
    /**
      * `AFFiNE Cloud`
      */
    ["com.affine.payment.billing-setting.current-plan"](): string;
    /**
      * `Expiration date`
      */
    ["com.affine.payment.billing-setting.expiration-date"](): string;
    /**
      * `Your subscription is valid until {{expirationDate}}`
      */
    ["com.affine.payment.billing-setting.expiration-date.description"](options: {
        readonly expirationDate: string;
    }): string;
    /**
      * `Billing history`
      */
    ["com.affine.payment.billing-setting.history"](): string;
    /**
      * `Information`
      */
    ["com.affine.payment.billing-setting.information"](): string;
    /**
      * `month`
      */
    ["com.affine.payment.billing-setting.month"](): string;
    /**
      * `There are no invoices to display.`
      */
    ["com.affine.payment.billing-setting.no-invoice"](): string;
    /**
      * `Paid`
      */
    ["com.affine.payment.billing-setting.paid"](): string;
    /**
      * `Manage payment details`
      */
    ["com.affine.payment.billing-setting.payment-method"](): string;
    /**
      * `View future and past invoices, update billing information, and change payment methods. Provided by Stripe.`
      */
    ["com.affine.payment.billing-setting.payment-method.description"](): string;
    /**
      * `Go`
      */
    ["com.affine.payment.billing-setting.payment-method.go"](): string;
    /**
      * `Renew date`
      */
    ["com.affine.payment.billing-setting.renew-date"](): string;
    /**
      * `Next billing date: {{renewDate}}`
      */
    ["com.affine.payment.billing-setting.renew-date.description"](options: {
        readonly renewDate: string;
    }): string;
    /**
      * `Due date`
      */
    ["com.affine.payment.billing-setting.due-date"](): string;
    /**
      * `Your subscription will end on {{dueDate}}`
      */
    ["com.affine.payment.billing-setting.due-date.description"](options: {
        readonly dueDate: string;
    }): string;
    /**
      * `Resume`
      */
    ["com.affine.payment.billing-setting.resume-subscription"](): string;
    /**
      * `Manage your billing information and invoices`
      */
    ["com.affine.payment.billing-setting.subtitle"](): string;
    /**
      * `{{planName}} billing conflict`
      */
    ["com.affine.payment.billing-setting.subscription-conflict"](options: {
        readonly planName: string;
    }): string;
    /**
      * `More than one billing channel recorded a purchase for this plan. Check your purchases with each provider.`
      */
    ["com.affine.payment.billing-setting.subscription-conflict.description"](): string;
    /**
      * `Billed monthly`
      */
    ["com.affine.payment.billing-setting.subscription-billing.monthly"](): string;
    /**
      * `Billed yearly`
      */
    ["com.affine.payment.billing-setting.subscription-billing.yearly"](): string;
    /**
      * `Couldn’t load subscriptions`
      */
    ["com.affine.payment.billing-setting.load-failed"](): string;
    /**
      * `Couldn’t refresh subscriptions. Showing the last loaded subscriptions.`
      */
    ["com.affine.payment.billing-setting.refresh-failed"](): string;
    /**
      * `Retry`
      */
    ["com.affine.payment.billing-setting.retry"](): string;
    /**
      * `Manage {{planName}} billing`
      */
    ["com.affine.payment.billing-setting.subscription-manageable"](options: {
        readonly planName: string;
    }): string;
    /**
      * `Plan access is currently inactive. Review billing and renewal with the provider.`
      */
    ["com.affine.payment.billing-setting.subscription-manageable.description"](): string;
    /**
      * `Billing`
      */
    ["com.affine.payment.billing-setting.title"](): string;
    /**
      * `Update`
      */
    ["com.affine.payment.billing-setting.update"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.payment.billing-setting.upgrade"](): string;
    /**
      * `View invoice`
      */
    ["com.affine.payment.billing-setting.view-invoice"](): string;
    /**
      * `year`
      */
    ["com.affine.payment.billing-setting.year"](): string;
    /**
      * `Please tell us more about your use case, to make AFFiNE better.`
      */
    ["com.affine.payment.billing-type-form.description"](): string;
    /**
      * `Go`
      */
    ["com.affine.payment.billing-type-form.go"](): string;
    /**
      * `Tell us your use case`
      */
    ["com.affine.payment.billing-type-form.title"](): string;
    /**
      * `You have reached the limit`
      */
    ["com.affine.payment.blob-limit.title"](): string;
    /**
      * `Book a demo`
      */
    ["com.affine.payment.book-a-demo"](): string;
    /**
      * `Buy Pro`
      */
    ["com.affine.payment.buy-pro"](): string;
    /**
      * `Change to {{to}} Billing`
      */
    ["com.affine.payment.change-to"](options: {
        readonly to: string;
    }): string;
    /**
      * `Include in FOSS`
      */
    ["com.affine.payment.cloud.free.benefit.g1"](): string;
    /**
      * `Unlimited local workspaces`
      */
    ["com.affine.payment.cloud.free.benefit.g1-1"](): string;
    /**
      * `Unlimited use and customization`
      */
    ["com.affine.payment.cloud.free.benefit.g1-2"](): string;
    /**
      * `Unlimited doc and edgeless editing`
      */
    ["com.affine.payment.cloud.free.benefit.g1-3"](): string;
    /**
      * `Include in Basic`
      */
    ["com.affine.payment.cloud.free.benefit.g2"](): string;
    /**
      * `10 GB of cloud storage.`
      */
    ["com.affine.payment.cloud.free.benefit.g2-1"](): string;
    /**
      * `10 MB of maximum file size.`
      */
    ["com.affine.payment.cloud.free.benefit.g2-2"](): string;
    /**
      * `Up to 3 members per workspace.`
      */
    ["com.affine.payment.cloud.free.benefit.g2-3"](): string;
    /**
      * `7-days cloud time machine file version history.`
      */
    ["com.affine.payment.cloud.free.benefit.g2-4"](): string;
    /**
      * `Up to 3 login devices.`
      */
    ["com.affine.payment.cloud.free.benefit.g2-5"](): string;
    /**
      * `Local Editor under MIT license.`
      */
    ["com.affine.payment.cloud.free.description"](): string;
    /**
      * `Local FOSS + Cloud Basic`
      */
    ["com.affine.payment.cloud.free.name"](): string;
    /**
      * `Free forever`
      */
    ["com.affine.payment.cloud.free.title"](): string;
    /**
      * `Included in Pro plan`
      */
    ["com.affine.payment.cloud.onetime.included"](): string;
    /**
      * `Included in Believer plan`
      */
    ["com.affine.payment.cloud.lifetime.included"](): string;
    /**
      * `We host, no technical setup required.`
      */
    ["com.affine.payment.cloud.pricing-plan.select.caption"](): string;
    /**
      * `Hosted by AFFiNE.Pro`
      */
    ["com.affine.payment.cloud.pricing-plan.select.title"](): string;
    /**
      * `Billed annually`
      */
    ["com.affine.payment.cloud.pricing-plan.toggle-billed-yearly"](): string;
    /**
      * `Saving {{discount}}%`
      */
    ["com.affine.payment.cloud.pricing-plan.toggle-discount"](options: {
        readonly discount: string;
    }): string;
    /**
      * `Annually`
      */
    ["com.affine.payment.cloud.pricing-plan.toggle-yearly"](): string;
    /**
      * `Include in Pro`
      */
    ["com.affine.payment.cloud.pro.benefit.g1"](): string;
    /**
      * `Everything in AFFiNE FOSS & Basic.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-1"](): string;
    /**
      * `100 GB of cloud storage.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-2"](): string;
    /**
      * `100 MB of maximum file size.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-3"](): string;
    /**
      * `Up to 10 members per workspace.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-4"](): string;
    /**
      * `30-days cloud time machine file version history.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-5"](): string;
    /**
      * `Add comments on Doc and Edgeless.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-6"](): string;
    /**
      * `Community support.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-7"](): string;
    /**
      * `Real-time syncing & collaboration for more people.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-8"](): string;
    /**
      * `Granular edit access to docs.`
      */
    ["com.affine.payment.cloud.pro.benefit.g1-9"](): string;
    /**
      * `For family and small teams.`
      */
    ["com.affine.payment.cloud.pro.description"](): string;
    /**
      * `Pro`
      */
    ["com.affine.payment.cloud.pro.name"](): string;
    /**
      * `annually`
      */
    ["com.affine.payment.cloud.pro.title.billed-yearly"](): string;
    /**
      * `{{price}} per month`
      */
    ["com.affine.payment.cloud.pro.title.price-monthly"](options: {
        readonly price: string;
    }): string;
    /**
      * `Include in Team Workspace`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1"](): string;
    /**
      * `Everything in AFFiNE Pro.`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-1"](): string;
    /**
      * `100 GB initial storage + 20 GB per seat.`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-2"](): string;
    /**
      * `500 MB of maximum file size.`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-3"](): string;
    /**
      * `Unlimited team members (10+ seats).`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-4"](): string;
    /**
      * `Multiple admin roles.`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-5"](): string;
    /**
      * `Priority customer support.`
      */
    ["com.affine.payment.cloud.team-workspace.benefit.g1-6"](): string;
    /**
      * `Best for scalable teams.`
      */
    ["com.affine.payment.cloud.team-workspace.description"](): string;
    /**
      * `Team`
      */
    ["com.affine.payment.cloud.team-workspace.name"](): string;
    /**
      * `annually`
      */
    ["com.affine.payment.cloud.team-workspace.title.billed-yearly"](): string;
    /**
      * `{{price}} per seat/month`
      */
    ["com.affine.payment.cloud.team-workspace.title.price-monthly"](options: {
        readonly price: string;
    }): string;
    /**
      * `Contact sales`
      */
    ["com.affine.payment.contact-sales"](): string;
    /**
      * `Current plan`
      */
    ["com.affine.payment.current-plan"](): string;
    /**
      * `Start 14-day free trial`
      */
    ["com.affine.payment.start-free-trial"](): string;
    /**
      * `{{amount}}% off`
      */
    ["com.affine.payment.discount-amount"](options: {
        readonly amount: string;
    }): string;
    /**
      * `Downgrade`
      */
    ["com.affine.payment.downgrade"](): string;
    /**
      * `We'd like to hear more about where we fall short, so that we can make AFFiNE better.`
      */
    ["com.affine.payment.downgraded-notify.content"](): string;
    /**
      * `Later`
      */
    ["com.affine.payment.downgraded-notify.later"](): string;
    /**
      * `Sure, Open in browser`
      */
    ["com.affine.payment.downgraded-notify.ok-client"](): string;
    /**
      * `Sure, Open in new tab`
      */
    ["com.affine.payment.downgraded-notify.ok-web"](): string;
    /**
      * `Sorry to see you go`
      */
    ["com.affine.payment.downgraded-notify.title"](): string;
    /**
      * `You have successfully downgraded. After the current billing period ends, your account will automatically switch to the Free plan.`
      */
    ["com.affine.payment.downgraded-tooltip"](): string;
    /**
      * `Best team workspace for collaboration and knowledge distilling.`
      */
    ["com.affine.payment.dynamic-benefit-1"](): string;
    /**
      * `Focusing on what really matters with team project management and automation.`
      */
    ["com.affine.payment.dynamic-benefit-2"](): string;
    /**
      * `Pay for seats, fits all team size.`
      */
    ["com.affine.payment.dynamic-benefit-3"](): string;
    /**
      * `Solutions & best practices for dedicated needs.`
      */
    ["com.affine.payment.dynamic-benefit-4"](): string;
    /**
      * `Embedable & interrogations with IT support.`
      */
    ["com.affine.payment.dynamic-benefit-5"](): string;
    /**
      * `Everything in AFFiNE Pro`
      */
    ["com.affine.payment.lifetime.benefit-1"](): string;
    /**
      * `Life-time personal usage`
      */
    ["com.affine.payment.lifetime.benefit-2"](): string;
    /**
      * `{{capacity}} Cloud Storage`
      */
    ["com.affine.payment.lifetime.benefit-3"](options: {
        readonly capacity: string;
    }): string;
    /**
      * `Dedicated Discord support with AFFiNE makers`
      */
    ["com.affine.payment.lifetime.benefit-4"](): string;
    /**
      * `Become a Life-time supporter?`
      */
    ["com.affine.payment.lifetime.caption-1"](): string;
    /**
      * `Purchase`
      */
    ["com.affine.payment.lifetime.purchase"](): string;
    /**
      * `Purchased`
      */
    ["com.affine.payment.lifetime.purchased"](): string;
    /**
      * `Believer Plan`
      */
    ["com.affine.payment.lifetime.title"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.payment.member-limit.free.confirm"](): string;
    /**
      * `Workspaces created by {{planName}} users are limited to {{quota}} members. To add more collaborators, you can:`
      */
    ["com.affine.payment.member-limit.description"](options: Readonly<{
        planName: string;
        quota: string;
    }>): string;
    /**
      * `Upgrade to AFFiNE Pro for expanded member capacity`
      */
    ["com.affine.payment.member-limit.description.tips-for-free-plan"](): string;
    /**
      * `Convert to a Team Workspace for unlimited collaboration`
      */
    ["com.affine.payment.member-limit.description.tips-1"](): string;
    /**
      * `Or create a new workspace`
      */
    ["com.affine.payment.member-limit.description.tips-2"](): string;
    /**
      * `Got it`
      */
    ["com.affine.payment.member-limit.pro.confirm"](): string;
    /**
      * `You have reached the limit`
      */
    ["com.affine.payment.member-limit.title"](): string;
    /**
      * `Manage members here. {{planName}} users can invite up to {{memberLimit}}`
      */
    ["com.affine.payment.member.description"](options: Readonly<{
        planName: string;
        memberLimit: string;
    }>): string;
    /**
      * `Choose your plan`
      */
    ["com.affine.payment.member.description.choose-plan"](): string;
    /**
      * `go upgrade`
      */
    ["com.affine.payment.member.description.go-upgrade"](): string;
    /**
      * `Looking to collaborate with more people?`
      */
    ["com.affine.payment.member.description2"](): string;
    /**
      * `Work together with unlimited team members.`
      */
    ["com.affine.payment.member.team.description"](): string;
    /**
      * `Invite team members`
      */
    ["com.affine.payment.member.team.invite.title"](): string;
    /**
      * `Invite new members to join your workspace via email or share an invite link`
      */
    ["com.affine.payment.member.team.invite.description"](): string;
    /**
      * `Email Invite`
      */
    ["com.affine.payment.member.team.invite.email-invite"](): string;
    /**
      * `Invite Link`
      */
    ["com.affine.payment.member.team.invite.invite-link"](): string;
    /**
      * `Email addresses`
      */
    ["com.affine.payment.member.team.invite.email-addresses"](): string;
    /**
      * `Enter email addresses (separated by commas)`
      */
    ["com.affine.payment.member.team.invite.email-placeholder"](): string;
    /**
      * `Import CSV`
      */
    ["com.affine.payment.member.team.invite.import-csv"](): string;
    /**
      * `Send Invites`
      */
    ["com.affine.payment.member.team.invite.send-invites"](): string;
    /**
      * `Link expiration`
      */
    ["com.affine.payment.member.team.invite.link-expiration"](): string;
    /**
      * `{{number}} days`
      */
    ["com.affine.payment.member.team.invite.expiration-date"](options: {
        readonly number: string;
    }): string;
    /**
      * `To expire at: {{expireTime}}`
      */
    ["com.affine.payment.member.team.invite.expire-at"](options: {
        readonly expireTime: string;
    }): string;
    /**
      * `Invitation link`
      */
    ["com.affine.payment.member.team.invite.invitation-link"](): string;
    /**
      * `Generate a link to invite members to your workspace`
      */
    ["com.affine.payment.member.team.invite.invitation-link.description"](): string;
    /**
      * `Generate`
      */
    ["com.affine.payment.member.team.invite.generate"](): string;
    /**
      * `Copy`
      */
    ["com.affine.payment.member.team.invite.copy"](): string;
    /**
      * `Done`
      */
    ["com.affine.payment.member.team.invite.done"](): string;
    /**
      * `Invitations sent: {{count}}`
      */
    ["com.affine.payment.member.team.invite.notify.title"](options: {
        readonly count: string;
    }): string;
    /**
      * `These email addresses have already been invited:`
      */
    ["com.affine.payment.member.team.invite.notify.fail-message"](): string;
    /**
      * `Revoke invitation`
      */
    ["com.affine.payment.member.team.revoke"](): string;
    /**
      * `Approve`
      */
    ["com.affine.payment.member.team.approve"](): string;
    /**
      * `Decline`
      */
    ["com.affine.payment.member.team.decline"](): string;
    /**
      * `Remove member`
      */
    ["com.affine.payment.member.team.remove"](): string;
    /**
      * `Retry payment`
      */
    ["com.affine.payment.member.team.retry-payment"](): string;
    /**
      * `Change role to admin`
      */
    ["com.affine.payment.member.team.change.admin"](): string;
    /**
      * `Change role to collaborator`
      */
    ["com.affine.payment.member.team.change.collaborator"](): string;
    /**
      * `Assign as owner`
      */
    ["com.affine.payment.member.team.assign"](): string;
    /**
      * `Insufficient Team Seats`
      */
    ["com.affine.payment.member.team.retry-payment.title"](): string;
    /**
      * `The payment for adding new team members has failed. To add more seats, please update your payment method and process unpaid invoices.`
      */
    ["com.affine.payment.member.team.retry-payment.owner.description"](): string;
    /**
      * `The payment for adding new team members has failed. Please contact your workspace owner to update the payment method and process unpaid invoices.`
      */
    ["com.affine.payment.member.team.retry-payment.admin.description"](): string;
    /**
      * `Update Payment`
      */
    ["com.affine.payment.member.team.retry-payment.update-payment"](): string;
    /**
      * `Subscription has been disabled for your team workspace. To add more seats, you'll need to resume subscription first.`
      */
    ["com.affine.payment.member.team.disabled-subscription.owner.description"](): string;
    /**
      * `Your team workspace has subscription disabled, which prevents adding more seats. Please contact your workspace owner to enable subscription.`
      */
    ["com.affine.payment.member.team.disabled-subscription.admin.description"](): string;
    /**
      * `Resume Subscription`
      */
    ["com.affine.payment.member.team.disabled-subscription.resume-subscription"](): string;
    /**
      * `Invitation Revoked`
      */
    ["com.affine.payment.member.team.revoke.notify.title"](): string;
    /**
      * `You have canceled the invitation for {{name}}`
      */
    ["com.affine.payment.member.team.revoke.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Request approved`
      */
    ["com.affine.payment.member.team.approve.notify.title"](): string;
    /**
      * `You have approved the {{name}}’s request to join this workspace`
      */
    ["com.affine.payment.member.team.approve.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Request declined`
      */
    ["com.affine.payment.member.team.decline.notify.title"](): string;
    /**
      * `You have declined the {{name}}’s request to join this workspace`
      */
    ["com.affine.payment.member.team.decline.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Member removed`
      */
    ["com.affine.payment.member.team.remove.notify.title"](): string;
    /**
      * `You have removed {{name}} from this workspace`
      */
    ["com.affine.payment.member.team.remove.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Role Updated`
      */
    ["com.affine.payment.member.team.change.notify.title"](): string;
    /**
      * `You have successfully promoted {{name}} to Admin.`
      */
    ["com.affine.payment.member.team.change.admin.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `You have successfully changed {{name}} s role to collaborator.`
      */
    ["com.affine.payment.member.team.change.collaborator.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Owner assigned`
      */
    ["com.affine.payment.member.team.assign.notify.title"](): string;
    /**
      * `You have successfully assigned {{name}} as the owner of this workspace.`
      */
    ["com.affine.payment.member.team.assign.notify.message"](options: {
        readonly name: string;
    }): string;
    /**
      * `Confirm new workspace owner`
      */
    ["com.affine.payment.member.team.assign.confirm.title"](): string;
    /**
      * `You are about to transfer workspace ownership to {{name}}. Please review the following changes carefully:`
      */
    ["com.affine.payment.member.team.assign.confirm.description"](options: {
        readonly name: string;
    }): string;
    /**
      * `This action cannot be undone`
      */
    ["com.affine.payment.member.team.assign.confirm.description-1"](): string;
    /**
      * `Your role will be changed to Admin`
      */
    ["com.affine.payment.member.team.assign.confirm.description-2"](): string;
    /**
      * `You will lose ownership rights to the entire workspace`
      */
    ["com.affine.payment.member.team.assign.confirm.description-3"](): string;
    /**
      * `To confirm this transfer, please type the workspace name`
      */
    ["com.affine.payment.member.team.assign.confirm.description-4"](): string;
    /**
      * `Type workspace name to confirm`
      */
    ["com.affine.payment.member.team.assign.confirm.placeholder"](): string;
    /**
      * `Transfer Ownership`
      */
    ["com.affine.payment.member.team.assign.confirm.button"](): string;
    /**
      * `Remove member from workspace?`
      */
    ["com.affine.payment.member.team.remove.confirm.title"](): string;
    /**
      * `This action will revoke their access to all workspace resources immediately.`
      */
    ["com.affine.payment.member.team.remove.confirm.description"](): string;
    /**
      * `Remove Member`
      */
    ["com.affine.payment.member.team.remove.confirm.confirm-button"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.payment.member.team.remove.confirm.cancel"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.payment.modal.change.cancel"](): string;
    /**
      * `Change`
      */
    ["com.affine.payment.modal.change.confirm"](): string;
    /**
      * `Change your subscription`
      */
    ["com.affine.payment.modal.change.title"](): string;
    /**
      * `Cancel subscription`
      */
    ["com.affine.payment.modal.downgrade.cancel"](): string;
    /**
      * `You can still use AFFiNE Cloud Pro until the end of this billing period :)`
      */
    ["com.affine.payment.modal.downgrade.caption"](): string;
    /**
      * `Keep AFFiNE Cloud Pro`
      */
    ["com.affine.payment.modal.downgrade.confirm"](): string;
    /**
      * `Keep Team plan`
      */
    ["com.affine.payment.modal.downgrade.team-confirm"](): string;
    /**
      * `We're sorry to see you go, but we're always working to improve, and your feedback is welcome. We hope to see you return in the future.`
      */
    ["com.affine.payment.modal.downgrade.content"](): string;
    /**
      * `Are you sure?`
      */
    ["com.affine.payment.modal.downgrade.title"](): string;
    /**
      * `End checkout`
      */
    ["com.affine.payment.modal.end-checkout.confirm"](): string;
    /**
      * `End your open Stripe checkout before starting a new one for this plan.`
      */
    ["com.affine.payment.modal.end-checkout.description"](): string;
    /**
      * `End the previous checkout?`
      */
    ["com.affine.payment.modal.end-checkout.title"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.payment.modal.resume.cancel"](): string;
    /**
      * `Confirm`
      */
    ["com.affine.payment.modal.resume.confirm"](): string;
    /**
      * `Are you sure you want to resume the subscription for your pro account? This means your payment method will be charged automatically at the end of each billing cycle, starting from the next billing cycle.`
      */
    ["com.affine.payment.modal.resume.content"](): string;
    /**
      * `Resume auto-renewal?`
      */
    ["com.affine.payment.modal.resume.title"](): string;
    /**
      * `Refresh`
      */
    ["com.affine.payment.plans-error-retry"](): string;
    /**
      * `Unable to load pricing plans, please check your network. `
      */
    ["com.affine.payment.plans-error-tip"](): string;
    /**
      * `monthly`
      */
    ["com.affine.payment.recurring-monthly"](): string;
    /**
      * `annually`
      */
    ["com.affine.payment.recurring-yearly"](): string;
    /**
      * `Resume`
      */
    ["com.affine.payment.resume"](): string;
    /**
      * `Subscription Resumed`
      */
    ["com.affine.payment.resume.success.title"](): string;
    /**
      * `Your team workspace subscription has been enabled successfully. Changes will take effect immediately.`
      */
    ["com.affine.payment.resume.success.team.message"](): string;
    /**
      * `Resume auto-renewal`
      */
    ["com.affine.payment.resume-renewal"](): string;
    /**
      * `See all plans`
      */
    ["com.affine.payment.see-all-plans"](): string;
    /**
      * `Sign up free`
      */
    ["com.affine.payment.sign-up-free"](): string;
    /**
      * `Cloud storage is insufficient. Please contact the owner of that workspace.`
      */
    ["com.affine.payment.storage-limit.description.member"](): string;
    /**
      * `Cloud storage is insufficient. You can upgrade your account to unlock more cloud storage.`
      */
    ["com.affine.payment.storage-limit.description.owner"](): string;
    /**
      * `Unable to sync due to insufficient storage space. You can remove excess content, upgrade your account, or increase your workspace storage to resolve this issue.`
      */
    ["com.affine.payment.storage-limit.new-description.owner"](): string;
    /**
      * `Sync failed due to storage space limit`
      */
    ["com.affine.payment.storage-limit.new-title"](): string;
    /**
      * `View`
      */
    ["com.affine.payment.storage-limit.view"](): string;
    /**
      * `You are currently on the {{plan}} plan. After the current billing period ends, your account will automatically switch to the Free plan.`
      */
    ["com.affine.payment.subtitle-canceled"](options: {
        readonly plan: string;
    }): string;
    /**
      * `This is the pricing plans of AFFiNE Cloud. You can sign up or sign in to your account first.`
      */
    ["com.affine.payment.subtitle-not-signed-in"](): string;
    /**
      * `See all plans`
      */
    ["com.affine.payment.tag-tooltips"](): string;
    /**
      * `Tell us your use case`
      */
    ["com.affine.payment.tell-us-use-case"](): string;
    /**
      * `Pricing plans`
      */
    ["com.affine.payment.title"](): string;
    /**
      * `You have changed your plan to {{plan}} billing.`
      */
    ["com.affine.payment.updated-notify-msg"](options: {
        readonly plan: string;
    }): string;
    /**
      * `Subscription updated`
      */
    ["com.affine.payment.updated-notify-title"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.payment.upgrade"](): string;
    /**
      * `Redeem code`
      */
    ["com.affine.payment.redeem-code"](): string;
    /**
      * `We'd like to hear more about your use case, so that we can make AFFiNE better.`
      */
    ["com.affine.payment.upgrade-success-notify.content"](): string;
    /**
      * `Later`
      */
    ["com.affine.payment.upgrade-success-notify.later"](): string;
    /**
      * `Sure, open in browser`
      */
    ["com.affine.payment.upgrade-success-notify.ok-client"](): string;
    /**
      * `Sure, open in new tab`
      */
    ["com.affine.payment.upgrade-success-notify.ok-web"](): string;
    /**
      * `Thanks for subscribing!`
      */
    ["com.affine.payment.upgrade-success-notify.title"](): string;
    /**
      * `Congratulations! Your AFFiNE account has been successfully upgraded to a Pro account.`
      */
    ["com.affine.payment.upgrade-success-page.text"](): string;
    /**
      * `Upgrade successful!`
      */
    ["com.affine.payment.upgrade-success-page.title"](): string;
    /**
      * `Congratulations! Your workspace has been successfully upgraded to a Team Workspace. Now you can invite unlimited members to collaborate in this workspace.`
      */
    ["com.affine.payment.upgrade-success-page.team.text-1"](): string;
    /**
      * `Thank you for your purchase!`
      */
    ["com.affine.payment.license-success.title"](): string;
    /**
      * `Thank you for purchasing the AFFiNE self-hosted license.`
      */
    ["com.affine.payment.license-success.text-1"](): string;
    /**
      * `You can use this key to upgrade in Settings > Workspace > License > Use purchased key`
      */
    ["com.affine.payment.license-success.hint"](): string;
    /**
      * `Open AFFiNE`
      */
    ["com.affine.payment.license-success.open-affine"](): string;
    /**
      * `Copied key to clipboard`
      */
    ["com.affine.payment.license-success.copy"](): string;
    /**
      * `View analytics`
      */
    ["com.affine.doc.analytics.title"](): string;
    /**
      * `({{count}} total)`
      */
    ["com.affine.doc.analytics.summary.total"](options: {
        readonly count: string;
    }): string;
    /**
      * `Last {{days}} days`
      */
    ["com.affine.doc.analytics.window.last-days"](options: {
        readonly days: string;
    }): string;
    /**
      * `Total`
      */
    ["com.affine.doc.analytics.metric.total"](): string;
    /**
      * `Unique`
      */
    ["com.affine.doc.analytics.metric.unique"](): string;
    /**
      * `Guest`
      */
    ["com.affine.doc.analytics.metric.guest"](): string;
    /**
      * `Total views`
      */
    ["com.affine.doc.analytics.chart.total-views"](): string;
    /**
      * `Unique views`
      */
    ["com.affine.doc.analytics.chart.unique-views"](): string;
    /**
      * `Unable to load analytics.`
      */
    ["com.affine.doc.analytics.error.load-analytics"](): string;
    /**
      * `Unable to load viewers.`
      */
    ["com.affine.doc.analytics.error.load-viewers"](): string;
    /**
      * `No page views in this window.`
      */
    ["com.affine.doc.analytics.empty.no-page-views"](): string;
    /**
      * `No viewers in this window.`
      */
    ["com.affine.doc.analytics.empty.no-viewers"](): string;
    /**
      * `Viewers`
      */
    ["com.affine.doc.analytics.viewers.title"](): string;
    /**
      * `Show all viewers`
      */
    ["com.affine.doc.analytics.viewers.show-all"](): string;
    /**
      * `Open pricing plans`
      */
    ["com.affine.doc.analytics.paywall.open-pricing"](): string;
    /**
      * `Doc analytics over 7 days require an AFFiNE Team subscription.`
      */
    ["com.affine.doc.analytics.paywall.toast"](): string;
    /**
      * `Close`
      */
    ["com.affine.peek-view-controls.close"](): string;
    /**
      * `Open this doc`
      */
    ["com.affine.peek-view-controls.open-doc"](): string;
    /**
      * `Open in edgeless`
      */
    ["com.affine.peek-view-controls.open-doc-in-edgeless"](): string;
    /**
      * `Open in new tab`
      */
    ["com.affine.peek-view-controls.open-doc-in-new-tab"](): string;
    /**
      * `Open in split view`
      */
    ["com.affine.peek-view-controls.open-doc-in-split-view"](): string;
    /**
      * `Open doc info`
      */
    ["com.affine.peek-view-controls.open-info"](): string;
    /**
      * `Open this attachment`
      */
    ["com.affine.peek-view-controls.open-attachment"](): string;
    /**
      * `Open in new tab`
      */
    ["com.affine.peek-view-controls.open-attachment-in-new-tab"](): string;
    /**
      * `Open in split view`
      */
    ["com.affine.peek-view-controls.open-attachment-in-split-view"](): string;
    /**
      * `Open in center peek`
      */
    ["com.affine.peek-view-controls.open-doc-in-center-peek"](): string;
    /**
      * `Copy link`
      */
    ["com.affine.peek-view-controls.copy-link"](): string;
    /**
      * `Plugins`
      */
    ["com.affine.plugins.title"](): string;
    /**
      * `Plugin data was not imported`
      */
    ["com.affine.plugins.archive-title"](): string;
    /**
      * `This version of AFFiNE cannot restore plugin data on blocks. Keep the original ZIP and import it again in a version that supports plugin data. Updating AFFiNE alone will not restore the missing data.`
      */
    ["com.affine.plugins.archive-recovery"](): string;
    /**
      * `Your unsaved text is back.`
      */
    ["com.affine.plugins.draft.restored"](): string;
    /**
      * `Your unsaved text is back, but what was saved here has changed since. Compare before you save.`
      */
    ["com.affine.plugins.draft.changed"](): string;
    /**
      * `Start over`
      */
    ["com.affine.plugins.draft.discard"](): string;
    /**
      * `Discard unsaved work?`
      */
    ["com.affine.plugins.unsaved.title"](): string;
    /**
      * `These plugins have work that is not saved. If you continue, it will be lost.`
      */
    ["com.affine.plugins.unsaved.message"](): string;
    /**
      * `{{name}} could not save its last changes on this device.`
      */
    ["com.affine.plugins.unsaved.failed"](options: {
        readonly name: string;
    }): string;
    /**
      * `changes that could not be saved on this device`
      */
    ["com.affine.plugins.unsaved.changes"](): string;
    /**
      * `Options`
      */
    ["com.affine.plugins.unsaved.options"](): string;
    /**
      * `The changes stay in memory until this page closes. Free some storage space and try again, or save them as a file, check it and then choose Discard.`
      */
    ["com.affine.plugins.unsaved.help"](): string;
    /**
      * `Try again`
      */
    ["com.affine.plugins.unsaved.retry"](): string;
    /**
      * `Save as file`
      */
    ["com.affine.plugins.unsaved.file"](): string;
    /**
      * `Discard`
      */
    ["com.affine.plugins.unsaved.discard"](): string;
    /**
      * `The last file does not have the newest changes. Save as file again to include them.`
      */
    ["com.affine.plugins.unsaved.newer"](): string;
    /**
      * `Some plugin data could not be copied to the new workspace. The local workspace was kept, so nothing is lost.`
      */
    ["com.affine.plugins.unsaved.not-moved"](): string;
    /**
      * `Include plugin data for the whole workspace?`
      */
    ["com.affine.plugins.workspace-data.export-title"](): string;
    /**
      * `The ZIP always contains this page with its plugin data and files. Plugins also keep data for the whole workspace, such as study schedules, and it can mention other pages. Include it in a backup. Leave it out if you want to share the ZIP.`
      */
    ["com.affine.plugins.workspace-data.export-message"](): string;
    /**
      * `Include`
      */
    ["com.affine.plugins.workspace-data.include"](): string;
    /**
      * `This page only`
      */
    ["com.affine.plugins.workspace-data.page-only"](): string;
    /**
      * `Add plugin data for the whole workspace?`
      */
    ["com.affine.plugins.workspace-data.import-title"](): string;
    /**
      * `This ZIP also contains data that plugins keep for a whole workspace. Everyone in this workspace will receive it. Values that the workspace already has stay as they are. Add it only if you trust the source of the ZIP.`
      */
    ["com.affine.plugins.workspace-data.import-message"](): string;
    /**
      * `Add`
      */
    ["com.affine.plugins.workspace-data.add"](): string;
    /**
      * `Skip`
      */
    ["com.affine.plugins.workspace-data.skip"](): string;
    /**
      * `Plugin host disabled`
      */
    ["com.affine.plugins.off"](): string;
    /**
      * `Plugin unavailable`
      */
    ["com.affine.plugins.unavailable"](): string;
    /**
      * `Add plugin`
      */
    ["com.affine.plugins.add"](): string;
    /**
      * `Server`
      */
    ["com.affine.plugins.server"](): string;
    /**
      * `{{enabled}} of {{total}} enabled`
      */
    ["com.affine.plugins.enabled-count"](options: Readonly<{
        enabled: string;
        total: string;
    }>): string;
    /**
      * `Reload to refresh open editors`
      */
    ["com.affine.plugins.reload-editors"](): string;
    /**
      * `Search plugins`
      */
    ["com.affine.plugins.search"](): string;
    /**
      * `Search plugins and commands…`
      */
    ["com.affine.plugins.search-placeholder"](): string;
    /**
      * `Filter plugins`
      */
    ["com.affine.plugins.filter"](): string;
    /**
      * `All`
      */
    ["com.affine.plugins.filter.all"](): string;
    /**
      * `Enabled`
      */
    ["com.affine.plugins.filter.enabled"](): string;
    /**
      * `Disabled`
      */
    ["com.affine.plugins.filter.disabled"](): string;
    /**
      * `Needs attention`
      */
    ["com.affine.plugins.filter.issues"](): string;
    /**
      * `No matching plugins`
      */
    ["com.affine.plugins.no-match"](): string;
    /**
      * `Available from server`
      */
    ["com.affine.plugins.available"](): string;
    /**
      * `No plugins here yet. Choose Add plugin to connect a catalog or reinstall a plugin.`
      */
    ["com.affine.plugins.empty-server"](): string;
    /**
      * `{{host}} has a plugin catalog. Each plugin still needs your approval before it runs.`
      */
    ["com.affine.plugins.store.offer"](options: {
        readonly host: string;
    }): string;
    /**
      * `Use the plugins of {{host}}`
      */
    ["com.affine.plugins.store.use"](options: {
        readonly host: string;
    }): string;
    /**
      * `Open a plugin to see its commands, permissions and dependencies.`
      */
    ["com.affine.plugins.help"](): string;
    /**
      * `Plugins run with the app’s privileges and can read or change all your documents. Enable only code you trust. Changes to a server plugin require approval again.`
      */
    ["com.affine.plugins.trust"](): string;
    /**
      * `{{name}} details`
      */
    ["com.affine.plugins.details"](options: {
        readonly name: string;
    }): string;
    /**
      * `Details for {{name}}`
      */
    ["com.affine.plugins.details-toggle"](options: {
        readonly name: string;
    }): string;
    /**
      * `Disabling {{name}} also disables {{dependents}}. Continue?`
      */
    ["com.affine.plugins.disable-dependents"](options: Readonly<{
        name: string;
        dependents: string;
    }>): string;
    /**
      * `Remove {{name}} and its device data? What it saved in the workspace stays until you delete it in the plugin's details.`
      */
    ["com.affine.plugins.remove-confirm"](options: {
        readonly name: string;
    }): string;
    /**
      * `Workspace data`
      */
    ["com.affine.plugins.data"](): string;
    /**
      * `Workspace data of {{name}}`
      */
    ["com.affine.plugins.data.title"](options: {
        readonly name: string;
    }): string;
    /**
      * `Checking notes: {{done}} of {{total}}`
      */
    ["com.affine.plugins.data.checking"](options: Readonly<{
        done: string;
        total: string;
    }>): string;
    /**
      * `Deleting. Notes done: {{done}} of {{total}}`
      */
    ["com.affine.plugins.data.deleting"](options: Readonly<{
        done: string;
        total: string;
    }>): string;
    /**
      * `Nothing of this plugin was found in this workspace.`
      */
    ["com.affine.plugins.data.none"](): string;
    /**
      * `The workspace data of {{name}} was deleted.`
      */
    ["com.affine.plugins.data.deleted"](options: {
        readonly name: string;
    }): string;
    /**
      * `Values shared by all members`
      */
    ["com.affine.plugins.data.shared"](): string;
    /**
      * `Workspace settings`
      */
    ["com.affine.plugins.data.settings"](): string;
    /**
      * `Your own synced values`
      */
    ["com.affine.plugins.data.own"](): string;
    /**
      * `Values saved with blocks`
      */
    ["com.affine.plugins.data.records"](): string;
    /**
      * `Notes with such values`
      */
    ["com.affine.plugins.data.notes"](): string;
    /**
      * `Files`
      */
    ["com.affine.plugins.data.files"](): string;
    /**
      * `Size without files`
      */
    ["com.affine.plugins.data.size"](): string;
    /**
      * `Deleting this data removes it for every member and cannot be undone. The blocks and text of your notes stay. Members who still use the plugin can add new data, and the history of a note keeps earlier data.`
      */
    ["com.affine.plugins.data.warning"](): string;
    /**
      * `The files stay. Those that nothing else uses are then listed under Unused blobs in the workspace storage settings.`
      */
    ["com.affine.plugins.data.files-stay"](): string;
    /**
      * `These notes could not be checked or changed, and may still have data:`
      */
    ["com.affine.plugins.data.left"](): string;
    /**
      * `not on this device yet`
      */
    ["com.affine.plugins.data.left.missing"](): string;
    /**
      * `no permission`
      */
    ["com.affine.plugins.data.left.denied"](): string;
    /**
      * `could not be read or saved`
      */
    ["com.affine.plugins.data.left.failed"](): string;
    /**
      * `and {{count}} more`
      */
    ["com.affine.plugins.data.left.more"](options: {
        readonly count: string;
    }): string;
    /**
      * `To delete it, type {{name}}`
      */
    ["com.affine.plugins.data.confirm"](options: {
        readonly name: string;
    }): string;
    /**
      * `Delete data`
      */
    ["com.affine.plugins.data.delete"](): string;
    /**
      * `Only an owner or admin of the workspace can delete this data.`
      */
    ["com.affine.plugins.data.owners"](): string;
    /**
      * `The server cannot be reached, so nothing was deleted. Try again when you are online.`
      */
    ["com.affine.plugins.data.offline"](): string;
    /**
      * `The server has not answered yet. Nothing is deleted until it does.`
      */
    ["com.affine.plugins.data.waiting"](): string;
    /**
      * `Other plugins with data in this workspace`
      */
    ["com.affine.plugins.data.unlisted"](): string;
    /**
      * `{{dependents}} will be unavailable.`
      */
    ["com.affine.plugins.remove-dependents"](options: {
        readonly dependents: string;
    }): string;
    /**
      * `Remove`
      */
    ["com.affine.plugins.remove"](): string;
    /**
      * `Reload`
      */
    ["com.affine.plugins.reload"](): string;
    /**
      * `Review access`
      */
    ["com.affine.plugins.review-access"](): string;
    /**
      * `What this plugin may do`
      */
    ["com.affine.plugins.permissions"](): string;
    /**
      * `What you allow or refuse here applies to this device only.`
      */
    ["com.affine.plugins.permissions.device"](): string;
    /**
      * `Requires:`
      */
    ["com.affine.plugins.requires"](): string;
    /**
      * `Used by:`
      */
    ["com.affine.plugins.used-by"](): string;
    /**
      * `Enter an HTTPS catalog URL without credentials, a query or a fragment.`
      */
    ["com.affine.plugins.server-invalid"](): string;
    /**
      * `Load the plugin catalog from {{origin}}? You’ll need to approve each plugin and update before it runs.`
      */
    ["com.affine.plugins.server-confirm"](options: {
        readonly origin: string;
    }): string;
    /**
      * `Plugin catalog`
      */
    ["com.affine.plugins.server-title"](): string;
    /**
      * `Paste an HTTPS catalog directory or index.json URL. A server address alone uses /plugins/. After reload, choose which plugins to install.`
      */
    ["com.affine.plugins.server-help"](): string;
    /**
      * `HTTPS catalog URL`
      */
    ["com.affine.plugins.origin"](): string;
    /**
      * `Disconnect and reload`
      */
    ["com.affine.plugins.disconnect"](): string;
    /**
      * `Reinstall`
      */
    ["com.affine.plugins.reinstall"](): string;
    /**
      * `Save and reload`
      */
    ["com.affine.plugins.save-reload"](): string;
    /**
      * `Install`
      */
    ["com.affine.plugins.install"](): string;
    /**
      * `Choose a value`
      */
    ["com.affine.plugins.choose-value"](): string;
    /**
      * `Enter valid JSON`
      */
    ["com.affine.plugins.invalid-json"](): string;
    /**
      * `Settings saved`
      */
    ["com.affine.plugins.settings-saved"](): string;
    /**
      * `This setting needs a value`
      */
    ["com.affine.plugins.setting.required"](): string;
    /**
      * `Enter a number`
      */
    ["com.affine.plugins.setting.number"](): string;
    /**
      * `Enter a whole number`
      */
    ["com.affine.plugins.setting.integer"](): string;
    /**
      * `Enter {{limit}} or more`
      */
    ["com.affine.plugins.setting.minimum"](options: {
        readonly limit: string;
    }): string;
    /**
      * `Enter {{limit}} or less`
      */
    ["com.affine.plugins.setting.maximum"](options: {
        readonly limit: string;
    }): string;
    /**
      * `Enter at least {{limit}} characters`
      */
    ["com.affine.plugins.setting.min-length"](options: {
        readonly limit: string;
    }): string;
    /**
      * `Enter at most {{limit}} characters`
      */
    ["com.affine.plugins.setting.max-length"](options: {
        readonly limit: string;
    }): string;
    /**
      * `This does not have the expected format`
      */
    ["com.affine.plugins.setting.format"](): string;
    /**
      * `This value is not allowed: {{reason}}`
      */
    ["com.affine.plugins.setting.invalid"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Not set`
      */
    ["com.affine.plugins.setting.not-set"](): string;
    /**
      * `Saved. Type here to replace it.`
      */
    ["com.affine.plugins.setting.stored"](): string;
    /**
      * `Clear`
      */
    ["com.affine.plugins.setting.clear"](): string;
    /**
      * `Clear {{name}}`
      */
    ["com.affine.plugins.setting.clear-for"](options: {
        readonly name: string;
    }): string;
    /**
      * `Workspace settings (shared)`
      */
    ["com.affine.plugins.workspace-settings"](): string;
    /**
      * `Others use a newer version of this plugin. What you change here applies to your version only.`
      */
    ["com.affine.plugins.workspace-settings-newer"](): string;
    /**
      * `Save settings`
      */
    ["com.affine.plugins.save-settings"](): string;
    /**
      * `Selected text`
      */
    ["com.affine.plugins.selected-text"](): string;
    /**
      * `Performance`
      */
    ["com.affine.plugins.performance.title"](): string;
    /**
      * `{{subscriptions}} subscriptions · {{running}} running · {{queued}} queued · {{stalled}} not stopping`
      */
    ["com.affine.plugins.performance.summary"](options: Readonly<{
        subscriptions: string;
        running: string;
        queued: string;
        stalled: string;
    }>): string;
    /**
      * `running`
      */
    ["com.affine.plugins.performance.running"](): string;
    /**
      * `queued`
      */
    ["com.affine.plugins.performance.queued"](): string;
    /**
      * `cancelled, not stopping`
      */
    ["com.affine.plugins.performance.stalled"](): string;
    /**
      * `{{done}} of {{total}}`
      */
    ["com.affine.plugins.performance.done-of"](options: Readonly<{
        done: string;
        total: string;
    }>): string;
    /**
      * `Operation`
      */
    ["com.affine.plugins.performance.operation"](): string;
    /**
      * `Calls`
      */
    ["com.affine.plugins.performance.calls"](): string;
    /**
      * `Errors`
      */
    ["com.affine.plugins.performance.errors"](): string;
    /**
      * `Median`
      */
    ["com.affine.plugins.performance.median"](): string;
    /**
      * `95th percentile`
      */
    ["com.affine.plugins.performance.p95"](): string;
    /**
      * `Slowest`
      */
    ["com.affine.plugins.performance.slowest"](): string;
    /**
      * `Blocked`
      */
    ["com.affine.plugins.performance.blocked"](): string;
    /**
      * `Refresh`
      */
    ["com.affine.plugins.performance.refresh"](): string;
    /**
      * `Copy report`
      */
    ["com.affine.plugins.performance.copy"](): string;
    /**
      * `Report copied`
      */
    ["com.affine.plugins.performance.copied"](): string;
    /**
      * `SDK {{version}}`
      */
    ["com.affine.plugins.sdk-version"](options: {
        readonly version: string;
    }): string;
    /**
      * `Optional: {{names}}`
      */
    ["com.affine.plugins.optional"](options: {
        readonly names: string;
    }): string;
    /**
      * `Roll back to {{version}}`
      */
    ["com.affine.plugins.rollback-to"](options: {
        readonly version: string;
    }): string;
    /**
      * `Server {{server}}`
      */
    ["com.affine.plugins.permission.new-server"](options: {
        readonly server: string;
    }): string;
    /**
      * `AI action {{id}} ({{kind}})`
      */
    ["com.affine.plugins.permission.new-ai-action"](options: Readonly<{
        id: string;
        kind: string;
    }>): string;
    /**
      * `AI action {{id}} ({{kind}}, uses the network)`
      */
    ["com.affine.plugins.permission.new-ai-action-network"](options: Readonly<{
        id: string;
        kind: string;
    }>): string;
    /**
      * `Some plugin data on this device is from before accounts were kept separate.`
      */
    ["com.affine.plugins.shared-data.notice"](): string;
    /**
      * `Review`
      */
    ["com.affine.plugins.shared-data.review"](): string;
    /**
      * `Whose plugin data is this?`
      */
    ["com.affine.plugins.shared-data.title"](): string;
    /**
      * `Keep separate`
      */
    ["com.affine.plugins.shared-data.separate"](): string;
    /**
      * `Use for this account`
      */
    ["com.affine.plugins.shared-data.use"](): string;
    /**
      * `Moving plugin data…`
      */
    ["com.affine.plugins.shared-data.moving"](): string;
    /**
      * `{{total}} saved values stayed separate, because this account already has its own. Everything else was moved.`
      */
    ["com.affine.plugins.shared-data.left"](options: {
        readonly total: string;
    }): string;
    /**
      * `The data could not be moved. Nothing was lost. Try again.`
      */
    ["com.affine.plugins.shared-data.failed"](): string;
    /**
      * `Plugins on this device used to share their settings and drafts between accounts. Each account now has its own.`
      */
    ["com.affine.plugins.shared-data.why"](): string;
    /**
      * `Plugins with older data: {{names}}`
      */
    ["com.affine.plugins.shared-data.plugins"](options: {
        readonly names: string;
    }): string;
    /**
      * `Account: {{account}}`
      */
    ["com.affine.plugins.shared-data.account"](options: {
        readonly account: string;
    }): string;
    /**
      * `Use the older data for this account only if it is yours. Other accounts can no longer choose it afterwards. If you keep it separate, it stays on this device.`
      */
    ["com.affine.plugins.shared-data.consequence"](): string;
    /**
      * `sortable`
      */
    ["com.affine.plugins.sort.roledescription"](): string;
    /**
      * `Press Space to pick it up. Use the arrow keys to move it, Space to drop it and Escape to cancel.`
      */
    ["com.affine.plugins.sort.instructions"](): string;
    /**
      * `{{name}} picked up, item {{position}} of {{total}}.`
      */
    ["com.affine.plugins.sort.lifted"](options: Readonly<{
        name: string;
        position: string;
        total: string;
    }>): string;
    /**
      * `{{name}} at position {{position}} of {{total}}.`
      */
    ["com.affine.plugins.sort.moved"](options: Readonly<{
        name: string;
        position: string;
        total: string;
    }>): string;
    /**
      * `{{name}} at position {{position}} of {{total}} in {{list}}.`
      */
    ["com.affine.plugins.sort.moved-list"](options: Readonly<{
        name: string;
        position: string;
        total: string;
        list: string;
    }>): string;
    /**
      * `{{name}} dropped.`
      */
    ["com.affine.plugins.sort.dropped"](options: {
        readonly name: string;
    }): string;
    /**
      * `Moving {{name}} cancelled.`
      */
    ["com.affine.plugins.sort.cancelled"](options: {
        readonly name: string;
    }): string;
    /**
      * `Block actions`
      */
    ["com.affine.plugins.block-actions"](): string;
    /**
      * `Add a line`
      */
    ["com.affine.plugins.block-add-line"](): string;
    /**
      * `Close`
      */
    ["com.affine.plugins.close"](): string;
    /**
      * `Plugin commands`
      */
    ["com.affine.plugins.commands"](): string;
    /**
      * `Change`
      */
    ["com.affine.plugins.shortcut.change"](): string;
    /**
      * `Change the shortcut for {{name}}`
      */
    ["com.affine.plugins.shortcut.change-for"](options: {
        readonly name: string;
    }): string;
    /**
      * `Remove the shortcut for {{name}}`
      */
    ["com.affine.plugins.shortcut.remove-for"](options: {
        readonly name: string;
    }): string;
    /**
      * `Reset`
      */
    ["com.affine.plugins.shortcut.reset"](): string;
    /**
      * `Reset the shortcut for {{name}}`
      */
    ["com.affine.plugins.shortcut.reset-for"](options: {
        readonly name: string;
    }): string;
    /**
      * `Press the new shortcut`
      */
    ["com.affine.plugins.shortcut.press"](): string;
    /**
      * `Hold Ctrl, Alt or Command, or use a function key`
      */
    ["com.affine.plugins.shortcut.modifier"](): string;
    /**
      * `Off, because {{name}} uses these keys`
      */
    ["com.affine.plugins.shortcut.conflict"](options: {
        readonly name: string;
    }): string;
    /**
      * `While you type in a note, AFFiNE uses these keys itself`
      */
    ["com.affine.plugins.shortcut.note"](): string;
    /**
      * `Unknown keys, so this shortcut does nothing`
      */
    ["com.affine.plugins.shortcut.invalid"](): string;
    /**
      * `Find a command`
      */
    ["com.affine.plugins.find-command"](): string;
    /**
      * `No matching commands`
      */
    ["com.affine.plugins.no-commands"](): string;
    /**
      * `Document changed`
      */
    ["com.affine.plugins.doc-changed"](): string;
    /**
      * `Nothing was inserted, because you have moved on. Try again.`
      */
    ["com.affine.plugins.transfer-lost"](): string;
    /**
      * `Action unavailable`
      */
    ["com.affine.plugins.action-unavailable"](): string;
    /**
      * `Editor extensions changed. Reload to update open editors.`
      */
    ["com.affine.plugins.reload-notice"](): string;
    /**
      * `Disabled after three failed starts`
      */
    ["com.affine.plugins.failed-starts"](): string;
    /**
      * `Turned off because AFFiNE froze, closed or reloaded twice while this plugin was starting`
      */
    ["com.affine.plugins.crashed-starts"](): string;
    /**
      * `Turned off, because AFFiNE froze, closed or reloaded twice while they were starting: {{names}}`
      */
    ["com.affine.plugins.crashed-notice"](options: {
        readonly names: string;
    }): string;
    /**
      * `AFFiNE was closed several times before it had finished starting. If you closed it yourself or your device is slow, nothing is wrong. Turn the plugins on again.`
      */
    ["com.affine.plugins.unclear-notice"](): string;
    /**
      * `AFFiNE had trouble while plugins were starting. To find out which one it was, these start one after the other: {{names}}`
      */
    ["com.affine.plugins.in-turn"](options: {
        readonly names: string;
    }): string;
    /**
      * `Leave off`
      */
    ["com.affine.plugins.leave-off"](): string;
    /**
      * `Could not reach {{server}}. Check the address and the connection. If the server has a certificate of its own, this device has to trust it first`
      */
    ["com.affine.plugins.unreachable"](options: {
        readonly server: string;
    }): string;
    /**
      * `Plugin catalog unavailable: {{reason}}`
      */
    ["com.affine.plugins.catalog-unavailable"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Using the saved plugin catalog: {{reason}}`
      */
    ["com.affine.plugins.catalog-saved"](options: {
        readonly reason: string;
    }): string;
    /**
      * `The plugins on this server were made for an earlier version of AFFiNE, so they do not run in this app. Your notes work as usual. Your plugins come back when the server has the newer ones.`
      */
    ["com.affine.plugins.earlier-server"](): string;
    /**
      * `Turn on and reload`
      */
    ["com.affine.plugins.start-again"](): string;
    /**
      * `Not loaded in time: {{names}}. Reload to start.`
      */
    ["com.affine.plugins.slow-start"](options: {
        readonly names: string;
    }): string;
    /**
      * `Waits for {{name}}, which is not running`
      */
    ["com.affine.plugins.blocked"](options: {
        readonly name: string;
    }): string;
    /**
      * `Changed in another window and stopped here: {{names}}`
      */
    ["com.affine.plugins.changed-elsewhere"](options: {
        readonly names: string;
    }): string;
    /**
      * `Plugins are off`
      */
    ["com.affine.plugins.safe.title"](): string;
    /**
      * `AFFiNE started without plugins, so none of their code runs. Turn off or remove the plugin that caused trouble, then restart.`
      */
    ["com.affine.plugins.safe.help"](): string;
    /**
      * `Restart with plugins`
      */
    ["com.affine.plugins.safe.restart"](): string;
    /**
      * `Reading the installed plugins…`
      */
    ["com.affine.plugins.safe.loading"](): string;
    /**
      * `No plugins are installed on this device.`
      */
    ["com.affine.plugins.safe.empty"](): string;
    /**
      * `Errors ({{total}})`
      */
    ["com.affine.plugins.errors"](options: {
        readonly total: string;
    }): string;
    /**
      * `The last errors since the app started. They stay on this device unless you copy them.`
      */
    ["com.affine.plugins.errors.help"](): string;
    /**
      * `Copy errors`
      */
    ["com.affine.plugins.errors.copy"](): string;
    /**
      * `Errors copied`
      */
    ["com.affine.plugins.errors.copied"](): string;
    /**
      * `Choose`
      */
    ["com.affine.plugins.choose"](): string;
    /**
      * `No matches`
      */
    ["com.affine.plugins.no-matches"](): string;
    /**
      * `Suggestions`
      */
    ["com.affine.plugins.suggestions"](): string;
    /**
      * `Search…`
      */
    ["com.affine.plugins.search-options"](): string;
    /**
      * `Filter options`
      */
    ["com.affine.plugins.filter-options"](): string;
    /**
      * `OK`
      */
    ["com.affine.plugins.ok"](): string;
    /**
      * `Sign in to {{host}}`
      */
    ["com.affine.plugins.sign-in.title"](options: {
        readonly host: string;
    }): string;
    /**
      * `Finish signing in on the page that just opened. {{plugin}} continues when you are done.`
      */
    ["com.affine.plugins.sign-in.waiting"](options: {
        readonly plugin: string;
    }): string;
    /**
      * `The browser blocked the sign-in page. {{plugin}} wants to open {{host}}.`
      */
    ["com.affine.plugins.sign-in.blocked"](options: Readonly<{
        plugin: string;
        host: string;
    }>): string;
    /**
      * `Open sign-in page`
      */
    ["com.affine.plugins.sign-in.open"](): string;
    /**
      * `Publish this note?`
      */
    ["com.affine.plugins.confirm.publish-title"](): string;
    /**
      * `Publish note`
      */
    ["com.affine.plugins.confirm.publish"](): string;
    /**
      * `Anyone with the link can read this note and future changes without signing in. People can forward the link or keep copies.`
      */
    ["com.affine.plugins.confirm.publish-message"](): string;
    /**
      * `Change the public view?`
      */
    ["com.affine.plugins.confirm.change-mode-title"](): string;
    /**
      * `Change view`
      */
    ["com.affine.plugins.confirm.change-mode"](): string;
    /**
      * `Anyone with the existing link can still read this note. Changing how it opens may reveal other content on the canvas.`
      */
    ["com.affine.plugins.confirm.change-mode-message"](): string;
    /**
      * `Copy the public link?`
      */
    ["com.affine.plugins.confirm.copy-link-title"](): string;
    /**
      * `Copy public link`
      */
    ["com.affine.plugins.confirm.copy-link"](): string;
    /**
      * `This replaces your clipboard. Anyone who receives this link can read the note without signing in.`
      */
    ["com.affine.plugins.confirm.copy-link-message"](): string;
    /**
      * `Revoke the public link?`
      */
    ["com.affine.plugins.confirm.revoke-link-title"](): string;
    /**
      * `Revoke link`
      */
    ["com.affine.plugins.confirm.revoke-link"](): string;
    /**
      * `People who only have the link will lose access. Other permissions and saved copies remain. Publishing again can make the same link work again.`
      */
    ["com.affine.plugins.confirm.revoke-link-message"](): string;
    /**
      * `Public link`
      */
    ["com.affine.plugins.confirm.public-url"](): string;
    /**
      * `Current public view`
      */
    ["com.affine.plugins.confirm.current-view"](): string;
    /**
      * `New public view`
      */
    ["com.affine.plugins.confirm.new-view"](): string;
    /**
      * `Set direct access to this note?`
      */
    ["com.affine.plugins.confirm.grant-title"](): string;
    /**
      * `Set access`
      */
    ["com.affine.plugins.confirm.grant"](): string;
    /**
      * `This person’s direct role will replace the member default for this note. Their other rights can still give them more access.`
      */
    ["com.affine.plugins.confirm.grant-message"](): string;
    /**
      * `Change access to this note?`
      */
    ["com.affine.plugins.confirm.grant-change-title"](): string;
    /**
      * `Change access`
      */
    ["com.affine.plugins.confirm.grant-change"](): string;
    /**
      * `The new direct role applies to this note only. Compare what this person can do before and after the change.`
      */
    ["com.affine.plugins.confirm.grant-change-message"](): string;
    /**
      * `Remove the direct role?`
      */
    ["com.affine.plugins.confirm.grant-revoke-title"](): string;
    /**
      * `Remove direct role`
      */
    ["com.affine.plugins.confirm.grant-revoke"](): string;
    /**
      * `The defaults will apply again. This person may still have access to the note.`
      */
    ["com.affine.plugins.confirm.grant-revoke-message"](): string;
    /**
      * `Direct role now`
      */
    ["com.affine.plugins.confirm.direct-current"](): string;
    /**
      * `Direct role after change`
      */
    ["com.affine.plugins.confirm.direct-after"](): string;
    /**
      * `Access now`
      */
    ["com.affine.plugins.confirm.effective-current"](): string;
    /**
      * `Access after change`
      */
    ["com.affine.plugins.confirm.effective-after"](): string;
    /**
      * `No direct role`
      */
    ["com.affine.plugins.confirm.role-unset"](): string;
    /**
      * `No access`
      */
    ["com.affine.plugins.confirm.role-none"](): string;
    /**
      * `Public reader`
      */
    ["com.affine.plugins.confirm.role-external"](): string;
    /**
      * `Reader`
      */
    ["com.affine.plugins.confirm.role-reader"](): string;
    /**
      * `Commenter`
      */
    ["com.affine.plugins.confirm.role-commenter"](): string;
    /**
      * `Editor`
      */
    ["com.affine.plugins.confirm.role-editor"](): string;
    /**
      * `Manager`
      */
    ["com.affine.plugins.confirm.role-manager"](): string;
    /**
      * `Owner`
      */
    ["com.affine.plugins.confirm.role-owner"](): string;
    /**
      * `Can manage permissions and permanently delete the note.`
      */
    ["com.affine.plugins.confirm.manage-note"](): string;
    /**
      * `Can edit the note.`
      */
    ["com.affine.plugins.confirm.edit-note"](): string;
    /**
      * `Can read and comment.`
      */
    ["com.affine.plugins.confirm.comment-note"](): string;
    /**
      * `Can read the note.`
      */
    ["com.affine.plugins.confirm.read-note"](): string;
    /**
      * `Removing this role gives this person more access through the default permissions.`
      */
    ["com.affine.plugins.confirm.gain-access"](): string;
    /**
      * `This account is unavailable. If it becomes active again, the defaults may give it more access.`
      */
    ["com.affine.plugins.confirm.inactive-revoke"](): string;
    /**
      * `Workspace member`
      */
    ["com.affine.plugins.confirm.member"](): string;
    /**
      * `Outside this workspace`
      */
    ["com.affine.plugins.confirm.outside"](): string;
    /**
      * `Unavailable member`
      */
    ["com.affine.plugins.confirm.inactive-member"](): string;
    /**
      * `Unavailable nonmember`
      */
    ["com.affine.plugins.confirm.inactive-outside"](): string;
    /**
      * `If reactivated`
      */
    ["com.affine.plugins.confirm.if-reactivated"](): string;
    /**
      * `See invitation link status`
      */
    ["com.affine.plugins.permission.name.invites-read"](): string;
    /**
      * `Manage invitation links`
      */
    ["com.affine.plugins.permission.name.invites-manage"](): string;
    /**
      * `Copy invitation links`
      */
    ["com.affine.plugins.permission.name.invites-copy"](): string;
    /**
      * `See whether a workspace invitation link is active and when it expires.`
      */
    ["com.affine.plugins.permission.invites-read"](): string;
    /**
      * `Ask you to create, replace or revoke a workspace invitation link.`
      */
    ["com.affine.plugins.permission.invites-manage"](): string;
    /**
      * `Ask you to copy a workspace invitation link to the clipboard.`
      */
    ["com.affine.plugins.permission.invites-copy"](): string;
    /**
      * `Move these blocks to another note?`
      */
    ["com.affine.plugins.confirm.move-title"](): string;
    /**
      * `Move blocks`
      */
    ["com.affine.plugins.confirm.move-action"](): string;
    /**
      * `Everyone who can read the destination may see this content. The original is removed only after the copy is saved. Check both notes if the move is interrupted.`
      */
    ["com.affine.plugins.confirm.move-effect"](): string;
    /**
      * `Destination note`
      */
    ["com.affine.plugins.confirm.move-target"](): string;
    /**
      * `Blocks to move`
      */
    ["com.affine.plugins.confirm.move-blocks"](): string;
    /**
      * `Give this extension a copy of the selection?`
      */
    ["com.affine.plugins.confirm.board-title"](): string;
    /**
      * `Give copy`
      */
    ["com.affine.plugins.confirm.board-action"](): string;
    /**
      * `The file includes selected items and the contents of selected frames and groups. The extension can keep this file even if you revoke access later.`
      */
    ["com.affine.plugins.confirm.board-effect"](): string;
    /**
      * `Selected items`
      */
    ["com.affine.plugins.confirm.board-items"](): string;
    /**
      * `File format`
      */
    ["com.affine.plugins.confirm.board-format"](): string;
    /**
      * `Extension action`
      */
    ["com.affine.plugins.confirm.board-command"](): string;
    /**
      * `Export selection`
      */
    ["com.affine.plugins.board-export"](): string;
    /**
      * `Selection actions`
      */
    ["com.affine.plugins.board-actions"](): string;
    /**
      * `Frame actions`
      */
    ["com.affine.plugins.board-frame"](): string;
    /**
      * `Attachment actions`
      */
    ["com.affine.plugins.attachment-actions"](): string;
    /**
      * `PDF page`
      */
    ["com.affine.plugins.pdf.page"](): string;
    /**
      * `PDF annotation`
      */
    ["com.affine.plugins.pdf.note"](): string;
    /**
      * `Give this extension a whiteboard file?`
      */
    ["com.affine.plugins.confirm.board-render-title"](): string;
    /**
      * `The file can include items outside the current view and inside frames and groups. The extension can keep the file even if you revoke access later.`
      */
    ["com.affine.plugins.confirm.board-render-effect"](): string;
    /**
      * `Requested items`
      */
    ["com.affine.plugins.confirm.board-render-items"](): string;
    /**
      * `Area (x, y, width, height)`
      */
    ["com.affine.plugins.confirm.board-area"](): string;
    /**
      * `Entire whiteboard`
      */
    ["com.affine.plugins.confirm.board-whole"](): string;
    /**
      * `Copy this selection?`
      */
    ["com.affine.plugins.confirm.clipboard-title"](): string;
    /**
      * `Copy selection`
      */
    ["com.affine.plugins.confirm.clipboard-action"](): string;
    /**
      * `This replaces your system clipboard with text, formatting, files and note references. Other apps can read the copy.`
      */
    ["com.affine.plugins.confirm.clipboard-effect"](): string;
    /**
      * `Files`
      */
    ["com.affine.plugins.confirm.clipboard-files"](): string;
    /**
      * `Referenced notes`
      */
    ["com.affine.plugins.confirm.clipboard-references"](): string;
    /**
      * `Export this page?`
      */
    ["com.affine.plugins.confirm.transfer-export-title"](): string;
    /**
      * `Export`
      */
    ["com.affine.plugins.confirm.transfer-export-action"](): string;
    /**
      * `Print this page?`
      */
    ["com.affine.plugins.confirm.transfer-print-title"](): string;
    /**
      * `Open print dialog`
      */
    ["com.affine.plugins.confirm.transfer-print-action"](): string;
    /**
      * `Save a copy of this page on this device. The extension receives no file contents.`
      */
    ["com.affine.plugins.confirm.transfer-export-message"](): string;
    /**
      * `Open the system print dialog with this page. Choose a destination there.`
      */
    ["com.affine.plugins.confirm.transfer-print-message"](): string;
    /**
      * `Import this archive?`
      */
    ["com.affine.plugins.confirm.transfer-import-title"](): string;
    /**
      * `Import`
      */
    ["com.affine.plugins.confirm.transfer-import-action"](): string;
    /**
      * `Create new notes in this workspace from the selected AFFiNE archive. Existing notes stay unchanged.`
      */
    ["com.affine.plugins.confirm.transfer-import-message"](): string;
    /**
      * `Format`
      */
    ["com.affine.plugins.confirm.transfer-format"](): string;
    /**
      * `File`
      */
    ["com.affine.plugins.confirm.transfer-file"](): string;
    /**
      * `Notes`
      */
    ["com.affine.plugins.confirm.transfer-count"](): string;
    /**
      * `Files`
      */
    ["com.affine.plugins.confirm.transfer-assets"](): string;
    /**
      * `Warnings`
      */
    ["com.affine.plugins.confirm.transfer-warnings"](): string;
    /**
      * `The PDF is a picture of the rendered page.`
      */
    ["com.affine.plugins.confirm.transfer-raster"](): string;
    /**
      * `Page layout may differ. Whiteboard content and interactive elements are omitted.`
      */
    ["com.affine.plugins.confirm.transfer-visual"](): string;
    /**
      * `The archive includes page content and attached files. Workspace settings are excluded.`
      */
    ["com.affine.plugins.confirm.transfer-archive"](): string;
    /**
      * `Workspace-wide archive data will be skipped.`
      */
    ["com.affine.plugins.confirm.transfer-workspace"](): string;
    /**
      * `The archive contains extension data attached to these notes.`
      */
    ["com.affine.plugins.confirm.transfer-records"](): string;
    /**
      * `Links`
      */
    ["com.affine.plugins.confirm.clipboard-links"](): string;
    /**
      * `Row actions`
      */
    ["com.affine.plugins.database-row-actions"](): string;
    /**
      * `Cell actions`
      */
    ["com.affine.plugins.database-cell-actions"](): string;
    /**
      * `More row and cell actions`
      */
    ["com.affine.plugins.database-more-actions"](): string;
    /**
      * `Document extensions`
      */
    ["com.affine.plugins.document-header"](): string;
    /**
      * `Document path`
      */
    ["com.affine.plugins.document-trail"](): string;
    /**
      * `Close this pane?`
      */
    ["com.affine.plugins.confirm.layout-pane"](): string;
    /**
      * `Close this tab?`
      */
    ["com.affine.plugins.confirm.layout-tab"](): string;
    /**
      * `Close`
      */
    ["com.affine.plugins.confirm.layout-close"](): string;
    /**
      * `The listed views will close. Your notes stay in this workspace.`
      */
    ["com.affine.plugins.confirm.layout-effect"](): string;
    /**
      * `View`
      */
    ["com.affine.plugins.confirm.layout-view"](): string;
    /**
      * `All docs`
      */
    ["com.affine.plugins.confirm.layout-all"](): string;
    /**
      * `Trash`
      */
    ["com.affine.plugins.confirm.layout-trash"](): string;
    /**
      * `Tags`
      */
    ["com.affine.plugins.confirm.layout-tags"](): string;
    /**
      * `Collections`
      */
    ["com.affine.plugins.confirm.layout-collections"](): string;
    /**
      * `More actions`
      */
    ["com.affine.plugins.sidebar-actions"](): string;
    /**
      * `Pick up`
      */
    ["com.affine.plugins.sidebar-pick"](): string;
    /**
      * `Drop here`
      */
    ["com.affine.plugins.sidebar-drop"](): string;
    /**
      * `Cancel drop`
      */
    ["com.affine.plugins.sidebar-cancel"](): string;
    /**
      * `Use current note`
      */
    ["com.affine.plugins.sidebar-current-note"](): string;
    /**
      * `Choose where to drop this item`
      */
    ["com.affine.plugins.sidebar-picked"](): string;
    /**
      * `Item dropped`
      */
    ["com.affine.plugins.sidebar-dropped"](): string;
    /**
      * `Open a workspace page`
      */
    ["com.affine.plugins.native-command-open"](): string;
    /**
      * `Show or hide a sidebar`
      */
    ["com.affine.plugins.native-command-sidebar"](): string;
    /**
      * `Read sidebar visibility`
      */
    ["com.affine.plugins.native-command-sidebar-state"](): string;
    /**
      * `Open quick search`
      */
    ["com.affine.plugins.native-command-search"](): string;
    /**
      * `Extension column`
      */
    ["com.affine.plugins.all-docs-field"](): string;
    /**
      * `Extension filter`
      */
    ["com.affine.plugins.all-docs-filter"](): string;
    /**
      * `Extension order`
      */
    ["com.affine.plugins.all-docs-sort"](): string;
    /**
      * `Default`
      */
    ["com.affine.plugins.all-docs-default"](): string;
    /**
      * `Ascending`
      */
    ["com.affine.plugins.all-docs-asc"](): string;
    /**
      * `Descending`
      */
    ["com.affine.plugins.all-docs-desc"](): string;
    /**
      * `This setting changed while you were editing. Reset the field to use its latest value.`
      */
    ["com.affine.plugins.setting.changed-elsewhere"](): string;
    /**
      * `Use current value`
      */
    ["com.affine.plugins.setting.use-current"](): string;
    /**
      * `Record preview`
      */
    ["com.affine.plugins.preview-record"](): string;
    /**
      * `Note preview`
      */
    ["com.affine.plugins.preview-note"](): string;
    /**
      * `Block preview`
      */
    ["com.affine.plugins.preview-block"](): string;
    /**
      * `More ways to create`
      */
    ["com.affine.plugins.mobile-create"](): string;
    /**
      * `Selection actions`
      */
    ["com.affine.plugins.mobile-selection"](): string;
    /**
      * `Extension shortcuts`
      */
    ["com.affine.plugins.mobile-navigation"](): string;
    /**
      * `Share actions`
      */
    ["com.affine.plugins.mobile-share"](): string;
    /**
      * `More actions in {{name}}`
      */
    ["com.affine.plugins.menu-section"](options: {
        readonly name: string;
    }): string;
    /**
      * `This action is unavailable. Reopen the menu and try again.`
      */
    ["com.affine.plugins.menu-failed"](): string;
    /**
      * `Choose a workspace`
      */
    ["com.affine.plugins.workspace-choose"](): string;
    /**
      * `Switch workspace`
      */
    ["com.affine.plugins.workspace-open"](): string;
    /**
      * `Create workspace`
      */
    ["com.affine.plugins.workspace-create"](): string;
    /**
      * `Share the selected workspace’s name and ID with this extension.`
      */
    ["com.affine.plugins.workspace-choose-detail"](): string;
    /**
      * `Leave your current workspace and open the selected workspace.`
      */
    ["com.affine.plugins.workspace-open-detail"](): string;
    /**
      * `Create an empty workspace on this device. Your current workspace will stay open.`
      */
    ["com.affine.plugins.workspace-create-local"](): string;
    /**
      * `Create an empty workspace on this server. Your workspace name will be sent to the server. Your current workspace will stay open.`
      */
    ["com.affine.plugins.workspace-create-cloud"](): string;
    /**
      * `Current workspace`
      */
    ["com.affine.plugins.workspace-current"](): string;
    /**
      * `Destination`
      */
    ["com.affine.plugins.workspace-destination"](): string;
    /**
      * `Workspace name`
      */
    ["com.affine.plugins.workspace-name"](): string;
    /**
      * `Search workspaces`
      */
    ["com.affine.plugins.workspace-search"](): string;
    /**
      * `On this device`
      */
    ["com.affine.plugins.workspace-local"](): string;
    /**
      * `Cloud`
      */
    ["com.affine.plugins.workspace-cloud"](): string;
    /**
      * `Previous page`
      */
    ["com.affine.plugins.workspace-previous"](): string;
    /**
      * `Next page`
      */
    ["com.affine.plugins.workspace-next"](): string;
    /**
      * `No matching workspaces`
      */
    ["com.affine.plugins.workspace-empty"](): string;
    /**
      * `Review workspace`
      */
    ["com.affine.plugins.workspace-review"](): string;
    /**
      * `Retry synchronization?`
      */
    ["com.affine.plugins.confirm.sync-title"](): string;
    /**
      * `Retry`
      */
    ["com.affine.plugins.confirm.sync-retry"](): string;
    /**
      * `Retry saving this note on this device. Existing edits are kept.`
      */
    ["com.affine.plugins.confirm.sync-local"](): string;
    /**
      * `Ask the server to accept this note’s pending changes again. Existing local edits are kept.`
      */
    ["com.affine.plugins.confirm.sync-note"](): string;
    /**
      * `Request a fresh list of accessible notes from the server and resume normal synchronization. No local data is cleared.`
      */
    ["com.affine.plugins.confirm.sync-workspace"](): string;
    /**
      * `Save workspace backup`
      */
    ["com.affine.plugins.backup-export"](): string;
    /**
      * `Save this entire local workspace, including notes, files, trash and extension records. Anyone with the backup can read it.`
      */
    ["com.affine.plugins.backup-export-detail"](): string;
    /**
      * `Import workspace backup`
      */
    ["com.affine.plugins.backup-import"](): string;
    /**
      * `Import the selected database as a new local workspace. The original file and current workspace will stay unchanged.`
      */
    ["com.affine.plugins.backup-import-detail"](): string;
    /**
      * `Recover archived workspace`
      */
    ["com.affine.plugins.backup-recover"](): string;
    /**
      * `Create a new local workspace from this archive. The original archive and current workspace will stay unchanged.`
      */
    ["com.affine.plugins.backup-recover-detail"](): string;
    /**
      * `Choose an archived workspace`
      */
    ["com.affine.plugins.backup-choose"](): string;
    /**
      * `Backup file`
      */
    ["com.affine.plugins.backup-file"](): string;
    /**
      * `Archived workspace`
      */
    ["com.affine.plugins.backup-archive"](): string;
    /**
      * `Loading archived workspaces…`
      */
    ["com.affine.plugins.backup-loading"](): string;
    /**
      * `Could not load archived workspaces.`
      */
    ["com.affine.plugins.backup-error"](): string;
    /**
      * `Allow a system-wide shortcut?`
      */
    ["com.affine.plugins.confirm.shortcut-title"](): string;
    /**
      * `Allow shortcut`
      */
    ["com.affine.plugins.confirm.shortcut-allow"](): string;
    /**
      * `These keys run the command even when you use other apps. They stay active until you close this workspace or remove the shortcut.`
      */
    ["com.affine.plugins.confirm.shortcut-detail"](): string;
    /**
      * `Command`
      */
    ["com.affine.plugins.confirm.shortcut-action"](): string;
    /**
      * `System-wide`
      */
    ["com.affine.plugins.shortcut.global"](): string;
    /**
      * `Use Ctrl or Command with Shift and F1–F12, or add Alt and use a letter instead of a function key.`
      */
    ["com.affine.plugins.shortcut.global-hint"](): string;
    /**
      * `Those keys are already in use or unavailable. Choose another shortcut.`
      */
    ["com.affine.plugins.shortcut.global-conflict"](): string;
    /**
      * `Review a Readwise import?`
      */
    ["com.affine.plugins.confirm.integration-title"](): string;
    /**
      * `Open Readwise review`
      */
    ["com.affine.plugins.confirm.integration-action"](): string;
    /**
      * `Readwise will be contacted using the connection saved for this workspace. Review the highlights and choose whether to import them. Existing notes may change according to your Readwise settings. The extension cannot see your highlights. Selected highlights and notes are imported as plain text with the tags from your Readwise settings.`
      */
    ["com.affine.plugins.confirm.integration-message"](): string;
    /**
      * `Add a tray action`
      */
    ["com.affine.plugins.confirm.native-tray-title"](): string;
    /**
      * `Show this command in the app’s tray menu while this workspace is open.`
      */
    ["com.affine.plugins.confirm.native-tray-detail"](): string;
    /**
      * `Show an app badge`
      */
    ["com.affine.plugins.confirm.native-badge-title"](): string;
    /**
      * `Display this count on the app icon while this workspace is open.`
      */
    ["com.affine.plugins.confirm.native-badge-detail"](): string;
    /**
      * `Badge count`
      */
    ["com.affine.plugins.confirm.native-badge-count"](): string;
    /**
      * `Enable an app link`
      */
    ["com.affine.plugins.confirm.native-link-title"](): string;
    /**
      * `Opening this exact link can request this command. You will be asked each time.`
      */
    ["com.affine.plugins.confirm.native-link-detail"](): string;
    /**
      * `App link`
      */
    ["com.affine.plugins.confirm.native-link-url"](): string;
    /**
      * `Add a launcher shortcut`
      */
    ["com.affine.plugins.confirm.native-shortcut-title"](): string;
    /**
      * `Show this command on the Android launcher. You will be asked before it runs.`
      */
    ["com.affine.plugins.confirm.native-shortcut-detail"](): string;
    /**
      * `Run an external action`
      */
    ["com.affine.plugins.confirm.native-run-title"](): string;
    /**
      * `An app link or launcher shortcut requested this command. Only run it if you intended to.`
      */
    ["com.affine.plugins.confirm.native-run-detail"](): string;
    /**
      * `Run command`
      */
    ["com.affine.plugins.confirm.native-run"](): string;
    /**
      * `Receive a shared file`
      */
    ["com.affine.plugins.confirm.native-file-title"](): string;
    /**
      * `Let the extension read this file from the Android share sheet once.`
      */
    ["com.affine.plugins.confirm.native-file-detail"](): string;
    /**
      * `Shared file`
      */
    ["com.affine.plugins.confirm.native-file"](): string;
    /**
      * `Receive file`
      */
    ["com.affine.plugins.confirm.native-receive"](): string;
    /**
      * `Remember this folder?`
      */
    ["com.affine.plugins.confirm.directory-title"](): string;
    /**
      * `Allow folder access`
      */
    ["com.affine.plugins.confirm.directory-allow"](): string;
    /**
      * `Allow this extension to list, read and monitor files directly in this folder on this device, including in later sessions. You can revoke folder access at any time.`
      */
    ["com.affine.plugins.confirm.directory-message"](): string;
    /**
      * `Folder to forget`
      */
    ["com.affine.plugins.confirm.directory-before"](): string;
    /**
      * `Selected folder`
      */
    ["com.affine.plugins.confirm.directory-after"](): string;
    /**
      * `Chat extensions`
      */
    ["com.affine.plugins.ai-interface.open"](): string;
    /**
      * `Context sources`
      */
    ["com.affine.plugins.ai-interface.context"](): string;
    /**
      * `Prompt actions`
      */
    ["com.affine.plugins.ai-interface.action"](): string;
    /**
      * `Artifacts`
      */
    ["com.affine.plugins.ai-interface.artifact"](): string;
    /**
      * `Add to quoted context`
      */
    ["com.affine.plugins.ai-interface.add-context"](): string;
    /**
      * `Add to draft`
      */
    ["com.affine.plugins.ai-interface.add-prompt"](): string;
    /**
      * `Review insertion`
      */
    ["com.affine.plugins.ai-interface.insert"](): string;
    /**
      * `This adds text to the draft. You decide whether to send it.`
      */
    ["com.affine.plugins.ai-interface.draft"](): string;
    /**
      * `Review the proposed addition to the current note before applying it.`
      */
    ["com.affine.plugins.ai-interface.review"](): string;
    /**
      * `This contribution is unavailable. Reopen it to try again.`
      */
    ["com.affine.plugins.ai-interface.unavailable"](): string;
    /**
      * `The draft or its permissions changed. Open the contribution again.`
      */
    ["com.affine.plugins.ai-interface.changed"](): string;
    /**
      * `Reconnect to use chat extensions.`
      */
    ["com.affine.plugins.ai-interface.offline"](): string;
    /**
      * `The AI allowance is exhausted. Check your workspace’s AI settings.`
      */
    ["com.affine.plugins.ai-interface.quota"](): string;
    /**
      * `Choose chat text`
      */
    ["com.affine.plugins.conversation-choose"](): string;
    /**
      * `All visible messages`
      */
    ["com.affine.plugins.conversation-all"](): string;
    /**
      * `You`
      */
    ["com.affine.plugins.conversation-user"](): string;
    /**
      * `Assistant`
      */
    ["com.affine.plugins.conversation-assistant"](): string;
    /**
      * `Share chat text`
      */
    ["com.affine.plugins.conversation-review"](): string;
    /**
      * `Share only the text shown here. The extension can reopen this chat and learn when it opens, closes or changes. New text, files and tool activity stay private.`
      */
    ["com.affine.plugins.conversation-detail"](): string;
    /**
      * `Share selected text`
      */
    ["com.affine.plugins.conversation-share"](): string;
    /**
      * `Select one message or the whole conversation.`
      */
    ["com.affine.plugins.conversation-select"](): string;
    /**
      * `Clear selection`
      */
    ["com.affine.plugins.control-clear"](): string;
    /**
      * `Selection unavailable. Choose again.`
      */
    ["com.affine.plugins.control-missing"](): string;
    /**
      * `Choose a related note`
      */
    ["com.affine.plugins.control-pick-note"](): string;
    /**
      * `Filter notes on this page`
      */
    ["com.affine.plugins.control-search-page"](): string;
    /**
      * `No matching notes on this page`
      */
    ["com.affine.plugins.control-empty-page"](): string;
    /**
      * `Selection cancelled`
      */
    ["com.affine.plugins.control-cancelled"](): string;
    /**
      * `AI controls and history`
      */
    ["com.affine.plugins.ai-controls.title"](): string;
    /**
      * `On this device, for this account across workspaces. Text, chat and semantic search requests count even if they fail or stop. Resets at midnight UTC.`
      */
    ["com.affine.plugins.ai-controls.scope"](): string;
    /**
      * `Daily requests (0–10,000)`
      */
    ["com.affine.plugins.ai-controls.budget"](): string;
    /**
      * `Requests today`
      */
    ["com.affine.plugins.ai-controls.used"](): string;
    /**
      * `Approved models`
      */
    ["com.affine.plugins.ai-controls.models"](): string;
    /**
      * `Use AFFiNE’s automatic or preferred model`
      */
    ["com.affine.plugins.ai-controls.automatic"](): string;
    /**
      * `Only use the models I select. Semantic search is unavailable with this option.`
      */
    ["com.affine.plugins.ai-controls.restrict"](): string;
    /**
      * `Load available models`
      */
    ["com.affine.plugins.ai-controls.load"](): string;
    /**
      * `No managed models available for this workspace.`
      */
    ["com.affine.plugins.ai-controls.none"](): string;
    /**
      * `Recent activity`
      */
    ["com.affine.plugins.ai-controls.history"](): string;
    /**
      * `Generate text`
      */
    ["com.affine.plugins.ai-controls.text"](): string;
    /**
      * `Generate chat reply`
      */
    ["com.affine.plugins.ai-controls.chat"](): string;
    /**
      * `Semantic search`
      */
    ["com.affine.plugins.ai-controls.search"](): string;
    /**
      * `Request started`
      */
    ["com.affine.plugins.ai-controls.started"](): string;
    /**
      * `Cancelled`
      */
    ["com.affine.plugins.ai-controls.cancelled"](): string;
    /**
      * `Settings changed elsewhere. Refresh before saving.`
      */
    ["com.affine.plugins.ai-controls.conflict"](): string;
    /**
      * `AI controls are unavailable. Try again.`
      */
    ["com.affine.plugins.ai-controls.unavailable"](): string;
    /**
      * `Check runtime status`
      */
    ["com.affine.plugins.runtime.check"](): string;
    /**
      * `Checking runtime status…`
      */
    ["com.affine.plugins.runtime.checking"](): string;
    /**
      * `Device {{device}} · Workspace {{workspace}}`
      */
    ["com.affine.plugins.runtime.connection"](options: Readonly<{
        device: string;
        workspace: string;
    }>): string;
    /**
      * `Waiting tasks {{queued}} · Running {{running}} · Stalled {{stalled}}`
      */
    ["com.affine.plugins.runtime.queue"](options: Readonly<{
        queued: string;
        running: string;
        stalled: string;
    }>): string;
    /**
      * `Schedule retries {{attempted}} · Waiting to retry {{waiting}}`
      */
    ["com.affine.plugins.runtime.retries"](options: Readonly<{
        attempted: string;
        waiting: string;
    }>): string;
    /**
      * `Failed event deliveries {{dropped}}`
      */
    ["com.affine.plugins.runtime.events"](options: {
        readonly dropped: string;
    }): string;
    /**
      * `Device storage {{usage}}`
      */
    ["com.affine.plugins.runtime.device"](options: {
        readonly usage: string;
    }): string;
    /**
      * `Local collections {{usage}}`
      */
    ["com.affine.plugins.runtime.local-data"](options: {
        readonly usage: string;
    }): string;
    /**
      * `At least {{usage}}`
      */
    ["com.affine.plugins.runtime.partial"](options: {
        readonly usage: string;
    }): string;
    /**
      * `Unavailable features on this client`
      */
    ["com.affine.plugins.runtime.features"](): string;
    /**
      * `Online`
      */
    ["com.affine.plugins.runtime.online"](): string;
    /**
      * `Offline`
      */
    ["com.affine.plugins.runtime.offline"](): string;
    /**
      * `Local workspace`
      */
    ["com.affine.plugins.runtime.local"](): string;
    /**
      * `Connecting`
      */
    ["com.affine.plugins.runtime.connecting"](): string;
    /**
      * `Reconnecting`
      */
    ["com.affine.plugins.runtime.reconnecting"](): string;
    /**
      * `Unknown`
      */
    ["com.affine.plugins.runtime.unknown"](): string;
    /**
      * `Access unavailable`
      */
    ["com.affine.plugins.runtime.denied"](): string;
    /**
      * `Unavailable`
      */
    ["com.affine.plugins.runtime.unavailable"](): string;
    /**
      * `Open the workspace and check again.`
      */
    ["com.affine.plugins.runtime.refresh"](): string;
    /**
      * `Reconnect this device, then check workspace sync.`
      */
    ["com.affine.plugins.runtime.reconnect"](): string;
    /**
      * `Review plugin permissions before checking again.`
      */
    ["com.affine.plugins.runtime.permissions"](): string;
    /**
      * `Let queued work finish. Restart the plugin if a task stays stalled.`
      */
    ["com.affine.plugins.runtime.tasks"](): string;
    /**
      * `Refresh the affected view. Check plugin errors for failed listeners.`
      */
    ["com.affine.plugins.runtime.event-help"](): string;
    /**
      * `Review local plugin data and available space on this device.`
      */
    ["com.affine.plugins.runtime.storage-help"](): string;
    /**
      * `Use the desktop app for backups and system shortcuts.`
      */
    ["com.affine.plugins.runtime.desktop"](): string;
    /**
      * `Open a mobile client for mobile menu actions.`
      */
    ["com.affine.plugins.runtime.mobile"](): string;
    /**
      * `Use a supported desktop or Android app for native actions.`
      */
    ["com.affine.plugins.runtime.native"](): string;
    /**
      * `Read-only fallback`
      */
    ["com.affine.plugins.compatibility.title"](): string;
    /**
      * `Required features missing`
      */
    ["com.affine.plugins.compatibility.missing"](): string;
    /**
      * `Required features`
      */
    ["com.affine.plugins.compatibility.required"](): string;
    /**
      * `This version cannot run here. Standard note text stays available. Extension fields and settings are kept for a compatible client.`
      */
    ["com.affine.plugins.compatibility.content"](): string;
    /**
      * `Update AFFiNE or choose a compatible extension version. Reload and check approval in Settings.`
      */
    ["com.affine.plugins.compatibility.update"](): string;
    /**
      * `Use a supported device or open a compatible extension version. Reload and check approval in Settings.`
      */
    ["com.affine.plugins.compatibility.platform"](): string;
    /**
      * `Restore access to the required device features or use another client, then reload AFFiNE.`
      */
    ["com.affine.plugins.compatibility.runtime"](): string;
    /**
      * `Access history`
      */
    ["com.affine.plugins.audit.title"](): string;
    /**
      * `Recent activity for this extension on this device and account. History omits note contents, addresses beyond the host name and port, credentials and message bodies.`
      */
    ["com.affine.plugins.audit.scope"](): string;
    /**
      * `Filter access history`
      */
    ["com.affine.plugins.audit.filter"](): string;
    /**
      * `All activity`
      */
    ["com.affine.plugins.audit.all"](): string;
    /**
      * `Permissions`
      */
    ["com.affine.plugins.audit.grants"](): string;
    /**
      * `Sensitive actions`
      */
    ["com.affine.plugins.audit.actions"](): string;
    /**
      * `Destinations`
      */
    ["com.affine.plugins.audit.network"](): string;
    /**
      * `Failures and refusals`
      */
    ["com.affine.plugins.audit.problems"](): string;
    /**
      * `Refresh history`
      */
    ["com.affine.plugins.audit.refresh"](): string;
    /**
      * `Clear history`
      */
    ["com.affine.plugins.audit.clear"](): string;
    /**
      * `Clear this extension’s history on this device for your account? This cannot be undone.`
      */
    ["com.affine.plugins.audit.confirm"](): string;
    /**
      * `Clear this history`
      */
    ["com.affine.plugins.audit.confirm-clear"](): string;
    /**
      * `No matching activity.`
      */
    ["com.affine.plugins.audit.empty"](): string;
    /**
      * `History is unavailable or incomplete. Check your device storage and try again.`
      */
    ["com.affine.plugins.audit.error"](): string;
    /**
      * `Required access at activation`
      */
    ["com.affine.plugins.audit.activation"](): string;
    /**
      * `Permission`
      */
    ["com.affine.plugins.audit.permission"](): string;
    /**
      * `Reviewed change`
      */
    ["com.affine.plugins.audit.review"](): string;
    /**
      * `Web request`
      */
    ["com.affine.plugins.audit.fetch"](): string;
    /**
      * `Socket connection`
      */
    ["com.affine.plugins.audit.socket"](): string;
    /**
      * `Open external link`
      */
    ["com.affine.plugins.audit.external"](): string;
    /**
      * `Workspace action`
      */
    ["com.affine.plugins.audit.workspace"](): string;
    /**
      * `Desktop backup`
      */
    ["com.affine.plugins.audit.backup"](): string;
    /**
      * `Requested`
      */
    ["com.affine.plugins.audit.started"](): string;
    /**
      * `Allowed`
      */
    ["com.affine.plugins.audit.granted"](): string;
    /**
      * `Refused`
      */
    ["com.affine.plugins.audit.refused"](): string;
    /**
      * `Revoked`
      */
    ["com.affine.plugins.audit.revoked"](): string;
    /**
      * `Approved`
      */
    ["com.affine.plugins.audit.approved"](): string;
    /**
      * `Cancelled`
      */
    ["com.affine.plugins.audit.cancelled"](): string;
    /**
      * `Failed`
      */
    ["com.affine.plugins.audit.failed"](): string;
    /**
      * `Completed`
      */
    ["com.affine.plugins.audit.finished"](): string;
    /**
      * `Skipped`
      */
    ["com.affine.plugins.audit.skipped"](): string;
    /**
      * `Redirected`
      */
    ["com.affine.plugins.audit.redirect"](): string;
    /**
      * `Show more activity`
      */
    ["com.affine.plugins.audit.more"](): string;
    /**
      * `History changed. Refresh and review it before clearing.`
      */
    ["com.affine.plugins.audit.changed"](): string;
    /**
      * `Isolated command`
      */
    ["com.affine.plugins.isolated.title"](): string;
    /**
      * `This extension uses a restricted program in a separate worker. It cannot access notes, files, accounts or the network.`
      */
    ["com.affine.plugins.isolated.description"](): string;
    /**
      * `Private values on this device`
      */
    ["com.affine.plugins.isolated.storage-title"](): string;
    /**
      * `Read saved values for this package and propose changes for your confirmation.`
      */
    ["com.affine.plugins.isolated.storage"](): string;
    /**
      * `Result`
      */
    ["com.affine.plugins.isolated.output"](): string;
    /**
      * `Private value`
      */
    ["com.affine.plugins.isolated.key"](): string;
    /**
      * `Current value`
      */
    ["com.affine.plugins.isolated.before"](): string;
    /**
      * `Proposed value`
      */
    ["com.affine.plugins.isolated.after"](): string;
    /**
      * `Save on this device`
      */
    ["com.affine.plugins.isolated.save"](): string;
    /**
      * `Close`
      */
    ["com.affine.plugins.isolated.close"](): string;
    /**
      * `Package digest`
      */
    ["com.affine.plugins.isolated.digest"](): string;
    /**
      * `The saved value changed. Run the command again.`
      */
    ["com.affine.plugins.isolated.changed"](): string;
    /**
      * `Isolated commands are unavailable here. Reload or switch to a supported client.`
      */
    ["com.affine.plugins.isolated.unavailable"](): string;
    /**
      * `Sign-in`
      */
    ["com.affine.plugins.audit.signin"](): string;
    /**
      * `Approve access to notes`
      */
    ["com.affine.plugins.permission.name.notes-scoped"](): string;
    /**
      * `Allow only approved notes and actions for up to 15 minutes or until you switch this permission off.`
      */
    ["com.affine.plugins.permission.notes-scoped"](): string;
    /**
      * `Read approved notes`
      */
    ["com.affine.plugins.permission.name.read-scoped"](): string;
    /**
      * `Read titles and plain text only for notes in an approved scope. Extensions still run in the app, so install only extensions you trust.`
      */
    ["com.affine.plugins.permission.read-scoped"](): string;
    /**
      * `Select note access`
      */
    ["com.affine.plugins.scope.choose"](): string;
    /**
      * `Allow access to these notes?`
      */
    ["com.affine.plugins.scope.review"](): string;
    /**
      * `Allow for 15 minutes`
      */
    ["com.affine.plugins.scope.allow"](): string;
    /**
      * `Access ends when this workspace closes or you turn off the note permission. Sharing and export still need your approval each time.`
      */
    ["com.affine.plugins.scope.effect"](): string;
    /**
      * `Current note`
      */
    ["com.affine.plugins.scope.current"](): string;
    /**
      * `Selected notes`
      */
    ["com.affine.plugins.scope.selected"](): string;
    /**
      * `Folder and subfolders`
      */
    ["com.affine.plugins.scope.folder"](): string;
    /**
      * `Collection`
      */
    ["com.affine.plugins.scope.collection"](): string;
    /**
      * `Entire workspace`
      */
    ["com.affine.plugins.scope.workspace"](): string;
    /**
      * `Read titles and plain text`
      */
    ["com.affine.plugins.scope.read"](): string;
    /**
      * `Append text`
      */
    ["com.affine.plugins.scope.write"](): string;
    /**
      * `Request an export`
      */
    ["com.affine.plugins.scope.export"](): string;
    /**
      * `Request public links`
      */
    ["com.affine.plugins.scope.share"](): string;
    /**
      * `Request role changes`
      */
    ["com.affine.plugins.scope.manage"](): string;
    /**
      * `Notes included`
      */
    ["com.affine.plugins.scope.contents"](): string;
    /**
      * `Allowed actions`
      */
    ["com.affine.plugins.scope.actions"](): string;
    /**
      * `Next`
      */
    ["com.affine.plugins.scope.next"](): string;
    /**
      * `Previous`
      */
    ["com.affine.plugins.scope.previous"](): string;
    /**
      * `Review selection`
      */
    ["com.affine.plugins.scope.continue"](): string;
    /**
      * `No notes available`
      */
    ["com.affine.plugins.scope.empty"](): string;
    /**
      * `Find by title`
      */
    ["com.affine.plugins.scope.search"](): string;
    /**
      * `Active note access`
      */
    ["com.affine.plugins.scope.active"](): string;
    /**
      * `End access`
      */
    ["com.affine.plugins.scope.revoke"](): string;
    /**
      * `New notes added later are excluded. Notes removed from this scope lose access.`
      */
    ["com.affine.plugins.scope.dynamic"](): string;
    /**
      * `Includes links to individual notes in this folder and its subfolders. Tag and collection shortcuts are excluded.`
      */
    ["com.affine.plugins.scope.folder-detail"](): string;
    /**
      * `Includes all readable notes in this workspace, including future notes.`
      */
    ["com.affine.plugins.scope.whole"](): string;
    /**
      * `Expires`
      */
    ["com.affine.plugins.scope.expires"](): string;
    /**
      * `Choose up to 20 notes.`
      */
    ["com.affine.plugins.scope.select-limit"](): string;
    /**
      * `Note access`
      */
    ["com.affine.plugins.scope.status"](): string;
    /**
      * `Append text`
      */
    ["com.affine.plugins.scope.append"](): string;
    /**
      * `The first 20 readable notes are shown. Approval includes all readable notes now in the selected folder or collection.`
      */
    ["com.affine.plugins.scope.sample"](): string;
    /**
      * `No approved notes available.`
      */
    ["com.affine.plugins.scope.no-notes"](): string;
    /**
      * `Change shared record access?`
      */
    ["com.affine.plugins.confirm.record-title"](): string;
    /**
      * `Apply record access`
      */
    ["com.affine.plugins.confirm.record-confirm"](): string;
    /**
      * `This workspace will use the listed extension build, record definitions and access rules. Existing records stay on the server. Members still need workspace access.`
      */
    ["com.affine.plugins.confirm.record-detail"](): string;
    /**
      * `Current policy`
      */
    ["com.affine.plugins.confirm.record-before"](): string;
    /**
      * `Proposed policy`
      */
    ["com.affine.plugins.confirm.record-after"](): string;
    /**
      * `Role and actions`
      */
    ["com.affine.plugins.confirm.record-role"](): string;
    /**
      * `Who receives this role`
      */
    ["com.affine.plugins.confirm.record-binding"](): string;
    /**
      * `Access restriction`
      */
    ["com.affine.plugins.confirm.record-restriction"](): string;
    /**
      * `Access scope`
      */
    ["com.affine.plugins.confirm.record-scope"](): string;
    /**
      * `Committed event`
      */
    ["com.affine.plugins.confirm.job-event"](): string;
    /**
      * `Run on changes`
      */
    ["com.affine.plugins.confirm.job-events"](): string;
    /**
      * `Delay in minutes`
      */
    ["com.affine.plugins.confirm.job-delay"](): string;
    /**
      * `Replay events`
      */
    ["com.affine.plugins.confirm.job-replay"](): string;
    /**
      * `Resume after event`
      */
    ["com.affine.plugins.confirm.job-replay-after"](): string;
    /**
      * `All retained events`
      */
    ["com.affine.plugins.confirm.job-retained"](): string;
    /**
      * `Delete`
      */
    ["com.affine.plugins.confirm.job-delete"](): string;
    /**
      * `Approve background changes`
      */
    ["com.affine.plugins.confirm.job-batch"](): string;
    /**
      * `Changes per transaction`
      */
    ["com.affine.plugins.confirm.job-chunk"](): string;
    /**
      * `The server runs these changes under your account, one group at a time. Pausing or cancelling preserves completed groups.`
      */
    ["com.affine.plugins.confirm.job-batch-detail"](): string;
    /**
      * `Interval in days`
      */
    ["com.affine.plugins.confirm.job-days"](): string;
    /**
      * `Days of the week`
      */
    ["com.affine.plugins.confirm.job-weekdays"](): string;
    /**
      * `Interval in months`
      */
    ["com.affine.plugins.confirm.job-months"](): string;
    /**
      * `Day of month (negative counts from the end)`
      */
    ["com.affine.plugins.confirm.job-month-day"](): string;
    /**
      * `Weekday occurrence (negative counts from the end)`
      */
    ["com.affine.plugins.confirm.job-ordinal"](): string;
    /**
      * `All`
      */
    ["com.affine.plugins.confirm.job-all"](): string;
    /**
      * `Any`
      */
    ["com.affine.plugins.confirm.job-any"](): string;
    /**
      * `Exclude`
      */
    ["com.affine.plugins.confirm.job-not"](): string;
    /**
      * `Run for`
      */
    ["com.affine.plugins.confirm.job-mode"](): string;
    /**
      * `Cancel remaining runs in this chain`
      */
    ["com.affine.plugins.confirm.job-cancel-chain"](): string;
    /**
      * `Only react to an approved upstream trigger`
      */
    ["com.affine.plugins.confirm.job-chain-only"](): string;
    /**
      * `Allow these downstream steps (schedule and revision)`
      */
    ["com.affine.plugins.confirm.job-chain-destination"](): string;
    /**
      * `Additional actions this chain can perform`
      */
    ["com.affine.plugins.confirm.job-chain-grants"](): string;
    /**
      * `After you close the app, the server can read selected event fields and run these actions under your account. A replay includes earlier changes and skips events this trigger has already processed.`
      */
    ["com.affine.plugins.confirm.job-event-detail"](): string;
    /**
      * `Notify me if any condition matches`
      */
    ["com.affine.plugins.confirm.delivery-any"](): string;
    /**
      * `My account ID appears in this field`
      */
    ["com.affine.plugins.confirm.delivery-member"](): string;
    /**
      * `My role on this record`
      */
    ["com.affine.plugins.confirm.delivery-role"](): string;
    /**
      * `Records I selected`
      */
    ["com.affine.plugins.confirm.delivery-set"](): string;
    /**
      * `Background browser alerts`
      */
    ["com.affine.plugins.confirm.delivery-push"](): string;
    /**
      * `Enable browser alerts`
      */
    ["com.affine.plugins.confirm.delivery-enable"](): string;
    /**
      * `Turn off browser alerts`
      */
    ["com.affine.plugins.confirm.delivery-disable"](): string;
    /**
      * `Use this browser for private background alerts on this account. The browser may contact its notification provider. Alerts contain no record details.`
      */
    ["com.affine.plugins.confirm.delivery-device"](): string;
    /**
      * `Stop background alerts on this browser. Your inbox and alerts on other devices stay unchanged.`
      */
    ["com.affine.plugins.confirm.delivery-forget"](): string;
    /**
      * `Allow UnifiedPush to wake this device for private alerts even when the app is closed. This registers a background receiver for this account. The provider can see wake times. No record details appear in alerts.`
      */
    ["com.affine.plugins.confirm.delivery-native"](): string;
    /**
      * `Stop private background alerts on this device for this account. Your inbox and alerts on other devices stay unchanged.`
      */
    ["com.affine.plugins.confirm.delivery-native-forget"](): string;
    /**
      * `Read records offline`
      */
    ["com.affine.plugins.permission.name.records-offline"](): string;
    /**
      * `Keep selected shared records available during a brief disconnection on this device.`
      */
    ["com.affine.plugins.permission.records-offline"](): string;
    /**
      * `Offline access in seconds`
      */
    ["com.affine.plugins.confirm.record-offline"](): string;
    /**
      * `Allow offline access across restarts, in seconds`
      */
    ["com.affine.plugins.confirm.record-persist-policy"](): string;
    /**
      * `Keep these records on this device?`
      */
    ["com.affine.plugins.confirm.record-persist-title"](): string;
    /**
      * `An encrypted copy replaces any saved page for this type and stays available after restarting offline. A disconnected device cannot detect remote revocation until it reconnects. Only allow this on a trusted device.`
      */
    ["com.affine.plugins.confirm.record-persist-detail"](): string;
    /**
      * `Keep offline`
      */
    ["com.affine.plugins.confirm.record-persist-apply"](): string;
    /**
      * `Fields to keep`
      */
    ["com.affine.plugins.confirm.record-persist-fields"](): string;
    /**
      * `Records to keep`
      */
    ["com.affine.plugins.confirm.record-persist-count"](): string;
    /**
      * `Shorter history in days. Expired evidence cannot be recovered by extending retention.`
      */
    ["com.affine.plugins.confirm.record-retention"](): string;
    /**
      * `Estimated history to remove across all types (events · bytes)`
      */
    ["com.affine.plugins.confirm.record-retention-impact"](): string;
    /**
      * `Workspace limits`
      */
    ["com.affine.plugins.confirm.record-limits"](): string;
    /**
      * `Rules for this scope`
      */
    ["com.affine.plugins.confirm.record-rules"](): string;
    /**
      * `Renew endpoint`
      */
    ["com.affine.plugins.confirm.submission-renew"](): string;
    /**
      * `Replace credential`
      */
    ["com.affine.plugins.confirm.submission-rotate"](): string;
    /**
      * `Suspend endpoint`
      */
    ["com.affine.plugins.confirm.submission-suspend"](): string;
    /**
      * `This keeps the same address, resets the submission allowance and replaces the credential. The server checks your current access on every write.`
      */
    ["com.affine.plugins.confirm.submission-renewal-effect"](): string;
    /**
      * `The old credential stops working after confirmation. The address, expiry and allowance stay the same.`
      */
    ["com.affine.plugins.confirm.submission-rotate-effect"](): string;
    /**
      * `All writes and retries stop until this endpoint is renewed. Accepted records remain.`
      */
    ["com.affine.plugins.confirm.submission-suspend-effect"](): string;
    /**
      * `Matching submissions create records under your account. The address can be renewed, but access expires and callers need a separate credential.`
      */
    ["com.affine.plugins.confirm.submission-persistent-effect"](): string;
    /**
      * `Submission credential`
      */
    ["com.affine.plugins.confirm.submission-credential"](): string;
    /**
      * `Show once`
      */
    ["com.affine.plugins.confirm.submission-reveal"](): string;
    /**
      * `Save this credential privately before confirming. Cancelling leaves the current settings unchanged. If confirmation is interrupted, check the endpoint and replace the credential again if needed.`
      */
    ["com.affine.plugins.confirm.submission-save-credential"](): string;
    /**
      * `Event mapping`
      */
    ["com.affine.plugins.confirm.connection-protocol"](): string;
    /**
      * `Incoming changes`
      */
    ["com.affine.plugins.confirm.connection-pull"](): string;
    /**
      * `Outgoing changes`
      */
    ["com.affine.plugins.confirm.connection-push"](): string;
    /**
      * `Resolve synchronization conflict`
      */
    ["com.affine.plugins.confirm.connection-resolve"](): string;
    /**
      * `Review both revisions. Applying the service change replaces these fields or removes the record. Keeping local changes leaves delivery subject to the approved outgoing rule.`
      */
    ["com.affine.plugins.confirm.connection-resolve-detail"](): string;
    /**
      * `Keep local changes`
      */
    ["com.affine.plugins.confirm.connection-local"](): string;
    /**
      * `Apply service change`
      */
    ["com.affine.plugins.confirm.connection-remote"](): string;
    /**
      * `External ID`
      */
    ["com.affine.plugins.confirm.connection-external"](): string;
    /**
      * `Service revision`
      */
    ["com.affine.plugins.confirm.connection-revision"](): string;
    /**
      * `The local record has been removed. Keep it deleted and resume an approved outgoing deletion if still eligible.`
      */
    ["com.affine.plugins.confirm.connection-deleted"](): string;
    /**
      * `Move record`
      */
    ["com.affine.plugins.confirm.atomic-move"](): string;
    /**
      * `This includes permanent deletion of records and their attached files. If any check fails, the server will leave all records and relationships unchanged.`
      */
    ["com.affine.plugins.confirm.atomic-delete-detail"](): string;
    /**
      * `Record definition`
      */
    ["com.affine.plugins.confirm.record-definition"](): string;
    /**
      * `Enabled`
      */
    ["com.affine.plugins.confirm.record-enabled"](): string;
    /**
      * `Disabled`
      */
    ["com.affine.plugins.confirm.record-disabled"](): string;
    /**
      * `No existing approval`
      */
    ["com.affine.plugins.confirm.record-none"](): string;
    /**
      * `Native workspace role`
      */
    ["com.affine.plugins.confirm.record-everyone"](): string;
    /**
      * `No one`
      */
    ["com.affine.plugins.confirm.record-nobody"](): string;
    /**
      * `Review record changes`
      */
    ["com.affine.plugins.confirm.bulk-title"](): string;
    /**
      * `Apply changes`
      */
    ["com.affine.plugins.confirm.bulk-apply"](): string;
    /**
      * `Each record is checked and saved separately. A failure does not roll back earlier changes.`
      */
    ["com.affine.plugins.confirm.bulk-detail"](): string;
    /**
      * `Create record`
      */
    ["com.affine.plugins.confirm.bulk-create"](): string;
    /**
      * `Update record`
      */
    ["com.affine.plugins.confirm.bulk-update"](): string;
    /**
      * `Restore previous values`
      */
    ["com.affine.plugins.confirm.bulk-undo"](): string;
    /**
      * `Type`
      */
    ["com.affine.plugins.confirm.record-type"](): string;
    /**
      * `Record`
      */
    ["com.affine.plugins.confirm.record-row"](): string;
    /**
      * `Field`
      */
    ["com.affine.plugins.confirm.record-field"](): string;
    /**
      * `Read another workspace`
      */
    ["com.affine.plugins.permission.name.workspaces-cross"](): string;
    /**
      * `Read only notes you choose in another workspace for up to 15 minutes and ask before copying a note or its files here.`
      */
    ["com.affine.plugins.permission.workspaces-cross"](): string;
    /**
      * `Source workspace`
      */
    ["com.affine.plugins.scope.source"](): string;
    /**
      * `Choose a workspace to read from`
      */
    ["com.affine.plugins.scope.pick-source"](): string;
    /**
      * `Select a different workspace, then choose the notes this extension may read. You will stay in your current workspace.`
      */
    ["com.affine.plugins.scope.source-detail"](): string;
    /**
      * `Request copies here`
      */
    ["com.affine.plugins.scope.copy"](): string;
    /**
      * `Copy this note into the current workspace?`
      */
    ["com.affine.plugins.scope.copy-title"](): string;
    /**
      * `This creates a new note with its blocks and files. People who can read the destination note can see the copied content. The original stays in its workspace.`
      */
    ["com.affine.plugins.scope.copy-effect"](): string;
    /**
      * `Copy note`
      */
    ["com.affine.plugins.scope.copy-button"](): string;
    /**
      * `Included files`
      */
    ["com.affine.plugins.scope.copy-files"](): string;
    /**
      * `Size in bytes`
      */
    ["com.affine.plugins.scope.copy-size"](): string;
    /**
      * `Content preview`
      */
    ["com.affine.plugins.scope.copy-preview"](): string;
    /**
      * `The note also contains data saved by extensions.`
      */
    ["com.affine.plugins.scope.copy-records"](): string;
    /**
      * `Copy between workspaces`
      */
    ["com.affine.plugins.scope.copy-request"](): string;
    /**
      * `Export extension records?`
      */
    ["com.affine.plugins.confirm.record-archive-title"](): string;
    /**
      * `The file contains all visible fields for the listed types and their attached files. Keep this archive private.`
      */
    ["com.affine.plugins.confirm.record-archive-detail"](): string;
    /**
      * `Restore attached files?`
      */
    ["com.affine.plugins.confirm.record-archive-import-title"](): string;
    /**
      * `The listed files will be retained by this extension in the selected workspace. Record changes need separate approval.`
      */
    ["com.affine.plugins.confirm.record-archive-import-detail"](): string;
    /**
      * `Record types`
      */
    ["com.affine.plugins.confirm.record-archive-types"](): string;
    /**
      * `Records`
      */
    ["com.affine.plugins.confirm.record-archive-rows"](): string;
    /**
      * `Attached files`
      */
    ["com.affine.plugins.confirm.record-archive-files"](): string;
    /**
      * `Bytes`
      */
    ["com.affine.plugins.confirm.record-archive-bytes"](): string;
    /**
      * `Save archive`
      */
    ["com.affine.plugins.confirm.record-archive-save"](): string;
    /**
      * `Restore files`
      */
    ["com.affine.plugins.confirm.record-archive-restore"](): string;
    /**
      * `Included blocks`
      */
    ["com.affine.plugins.scope.copy-blocks"](): string;
    /**
      * `The excerpt shows only page text. The copy also includes tables, databases, embedded blocks and whiteboard content when present.`
      */
    ["com.affine.plugins.scope.copy-full"](): string;
    /**
      * `Some records have a protected workflow state. A new workspace may require an administrator to restore them.`
      */
    ["com.affine.plugins.confirm.record-archive-transition"](): string;
    /**
      * `Cyclic references may need a second reviewed step.`
      */
    ["com.affine.plugins.confirm.record-archive-reference"](): string;
    /**
      * `Workspace extension policy`
      */
    ["com.affine.plugins.workspace-extensions.title"](): string;
    /**
      * `These rules apply to this workspace. People can still review their own permissions.`
      */
    ["com.affine.plugins.workspace-extensions.help"](): string;
    /**
      * `Checking the workspace policy…`
      */
    ["com.affine.plugins.workspace-extensions.checking"](): string;
    /**
      * `Extensions are paused until this workspace policy can be checked.`
      */
    ["com.affine.plugins.workspace-extensions.unavailable"](): string;
    /**
      * `You’re offline. Reconnect to check the latest workspace rules.`
      */
    ["com.affine.plugins.workspace-extensions.offline"](): string;
    /**
      * `This server does not support extension policies.`
      */
    ["com.affine.plugins.workspace-extensions.legacy"](): string;
    /**
      * `Check again`
      */
    ["com.affine.plugins.workspace-extensions.retry"](): string;
    /**
      * `Other extensions`
      */
    ["com.affine.plugins.workspace-extensions.otherwise"](): string;
    /**
      * `Allow`
      */
    ["com.affine.plugins.workspace-extensions.allow"](): string;
    /**
      * `Restrict`
      */
    ["com.affine.plugins.workspace-extensions.restrict"](): string;
    /**
      * `Recommend`
      */
    ["com.affine.plugins.workspace-extensions.recommend"](): string;
    /**
      * `Recommended by your workspace`
      */
    ["com.affine.plugins.workspace-extensions.recommended"](): string;
    /**
      * `Restricted by your workspace`
      */
    ["com.affine.plugins.workspace-extensions.blocked"](): string;
    /**
      * `Exact version`
      */
    ["com.affine.plugins.workspace-extensions.exact"](): string;
    /**
      * `All versions`
      */
    ["com.affine.plugins.workspace-extensions.all"](): string;
    /**
      * `Extension ID`
      */
    ["com.affine.plugins.workspace-extensions.extension"](): string;
    /**
      * `Rule`
      */
    ["com.affine.plugins.workspace-extensions.decision"](): string;
    /**
      * `An exact allow or recommendation excludes other versions. An exact restriction only excludes that version.`
      */
    ["com.affine.plugins.workspace-extensions.details"](): string;
    /**
      * `Add rule`
      */
    ["com.affine.plugins.workspace-extensions.add"](): string;
    /**
      * `Remove rule`
      */
    ["com.affine.plugins.workspace-extensions.remove"](): string;
    /**
      * `Review changes`
      */
    ["com.affine.plugins.workspace-extensions.review"](): string;
    /**
      * `Apply workspace policy`
      */
    ["com.affine.plugins.workspace-extensions.confirm"](): string;
    /**
      * `Review all rules for this workspace. Restricted extensions and anything that depends on them will stop. Stored data stays in place.`
      */
    ["com.affine.plugins.workspace-extensions.effect"](): string;
    /**
      * `Current policy`
      */
    ["com.affine.plugins.workspace-extensions.before"](): string;
    /**
      * `Proposed policy`
      */
    ["com.affine.plugins.workspace-extensions.after"](): string;
    /**
      * `Enter unique extension IDs and valid exact versions.`
      */
    ["com.affine.plugins.workspace-extensions.invalid"](): string;
    /**
      * `This policy changed. Check it again before applying your changes.`
      */
    ["com.affine.plugins.workspace-extensions.stale"](): string;
    /**
      * `Could not confirm the change. Check the current policy before retrying.`
      */
    ["com.affine.plugins.workspace-extensions.failed"](): string;
    /**
      * `Workspace policy saved.`
      */
    ["com.affine.plugins.workspace-extensions.success"](): string;
    /**
      * `Edit policy`
      */
    ["com.affine.plugins.workspace-extensions.edit"](): string;
    /**
      * `Discard changes`
      */
    ["com.affine.plugins.workspace-extensions.discard"](): string;
    /**
      * `Reload to resume previously restricted extensions.`
      */
    ["com.affine.plugins.workspace-extensions.pending"](): string;
    /**
      * `Apply all record changes together?`
      */
    ["com.affine.plugins.confirm.atomic-title"](): string;
    /**
      * `Apply all changes`
      */
    ["com.affine.plugins.confirm.atomic-apply"](): string;
    /**
      * `If a record changed or a check fails, the server will leave every record unchanged.`
      */
    ["com.affine.plugins.confirm.atomic-detail"](): string;
    /**
      * `Export extension storage?`
      */
    ["com.affine.plugins.confirm.storage-archive-title"](): string;
    /**
      * `Save only the selected sections from this account and workspace. Keep this archive private.`
      */
    ["com.affine.plugins.confirm.storage-archive-detail"](): string;
    /**
      * `Restore extension storage?`
      */
    ["com.affine.plugins.confirm.storage-restore-title"](): string;
    /**
      * `Restore missing entries in this section. Existing data stays in place. Shared entries are visible to other workspace members.`
      */
    ["com.affine.plugins.confirm.storage-restore-detail"](): string;
    /**
      * `Restore entries`
      */
    ["com.affine.plugins.confirm.storage-restore"](): string;
    /**
      * `This device`
      */
    ["com.affine.plugins.confirm.storage-device"](): string;
    /**
      * `Local collections`
      */
    ["com.affine.plugins.confirm.storage-local"](): string;
    /**
      * `Synced account data`
      */
    ["com.affine.plugins.confirm.storage-user"](): string;
    /**
      * `Shared workspace data`
      */
    ["com.affine.plugins.confirm.storage-workspace"](): string;
    /**
      * `Selected notes`
      */
    ["com.affine.plugins.confirm.storage-documents"](): string;
    /**
      * `Workspace files`
      */
    ["com.affine.plugins.confirm.storage-files"](): string;
    /**
      * `Prior versions`
      */
    ["com.affine.plugins.confirm.storage-history"](): string;
    /**
      * `Review saved record view`
      */
    ["com.affine.plugins.confirm.view-title"](): string;
    /**
      * `Private to this account`
      */
    ["com.affine.plugins.confirm.view-private"](): string;
    /**
      * `Shared with authorized workspace members`
      */
    ["com.affine.plugins.confirm.view-shared"](): string;
    /**
      * `Save view`
      */
    ["com.affine.plugins.confirm.view-add"](): string;
    /**
      * `Remove view`
      */
    ["com.affine.plugins.confirm.view-remove"](): string;
    /**
      * `View name`
      */
    ["com.affine.plugins.confirm.view-name"](): string;
    /**
      * `Default view`
      */
    ["com.affine.plugins.confirm.view-default"](): string;
    /**
      * `Columns`
      */
    ["com.affine.plugins.confirm.view-columns"](): string;
    /**
      * `Filters, grouping and sort`
      */
    ["com.affine.plugins.confirm.view-query"](): string;
    /**
      * `Layout`
      */
    ["com.affine.plugins.confirm.view-layout"](): string;
    /**
      * `Check the view definition and audience. This changes how records are displayed. Record permissions still apply.`
      */
    ["com.affine.plugins.confirm.view-effect"](): string;
    /**
      * `Remove this view and its default setting. Existing links will stop working. The records stay in place.`
      */
    ["com.affine.plugins.confirm.view-delete"](): string;
    /**
      * `Table`
      */
    ["com.affine.plugins.confirm.view-table"](): string;
    /**
      * `Cards`
      */
    ["com.affine.plugins.confirm.view-cards"](): string;
    /**
      * `List`
      */
    ["com.affine.plugins.confirm.view-list"](): string;
    /**
      * `Board`
      */
    ["com.affine.plugins.confirm.view-board"](): string;
    /**
      * `Upgrade record schema?`
      */
    ["com.affine.plugins.confirm.migration-title"](): string;
    /**
      * `Validate every row, then apply the schema changes together. An interruption leaves the current schema in place.`
      */
    ["com.affine.plugins.confirm.migration-detail"](): string;
    /**
      * `Upgrade schema`
      */
    ["com.affine.plugins.confirm.migration-apply"](): string;
    /**
      * `Restore the previous schema?`
      */
    ["com.affine.plugins.confirm.migration-rollback-title"](): string;
    /**
      * `Reverse the last schema change only if its records have stayed unchanged.`
      */
    ["com.affine.plugins.confirm.migration-rollback-detail"](): string;
    /**
      * `Restore schema`
      */
    ["com.affine.plugins.confirm.migration-rollback"](): string;
    /**
      * `Schema version`
      */
    ["com.affine.plugins.confirm.migration-version"](): string;
    /**
      * `Renamed fields`
      */
    ["com.affine.plugins.confirm.migration-renames"](): string;
    /**
      * `Optional fields`
      */
    ["com.affine.plugins.confirm.migration-additions"](): string;
    /**
      * `Validated rows`
      */
    ["com.affine.plugins.confirm.migration-progress"](): string;
    /**
      * `Delete this record?`
      */
    ["com.affine.plugins.confirm.record-remove-title"](): string;
    /**
      * `Delete record`
      */
    ["com.affine.plugins.confirm.record-remove-apply"](): string;
    /**
      * `Remove this record and its attachments. Its ID cannot be reused. Authorized history may retain earlier values for 30 days.`
      */
    ["com.affine.plugins.confirm.record-remove-detail"](): string;
    /**
      * `Remove this record and its attachments from this device. Its ID cannot be reused.`
      */
    ["com.affine.plugins.confirm.record-remove-local"](): string;
    /**
      * `Record version`
      */
    ["com.affine.plugins.confirm.record-remove-revision"](): string;
    /**
      * `Review synchronization checkpoint`
      */
    ["com.affine.plugins.confirm.record-sync"](): string;
    /**
      * `Source`
      */
    ["com.affine.plugins.confirm.sync-source"](): string;
    /**
      * `Checkpoint`
      */
    ["com.affine.plugins.confirm.sync-cursor"](): string;
    /**
      * `Link external ID`
      */
    ["com.affine.plugins.confirm.sync-bind"](): string;
    /**
      * `Unlink external ID`
      */
    ["com.affine.plugins.confirm.sync-unbind"](): string;
    /**
      * `Origin`
      */
    ["com.affine.plugins.confirm.sync-origin"](): string;
    /**
      * `Review record relationships`
      */
    ["com.affine.plugins.confirm.edge-title"](): string;
    /**
      * `Add link`
      */
    ["com.affine.plugins.confirm.edge-link"](): string;
    /**
      * `Remove link`
      */
    ["com.affine.plugins.confirm.edge-unlink"](): string;
    /**
      * `Links`
      */
    ["com.affine.plugins.confirm.edge-count"](): string;
    /**
      * `Relationship`
      */
    ["com.affine.plugins.confirm.edge-name"](): string;
    /**
      * `From`
      */
    ["com.affine.plugins.confirm.edge-from"](): string;
    /**
      * `To`
      */
    ["com.affine.plugins.confirm.edge-to"](): string;
    /**
      * `Record`
      */
    ["com.affine.plugins.confirm.edge-record"](): string;
    /**
      * `Note`
      */
    ["com.affine.plugins.confirm.edge-note"](): string;
    /**
      * `Block`
      */
    ["com.affine.plugins.confirm.edge-block"](): string;
    /**
      * `Missing block`
      */
    ["com.affine.plugins.confirm.edge-missing"](): string;
    /**
      * `Members with access to both endpoints can see this link. Removing it keeps the original items intact.`
      */
    ["com.affine.plugins.confirm.edge-effect"](): string;
    /**
      * `A shared upgrade keeps the previous synchronization positions for rollback. Older positions and links expire. Rolling back removes positions created for the newer version.`
      */
    ["com.affine.plugins.confirm.migration-checkpoints"](): string;
    /**
      * `Review record request`
      */
    ["com.affine.plugins.confirm.approval-title"](): string;
    /**
      * `Submit request`
      */
    ["com.affine.plugins.confirm.approval-submit"](): string;
    /**
      * `Replace request`
      */
    ["com.affine.plugins.confirm.approval-revise"](): string;
    /**
      * `Approve request`
      */
    ["com.affine.plugins.confirm.approval-accept"](): string;
    /**
      * `Reject request`
      */
    ["com.affine.plugins.confirm.approval-reject"](): string;
    /**
      * `Withdraw decision`
      */
    ["com.affine.plugins.confirm.approval-withdraw"](): string;
    /**
      * `Cancel request`
      */
    ["com.affine.plugins.confirm.approval-cancel"](): string;
    /**
      * `Request`
      */
    ["com.affine.plugins.confirm.approval-target"](): string;
    /**
      * `Eligible reviewers`
      */
    ["com.affine.plugins.confirm.approval-reviewers"](): string;
    /**
      * `Approvals required`
      */
    ["com.affine.plugins.confirm.approval-count"](): string;
    /**
      * `Expires`
      */
    ["com.affine.plugins.confirm.approval-deadline"](): string;
    /**
      * `Reason`
      */
    ["com.affine.plugins.confirm.approval-reason"](): string;
    /**
      * `Requested by`
      */
    ["com.affine.plugins.confirm.approval-requester"](): string;
    /**
      * `Affected record and revision`
      */
    ["com.affine.plugins.confirm.approval-record"](): string;
    /**
      * `Record moving with its parent`
      */
    ["com.affine.plugins.confirm.approval-inherited"](): string;
    /**
      * `Previous and proposed scopes`
      */
    ["com.affine.plugins.confirm.approval-scopes"](): string;
    /**
      * `Previous attachment`
      */
    ["com.affine.plugins.confirm.approval-file-before"](): string;
    /**
      * `Existing attachment`
      */
    ["com.affine.plugins.confirm.approval-retained-file"](): string;
    /**
      * `Existing link`
      */
    ["com.affine.plugins.confirm.approval-retained-link"](): string;
    /**
      * `Existing reference`
      */
    ["com.affine.plugins.confirm.approval-retained-reference"](): string;
    /**
      * `Proposed attachment`
      */
    ["com.affine.plugins.confirm.approval-file-after"](): string;
    /**
      * `Approval applies the reviewed updates once enough eligible reviewers agree.`
      */
    ["com.affine.plugins.confirm.approval-detail"](): string;
    /**
      * `Discard this draft?`
      */
    ["com.affine.plugins.confirm.record-discard-title"](): string;
    /**
      * `Discard draft`
      */
    ["com.affine.plugins.confirm.record-discard-apply"](): string;
    /**
      * `Delete this draft from this device. This cannot undo a change already sent to the server.`
      */
    ["com.affine.plugins.confirm.record-discard-detail"](): string;
    /**
      * `Replacing this request clears all earlier decisions. Reviewers must decide again.`
      */
    ["com.affine.plugins.confirm.approval-revise-detail"](): string;
    /**
      * `Review broken record links`
      */
    ["com.affine.plugins.confirm.edge-prune-title"](): string;
    /**
      * `Remove broken links`
      */
    ["com.affine.plugins.confirm.edge-prune"](): string;
    /**
      * `Remove only links to permanently deleted notes. Trashed and restricted notes keep their links.`
      */
    ["com.affine.plugins.confirm.edge-prune-effect"](): string;
    /**
      * `Review service account`
      */
    ["com.affine.plugins.confirm.connection-title"](): string;
    /**
      * `Link account`
      */
    ["com.affine.plugins.confirm.connection-link"](): string;
    /**
      * `Save new authorization`
      */
    ["com.affine.plugins.confirm.connection-renew"](): string;
    /**
      * `Revoke connection`
      */
    ["com.affine.plugins.confirm.connection-revoke"](): string;
    /**
      * `The service may use the approved fields while clients are closed. Outbound delivery requires separate approval.`
      */
    ["com.affine.plugins.confirm.connection-detail"](): string;
    /**
      * `Revoking this connection blocks new events and deliveries.`
      */
    ["com.affine.plugins.confirm.connection-stop"](): string;
    /**
      * `Service`
      */
    ["com.affine.plugins.confirm.connection-service"](): string;
    /**
      * `Service account`
      */
    ["com.affine.plugins.confirm.connection-account"](): string;
    /**
      * `Incoming create fields`
      */
    ["com.affine.plugins.confirm.connection-in"](): string;
    /**
      * `Outgoing export fields`
      */
    ["com.affine.plugins.confirm.connection-out"](): string;
    /**
      * `Approved HTTPS destination`
      */
    ["com.affine.plugins.confirm.connection-origin"](): string;
    /**
      * `Next incoming sequence`
      */
    ["com.affine.plugins.confirm.connection-next"](): string;
    /**
      * `Review external submissions`
      */
    ["com.affine.plugins.confirm.submission-title"](): string;
    /**
      * `Enable submissions`
      */
    ["com.affine.plugins.confirm.submission-enable"](): string;
    /**
      * `Revoke endpoint`
      */
    ["com.affine.plugins.confirm.submission-revoke"](): string;
    /**
      * `Endpoint`
      */
    ["com.affine.plugins.confirm.submission-endpoint"](): string;
    /**
      * `Accepted fields`
      */
    ["com.affine.plugins.confirm.submission-fields"](): string;
    /**
      * `Values set by the server`
      */
    ["com.affine.plugins.confirm.submission-fixed"](): string;
    /**
      * `Generated by the server`
      */
    ["com.affine.plugins.confirm.submission-generated"](): string;
    /**
      * `Who can submit`
      */
    ["com.affine.plugins.confirm.submission-audience"](): string;
    /**
      * `Signed-in accounts`
      */
    ["com.affine.plugins.confirm.submission-signed-in"](): string;
    /**
      * `Only this verified email`
      */
    ["com.affine.plugins.confirm.submission-invited"](): string;
    /**
      * `Anyone, including anonymous visitors`
      */
    ["com.affine.plugins.confirm.submission-anonymous"](): string;
    /**
      * `Expires`
      */
    ["com.affine.plugins.confirm.submission-expires"](): string;
    /**
      * `Maximum submissions`
      */
    ["com.affine.plugins.confirm.submission-limit"](): string;
    /**
      * `Record creator`
      */
    ["com.affine.plugins.confirm.submission-owner"](): string;
    /**
      * `Matching submissions create records under your account until the limit or expiry. Callers receive only a receipt. No uploads or follow-up access.`
      */
    ["com.affine.plugins.confirm.submission-effect"](): string;
    /**
      * `New submissions and retries will stop. This permanently deletes the form settings and receipts. Accepted records remain.`
      */
    ["com.affine.plugins.confirm.submission-stop"](): string;
    /**
      * `None`
      */
    ["com.affine.plugins.confirm.submission-none"](): string;
    /**
      * `Review scheduled work`
      */
    ["com.affine.plugins.confirm.job-title"](): string;
    /**
      * `Approve schedule`
      */
    ["com.affine.plugins.confirm.job-schedule"](): string;
    /**
      * `Pause schedule`
      */
    ["com.affine.plugins.confirm.job-pause"](): string;
    /**
      * `Resume schedule`
      */
    ["com.affine.plugins.confirm.job-resume"](): string;
    /**
      * `Cancel schedule`
      */
    ["com.affine.plugins.confirm.job-cancel"](): string;
    /**
      * `Cancel run`
      */
    ["com.affine.plugins.confirm.job-cancel-run"](): string;
    /**
      * `Retry run`
      */
    ["com.affine.plugins.confirm.job-retry"](): string;
    /**
      * `The server can run these actions under your workspace account even when all your devices are offline. Pausing or cancelling stops pending runs. Completed changes stay in place.`
      */
    ["com.affine.plugins.confirm.job-detail"](): string;
    /**
      * `Schedule`
      */
    ["com.affine.plugins.confirm.job-target"](): string;
    /**
      * `Run`
      */
    ["com.affine.plugins.confirm.job-run"](): string;
    /**
      * `First run`
      */
    ["com.affine.plugins.confirm.job-start"](): string;
    /**
      * `Stop after`
      */
    ["com.affine.plugins.confirm.job-expiry"](): string;
    /**
      * `Time zone`
      */
    ["com.affine.plugins.confirm.job-zone"](): string;
    /**
      * `Repeat`
      */
    ["com.affine.plugins.confirm.job-repeat"](): string;
    /**
      * `Daily at local time`
      */
    ["com.affine.plugins.confirm.job-daily"](): string;
    /**
      * `Once`
      */
    ["com.affine.plugins.confirm.job-once"](): string;
    /**
      * `Interval in minutes`
      */
    ["com.affine.plugins.confirm.job-minutes"](): string;
    /**
      * `Missed runs`
      */
    ["com.affine.plugins.confirm.job-missed"](): string;
    /**
      * `Skip late runs`
      */
    ["com.affine.plugins.confirm.job-skip"](): string;
    /**
      * `Run the latest once`
      */
    ["com.affine.plugins.confirm.job-latest"](): string;
    /**
      * `Maximum attempts per run`
      */
    ["com.affine.plugins.confirm.job-attempts"](): string;
    /**
      * `Read selected fields`
      */
    ["com.affine.plugins.confirm.job-lookup"](): string;
    /**
      * `Create a record`
      */
    ["com.affine.plugins.confirm.job-create"](): string;
    /**
      * `Update a record`
      */
    ["com.affine.plugins.confirm.job-update"](): string;
    /**
      * `Notify subscribers`
      */
    ["com.affine.plugins.confirm.job-notify"](): string;
    /**
      * `Send selected fields`
      */
    ["com.affine.plugins.confirm.job-request"](): string;
    /**
      * `Fields`
      */
    ["com.affine.plugins.confirm.job-fields"](): string;
    /**
      * `From step`
      */
    ["com.affine.plugins.confirm.job-from"](): string;
    /**
      * `Only if`
      */
    ["com.affine.plugins.confirm.job-condition"](): string;
    /**
      * `Record activity`
      */
    ["com.affine.plugins.record-notice.heading"](): string;
    /**
      * `A record changed`
      */
    ["com.affine.plugins.record-notice.message"](): string;
    /**
      * `Open record`
      */
    ["com.affine.plugins.record-notice.open"](): string;
    /**
      * `Mark as read`
      */
    ["com.affine.plugins.record-notice.read"](): string;
    /**
      * `Mark as unread`
      */
    ["com.affine.plugins.record-notice.unread"](): string;
    /**
      * `More activity`
      */
    ["com.affine.plugins.record-notice.more"](): string;
    /**
      * `This record is unavailable`
      */
    ["com.affine.plugins.record-notice.unavailable"](): string;
    /**
      * `Close record`
      */
    ["com.affine.plugins.record-notice.close"](): string;
    /**
      * `Record`
      */
    ["com.affine.plugins.record-notice.record"](): string;
    /**
      * `Delete other notifications`
      */
    ["com.affine.plugins.record-notice.delete-other"](): string;
    /**
      * `Review record delivery`
      */
    ["com.affine.plugins.confirm.delivery-title"](): string;
    /**
      * `Save subscription`
      */
    ["com.affine.plugins.confirm.delivery-follow"](): string;
    /**
      * `Approve delivery`
      */
    ["com.affine.plugins.confirm.delivery-send"](): string;
    /**
      * `Mute delivery`
      */
    ["com.affine.plugins.confirm.delivery-mute"](): string;
    /**
      * `Stop delivery`
      */
    ["com.affine.plugins.confirm.delivery-remove"](): string;
    /**
      * `Notify this account about future changes. Previews will hide the record contents. Changing this subscription clears earlier notices.`
      */
    ["com.affine.plugins.confirm.delivery-personal"](): string;
    /**
      * `Send the listed fields and record identifiers to this service after a change commits. Delivery can continue while all devices are offline.`
      */
    ["com.affine.plugins.confirm.delivery-external"](): string;
    /**
      * `Stop pending and future deliveries for this rule. Earlier inbox entries for this subscription will be cleared. Already sent messages cannot be recalled.`
      */
    ["com.affine.plugins.confirm.delivery-stop"](): string;
    /**
      * `Delivery rule`
      */
    ["com.affine.plugins.confirm.delivery-route"](): string;
    /**
      * `Workspace account`
      */
    ["com.affine.plugins.confirm.delivery-account"](): string;
    /**
      * `Records`
      */
    ["com.affine.plugins.confirm.delivery-records"](): string;
    /**
      * `All permitted records of this type`
      */
    ["com.affine.plugins.confirm.delivery-all"](): string;
    /**
      * `Channels`
      */
    ["com.affine.plugins.confirm.delivery-channels"](): string;
    /**
      * `Inbox`
      */
    ["com.affine.plugins.confirm.delivery-inbox"](): string;
    /**
      * `Desktop while open`
      */
    ["com.affine.plugins.confirm.delivery-desktop"](): string;
    /**
      * `Mobile while open`
      */
    ["com.affine.plugins.confirm.delivery-mobile"](): string;
    /**
      * `Email if configured`
      */
    ["com.affine.plugins.confirm.delivery-email"](): string;
    /**
      * `Events`
      */
    ["com.affine.plugins.confirm.delivery-events"](): string;
    /**
      * `Created`
      */
    ["com.affine.plugins.confirm.delivery-create"](): string;
    /**
      * `Updated`
      */
    ["com.affine.plugins.confirm.delivery-update"](): string;
    /**
      * `Deleted (identifier only)`
      */
    ["com.affine.plugins.confirm.delivery-delete"](): string;
    /**
      * `Scheduled alerts`
      */
    ["com.affine.plugins.confirm.delivery-scheduled"](): string;
    /**
      * `Previous settings`
      */
    ["com.affine.plugins.confirm.delivery-prior"](): string;
    /**
      * `New settings`
      */
    ["com.affine.plugins.confirm.delivery-revised"](): string;
    /**
      * `Connection`
      */
    ["com.affine.plugins.confirm.delivery-connection"](): string;
    /**
      * `Authorization ends`
      */
    ["com.affine.plugins.confirm.delivery-until"](): string;
    /**
      * `Create an invitation link?`
      */
    ["com.affine.plugins.confirm.invite-generate-title"](): string;
    /**
      * `Create link`
      */
    ["com.affine.plugins.confirm.invite-generate"](): string;
    /**
      * `Anyone with the link can request to join. People already invited by email can join directly.`
      */
    ["com.affine.plugins.confirm.invite-use"](): string;
    /**
      * `Replace the invitation link?`
      */
    ["com.affine.plugins.confirm.invite-renew-title"](): string;
    /**
      * `Replace link`
      */
    ["com.affine.plugins.confirm.invite-renew"](): string;
    /**
      * `The old link will stop working immediately. Pending requests stay open.`
      */
    ["com.affine.plugins.confirm.invite-renew-message"](): string;
    /**
      * `Copy the invitation link?`
      */
    ["com.affine.plugins.confirm.invite-copy-title"](): string;
    /**
      * `Copy link`
      */
    ["com.affine.plugins.confirm.invite-copy"](): string;
    /**
      * `The invitation address will replace the contents of your clipboard.`
      */
    ["com.affine.plugins.confirm.invite-copy-message"](): string;
    /**
      * `Revoke the invitation link?`
      */
    ["com.affine.plugins.confirm.invite-revoke-title"](): string;
    /**
      * `Revoke link`
      */
    ["com.affine.plugins.confirm.invite-revoke"](): string;
    /**
      * `The link will stop working immediately. Members keep their access. Requests and email invitations stay open.`
      */
    ["com.affine.plugins.confirm.invite-revoke-message"](): string;
    /**
      * `Server`
      */
    ["com.affine.plugins.confirm.server"](): string;
    /**
      * `Current link expires`
      */
    ["com.affine.plugins.confirm.invite-expires"](): string;
    /**
      * `New link lasts`
      */
    ["com.affine.plugins.confirm.invite-lifetime"](): string;
    /**
      * `See pending membership`
      */
    ["com.affine.plugins.permission.name.membership-read"](): string;
    /**
      * `Read pending workspace invitations and requests to join, including names, roles and dates.`
      */
    ["com.affine.plugins.permission.membership-read"](): string;
    /**
      * `Request email invitations`
      */
    ["com.affine.plugins.permission.name.membership-invite"](): string;
    /**
      * `Ask you to confirm each invitation before sending it to one email address.`
      */
    ["com.affine.plugins.permission.membership-invite"](): string;
    /**
      * `Request membership changes`
      */
    ["com.affine.plugins.permission.name.membership-manage"](): string;
    /**
      * `Ask you each time before approving or declining a request, cancelling an invitation, removing a member or changing a role.`
      */
    ["com.affine.plugins.permission.membership-manage"](): string;
    /**
      * `Invite this person by email?`
      */
    ["com.affine.plugins.confirm.member-invite-title"](): string;
    /**
      * `Send invitation`
      */
    ["com.affine.plugins.confirm.member-invite"](): string;
    /**
      * `This email invitation reserves one available seat. If the person accepts, they can open notes shared with members.`
      */
    ["com.affine.plugins.confirm.member-invite-message"](): string;
    /**
      * `Approve this request to join?`
      */
    ["com.affine.plugins.confirm.member-approve-title"](): string;
    /**
      * `Approve request`
      */
    ["com.affine.plugins.confirm.member-approve"](): string;
    /**
      * `This person will use an available seat, join immediately and receive a notification. They can open notes shared with members.`
      */
    ["com.affine.plugins.confirm.member-approve-message"](): string;
    /**
      * `Decline this request to join?`
      */
    ["com.affine.plugins.confirm.member-decline-title"](): string;
    /**
      * `Decline request`
      */
    ["com.affine.plugins.confirm.member-decline"](): string;
    /**
      * `The person will be notified that their request was declined. They can ask to join again.`
      */
    ["com.affine.plugins.confirm.member-decline-message"](): string;
    /**
      * `Cancel this pending invitation?`
      */
    ["com.affine.plugins.confirm.member-cancel-title"](): string;
    /**
      * `Cancel invitation`
      */
    ["com.affine.plugins.confirm.member-cancel"](): string;
    /**
      * `The person can no longer join with this invitation. Other invitations and the workspace invitation link stay open.`
      */
    ["com.affine.plugins.confirm.member-cancel-message"](): string;
    /**
      * `Remove this workspace member?`
      */
    ["com.affine.plugins.confirm.member-remove-title"](): string;
    /**
      * `Remove member`
      */
    ["com.affine.plugins.confirm.member-remove"](): string;
    /**
      * `This person will be notified and loses membership immediately. Public links and separate access to individual notes may still work.`
      */
    ["com.affine.plugins.confirm.member-remove-message"](): string;
    /**
      * `Change this member’s role?`
      */
    ["com.affine.plugins.confirm.member-role-title"](): string;
    /**
      * `Change role`
      */
    ["com.affine.plugins.confirm.member-role"](): string;
    /**
      * `Administrators can manage members, workspace settings and access to notes. This change takes effect immediately.`
      */
    ["com.affine.plugins.confirm.member-promote-message"](): string;
    /**
      * `This person loses administrator rights immediately. They remain a member and keep any separate permissions on notes.`
      */
    ["com.affine.plugins.confirm.member-demote-message"](): string;
    /**
      * `Person`
      */
    ["com.affine.plugins.confirm.member-person"](): string;
    /**
      * `Email address`
      */
    ["com.affine.plugins.confirm.member-email"](): string;
    /**
      * `Current workspace role`
      */
    ["com.affine.plugins.confirm.member-before"](): string;
    /**
      * `New workspace role`
      */
    ["com.affine.plugins.confirm.member-after"](): string;
    /**
      * `Administrator`
      */
    ["com.affine.plugins.confirm.member-admin"](): string;
    /**
      * `Collaborator`
      */
    ["com.affine.plugins.confirm.member-collaborator"](): string;
    /**
      * `Read note history`
      */
    ["com.affine.plugins.permission.name.history-read"](): string;
    /**
      * `See earlier content and its authors, open read-only previews and compare versions.`
      */
    ["com.affine.plugins.permission.history-read"](): string;
    /**
      * `Request a previous version`
      */
    ["com.affine.plugins.permission.name.history-restore"](): string;
    /**
      * `Ask you each time before restoring an earlier note for everyone with access.`
      */
    ["com.affine.plugins.permission.history-restore"](): string;
    /**
      * `Change your default templates?`
      */
    ["com.affine.plugins.confirm.template-title"](): string;
    /**
      * `Save my defaults`
      */
    ["com.affine.plugins.confirm.template-action"](): string;
    /**
      * `Only your preferences in this workspace will change. When no journal template is selected, new journals use your page template if automatic use is on.`
      */
    ["com.affine.plugins.confirm.template-message"](): string;
    /**
      * `Current page template`
      */
    ["com.affine.plugins.confirm.template-now-page"](): string;
    /**
      * `New page template`
      */
    ["com.affine.plugins.confirm.template-next-page"](): string;
    /**
      * `Current journal template`
      */
    ["com.affine.plugins.confirm.template-now-journal"](): string;
    /**
      * `New journal template`
      */
    ["com.affine.plugins.confirm.template-next-journal"](): string;
    /**
      * `Automatic use now`
      */
    ["com.affine.plugins.confirm.template-now-auto"](): string;
    /**
      * `Automatic use after saving`
      */
    ["com.affine.plugins.confirm.template-next-auto"](): string;
    /**
      * `No template selected`
      */
    ["com.affine.plugins.confirm.template-none"](): string;
    /**
      * `Template unavailable`
      */
    ["com.affine.plugins.confirm.template-hidden"](): string;
    /**
      * `On`
      */
    ["com.affine.plugins.confirm.template-on"](): string;
    /**
      * `Off`
      */
    ["com.affine.plugins.confirm.template-off"](): string;
    /**
      * `Change your editor preferences?`
      */
    ["com.affine.plugins.confirm.editor-title"](): string;
    /**
      * `Save my preference`
      */
    ["com.affine.plugins.confirm.editor-save"](): string;
    /**
      * `This setting applies to all workspaces on this device.`
      */
    ["com.affine.plugins.confirm.editor-device"](): string;
    /**
      * `This setting syncs across all workspaces and devices using the editor account shown here.`
      */
    ["com.affine.plugins.confirm.editor-account"](): string;
    /**
      * `New whiteboards you create will share this theme with other readers. Existing whiteboards keep their theme.`
      */
    ["com.affine.plugins.confirm.editor-board-effect"](): string;
    /**
      * `A width set on a note takes priority over your default.`
      */
    ["com.affine.plugins.confirm.editor-width-effect"](): string;
    /**
      * `Setting`
      */
    ["com.affine.plugins.confirm.editor-setting"](): string;
    /**
      * `Current choice`
      */
    ["com.affine.plugins.confirm.editor-before"](): string;
    /**
      * `New choice`
      */
    ["com.affine.plugins.confirm.editor-after"](): string;
    /**
      * `Editor account`
      */
    ["com.affine.plugins.confirm.editor-profile"](): string;
    /**
      * `Show the option to add an icon`
      */
    ["com.affine.plugins.confirm.editor-icons"](): string;
    /**
      * `Show note details`
      */
    ["com.affine.plugins.confirm.editor-info"](): string;
    /**
      * `Show backlinks`
      */
    ["com.affine.plugins.confirm.editor-backlinks"](): string;
    /**
      * `Use full page width by default`
      */
    ["com.affine.plugins.confirm.editor-wide"](): string;
    /**
      * `Show line numbers in code blocks`
      */
    ["com.affine.plugins.confirm.editor-lines"](): string;
    /**
      * `Theme for new whiteboards`
      */
    ["com.affine.plugins.confirm.editor-theme"](): string;
    /**
      * `Follow the system theme`
      */
    ["com.affine.plugins.confirm.editor-auto"](): string;
    /**
      * `Use the app theme at creation`
      */
    ["com.affine.plugins.confirm.editor-specified"](): string;
    /**
      * `Dark`
      */
    ["com.affine.plugins.confirm.editor-dark"](): string;
    /**
      * `Light`
      */
    ["com.affine.plugins.confirm.editor-light"](): string;
    /**
      * `Editor font size`
      */
    ["com.affine.plugins.confirm.editor-size"](): string;
    /**
      * `Sans serif`
      */
    ["com.affine.plugins.confirm.editor-sans"](): string;
    /**
      * `Monospace`
      */
    ["com.affine.plugins.confirm.editor-mono"](): string;
    /**
      * `No backlinks yet`
      */
    ["com.affine.plugins.backlinks.empty"](): string;
    /**
      * `The search index is still updating. Refresh to see the latest links.`
      */
    ["com.affine.plugins.backlinks.indexing"](): string;
    /**
      * `These links are no longer available. Refresh to try again.`
      */
    ["com.affine.plugins.backlinks.error"](): string;
    /**
      * `Linked note`
      */
    ["com.affine.plugins.backlinks.link"](): string;
    /**
      * `Database row`
      */
    ["com.affine.plugins.backlinks.row"](): string;
    /**
      * `Cell`
      */
    ["com.affine.plugins.backlinks.cell"](): string;
    /**
      * `Note card`
      */
    ["com.affine.plugins.backlinks.card"](): string;
    /**
      * `Embedded note`
      */
    ["com.affine.plugins.backlinks.embed"](): string;
    /**
      * `Next page`
      */
    ["com.affine.plugins.backlinks.next"](): string;
    /**
      * `Replace this match?`
      */
    ["com.affine.plugins.confirm.find-title"](): string;
    /**
      * `Replace text`
      */
    ["com.affine.plugins.confirm.find-change"](): string;
    /**
      * `Remove text`
      */
    ["com.affine.plugins.confirm.find-remove"](): string;
    /**
      * `Only this occurrence will change. New text keeps the formatting of its first character. The change is saved on this device and syncs in shared workspaces.`
      */
    ["com.affine.plugins.confirm.find-effect"](): string;
    /**
      * `Matched text`
      */
    ["com.affine.plugins.confirm.find-before"](): string;
    /**
      * `Replacement`
      */
    ["com.affine.plugins.confirm.find-after"](): string;
    /**
      * `Delete this occurrence`
      */
    ["com.affine.plugins.confirm.find-empty"](): string;
    /**
      * `Surrounding text`
      */
    ["com.affine.plugins.confirm.find-context"](): string;
    /**
      * `Match number`
      */
    ["com.affine.plugins.confirm.find-position"](): string;
    /**
      * `Extension results`
      */
    ["com.affine.plugins.global-search.heading"](): string;
    /**
      * `Filter`
      */
    ["com.affine.plugins.global-search.filter"](): string;
    /**
      * `All`
      */
    ["com.affine.plugins.global-search.all"](): string;
    /**
      * `Searching…`
      */
    ["com.affine.plugins.global-search.loading"](): string;
    /**
      * `No matches`
      */
    ["com.affine.plugins.global-search.empty"](): string;
    /**
      * `More results`
      */
    ["com.affine.plugins.global-search.more"](): string;
    /**
      * `Previous results`
      */
    ["com.affine.plugins.global-search.back"](): string;
    /**
      * `Search unavailable`
      */
    ["com.affine.plugins.global-search.failed"](): string;
    /**
      * `Reconnect to check access`
      */
    ["com.affine.plugins.global-search.offline"](): string;
    /**
      * `Try again`
      */
    ["com.affine.plugins.global-search.retry"](): string;
    /**
      * `Results changed. Choose again.`
      */
    ["com.affine.plugins.global-search.changed"](): string;
    /**
      * `The action failed`
      */
    ["com.affine.plugins.global-search.error"](): string;
    /**
      * `Working…`
      */
    ["com.affine.plugins.global-search.acting"](): string;
    /**
      * `Done`
      */
    ["com.affine.plugins.global-search.done"](): string;
    /**
      * `Refresh results`
      */
    ["com.affine.plugins.global-search.refresh"](): string;
    /**
      * `Add an embed?`
      */
    ["com.affine.plugins.confirm.embed-title"](): string;
    /**
      * `Change this embed?`
      */
    ["com.affine.plugins.confirm.embed-update"](): string;
    /**
      * `Add embed`
      */
    ["com.affine.plugins.confirm.embed-add"](): string;
    /**
      * `Change embed`
      */
    ["com.affine.plugins.confirm.embed-save"](): string;
    /**
      * `Readers of this note may connect to the external website when they open the preview.`
      */
    ["com.affine.plugins.confirm.embed-site"](): string;
    /**
      * `Readers who already have access can see the live note here. Sharing permissions stay the same.`
      */
    ["com.affine.plugins.confirm.embed-note"](): string;
    /**
      * `Show this formatted text to readers of this note.`
      */
    ["com.affine.plugins.confirm.embed-html"](): string;
    /**
      * `Current content`
      */
    ["com.affine.plugins.confirm.embed-current"](): string;
    /**
      * `New content`
      */
    ["com.affine.plugins.confirm.embed-next"](): string;
    /**
      * `Block location`
      */
    ["com.affine.plugins.confirm.embed-location"](): string;
    /**
      * `Caption`
      */
    ["com.affine.plugins.confirm.embed-caption"](): string;
    /**
      * `Replace this mention?`
      */
    ["com.affine.plugins.confirm.mention-update"](): string;
    /**
      * `Current mention`
      */
    ["com.affine.plugins.confirm.mention-old"](): string;
    /**
      * `Replace and notify`
      */
    ["com.affine.plugins.confirm.mention-replace"](): string;
    /**
      * `Only the new recipient will be notified and may receive an email. Earlier notifications and access stay unchanged.`
      */
    ["com.affine.plugins.confirm.mention-update-effect"](): string;
    /**
      * `Insert in text?`
      */
    ["com.affine.plugins.confirm.inline-add"](): string;
    /**
      * `Change this item in the text?`
      */
    ["com.affine.plugins.confirm.inline-change"](): string;
    /**
      * `Apply change`
      */
    ["com.affine.plugins.confirm.inline-save"](): string;
    /**
      * `The note will show the new item at the marked position. Access stays the same.`
      */
    ["com.affine.plugins.confirm.inline-effect"](): string;
    /**
      * `The footnote can contact this site for a preview when a reader opens it.`
      */
    ["com.affine.plugins.confirm.inline-website"](): string;
    /**
      * `Note reference`
      */
    ["com.affine.plugins.confirm.inline-reference"](): string;
    /**
      * `Footnote`
      */
    ["com.affine.plugins.confirm.inline-footnote"](): string;
    /**
      * `Formula`
      */
    ["com.affine.plugins.confirm.inline-formula"](): string;
    /**
      * `Display text`
      */
    ["com.affine.plugins.confirm.inline-label"](): string;
    /**
      * `Position in text`
      */
    ["com.affine.plugins.confirm.inline-position"](): string;
    /**
      * `Restore this version?`
      */
    ["com.affine.plugins.confirm.history-title"](): string;
    /**
      * `Restore version`
      */
    ["com.affine.plugins.confirm.history-action"](): string;
    /**
      * `Everyone with access will see this older content, including earlier extension data. The current version will be saved in history. Permissions stay the same. Some links or comments may lose their targets.`
      */
    ["com.affine.plugins.confirm.history-message"](): string;
    /**
      * `This note is public. Anyone with the public link will also see the restored content.`
      */
    ["com.affine.plugins.confirm.history-public"](): string;
    /**
      * `Version to restore`
      */
    ["com.affine.plugins.confirm.history-date"](): string;
    /**
      * `Earlier title`
      */
    ["com.affine.plugins.confirm.history-previous-title"](): string;
    /**
      * `Saved by`
      */
    ["com.affine.plugins.confirm.history-author"](): string;
    /**
      * `Author unavailable`
      */
    ["com.affine.plugins.confirm.history-unknown"](): string;
    /**
      * `Earlier version · Read only`
      */
    ["com.affine.plugins.history.preview"](): string;
    /**
      * `Request mentions`
      */
    ["com.affine.plugins.permission.name.mentions-notify"](): string;
    /**
      * `Ask you before inserting a mention and notifying a member in a note or comment.`
      */
    ["com.affine.plugins.permission.mentions-notify"](): string;
    /**
      * `Mention a member in this note?`
      */
    ["com.affine.plugins.confirm.mention-note"](): string;
    /**
      * `Post a comment with a mention?`
      */
    ["com.affine.plugins.confirm.mention-comment"](): string;
    /**
      * `Reply with a mention?`
      */
    ["com.affine.plugins.confirm.mention-reply"](): string;
    /**
      * `Mention and notify`
      */
    ["com.affine.plugins.confirm.mention-action"](): string;
    /**
      * `Post and notify`
      */
    ["com.affine.plugins.confirm.mention-post"](): string;
    /**
      * `The people shown will receive a notification and may get an email. Their access stays the same.`
      */
    ["com.affine.plugins.confirm.mention-message"](): string;
    /**
      * `This note has a public link.`
      */
    ["com.affine.plugins.confirm.mention-public"](): string;
    /**
      * `Mention and notify`
      */
    ["com.affine.plugins.confirm.mention-recipient"](): string;
    /**
      * `Also notified`
      */
    ["com.affine.plugins.confirm.mention-others"](): string;
    /**
      * `Block`
      */
    ["com.affine.plugins.confirm.mention-location"](): string;
    /**
      * `Reply to thread`
      */
    ["com.affine.plugins.confirm.mention-thread"](): string;
    /**
      * `Text with the mention`
      */
    ["com.affine.plugins.confirm.mention-text"](): string;
    /**
      * `Read the note catalog`
      */
    ["com.affine.plugins.permission.name.notes-read"](): string;
    /**
      * `Read the titles, tags, properties and favorite status of notes available to you.`
      */
    ["com.affine.plugins.permission.notes-read"](): string;
    /**
      * `Manage personal favorites`
      */
    ["com.affine.plugins.permission.name.favorites-write"](): string;
    /**
      * `Add, remove and reorder items in your personal favorites.`
      */
    ["com.affine.plugins.permission.favorites-write"](): string;
    /**
      * `Change template defaults`
      */
    ["com.affine.plugins.permission.name.templates-manage"](): string;
    /**
      * `Ask you before changing your personal page or journal template settings.`
      */
    ["com.affine.plugins.permission.templates-manage"](): string;
    /**
      * `Read template defaults`
      */
    ["com.affine.plugins.permission.name.templates-read"](): string;
    /**
      * `See your personal template selections and automatic use in this workspace.`
      */
    ["com.affine.plugins.permission.templates-read"](): string;
    /**
      * `Change editor preferences`
      */
    ["com.affine.plugins.permission.name.appearance-manage"](): string;
    /**
      * `Ask before changing personal display settings across all your workspaces.`
      */
    ["com.affine.plugins.permission.appearance-manage"](): string;
    /**
      * `Read editor preferences`
      */
    ["com.affine.plugins.permission.name.appearance-read"](): string;
    /**
      * `See your personal display settings across all your workspaces.`
      */
    ["com.affine.plugins.permission.appearance-read"](): string;
    /**
      * `Contribute to global search`
      */
    ["com.affine.plugins.permission.name.search-provide"](): string;
    /**
      * `See what you type in global search and offer results, previews, filters and actions.`
      */
    ["com.affine.plugins.permission.search-provide"](): string;
    /**
      * `Embed content from websites`
      */
    ["com.affine.plugins.permission.name.embeds-external"](): string;
    /**
      * `Ask you to review the address and approve each new or changed website preview.`
      */
    ["com.affine.plugins.permission.embeds-external"](): string;
    /**
      * `Suggest choices in the editor`
      */
    ["com.affine.plugins.permission.name.editor-suggest"](): string;
    /**
      * `Read potentially private mention and link searches as you type and suggest items to insert.`
      */
    ["com.affine.plugins.permission.editor-suggest"](): string;
    /**
      * `See open editors`
      */
    ["com.affine.plugins.permission.name.editor-observe"](): string;
    /**
      * `See which notes are open in editors and previews, their view modes and which one has focus.`
      */
    ["com.affine.plugins.permission.editor-observe"](): string;
    /**
      * `Export whiteboards`
      */
    ["com.affine.plugins.permission.name.canvas-export"](): string;
    /**
      * `Ask for your approval each time it receives a file showing all or part of a whiteboard, including frame and group contents.`
      */
    ["com.affine.plugins.permission.canvas-export"](): string;
    /**
      * `Read open PDFs`
      */
    ["com.affine.plugins.permission.name.pdf-read"](): string;
    /**
      * `Read the current page, region and selected text in an open PDF, with separate write permission required for annotations.`
      */
    ["com.affine.plugins.permission.pdf-read"](): string;
    /**
      * `Copy note content`
      */
    ["com.affine.plugins.permission.name.clipboard-copy"](): string;
    /**
      * `Ask each time to copy blocks or your selection to the system clipboard, including formatting, references and attached files.`
      */
    ["com.affine.plugins.permission.clipboard-copy"](): string;
    /**
      * `Export or print notes`
      */
    ["com.affine.plugins.permission.name.notes-export"](): string;
    /**
      * `Ask each time to print a page or save a PDF, image or archive to a destination you choose on this device.`
      */
    ["com.affine.plugins.permission.notes-export"](): string;
    /**
      * `Import notes`
      */
    ["com.affine.plugins.permission.name.notes-import"](): string;
    /**
      * `Ask for your approval each time it creates notes in this workspace from an archive you select.`
      */
    ["com.affine.plugins.permission.notes-import"](): string;
    /**
      * `Read workspace layout`
      */
    ["com.affine.plugins.permission.name.workbench-read"](): string;
    /**
      * `See which workspace panels are open and how views are arranged.`
      */
    ["com.affine.plugins.permission.workbench-read"](): string;
    /**
      * `Navigate the workspace`
      */
    ["com.affine.plugins.permission.name.workbench-navigate"](): string;
    /**
      * `Open workspace pages and show or hide sidebars.`
      */
    ["com.affine.plugins.permission.workbench-navigate"](): string;
    /**
      * `Arrange tabs and panes`
      */
    ["com.affine.plugins.permission.name.workbench-manage"](): string;
    /**
      * `Focus, move, split or resize workspace views and ask before closing them.`
      */
    ["com.affine.plugins.permission.workbench-manage"](): string;
    /**
      * `Open settings`
      */
    ["com.affine.plugins.permission.name.settings-open"](): string;
    /**
      * `Open approved app settings and show sections for this extension’s own preferences.`
      */
    ["com.affine.plugins.permission.settings-open"](): string;
    /**
      * `Choose and open workspaces`
      */
    ["com.affine.plugins.permission.name.workspaces-open"](): string;
    /**
      * `Request a workspace choice and ask before switching to it.`
      */
    ["com.affine.plugins.permission.workspaces-open"](): string;
    /**
      * `Request a new workspace`
      */
    ["com.affine.plugins.permission.name.workspaces-create"](): string;
    /**
      * `Ask you to create an empty workspace on this device or a server you choose.`
      */
    ["com.affine.plugins.permission.workspaces-create"](): string;
    /**
      * `Read sync status`
      */
    ["com.affine.plugins.permission.name.sync-read"](): string;
    /**
      * `Read connection, pending changes and delivery status for this workspace and authorized notes.`
      */
    ["com.affine.plugins.permission.sync-read"](): string;
    /**
      * `Request a sync retry`
      */
    ["com.affine.plugins.permission.name.sync-retry"](): string;
    /**
      * `Ask you before retrying an approved note save or refreshing workspace synchronization.`
      */
    ["com.affine.plugins.permission.sync-retry"](): string;
    /**
      * `Read workspace profile`
      */
    ["com.affine.plugins.permission.name.workspaces-profile"](): string;
    /**
      * `Read the current workspace name, icon, ownership and effective settings.`
      */
    ["com.affine.plugins.permission.workspaces-profile"](): string;
    /**
      * `Read cloud storage limits`
      */
    ["com.affine.plugins.permission.name.storage-limits"](): string;
    /**
      * `Read storage usage, capacity and attachment limits for your account and the current workspace.`
      */
    ["com.affine.plugins.permission.storage-limits"](): string;
    /**
      * `Export a workspace backup`
      */
    ["com.affine.plugins.permission.name.workspaces-export"](): string;
    /**
      * `Ask each time to save a full local backup, including files, trash and extension records, to a destination you choose.`
      */
    ["com.affine.plugins.permission.workspaces-export"](): string;
    /**
      * `Import or recover workspaces`
      */
    ["com.affine.plugins.permission.name.workspaces-import"](): string;
    /**
      * `Ask you to choose and approve each backup import or archive recovery into a new local workspace.`
      */
    ["com.affine.plugins.permission.workspaces-import"](): string;
    /**
      * `Read calendar names and times`
      */
    ["com.affine.plugins.permission.name.calendar-read"](): string;
    /**
      * `Read enabled calendar names and busy times while keeping event names, guests and locations private.`
      */
    ["com.affine.plugins.permission.calendar-read"](): string;
    /**
      * `Request global shortcuts`
      */
    ["com.affine.plugins.permission.name.shortcuts-system"](): string;
    /**
      * `Ask you to approve each new or changed keyboard shortcut that runs a command from any app while this workspace stays open.`
      */
    ["com.affine.plugins.permission.shortcuts-system"](): string;
    /**
      * `Read integration status`
      */
    ["com.affine.plugins.permission.name.integrations-read"](): string;
    /**
      * `Check whether a supported service is connected to this workspace while keeping credentials in the app.`
      */
    ["com.affine.plugins.permission.integrations-read"](): string;
    /**
      * `Request service imports`
      */
    ["com.affine.plugins.permission.name.integrations-sync"](): string;
    /**
      * `Ask to retrieve material from a connected service for you to review and select before any notes change.`
      */
    ["com.affine.plugins.permission.integrations-sync"](): string;
    /**
      * `Request device actions`
      */
    ["com.affine.plugins.permission.name.native-actions"](): string;
    /**
      * `Request approval for each app link, shortcut, tray command or badge, with confirmation before links and launcher shortcuts run.`
      */
    ["com.affine.plugins.permission.native-actions"](): string;
    /**
      * `Receive a shared file`
      */
    ["com.affine.plugins.permission.name.files-shared"](): string;
    /**
      * `Ask you to approve access to one file you sent to the app through the Android share sheet.`
      */
    ["com.affine.plugins.permission.files-shared"](): string;
    /**
      * `Remember a local folder`
      */
    ["com.affine.plugins.permission.name.files-directory"](): string;
    /**
      * `Read and watch files in a folder you choose across sessions until you turn off access and the app forgets the extension’s saved folders.`
      */
    ["com.affine.plugins.permission.files-directory"](): string;
    /**
      * `Selected chat text`
      */
    ["com.affine.plugins.permission.name.ai-conversations"](): string;
    /**
      * `Read chat text you select and approve, reopen that chat and learn when it opens, closes or changes.`
      */
    ["com.affine.plugins.permission.ai-conversations"](): string;
    /**
      * `Chat extensions`
      */
    ["com.affine.plugins.permission.name.ai-interface"](): string;
    /**
      * `Offer context, draft text and previews in chat so you can choose what to add and what to send.`
      */
    ["com.affine.plugins.permission.ai-interface"](): string;
    /**
      * `Read structured records`
      */
    ["com.affine.plugins.permission.name.records-read"](): string;
    /**
      * `Read records of this extension that you can access in the open workspace.`
      */
    ["com.affine.plugins.permission.records-read"](): string;
    /**
      * `Export structured records`
      */
    ["com.affine.plugins.permission.name.records-export"](): string;
    /**
      * `Export this extension’s records, references and files from the open workspace after your approval.`
      */
    ["com.affine.plugins.permission.records-export"](): string;
    /**
      * `Edit structured records`
      */
    ["com.affine.plugins.permission.name.records-write"](): string;
    /**
      * `Create and edit records of this extension within your workspace permissions.`
      */
    ["com.affine.plugins.permission.records-write"](): string;
    /**
      * `Manage record definitions`
      */
    ["com.affine.plugins.permission.name.records-manage"](): string;
    /**
      * `Set the fields and validation rules for this extension in the current workspace.`
      */
    ["com.affine.plugins.permission.records-manage"](): string;
    /**
      * `Approve shared record access`
      */
    ["com.affine.plugins.permission.name.records-authorize"](): string;
    /**
      * `Review and change access to this extension’s shared records with a workspace administrator’s confirmation.`
      */
    ["com.affine.plugins.permission.records-authorize"](): string;
    /**
      * `Read attached record files`
      */
    ["com.affine.plugins.permission.name.records-files-read"](): string;
    /**
      * `Read files attached to the record fields you can view.`
      */
    ["com.affine.plugins.permission.records-files-read"](): string;
    /**
      * `Attach files to records`
      */
    ["com.affine.plugins.permission.name.records-files-write"](): string;
    /**
      * `Save files for attachment to records you are allowed to edit.`
      */
    ["com.affine.plugins.permission.records-files-write"](): string;
    /**
      * `Export extension storage`
      */
    ["com.affine.plugins.permission.name.storage-export"](): string;
    /**
      * `Save selected data owned by this extension to an archive after your approval.`
      */
    ["com.affine.plugins.permission.storage-export"](): string;
    /**
      * `Restore extension storage`
      */
    ["com.affine.plugins.permission.name.storage-import"](): string;
    /**
      * `Ask to restore missing entries from a selected archive to this extension.`
      */
    ["com.affine.plugins.permission.storage-import"](): string;
    /**
      * `Read record history`
      */
    ["com.affine.plugins.permission.name.records-history"](): string;
    /**
      * `Read permitted earlier record values and the accounts that changed them.`
      */
    ["com.affine.plugins.permission.records-history"](): string;
    /**
      * `Share record views`
      */
    ["com.affine.plugins.permission.name.records-share"](): string;
    /**
      * `Share or remove approved record views for people with access.`
      */
    ["com.affine.plugins.permission.records-share"](): string;
    /**
      * `Delete structured records`
      */
    ["com.affine.plugins.permission.name.records-delete"](): string;
    /**
      * `Remove approved records and their attached files after you review each deletion.`
      */
    ["com.affine.plugins.permission.records-delete"](): string;
    /**
      * `Keep offline record drafts`
      */
    ["com.affine.plugins.permission.name.records-drafts"](): string;
    /**
      * `Keep pending record edits for this account on this device until you review or discard them.`
      */
    ["com.affine.plugins.permission.records-drafts"](): string;
    /**
      * `Manage record checkpoints`
      */
    ["com.affine.plugins.permission.name.records-sync"](): string;
    /**
      * `Save reviewed synchronization positions and link authorized records to external identifiers.`
      */
    ["com.affine.plugins.permission.records-sync"](): string;
    /**
      * `Review record requests`
      */
    ["com.affine.plugins.permission.name.records-approve"](): string;
    /**
      * `Propose record changes or review requests from other members and confirm each decision here.`
      */
    ["com.affine.plugins.permission.records-approve"](): string;
    /**
      * `Schedule record changes`
      */
    ["com.affine.plugins.permission.name.records-jobs"](): string;
    /**
      * `Review scheduled actions that can read or change records while all your devices are offline.`
      */
    ["com.affine.plugins.permission.records-jobs"](): string;
    /**
      * `Manage service connections`
      */
    ["com.affine.plugins.permission.name.records-connections"](): string;
    /**
      * `Review connections to services approved for this workspace and choose which record fields they can use.`
      */
    ["com.affine.plugins.permission.records-connections"](): string;
    /**
      * `Send record notifications`
      */
    ["com.affine.plugins.permission.name.records-notify"](): string;
    /**
      * `Allow reviewed record alerts for members who choose to receive them.`
      */
    ["com.affine.plugins.permission.records-notify"](): string;
    /**
      * `Manage external submissions`
      */
    ["com.affine.plugins.permission.name.records-submissions"](): string;
    /**
      * `Review and manage external submission endpoints that create records on your behalf.`
      */
    ["com.affine.plugins.permission.records-submissions"](): string;
    /**
      * `Read title and cell drafts`
      */
    ["com.affine.plugins.permission.name.editor-fields"](): string;
    /**
      * `Read title, table cell and database cell text as you type to suggest changes that still require write permission.`
      */
    ["com.affine.plugins.permission.editor-fields"](): string;
    /**
      * `Read notifications`
      */
    ["com.affine.plugins.permission.name.inbox-read"](): string;
    /**
      * `Read your notifications in this workspace, including note titles, sender IDs and unread counts.`
      */
    ["com.affine.plugins.permission.inbox-read"](): string;
    /**
      * `Mark notifications as read`
      */
    ["com.affine.plugins.permission.name.inbox-write"](): string;
    /**
      * `Mark individual notifications as read on all your devices.`
      */
    ["com.affine.plugins.permission.inbox-write"](): string;
    /**
      * `Allow {{name}} to contact {{host}}?`
      */
    ["com.affine.plugins.permission.server"](options: Readonly<{
        name: string;
        host: string;
    }>): string;
    /**
      * `Allow {{name}} to do more?`
      */
    ["com.affine.plugins.permission.capability"](options: {
        readonly name: string;
    }): string;
    /**
      * `Allow`
      */
    ["com.affine.plugins.permission.allow"](): string;
    /**
      * `Don’t allow`
      */
    ["com.affine.plugins.permission.refuse"](): string;
    /**
      * `It sees all notes on this device, also those that are not open, and your name, account ID and picture.`
      */
    ["com.affine.plugins.permission.read"](): string;
    /**
      * `It can change or delete your notes and other data that syncs with your workspaces.`
      */
    ["com.affine.plugins.permission.write"](): string;
    /**
      * `It saves data on this device and in your workspaces, and can read files attached to your notes.`
      */
    ["com.affine.plugins.permission.storage"](): string;
    /**
      * `It contacts servers and can send them anything it can read.`
      */
    ["com.affine.plugins.permission.net"](): string;
    /**
      * `It sends text and files that it chooses to the AI, and may use up your AI quota.`
      */
    ["com.affine.plugins.permission.ai-generate"](): string;
    /**
      * `AI chat can use its actions, and the results can contain your notes and data that the plugin keeps.`
      */
    ["com.affine.plugins.permission.ai-tools"](): string;
    /**
      * `The AI chooses what is sent, and text in a note can influence it.`
      */
    ["com.affine.plugins.permission.ai-tools-network"](): string;
    /**
      * `Requested by`
      */
    ["com.affine.plugins.confirm.plugin"](): string;
    /**
      * `Signed in as`
      */
    ["com.affine.plugins.confirm.account"](): string;
    /**
      * `Workspace`
      */
    ["com.affine.plugins.confirm.workspace"](): string;
    /**
      * `Note`
      */
    ["com.affine.plugins.confirm.doc"](): string;
    /**
      * `Permanently delete this note?`
      */
    ["com.affine.plugins.confirm.delete-title"](): string;
    /**
      * `Delete permanently`
      */
    ["com.affine.plugins.confirm.delete"](): string;
    /**
      * `In Trash since`
      */
    ["com.affine.plugins.confirm.trashed"](): string;
    /**
      * `This removes the note from Trash on this device. You cannot undo this.`
      */
    ["com.affine.plugins.confirm.delete-local"](): string;
    /**
      * `Everyone loses access, including people using shared links. The note, its history and all comments will be deleted permanently. This cannot be undone.`
      */
    ["com.affine.plugins.confirm.delete-shared"](): string;
    /**
      * `Choose a member`
      */
    ["com.affine.plugins.people.title"](): string;
    /**
      * `Search members by name`
      */
    ["com.affine.plugins.people.search"](): string;
    /**
      * `No members found`
      */
    ["com.affine.plugins.people.none"](): string;
    /**
      * `Looking for members…`
      */
    ["com.affine.plugins.people.loading"](): string;
    /**
      * `Members on this page ({{total}})`
      */
    ["com.affine.plugins.people.results"](options: {
        readonly total: string;
    }): string;
    /**
      * `Previous`
      */
    ["com.affine.plugins.people.previous"](): string;
    /**
      * `Next`
      */
    ["com.affine.plugins.people.next"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.plugins.people.cancel"](): string;
    /**
      * `It sees your role, allowed actions, sharing, AI and URL preview settings, plus member roles if allowed to see members.`
      */
    ["com.affine.plugins.permission.access-read"](): string;
    /**
      * `It can ask you to permanently delete a note in Trash, which you must confirm each time and cannot undo.`
      */
    ["com.affine.plugins.permission.docs-delete"](): string;
    /**
      * `See which notes are public and how they are displayed.`
      */
    ["com.affine.plugins.permission.links-read"](): string;
    /**
      * `Ask you to publish a note, change its display mode or revoke its link.`
      */
    ["com.affine.plugins.permission.links-publish"](): string;
    /**
      * `Ask you to copy a public note link to the clipboard.`
      */
    ["com.affine.plugins.permission.links-copy"](): string;
    /**
      * `See who has access to a note, what they can do and the default permissions.`
      */
    ["com.affine.plugins.permission.grants-read"](): string;
    /**
      * `Ask you to grant, change or remove someone’s direct access to one note.`
      */
    ["com.affine.plugins.permission.grants-manage"](): string;
    /**
      * `It sees the names and pictures of the other members.`
      */
    ["com.affine.plugins.permission.members-read"](): string;
    /**
      * `It sees the comments on your notes and the names of those who wrote them.`
      */
    ["com.affine.plugins.permission.comments-read"](): string;
    /**
      * `It can add, change, resolve and remove comments in your name.`
      */
    ["com.affine.plugins.permission.comments-write"](): string;
    /**
      * `{{tool}} (contacts servers)`
      */
    ["com.affine.plugins.permission.tool-network"](options: {
        readonly tool: string;
    }): string;
    /**
      * `Servers: {{servers}}.`
      */
    ["com.affine.plugins.permission.servers"](options: {
        readonly servers: string;
    }): string;
    /**
      * `It asks you before it contacts any other server.`
      */
    ["com.affine.plugins.permission.other-servers"](): string;
    /**
      * `AI actions: {{actions}}.`
      */
    ["com.affine.plugins.permission.ai-actions"](options: {
        readonly actions: string;
    }): string;
    /**
      * `Asks you first: {{permission}}`
      */
    ["com.affine.plugins.permission.asks"](options: {
        readonly permission: string;
    }): string;
    /**
      * `Technical details`
      */
    ["com.affine.plugins.technical-details"](): string;
    /**
      * `Always on`
      */
    ["com.affine.plugins.permission.always"](): string;
    /**
      * `Asks first`
      */
    ["com.affine.plugins.permission.asks-first"](): string;
    /**
      * `Details`
      */
    ["com.affine.plugins.permission.details"](): string;
    /**
      * `Technical name: {{name}}`
      */
    ["com.affine.plugins.permission.technical"](options: {
        readonly name: string;
    }): string;
    /**
      * `Read your notes`
      */
    ["com.affine.plugins.permission.name.read"](): string;
    /**
      * `Change your notes`
      */
    ["com.affine.plugins.permission.name.write"](): string;
    /**
      * `Keep its own data`
      */
    ["com.affine.plugins.permission.name.storage"](): string;
    /**
      * `Use the internet`
      */
    ["com.affine.plugins.permission.name.net"](): string;
    /**
      * `Contact {{host}}`
      */
    ["com.affine.plugins.permission.name.server"](options: {
        readonly host: string;
    }): string;
    /**
      * `Use AI`
      */
    ["com.affine.plugins.permission.name.ai-generate"](): string;
    /**
      * `Work in AI chat`
      */
    ["com.affine.plugins.permission.name.ai-tools"](): string;
    /**
      * `Contact servers from AI chat`
      */
    ["com.affine.plugins.permission.name.ai-tools-network"](): string;
    /**
      * `Read roles and settings`
      */
    ["com.affine.plugins.permission.name.access-read"](): string;
    /**
      * `Ask to delete notes permanently`
      */
    ["com.affine.plugins.permission.name.docs-delete"](): string;
    /**
      * `Read publication status`
      */
    ["com.affine.plugins.permission.name.links-read"](): string;
    /**
      * `Manage public links`
      */
    ["com.affine.plugins.permission.name.links-publish"](): string;
    /**
      * `Copy public links`
      */
    ["com.affine.plugins.permission.name.links-copy"](): string;
    /**
      * `Read note permissions`
      */
    ["com.affine.plugins.permission.name.grants-read"](): string;
    /**
      * `Manage note permissions`
      */
    ["com.affine.plugins.permission.name.grants-manage"](): string;
    /**
      * `See who is in your workspaces`
      */
    ["com.affine.plugins.permission.name.members-read"](): string;
    /**
      * `Read comments`
      */
    ["com.affine.plugins.permission.name.comments-read"](): string;
    /**
      * `Write comments as you`
      */
    ["com.affine.plugins.permission.name.comments-write"](): string;
    /**
      * `Every plugin can do this.`
      */
    ["com.affine.plugins.permission.read-details"](): string;
    /**
      * `The results go to your AI provider. Edits require separate confirmation.`
      */
    ["com.affine.plugins.permission.ai-tools-details"](): string;
    /**
      * `New installation`
      */
    ["com.affine.plugins.review.install"](): string;
    /**
      * `Turn on again. You have approved this version before.`
      */
    ["com.affine.plugins.review.enable"](): string;
    /**
      * `Newer version.`
      */
    ["com.affine.plugins.review.upgrade"](): string;
    /**
      * `This version is older than the one you have.`
      */
    ["com.affine.plugins.review.downgrade"](): string;
    /**
      * `The permissions that you turned on for it are off after this update.`
      */
    ["com.affine.plugins.review.resets"](): string;
    /**
      * `Same version number, but different files.`
      */
    ["com.affine.plugins.review.rebuild"](): string;
    /**
      * `Needed by another plugin in this list.`
      */
    ["com.affine.plugins.review.required"](): string;
    /**
      * `Needs one of the other new versions. Tick it to update it as well.`
      */
    ["com.affine.plugins.review.dependent"](): string;
    /**
      * `Was turned off together with a plugin in this list.`
      */
    ["com.affine.plugins.review.restored"](): string;
    /**
      * `It stays turned off.`
      */
    ["com.affine.plugins.review.stays-off"](): string;
    /**
      * `New permissions:`
      */
    ["com.affine.plugins.review.new-permissions"](): string;
    /**
      * `Changes to requirements`
      */
    ["com.affine.plugins.review.requirements"](): string;
    /**
      * `ID`
      */
    ["com.affine.plugins.review.id"](): string;
    /**
      * `Type`
      */
    ["com.affine.plugins.review.tier"](): string;
    /**
      * `Source`
      */
    ["com.affine.plugins.review.source"](): string;
    /**
      * `Fingerprint`
      */
    ["com.affine.plugins.review.fingerprint"](): string;
    /**
      * `Written by the publisher, not checked by AFFiNE`
      */
    ["com.affine.plugins.review.publisher"](): string;
    /**
      * `{{name}} will stop: it needs {{provider}} {{range}}, and this change leaves {{version}}.`
      */
    ["com.affine.plugins.review.breaks"](options: Readonly<{
        name: string;
        provider: string;
        range: string;
        version: string;
    }>): string;
    /**
      * `AFFiNE may load again to finish this. You then come back here.`
      */
    ["com.affine.plugins.review.may-reload"](): string;
    /**
      * `You approved it for an earlier version of AFFiNE, so it waits for your approval once more. Nothing is lost: what it saved is still there.`
      */
    ["com.affine.plugins.review.earlier"](): string;
    /**
      * `Waits for your decision about {{name}} {{version}}`
      */
    ["com.affine.plugins.update.provider"](options: Readonly<{
        name: string;
        version: string;
    }>): string;
    /**
      * `Your plugin server marked this version as unsafe, so it does not run.`
      */
    ["com.affine.plugins.update.revoked"](): string;
    /**
      * `Your plugin server marked version {{version}} as unsafe, so it does not run.`
      */
    ["com.affine.plugins.update.revoked-before"](options: {
        readonly version: string;
    }): string;
    /**
      * `Version {{version}} is paused until you update or keep it.`
      */
    ["com.affine.plugins.update.paused"](options: {
        readonly version: string;
    }): string;
    /**
      * `Version {{version}} was made for an earlier version of AFFiNE and does not run any more. Update to use this plugin again. What it saved is still there.`
      */
    ["com.affine.plugins.update.earlier"](options: {
        readonly version: string;
    }): string;
    /**
      * `You keep version {{version}}. New versions do not replace it until you update.`
      */
    ["com.affine.plugins.update.held"](options: {
        readonly version: string;
    }): string;
    /**
      * `Version {{version}} does not run here: {{reason}}. The version you approved keeps running.`
      */
    ["com.affine.plugins.update.incompatible"](options: Readonly<{
        version: string;
        reason: string;
    }>): string;
    /**
      * `Version {{version}} is available. Reload to review it.`
      */
    ["com.affine.plugins.update.published"](options: {
        readonly version: string;
    }): string;
    /**
      * `Your plugin server no longer offers this plugin. It stops when AFFiNE reloads.`
      */
    ["com.affine.plugins.update.unlisted"](): string;
    /**
      * `Update`
      */
    ["com.affine.plugins.update.update"](): string;
    /**
      * `Update to {{version}}`
      */
    ["com.affine.plugins.update.to"](options: {
        readonly version: string;
    }): string;
    /**
      * `{{version}}, installed on {{date}}`
      */
    ["com.affine.plugins.update.installed-on"](options: Readonly<{
        version: string;
        date: string;
    }>): string;
    /**
      * `{{version}} (different files)`
      */
    ["com.affine.plugins.update.other-files"](options: {
        readonly version: string;
    }): string;
    /**
      * `Roll back`
      */
    ["com.affine.plugins.update.roll-back"](): string;
    /**
      * `Roll back to {{version}}`
      */
    ["com.affine.plugins.update.roll-back-to"](options: {
        readonly version: string;
    }): string;
    /**
      * `Only the plugin’s code changes. Older versions may not read newer data.`
      */
    ["com.affine.plugins.update.older-data"](): string;
    /**
      * `Keep version {{version}}`
      */
    ["com.affine.plugins.update.keep"](options: {
        readonly version: string;
    }): string;
    /**
      * `Check for updates`
      */
    ["com.affine.plugins.update.check"](): string;
    /**
      * `No new versions`
      */
    ["com.affine.plugins.update.none-found"](): string;
    /**
      * `New versions: {{total}}. Reload to review them.`
      */
    ["com.affine.plugins.update.found"](options: {
        readonly total: string;
    }): string;
    /**
      * `Reload to finish your changes.`
      */
    ["com.affine.plugins.update.reload"](): string;
    /**
      * `Updates ({{total}})`
      */
    ["com.affine.plugins.update.filter"](options: {
        readonly total: string;
    }): string;
    /**
      * `Updates available ({{total}})`
      */
    ["com.affine.plugins.update.available"](options: {
        readonly total: string;
    }): string;
    /**
      * `Review all updates`
      */
    ["com.affine.plugins.update.review-all"](): string;
    /**
      * `Installed`
      */
    ["com.affine.plugins.update.installed"](): string;
    /**
      * `No longer offered`
      */
    ["com.affine.plugins.update.withdrawn"](): string;
    /**
      * `Your plugin server no longer offers this plugin, so it does not run. Its data stays on this device until you remove it.`
      */
    ["com.affine.plugins.update.withdrawn-help"](): string;
    /**
      * `{{total}} plugin updates`
      */
    ["com.affine.plugins.update.badge"](options: {
        readonly total: string;
    }): string;
    /**
      * `Review`
      */
    ["com.affine.plugins.update.review"](): string;
    /**
      * `Marked as unsafe by your plugin server and stopped: {{names}}`
      */
    ["com.affine.plugins.update.notice.revoked"](options: {
        readonly names: string;
    }): string;
    /**
      * `No longer offered by your plugin server: {{names}}`
      */
    ["com.affine.plugins.update.notice.withdrawn"](options: {
        readonly names: string;
    }): string;
    /**
      * `Updates need your approval. Paused until you decide: {{names}}`
      */
    ["com.affine.plugins.update.notice.paused"](options: {
        readonly names: string;
    }): string;
    /**
      * `Updates available: {{names}}`
      */
    ["com.affine.plugins.update.notice.available"](options: {
        readonly names: string;
    }): string;
    /**
      * `New versions available: {{names}}`
      */
    ["com.affine.plugins.update.notice.published"](options: {
        readonly names: string;
    }): string;
    /**
      * `Trust {{name}} {{version}} ({{id}})?`
      */
    ["com.affine.plugins.trust-install"](options: Readonly<{
        name: string;
        version: string;
        id: string;
    }>): string;
    /**
      * `A new version of {{name}} waits for your approval.`
      */
    ["com.affine.plugins.view.approval"](options: {
        readonly name: string;
    }): string;
    /**
      * `It is signed with another publisher key than the version you approved, so it does not run.`
      */
    ["com.affine.plugins.publisher.changed"](): string;
    /**
      * `It is not signed, although the version you approved was, so it does not run.`
      */
    ["com.affine.plugins.publisher.unsigned"](): string;
    /**
      * `This device cannot check its publisher signature, although it checked the version you approved, so it does not run.`
      */
    ["com.affine.plugins.publisher.unchecked"](): string;
    /**
      * `Signed. AFFiNE remembers this key and stops updates that are not signed with it. The key does not tell who the publisher is.`
      */
    ["com.affine.plugins.publisher.first"](): string;
    /**
      * `Signed with the same key as the version you approved.`
      */
    ["com.affine.plugins.publisher.same"](): string;
    /**
      * `Signed, but this device cannot check signatures.`
      */
    ["com.affine.plugins.publisher.cannot-check"](): string;
    /**
      * `Not signed.`
      */
    ["com.affine.plugins.publisher.not-signed"](): string;
    /**
      * `Publisher key`
      */
    ["com.affine.plugins.publisher.key"](): string;
    /**
      * `Trust the new publisher`
      */
    ["com.affine.plugins.publisher.trust"](): string;
    /**
      * `The new release of {{name}} is not from the publisher that you approved before. Its code can read your notes and the data that {{name}} saved. Continue only if you know why this changed.`
      */
    ["com.affine.plugins.publisher.trust-confirm"](options: {
        readonly name: string;
    }): string;
    /**
      * `Author`
      */
    ["com.affine.plugins.publisher.author"](): string;
    /**
      * `Homepage`
      */
    ["com.affine.plugins.publisher.homepage"](): string;
    /**
      * `Source code`
      */
    ["com.affine.plugins.publisher.repository"](): string;
    /**
      * `License`
      */
    ["com.affine.plugins.publisher.license"](): string;
    /**
      * `Developer mode`
      */
    ["com.affine.plugins.developer.title"](): string;
    /**
      * `Load the plugins that a server on this device publishes, such as hashieh-plugin dev --serve. Each new build then runs without a new approval.`
      */
    ["com.affine.plugins.developer.help"](): string;
    /**
      * `Server address`
      */
    ["com.affine.plugins.developer.address"](): string;
    /**
      * `Enter an http:// address on this device: localhost, 127.0.0.1 or [::1].`
      */
    ["com.affine.plugins.developer.invalid"](): string;
    /**
      * `Connect`
      */
    ["com.affine.plugins.developer.connect"](): string;
    /**
      * `Leave developer mode`
      */
    ["com.affine.plugins.developer.leave"](): string;
    /**
      * `Load plugins from {{origin}}?`
      */
    ["com.affine.plugins.developer.review-title"](options: {
        readonly origin: string;
    }): string;
    /**
      * `Every new build from this address runs without asking, until it wants more access. It replaces the installed plugin with the same ID and can use its saved data, settings and secrets. Leaving developer mode brings the installed version back.`
      */
    ["com.affine.plugins.developer.review-note"](): string;
    /**
      * `Load`
      */
    ["com.affine.plugins.developer.load"](): string;
    /**
      * `Development`
      */
    ["com.affine.plugins.developer.badge"](): string;
    /**
      * `Developer mode: {{names}} from {{origin}}`
      */
    ["com.affine.plugins.developer.banner"](options: Readonly<{
        names: string;
        origin: string;
    }>): string;
    /**
      * `Developer mode: {{origin}} does not answer`
      */
    ["com.affine.plugins.developer.offline"](options: {
        readonly origin: string;
    }): string;
    /**
      * `Could not reach {{origin}}. Is hashieh-plugin dev --serve running? If the browser asked about your local network, allow it.`
      */
    ["com.affine.plugins.developer.unreachable"](options: {
        readonly origin: string;
    }): string;
    /**
      * `Review {{names}} from the developer server: it is new or asks for more access.`
      */
    ["com.affine.plugins.developer.access"](options: {
        readonly names: string;
    }): string;
    /**
      * `Review`
      */
    ["com.affine.plugins.developer.review"](): string;
    /**
      * `Don't ask again`
      */
    ["com.affine.plugins.developer.decline"](): string;
    /**
      * `Back to plugins`
      */
    ["com.affine.plugins.view.back"](): string;
    /**
      * `{{name}} is turned off.`
      */
    ["com.affine.plugins.view.disabled"](options: {
        readonly name: string;
    }): string;
    /**
      * `{{name}} is not running.`
      */
    ["com.affine.plugins.view.failed"](options: {
        readonly name: string;
    }): string;
    /**
      * `Views`
      */
    ["com.affine.plugins.view.list"](): string;
    /**
      * `Opening {{name}}…`
      */
    ["com.affine.plugins.view.loading"](options: {
        readonly name: string;
    }): string;
    /**
      * `{{name}} is not installed here. Install the plugin to open this view.`
      */
    ["com.affine.plugins.view.missing"](options: {
        readonly name: string;
    }): string;
    /**
      * `Plugins are off`
      */
    ["com.affine.plugins.view.off"](): string;
    /**
      * `Reload AFFiNE to open {{name}}.`
      */
    ["com.affine.plugins.view.reload"](options: {
        readonly name: string;
    }): string;
    /**
      * `Open plugin settings`
      */
    ["com.affine.plugins.view.settings"](): string;
    /**
      * `{{name}} does not have this view.`
      */
    ["com.affine.plugins.view.unknown"](options: {
        readonly name: string;
    }): string;
    /**
      * `Discovered`
      */
    ["com.affine.plugins.status.discovered"](): string;
    /**
      * `Loaded`
      */
    ["com.affine.plugins.status.loaded"](): string;
    /**
      * `Ready`
      */
    ["com.affine.plugins.status.configured"](): string;
    /**
      * `Active`
      */
    ["com.affine.plugins.status.active"](): string;
    /**
      * `Failed`
      */
    ["com.affine.plugins.status.failed"](): string;
    /**
      * `Waiting`
      */
    ["com.affine.plugins.status.blocked"](): string;
    /**
      * `Disabled`
      */
    ["com.affine.plugins.status.disabled"](): string;
    /**
      * `Reload required`
      */
    ["com.affine.plugins.status.pending"](): string;
    /**
      * `Click or drag`
      */
    ["com.affine.split-view-drag-handle.tooltip"](): string;
    /**
      * `Split view does not support folders.`
      */
    ["com.affine.split-view-folder-warning.description"](): string;
    /**
      * `Do not show this again`
      */
    ["do-not-show-this-again"](): string;
    /**
      * `New`
      */
    ["com.affine.quicksearch.group.creation"](): string;
    /**
      * `Search locally`
      */
    ["com.affine.quicksearch.search-locally"](): string;
    /**
      * `Search for "{{query}}"`
      */
    ["com.affine.quicksearch.group.searchfor"](options: {
        readonly query: string;
    }): string;
    /**
      * `Search for "{{query}}" (locally)`
      */
    ["com.affine.quicksearch.group.searchfor-locally"](options: {
        readonly query: string;
    }): string;
    /**
      * `Notes removed from this device`
      */
    ["com.affine.removed-notes.title"](): string;
    /**
      * `This browser has removed the notes that AFFiNE keeps on this device. If you did that yourself, reload the page. If not, keep the notes that are open here.`
      */
    ["com.affine.removed-notes.message"](): string;
    /**
      * `Reload`
      */
    ["com.affine.removed-notes.reload"](): string;
    /**
      * `Keep open notes`
      */
    ["com.affine.removed-notes.keep"](): string;
    /**
      * `Your last changes are not saved`
      */
    ["com.affine.unstored-notes.title"](): string;
    /**
      * `This device is not storing them right now, perhaps because it has no room left. They are saved as soon as that works again. Copy what you need before you leave.`
      */
    ["com.affine.unstored-notes.message"](): string;
    /**
      * `If this message stays, quit the browser after that and open it again. A new tab is not enough.`
      */
    ["com.affine.unstored-notes.restart"](): string;
    /**
      * `Reset sync`
      */
    ["com.affine.resetSyncStatus.button"](): string;
    /**
      * `This operation may fix some synchronization issues.`
      */
    ["com.affine.resetSyncStatus.description"](): string;
    /**
      * `Collections`
      */
    ["com.affine.rootAppSidebar.collections"](): string;
    /**
      * `Notifications`
      */
    ["com.affine.rootAppSidebar.notifications"](): string;
    /**
      * `Only doc can be placed on here`
      */
    ["com.affine.rootAppSidebar.doc.link-doc-only"](): string;
    /**
      * `No linked docs`
      */
    ["com.affine.rootAppSidebar.docs.no-subdoc"](): string;
    /**
      * `Loading linked docs...`
      */
    ["com.affine.rootAppSidebar.docs.references-loading"](): string;
    /**
      * `New doc`
      */
    ["com.affine.rootAppSidebar.explorer.collection-add-tooltip"](): string;
    /**
      * `New collection`
      */
    ["com.affine.rootAppSidebar.explorer.collection-section-add-tooltip"](): string;
    /**
      * `New linked doc`
      */
    ["com.affine.rootAppSidebar.explorer.doc-add-tooltip"](): string;
    /**
      * `Copy`
      */
    ["com.affine.rootAppSidebar.explorer.drop-effect.copy"](): string;
    /**
      * `Link`
      */
    ["com.affine.rootAppSidebar.explorer.drop-effect.link"](): string;
    /**
      * `Move`
      */
    ["com.affine.rootAppSidebar.explorer.drop-effect.move"](): string;
    /**
      * `New doc`
      */
    ["com.affine.rootAppSidebar.explorer.fav-section-add-tooltip"](): string;
    /**
      * `New doc`
      */
    ["com.affine.rootAppSidebar.explorer.organize-add-tooltip"](): string;
    /**
      * `New folder`
      */
    ["com.affine.rootAppSidebar.explorer.organize-section-add-tooltip"](): string;
    /**
      * `New doc`
      */
    ["com.affine.rootAppSidebar.explorer.tag-add-tooltip"](): string;
    /**
      * `New tag`
      */
    ["com.affine.rootAppSidebar.explorer.tag-section-add-tooltip"](): string;
    /**
      * `Favorites`
      */
    ["com.affine.rootAppSidebar.favorites"](): string;
    /**
      * `No favorites`
      */
    ["com.affine.rootAppSidebar.favorites.empty"](): string;
    /**
      * `Migration data`
      */
    ["com.affine.rootAppSidebar.migration-data"](): string;
    /**
      * `Empty the old favorites`
      */
    ["com.affine.rootAppSidebar.migration-data.clean-all"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.rootAppSidebar.migration-data.clean-all.cancel"](): string;
    /**
      * `OK`
      */
    ["com.affine.rootAppSidebar.migration-data.clean-all.confirm"](): string;
    /**
      * `The old "Favorites" will be replaced`
      */
    ["com.affine.rootAppSidebar.migration-data.help"](): string;
    /**
      * `Empty the old favorites`
      */
    ["com.affine.rootAppSidebar.migration-data.help.clean-all"](): string;
    /**
      * `OK`
      */
    ["com.affine.rootAppSidebar.migration-data.help.confirm"](): string;
    /**
      * `Organize`
      */
    ["com.affine.rootAppSidebar.organize"](): string;
    /**
      * `Delete`
      */
    ["com.affine.rootAppSidebar.organize.delete"](): string;
    /**
      * `Remove from folder`
      */
    ["com.affine.rootAppSidebar.organize.delete-from-folder"](): string;
    /**
      * `Delete the folder will not delete any docs, tags, or collections.`
      */
    ["com.affine.rootAppSidebar.organize.delete.notify-message"](): string;
    /**
      * `Delete {{name}}`
      */
    ["com.affine.rootAppSidebar.organize.delete.notify-title"](options: {
        readonly name: string;
    }): string;
    /**
      * `No folders`
      */
    ["com.affine.rootAppSidebar.organize.empty"](): string;
    /**
      * `Empty folder`
      */
    ["com.affine.rootAppSidebar.organize.empty-folder"](): string;
    /**
      * `Add pages`
      */
    ["com.affine.rootAppSidebar.organize.empty-folder.add-pages"](): string;
    /**
      * `New folder`
      */
    ["com.affine.rootAppSidebar.organize.empty.new-folders-button"](): string;
    /**
      * `Add to favorites`
      */
    ["com.affine.rootAppSidebar.organize.folder-add-favorite"](): string;
    /**
      * `Remove from favorites`
      */
    ["com.affine.rootAppSidebar.organize.folder-rm-favorite"](): string;
    /**
      * `Add Collections`
      */
    ["com.affine.rootAppSidebar.organize.folder.add-collections"](): string;
    /**
      * `New doc`
      */
    ["com.affine.rootAppSidebar.organize.folder.new-doc"](): string;
    /**
      * `Add docs`
      */
    ["com.affine.rootAppSidebar.organize.folder.add-docs"](): string;
    /**
      * `Add others`
      */
    ["com.affine.rootAppSidebar.organize.folder.add-others"](): string;
    /**
      * `Add tags`
      */
    ["com.affine.rootAppSidebar.organize.folder.add-tags"](): string;
    /**
      * `Create a subfolder`
      */
    ["com.affine.rootAppSidebar.organize.folder.create-subfolder"](): string;
    /**
      * `New folder`
      */
    ["com.affine.rootAppSidebar.organize.new-folders"](): string;
    /**
      * `Only folder can be placed on here`
      */
    ["com.affine.rootAppSidebar.organize.root-folder-only"](): string;
    /**
      * `Add More`
      */
    ["com.affine.rootAppSidebar.organize.add-more"](): string;
    /**
      * `Add Folder`
      */
    ["com.affine.rootAppSidebar.organize.add-folder"](): string;
    /**
      * `New Collection`
      */
    ["com.affine.rootAppSidebar.collection.new"](): string;
    /**
      * `Others`
      */
    ["com.affine.rootAppSidebar.others"](): string;
    /**
      * `Only doc can be placed on here`
      */
    ["com.affine.rootAppSidebar.tag.doc-only"](): string;
    /**
      * `Tags`
      */
    ["com.affine.rootAppSidebar.tags"](): string;
    /**
      * `No tags`
      */
    ["com.affine.rootAppSidebar.tags.empty"](): string;
    /**
      * `New tag`
      */
    ["com.affine.rootAppSidebar.tags.empty.new-tag-button"](): string;
    /**
      * `New tag`
      */
    ["com.affine.rootAppSidebar.tags.new-tag"](): string;
    /**
      * `No docs`
      */
    ["com.affine.rootAppSidebar.tags.no-doc"](): string;
    /**
      * `Drag to resize`
      */
    ["com.affine.rootAppSidebar.resize-handle.tooltip.drag"](): string;
    /**
      * `Click to collapse`
      */
    ["com.affine.rootAppSidebar.resize-handle.tooltip.click"](): string;
    /**
      * `Type here ...`
      */
    ["com.affine.search-tags.placeholder"](): string;
    /**
      * `Empty`
      */
    ["com.affine.selectPage.empty"](): string;
    /**
      * `Selected`
      */
    ["com.affine.selectPage.selected"](): string;
    /**
      * `Add include doc`
      */
    ["com.affine.selectPage.title"](): string;
    /**
      * `Search collections...`
      */
    ["com.affine.selector-collection.search.placeholder"](): string;
    /**
      * `Search tags...`
      */
    ["com.affine.selector-tag.search.placeholder"](): string;
    /**
      * `Notifications`
      */
    ["com.affine.setting.notifications"](): string;
    /**
      * `Notifications`
      */
    ["com.affine.setting.notifications.header.title"](): string;
    /**
      * `Choose the types of updates you want to receive and where to get them.`
      */
    ["com.affine.setting.notifications.header.description"](): string;
    /**
      * `Email notifications`
      */
    ["com.affine.setting.notifications.email.title"](): string;
    /**
      * `Mention`
      */
    ["com.affine.setting.notifications.email.mention.title"](): string;
    /**
      * `You will be notified through email when other members of the workspace @ you.`
      */
    ["com.affine.setting.notifications.email.mention.subtitle"](): string;
    /**
      * `Invites`
      */
    ["com.affine.setting.notifications.email.invites.title"](): string;
    /**
      * `Invitation related messages will be sent through emails.`
      */
    ["com.affine.setting.notifications.email.invites.subtitle"](): string;
    /**
      * `Comments`
      */
    ["com.affine.setting.notifications.email.comments.title"](): string;
    /**
      * `You will be notified through email when other members of the workspace comment on your docs.`
      */
    ["com.affine.setting.notifications.email.comments.subtitle"](): string;
    /**
      * `Account settings`
      */
    ["com.affine.setting.account"](): string;
    /**
      * `Delete your account from {{server}}`
      */
    ["com.affine.setting.account.delete-from-server"](options: {
        readonly server: string;
    }): string;
    /**
      * `Once deleted, your account will no longer be accessible, and all data in your personal space on the server will be permanently deleted.`
      */
    ["com.affine.setting.account.delete.message"](): string;
    /**
      * `Cannot delete account`
      */
    ["com.affine.setting.account.delete.team-warning-title"](): string;
    /**
      * `You’re the owner of a team workspace. To delete your account, please delete the workspace or transfer ownership first.`
      */
    ["com.affine.setting.account.delete.team-warning-description"](): string;
    /**
      * `Delete your account?`
      */
    ["com.affine.setting.account.delete.confirm-title"](): string;
    /**
      * `Confirm your email`
      */
    ["com.affine.setting.account.delete.email-confirm-title"](): string;
    /**
      * `Please type your email to confirm`
      */
    ["com.affine.setting.account.delete.input-placeholder"](): string;
    /**
      * `Delete`
      */
    ["com.affine.setting.account.delete.confirm-button"](): string;
    /**
      * `Account deleted`
      */
    ["com.affine.setting.account.delete.success-title"](): string;
    /**
      * `Your account and server-side data have been deleted.`
      */
    ["com.affine.setting.account.delete.success-description-1"](): string;
    /**
      * `Local data can be deleted by uninstalling app and clearing browser data.`
      */
    ["com.affine.setting.account.delete.success-description-2"](): string;
    /**
      * `Your personal information`
      */
    ["com.affine.setting.account.message"](): string;
    /**
      * `Sync with AFFiNE`
      */
    ["com.affine.setting.sign.message"](): string;
    /**
      * `Securely sign out of your account.`
      */
    ["com.affine.setting.sign.out.message"](): string;
    /**
      * `General`
      */
    ["com.affine.settingSidebar.settings.general"](): string;
    /**
      * `Workspace`
      */
    ["com.affine.settingSidebar.settings.workspace"](): string;
    /**
      * `Settings`
      */
    ["com.affine.settingSidebar.title"](): string;
    /**
      * `Appearance`
      */
    ["com.affine.settings.appearance"](): string;
    /**
      * `Customise the appearance of the client.`
      */
    ["com.affine.settings.appearance.border-style-description"](): string;
    /**
      * `Customise your date style.`
      */
    ["com.affine.settings.appearance.date-format-description"](): string;
    /**
      * `Maximum display of content within a doc.`
      */
    ["com.affine.settings.appearance.full-width-description"](): string;
    /**
      * `Select the language for the interface.`
      */
    ["com.affine.settings.appearance.language-description"](): string;
    /**
      * `By default, the week starts on Sunday.`
      */
    ["com.affine.settings.appearance.start-week-description"](): string;
    /**
      * `Customise appearance of Windows Client.`
      */
    ["com.affine.settings.appearance.window-frame-description"](): string;
    /**
      * `Links`
      */
    ["com.affine.setting.appearance.links"](): string;
    /**
      * `Open AFFiNE links`
      */
    ["com.affine.setting.appearance.open-in-app"](): string;
    /**
      * `You can choose to open the link in the desktop app or directly in the browser.`
      */
    ["com.affine.setting.appearance.open-in-app.hint"](): string;
    /**
      * `Ask me each time`
      */
    ["com.affine.setting.appearance.open-in-app.always-ask"](): string;
    /**
      * `Open links in desktop app`
      */
    ["com.affine.setting.appearance.open-in-app.open-in-desktop-app"](): string;
    /**
      * `Open links in browser`
      */
    ["com.affine.setting.appearance.open-in-app.open-in-web"](): string;
    /**
      * `Open AFFiNE links`
      */
    ["com.affine.setting.appearance.open-in-app.title"](): string;
    /**
      * `Open this doc in AFFiNE app`
      */
    ["com.affine.open-in-app.card.title"](): string;
    /**
      * `Open in app`
      */
    ["com.affine.open-in-app.card.button.open"](): string;
    /**
      * `Dismiss`
      */
    ["com.affine.open-in-app.card.button.dismiss"](): string;
    /**
      * `Remember choice`
      */
    ["com.affine.open-in-app.card.remember"](): string;
    /**
      * `Download desktop app`
      */
    ["com.affine.open-in-app.card.download"](): string;
    /**
      * `If enabled, it will automatically check for new versions at regular intervals.`
      */
    ["com.affine.settings.auto-check-description"](): string;
    /**
      * `If enabled, new versions will be automatically downloaded to the current device.`
      */
    ["com.affine.settings.auto-download-description"](): string;
    /**
      * `Editor`
      */
    ["com.affine.settings.editorSettings"](): string;
    /**
      * `Edgeless`
      */
    ["com.affine.settings.editorSettings.edgeless"](): string;
    /**
      * `Connector`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter"](): string;
    /**
      * `Border style`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.border-style"](): string;
    /**
      * `Border thickness`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.border-thickness"](): string;
    /**
      * `Color`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.color"](): string;
    /**
      * `Connector shape`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.connector-shape"](): string;
    /**
      * `Curve`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.connector-shape.curve"](): string;
    /**
      * `Elbowed`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.connector-shape.elbowed"](): string;
    /**
      * `Straight`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.connector-shape.straight"](): string;
    /**
      * `End endpoint`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.end-endpoint"](): string;
    /**
      * `Start endpoint`
      */
    ["com.affine.settings.editorSettings.edgeless.connecter.start-endpoint"](): string;
    /**
      * `Custom`
      */
    ["com.affine.settings.editorSettings.edgeless.custom"](): string;
    /**
      * `Mind Map`
      */
    ["com.affine.settings.editorSettings.edgeless.mind-map"](): string;
    /**
      * `Layout`
      */
    ["com.affine.settings.editorSettings.edgeless.mind-map.layout"](): string;
    /**
      * `Left`
      */
    ["com.affine.settings.editorSettings.edgeless.mind-map.layout.left"](): string;
    /**
      * `Radial`
      */
    ["com.affine.settings.editorSettings.edgeless.mind-map.layout.radial"](): string;
    /**
      * `Right`
      */
    ["com.affine.settings.editorSettings.edgeless.mind-map.layout.right"](): string;
    /**
      * `Note`
      */
    ["com.affine.settings.editorSettings.edgeless.note"](): string;
    /**
      * `Background`
      */
    ["com.affine.settings.editorSettings.edgeless.note.background"](): string;
    /**
      * `Border style`
      */
    ["com.affine.settings.editorSettings.edgeless.note.border"](): string;
    /**
      * `Border thickness`
      */
    ["com.affine.settings.editorSettings.edgeless.note.border-thickness"](): string;
    /**
      * `Dash`
      */
    ["com.affine.settings.editorSettings.edgeless.note.border.dash"](): string;
    /**
      * `None`
      */
    ["com.affine.settings.editorSettings.edgeless.note.border.none"](): string;
    /**
      * `Solid`
      */
    ["com.affine.settings.editorSettings.edgeless.note.border.solid"](): string;
    /**
      * `Corners`
      */
    ["com.affine.settings.editorSettings.edgeless.note.corners"](): string;
    /**
      * `Shadow style`
      */
    ["com.affine.settings.editorSettings.edgeless.note.shadow"](): string;
    /**
      * `Pen`
      */
    ["com.affine.settings.editorSettings.edgeless.pen"](): string;
    /**
      * `Color`
      */
    ["com.affine.settings.editorSettings.edgeless.pen.color"](): string;
    /**
      * `Thickness`
      */
    ["com.affine.settings.editorSettings.edgeless.pen.thickness"](): string;
    /**
      * `Shape`
      */
    ["com.affine.settings.editorSettings.edgeless.shape"](): string;
    /**
      * `Border color`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.border-color"](): string;
    /**
      * `Border style`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.border-style"](): string;
    /**
      * `Border thickness`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.border-thickness"](): string;
    /**
      * `Diamond`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.diamond"](): string;
    /**
      * `Ellipse`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.ellipse"](): string;
    /**
      * `Fill color`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.fill-color"](): string;
    /**
      * `Flow`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.flow"](): string;
    /**
      * `Font`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.font"](): string;
    /**
      * `Font size`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.font-size"](): string;
    /**
      * `Font style`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.font-style"](): string;
    /**
      * `List`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.list"](): string;
    /**
      * `Rounded Rectangle`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.rounded-rectangle"](): string;
    /**
      * `Square`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.square"](): string;
    /**
      * `Text alignment`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.text-alignment"](): string;
    /**
      * `Text color`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.text-color"](): string;
    /**
      * `Triangle`
      */
    ["com.affine.settings.editorSettings.edgeless.shape.triangle"](): string;
    /**
      * `Frame`
      */
    ["com.affine.settings.editorSettings.edgeless.frame"](): string;
    /**
      * `Background`
      */
    ["com.affine.settings.editorSettings.edgeless.frame.background"](): string;
    /**
      * `Style`
      */
    ["com.affine.settings.editorSettings.edgeless.style"](): string;
    /**
      * `General`
      */
    ["com.affine.settings.editorSettings.edgeless.style.general"](): string;
    /**
      * `Scribbled`
      */
    ["com.affine.settings.editorSettings.edgeless.style.scribbled"](): string;
    /**
      * `Text`
      */
    ["com.affine.settings.editorSettings.edgeless.text"](): string;
    /**
      * `Alignment`
      */
    ["com.affine.settings.editorSettings.edgeless.text.alignment"](): string;
    /**
      * `Center`
      */
    ["com.affine.settings.editorSettings.edgeless.text.alignment.center"](): string;
    /**
      * `Left`
      */
    ["com.affine.settings.editorSettings.edgeless.text.alignment.left"](): string;
    /**
      * `Right`
      */
    ["com.affine.settings.editorSettings.edgeless.text.alignment.right"](): string;
    /**
      * `Text color`
      */
    ["com.affine.settings.editorSettings.edgeless.text.color"](): string;
    /**
      * `Font`
      */
    ["com.affine.settings.editorSettings.edgeless.text.font"](): string;
    /**
      * `Font family`
      */
    ["com.affine.settings.editorSettings.edgeless.text.font-family"](): string;
    /**
      * `Font size`
      */
    ["com.affine.settings.editorSettings.edgeless.text.font-size"](): string;
    /**
      * `Font style`
      */
    ["com.affine.settings.editorSettings.edgeless.text.font-style"](): string;
    /**
      * `Font weight`
      */
    ["com.affine.settings.editorSettings.edgeless.text.font-weight"](): string;
    /**
      * `General`
      */
    ["com.affine.settings.editorSettings.general"](): string;
    /**
      * `Enable the powerful AI assistant, AFFiNE AI.`
      */
    ["com.affine.settings.editorSettings.general.ai.description"](): string;
    /**
      * `Disable AI and Reload`
      */
    ["com.affine.settings.editorSettings.general.ai.disable.confirm"](): string;
    /**
      * `Are you sure you want to disable AI? We value your productivity and our AI can enhance it. Please think again!`
      */
    ["com.affine.settings.editorSettings.general.ai.disable.description"](): string;
    /**
      * `Disable AI?`
      */
    ["com.affine.settings.editorSettings.general.ai.disable.title"](): string;
    /**
      * `Enable AI and Reload`
      */
    ["com.affine.settings.editorSettings.general.ai.enable.confirm"](): string;
    /**
      * `Do you want to enable AI? Our AI assistant is ready to enhance your productivity and provide smart assistance. Let's get started! We need reload page to make this change.`
      */
    ["com.affine.settings.editorSettings.general.ai.enable.description"](): string;
    /**
      * `Enable AI?`
      */
    ["com.affine.settings.editorSettings.general.ai.enable.title"](): string;
    /**
      * `AFFiNE AI`
      */
    ["com.affine.settings.editorSettings.general.ai.title"](): string;
    /**
      * `Set a default programming language.`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.language.description"](): string;
    /**
      * `Code blocks default language`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.language.title"](): string;
    /**
      * `Show line numbers in all code blocks by default.`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.line-numbers.description"](): string;
    /**
      * `Show line numbers in code blocks`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.line-numbers.title"](): string;
    /**
      * `Encapsulate code snippets for better readability.`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.wrap.description"](): string;
    /**
      * `Wrap code in code blocks`
      */
    ["com.affine.settings.editorSettings.general.default-code-block.wrap.title"](): string;
    /**
      * `Default mode for new doc.`
      */
    ["com.affine.settings.editorSettings.general.default-new-doc.description"](): string;
    /**
      * `New doc default mode`
      */
    ["com.affine.settings.editorSettings.general.default-new-doc.title"](): string;
    /**
      * `Auto-title new docs with current date`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.title"](): string;
    /**
      * `Automatically title blank new docs with today's date.`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.description"](): string;
    /**
      * `New doc date format`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.title"](): string;
    /**
      * `Choose the date format used for automatic new doc titles.`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.description"](): string;
    /**
      * `DD-MM-YYYY`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.dd-mm-yyyy"](): string;
    /**
      * `MM-DD-YYYY`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.mm-dd-yyyy"](): string;
    /**
      * `YYYY-MM-DD`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.yyyy-mm-dd"](): string;
    /**
      * `Journal style (localized)`
      */
    ["com.affine.settings.editorSettings.general.auto-date-title.format.journal"](): string;
    /**
      * `Display add icon option`
      */
    ["com.affine.settings.editorSettings.general.add-icon-option.title"](): string;
    /**
      * `Show or hide the add icon option for docs without an icon.`
      */
    ["com.affine.settings.editorSettings.general.add-icon-option.description"](): string;
    /**
      * `Customize your text experience.`
      */
    ["com.affine.settings.editorSettings.general.font-family.custom.description"](): string;
    /**
      * `Custom font family`
      */
    ["com.affine.settings.editorSettings.general.font-family.custom.title"](): string;
    /**
      * `Choose your editor's font family.`
      */
    ["com.affine.settings.editorSettings.general.font-family.description"](): string;
    /**
      * `Font family`
      */
    ["com.affine.settings.editorSettings.general.font-family.title"](): string;
    /**
      * `Adjust the base font size for better readability.`
      */
    ["com.affine.settings.editorSettings.general.font-size.description"](): string;
    /**
      * `Font size`
      */
    ["com.affine.settings.editorSettings.general.font-size.title"](): string;
    /**
      * `Automatically detect and correct spelling errors.`
      */
    ["com.affine.settings.editorSettings.general.spell-check.description"](): string;
    /**
      * `Spell check`
      */
    ["com.affine.settings.editorSettings.general.spell-check.title"](): string;
    /**
      * `Page`
      */
    ["com.affine.settings.editorSettings.page"](): string;
    /**
      * `Middle click paste`
      */
    ["com.affine.settings.editorSettings.general.middle-click-paste.title"](): string;
    /**
      * `Enable default middle click paste behavior on Linux.`
      */
    ["com.affine.settings.editorSettings.general.middle-click-paste.description"](): string;
    /**
      * `Display bi-directional links on the doc.`
      */
    ["com.affine.settings.editorSettings.page.display-bi-link.description"](): string;
    /**
      * `Display bi-directional links`
      */
    ["com.affine.settings.editorSettings.page.display-bi-link.title"](): string;
    /**
      * `Display document information on the doc.`
      */
    ["com.affine.settings.editorSettings.page.display-doc-info.description"](): string;
    /**
      * `Display doc info`
      */
    ["com.affine.settings.editorSettings.page.display-doc-info.title"](): string;
    /**
      * `Maximise display of content within a page.`
      */
    ["com.affine.settings.editorSettings.page.full-width.description"](): string;
    /**
      * `Full width layout`
      */
    ["com.affine.settings.editorSettings.page.full-width.title"](): string;
    /**
      * `Default page width`
      */
    ["com.affine.settings.editorSettings.page.default-page-width.title"](): string;
    /**
      * `Set default width for new pages, individual pages can override.`
      */
    ["com.affine.settings.editorSettings.page.default-page-width.description"](): string;
    /**
      * `Standard`
      */
    ["com.affine.settings.editorSettings.page.default-page-width.standard"](): string;
    /**
      * `Full width`
      */
    ["com.affine.settings.editorSettings.page.default-page-width.full-width"](): string;
    /**
      * `Set edgeless default color scheme.`
      */
    ["com.affine.settings.editorSettings.page.edgeless-default-theme.description"](): string;
    /**
      * `Edgeless default theme`
      */
    ["com.affine.settings.editorSettings.page.edgeless-default-theme.title"](): string;
    /**
      * `Specified by current color mode`
      */
    ["com.affine.settings.editorSettings.page.edgeless-default-theme.specified"](): string;
    /**
      * `Scroll wheel zoom`
      */
    ["com.affine.settings.editorSettings.page.edgeless-scroll-wheel-zoom.title"](): string;
    /**
      * `Use the scroll wheel to zoom in and out.`
      */
    ["com.affine.settings.editorSettings.page.edgeless-scroll-wheel-zoom.description"](): string;
    /**
      * `Preferences`
      */
    ["com.affine.settings.editorSettings.preferences"](): string;
    /**
      * `You can export the entire preferences data for backup, and the exported data can be re-imported.`
      */
    ["com.affine.settings.editorSettings.preferences.export.description"](): string;
    /**
      * `Export Settings`
      */
    ["com.affine.settings.editorSettings.preferences.export.title"](): string;
    /**
      * `You can import previously exported preferences data for restoration.`
      */
    ["com.affine.settings.editorSettings.preferences.import.description"](): string;
    /**
      * `Import Settings`
      */
    ["com.affine.settings.editorSettings.preferences.import.title"](): string;
    /**
      * `Configure your own editor`
      */
    ["com.affine.settings.editorSettings.subtitle"](): string;
    /**
      * `Editor settings`
      */
    ["com.affine.settings.editorSettings.title"](): string;
    /**
      * `Ask me every time`
      */
    ["com.affine.settings.editorSettings.ask-me-every-time"](): string;
    /**
      * `Email`
      */
    ["com.affine.settings.email"](): string;
    /**
      * `Change email`
      */
    ["com.affine.settings.email.action"](): string;
    /**
      * `Change email`
      */
    ["com.affine.settings.email.action.change"](): string;
    /**
      * `Verify email`
      */
    ["com.affine.settings.email.action.verify"](): string;
    /**
      * `Enable AFFiNE Sync to collaborate with others`
      */
    ["com.affine.settings.member-tooltip"](): string;
    /**
      * `Loading member list...`
      */
    ["com.affine.settings.member.loading"](): string;
    /**
      * `Noise background on the sidebar`
      */
    ["com.affine.settings.noise-style"](): string;
    /**
      * `Use background noise effect on the sidebar.`
      */
    ["com.affine.settings.noise-style-description"](): string;
    /**
      * `Password`
      */
    ["com.affine.settings.password"](): string;
    /**
      * `Change password`
      */
    ["com.affine.settings.password.action.change"](): string;
    /**
      * `Set password`
      */
    ["com.affine.settings.password.action.set"](): string;
    /**
      * `Set a password to sign in to your account`
      */
    ["com.affine.settings.password.message"](): string;
    /**
      * `My profile`
      */
    ["com.affine.settings.profile"](): string;
    /**
      * `Your account profile will be displayed to everyone.`
      */
    ["com.affine.settings.profile.message"](): string;
    /**
      * `Display name`
      */
    ["com.affine.settings.profile.name"](): string;
    /**
      * `Input account name`
      */
    ["com.affine.settings.profile.placeholder"](): string;
    /**
      * `Remove workspace`
      */
    ["com.affine.settings.remove-workspace"](): string;
    /**
      * `Remove workspace from this device and optionally delete all data.`
      */
    ["com.affine.settings.remove-workspace-description"](): string;
    /**
      * `Sign in / Sign up`
      */
    ["com.affine.settings.sign"](): string;
    /**
      * `Need more customization options? Tell us in the community.`
      */
    ["com.affine.settings.suggestion"](): string;
    /**
      * `Translucent UI on the sidebar`
      */
    ["com.affine.settings.translucent-style"](): string;
    /**
      * `Use transparency effect on the sidebar.`
      */
    ["com.affine.settings.translucent-style-description"](): string;
    /**
      * `Meetings`
      */
    ["com.affine.settings.meetings"](): string;
    /**
      * `Beyond Recording
    Your AI Meeting Assistant is Here`
      */
    ["com.affine.settings.meetings.setting.welcome"](): string;
    /**
      * `Native Audio Capture, No Bots Required - Direct from Your Mac to Meeting Intelligence.`
      */
    ["com.affine.settings.meetings.setting.prompt"](): string;
    /**
      * `Learn more`
      */
    ["com.affine.settings.meetings.setting.welcome.learn-more"](): string;
    /**
      * `Enable meeting notes`
      */
    ["com.affine.settings.meetings.enable.title"](): string;
    /**
      * `Meeting recording`
      */
    ["com.affine.settings.meetings.record.header"](): string;
    /**
      * `When meeting starts`
      */
    ["com.affine.settings.meetings.record.recording-mode"](): string;
    /**
      * `Choose the behavior when the meeting starts.`
      */
    ["com.affine.settings.meetings.record.recording-mode.description"](): string;
    /**
      * `Open saved recordings`
      */
    ["com.affine.settings.meetings.record.open-saved-file"](): string;
    /**
      * `Open the locally stored recording files.`
      */
    ["com.affine.settings.meetings.record.open-saved-file.description"](): string;
    /**
      * `Transcription with AI`
      */
    ["com.affine.settings.meetings.transcription.header"](): string;
    /**
      * `AI auto summary`
      */
    ["com.affine.settings.meetings.transcription.auto-summary"](): string;
    /**
      * `Automatically generate a summary of the meeting notes.`
      */
    ["com.affine.settings.meetings.transcription.auto-summary.description"](): string;
    /**
      * `AI auto todo list`
      */
    ["com.affine.settings.meetings.transcription.auto-todo"](): string;
    /**
      * `Automatically generate a todo list of the meeting notes.`
      */
    ["com.affine.settings.meetings.transcription.auto-todo.description"](): string;
    /**
      * `Privacy & Security`
      */
    ["com.affine.settings.meetings.privacy.header"](): string;
    /**
      * `Screen & System audio recording`
      */
    ["com.affine.settings.meetings.privacy.screen-system-audio-recording"](): string;
    /**
      * `The Meeting feature requires permission to be used.`
      */
    ["com.affine.settings.meetings.privacy.screen-system-audio-recording.description"](): string;
    /**
      * `Click to allow`
      */
    ["com.affine.settings.meetings.privacy.screen-system-audio-recording.permission-setting"](): string;
    /**
      * `Microphone`
      */
    ["com.affine.settings.meetings.privacy.microphone"](): string;
    /**
      * `The Meeting feature requires permission to be used.`
      */
    ["com.affine.settings.meetings.privacy.microphone.description"](): string;
    /**
      * `Click to allow`
      */
    ["com.affine.settings.meetings.privacy.microphone.permission-setting"](): string;
    /**
      * `Permission issues`
      */
    ["com.affine.settings.meetings.privacy.issues"](): string;
    /**
      * `Permissions are granted but the status isn't updated? Restart the app to refresh permissions.`
      */
    ["com.affine.settings.meetings.privacy.issues.description"](): string;
    /**
      * `Restart App`
      */
    ["com.affine.settings.meetings.privacy.issues.restart"](): string;
    /**
      * `Do nothing`
      */
    ["com.affine.settings.meetings.record.recording-mode.none"](): string;
    /**
      * `Auto start recording`
      */
    ["com.affine.settings.meetings.record.recording-mode.auto-start"](): string;
    /**
      * `Show a recording prompt`
      */
    ["com.affine.settings.meetings.record.recording-mode.prompt"](): string;
    /**
      * `Screen & System Audio Recording`
      */
    ["com.affine.settings.meetings.record.permission-modal.title"](): string;
    /**
      * `AFFiNE will generate meeting notes by recording your meetings. Authorization to "Screen & System Audio Recording" is necessary.`
      */
    ["com.affine.settings.meetings.record.permission-modal.description"](): string;
    /**
      * `Save meeting's recording block to`
      */
    ["com.affine.settings.meetings.record.save-mode"](): string;
    /**
      * `Open System Settings`
      */
    ["com.affine.settings.meetings.record.permission-modal.open-setting"](): string;
    /**
      * `Workspace`
      */
    ["com.affine.settings.workspace"](): string;
    /**
      * `You can view current workspace's information here.`
      */
    ["com.affine.settings.workspace.description"](): string;
    /**
      * `AI BYOK (Beta)`
      */
    ["com.affine.settings.workspace.byok.title"](): string;
    /**
      * `Loading provider keys.`
      */
    ["com.affine.settings.workspace.byok.loading"](): string;
    /**
      * `Use your own provider keys for this workspace.`
      */
    ["com.affine.settings.workspace.byok.subtitle"](): string;
    /**
      * `Use workspace provider keys before AFFiNE AI plan routes.`
      */
    ["com.affine.settings.workspace.byok.header"](): string;
    /**
      * `BYOK requires Pro, Team, or Believer`
      */
    ["com.affine.settings.workspace.byok.locked.title"](): string;
    /**
      * `Upgrade this workspace to add provider keys and route AFFiNE AI through your own OpenAI, Anthropic, Gemini, or FAL account.`
      */
    ["com.affine.settings.workspace.byok.locked.description"](): string;
    /**
      * `Provider keys`
      */
    ["com.affine.settings.workspace.byok.keys.title"](): string;
    /**
      * `List order controls fallback within each storage group.`
      */
    ["com.affine.settings.workspace.byok.keys.description"](): string;
    /**
      * `No provider keys`
      */
    ["com.affine.settings.workspace.byok.empty.title"](): string;
    /**
      * `Add a key to create the first route for this workspace. Provider rows are not shown until a key exists.`
      */
    ["com.affine.settings.workspace.byok.empty.description"](): string;
    /**
      * `Local`
      */
    ["com.affine.settings.workspace.byok.storage.local"](): string;
    /**
      * `Server`
      */
    ["com.affine.settings.workspace.byok.storage.server"](): string;
    /**
      * `Available to workspace members.`
      */
    ["com.affine.settings.workspace.byok.storage.server.description"](): string;
    /**
      * `Kept in this desktop device’s secure storage.`
      */
    ["com.affine.settings.workspace.byok.storage.local.description"](): string;
    /**
      * `Available in the AFFiNE desktop app.`
      */
    ["com.affine.settings.workspace.byok.storage.local.desktop-only"](): string;
    /**
      * `Secure local storage is not available on this device.`
      */
    ["com.affine.settings.workspace.byok.storage.local.unavailable"](): string;
    /**
      * `Testing sends this key to the workspace server for this request only; it is not stored there.`
      */
    ["com.affine.settings.workspace.byok.storage.local.test-disclosure"](): string;
    /**
      * `Disabled after failure`
      */
    ["com.affine.settings.workspace.byok.status.disabled-after-failure"](): string;
    /**
      * `Key verified`
      */
    ["com.affine.settings.workspace.byok.status.key-verified"](): string;
    /**
      * `Text`
      */
    ["com.affine.settings.workspace.byok.capability.text"](): string;
    /**
      * `Image input`
      */
    ["com.affine.settings.workspace.byok.capability.image-input"](): string;
    /**
      * `Actions`
      */
    ["com.affine.settings.workspace.byok.capability.actions"](): string;
    /**
      * `Image generate`
      */
    ["com.affine.settings.workspace.byok.capability.image-generate"](): string;
    /**
      * `Transcript`
      */
    ["com.affine.settings.workspace.byok.capability.transcript"](): string;
    /**
      * `Indexing`
      */
    ["com.affine.settings.workspace.byok.capability.indexing"](): string;
    /**
      * `failed {{date}}`
      */
    ["com.affine.settings.workspace.byok.row.activity.failed"](options: {
        readonly date: string;
    }): string;
    /**
      * `not used yet`
      */
    ["com.affine.settings.workspace.byok.row.activity.unused"](): string;
    /**
      * `Feature coverage`
      */
    ["com.affine.settings.workspace.byok.coverage.title"](): string;
    /**
      * `Writing and chat`
      */
    ["com.affine.settings.workspace.byok.feature.chat.title"](): string;
    /**
      * `Covered when an OpenAI, Anthropic, or Gemini BYOK key exists.`
      */
    ["com.affine.settings.workspace.byok.feature.chat.fallback"](): string;
    /**
      * `Actions and structured output`
      */
    ["com.affine.settings.workspace.byok.feature.action.title"](): string;
    /**
      * `Covered when an OpenAI or Gemini BYOK key exists.`
      */
    ["com.affine.settings.workspace.byok.feature.action.fallback"](): string;
    /**
      * `Image generation`
      */
    ["com.affine.settings.workspace.byok.feature.image.title"](): string;
    /**
      * `Covered when an OpenAI, Gemini, or FAL BYOK key exists.`
      */
    ["com.affine.settings.workspace.byok.feature.image.fallback"](): string;
    /**
      * `Transcript`
      */
    ["com.affine.settings.workspace.byok.feature.transcript.title"](): string;
    /**
      * `Covered when a server Gemini BYOK key exists.`
      */
    ["com.affine.settings.workspace.byok.feature.transcript.fallback"](): string;
    /**
      * `Workspace indexing`
      */
    ["com.affine.settings.workspace.byok.feature.workspace-indexing.title"](): string;
    /**
      * `Covered when a server Gemini BYOK key exists.`
      */
    ["com.affine.settings.workspace.byok.feature.workspace-indexing.fallback"](): string;
    /**
      * `Transcript and workspace indexing require a server Gemini BYOK key or AFFiNE AI plan fallback.`
      */
    ["com.affine.settings.workspace.byok.warning.transcript"](): string;
    /**
      * `Workspace indexing requires a server Gemini BYOK key or AFFiNE AI plan fallback.`
      */
    ["com.affine.settings.workspace.byok.warning.workspace-indexing"](): string;
    /**
      * `BYOK usage`
      */
    ["com.affine.settings.workspace.byok.usage.title"](): string;
    /**
      * `Last 30 days`
      */
    ["com.affine.settings.workspace.byok.usage.period"](): string;
    /**
      * `{{count}} tokens`
      */
    ["com.affine.settings.workspace.byok.usage.tokens"](options: {
        readonly count: string;
    }): string;
    /**
      * `Connect AI provider`
      */
    ["com.affine.settings.workspace.byok.modal.connect-title"](): string;
    /**
      * `Manage provider`
      */
    ["com.affine.settings.workspace.byok.modal.manage-title"](): string;
    /**
      * `Choose where the key is stored, then select the models AFFiNE may use.`
      */
    ["com.affine.settings.workspace.byok.modal.connect-description"](): string;
    /**
      * `Add models`
      */
    ["com.affine.settings.workspace.byok.modal.add-model-title"](): string;
    /**
      * `Add custom model`
      */
    ["com.affine.settings.workspace.byok.modal.add-custom-model-title"](): string;
    /**
      * `Edit model`
      */
    ["com.affine.settings.workspace.byok.modal.edit-model-title"](): string;
    /**
      * `Choose one or more models this key may use.`
      */
    ["com.affine.settings.workspace.byok.modal.catalog-model-description"](): string;
    /**
      * `Enter the endpoint model ID and choose its uses.`
      */
    ["com.affine.settings.workspace.byok.modal.custom-model-description"](): string;
    /**
      * `Connection`
      */
    ["com.affine.settings.workspace.byok.section.connection"](): string;
    /**
      * `Models`
      */
    ["com.affine.settings.workspace.byok.section.models"](): string;
    /**
      * `Advanced details`
      */
    ["com.affine.settings.workspace.byok.section.advanced"](): string;
    /**
      * `Models this key may use.`
      */
    ["com.affine.settings.workspace.byok.models.description.selected"](): string;
    /**
      * `Among compatible models, enabled models are tried from top to bottom.`
      */
    ["com.affine.settings.workspace.byok.models.description.order"](): string;
    /**
      * `No models added yet.`
      */
    ["com.affine.settings.workspace.byok.models.empty"](): string;
    /**
      * `All available models have been added.`
      */
    ["com.affine.settings.workspace.byok.models.all-added"](): string;
    /**
      * `No matching models.`
      */
    ["com.affine.settings.workspace.byok.models.no-search-results"](): string;
    /**
      * `Provider`
      */
    ["com.affine.settings.workspace.byok.field.provider"](): string;
    /**
      * `Key name`
      */
    ["com.affine.settings.workspace.byok.field.key-name"](): string;
    /**
      * `Description`
      */
    ["com.affine.settings.workspace.byok.field.description"](): string;
    /**
      * `Provider enabled`
      */
    ["com.affine.settings.workspace.byok.field.provider-enabled"](): string;
    /**
      * `API key`
      */
    ["com.affine.settings.workspace.byok.field.api-key"](): string;
    /**
      * `Endpoint`
      */
    ["com.affine.settings.workspace.byok.field.endpoint"](): string;
    /**
      * `API dialect`
      */
    ["com.affine.settings.workspace.byok.field.dialect"](): string;
    /**
      * `Model ID`
      */
    ["com.affine.settings.workspace.byok.field.model-id"](): string;
    /**
      * `Custom endpoints are disabled by the server administrator. In Self-hosted Admin, enable copilot.byok.allowCustomEndpoint.`
      */
    ["com.affine.settings.workspace.byok.endpoint.custom-disabled"](): string;
    /**
      * `Private network endpoints additionally require the server administrator to enable copilot.byok.allowPrivateEndpoint.`
      */
    ["com.affine.settings.workspace.byok.endpoint.private-disabled"](): string;
    /**
      * `Leave blank to keep the current key`
      */
    ["com.affine.settings.workspace.byok.placeholder.keep-current-key"](): string;
    /**
      * `Model ID`
      */
    ["com.affine.settings.workspace.byok.placeholder.model-id"](): string;
    /**
      * `Search models…`
      */
    ["com.affine.settings.workspace.byok.placeholder.search-models"](): string;
    /**
      * `Select an API dialect`
      */
    ["com.affine.settings.workspace.byok.placeholder.dialect"](): string;
    /**
      * `Use a custom API-compatible endpoint`
      */
    ["com.affine.settings.workspace.byok.endpoint.use-custom"](): string;
    /**
      * `Responses API`
      */
    ["com.affine.settings.workspace.byok.dialect.responses"](): string;
    /**
      * `Chat Completions API`
      */
    ["com.affine.settings.workspace.byok.dialect.chat-completions"](): string;
    /**
      * `Include an image generation request when testing (provider charges may apply)`
      */
    ["com.affine.settings.workspace.byok.probe.include-image"](): string;
    /**
      * `Connection verified`
      */
    ["com.affine.settings.workspace.byok.probe.verified"](): string;
    /**
      * `Connection failed`
      */
    ["com.affine.settings.workspace.byok.probe.failed"](): string;
    /**
      * `Recommended`
      */
    ["com.affine.settings.workspace.byok.model.recommended"](): string;
    /**
      * `This model has already been added.`
      */
    ["com.affine.settings.workspace.byok.model.duplicate-id"](): string;
    /**
      * `Not tested`
      */
    ["com.affine.settings.workspace.byok.model.status.not-tested"](): string;
    /**
      * `Verified`
      */
    ["com.affine.settings.workspace.byok.model.status.verified"](): string;
    /**
      * `Failed`
      */
    ["com.affine.settings.workspace.byok.model.status.failed"](): string;
    /**
      * `Partially verified · {{verified}} of {{total}}`
      */
    ["com.affine.settings.workspace.byok.model.status.partially-verified"](options: Readonly<{
        verified: string;
        total: string;
    }>): string;
    /**
      * `Disabled`
      */
    ["com.affine.settings.workspace.byok.model.status.disabled"](): string;
    /**
      * `Use this model for`
      */
    ["com.affine.settings.workspace.byok.model.use-this-for"](): string;
    /**
      * `Chat & writing`
      */
    ["com.affine.settings.workspace.byok.model.use.chat"](): string;
    /**
      * `Actions`
      */
    ["com.affine.settings.workspace.byok.model.use.actions"](): string;
    /**
      * `Structured output`
      */
    ["com.affine.settings.workspace.byok.model.use.structured"](): string;
    /**
      * `Image understanding`
      */
    ["com.affine.settings.workspace.byok.model.use.vision"](): string;
    /**
      * `Image generation`
      */
    ["com.affine.settings.workspace.byok.model.use.image"](): string;
    /**
      * `Transcription`
      */
    ["com.affine.settings.workspace.byok.model.use.transcript"](): string;
    /**
      * `Workspace indexing`
      */
    ["com.affine.settings.workspace.byok.model.use.embedding"](): string;
    /**
      * `Search reranking`
      */
    ["com.affine.settings.workspace.byok.model.use.rerank"](): string;
    /**
      * `Add key`
      */
    ["com.affine.settings.workspace.byok.action.add-key"](): string;
    /**
      * `Test connection`
      */
    ["com.affine.settings.workspace.byok.action.test-connection"](): string;
    /**
      * `Test`
      */
    ["com.affine.settings.workspace.byok.action.test"](): string;
    /**
      * `Testing…`
      */
    ["com.affine.settings.workspace.byok.action.testing"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.settings.workspace.byok.action.cancel"](): string;
    /**
      * `Connect`
      */
    ["com.affine.settings.workspace.byok.action.connect"](): string;
    /**
      * `Connecting…`
      */
    ["com.affine.settings.workspace.byok.action.connecting"](): string;
    /**
      * `Save changes`
      */
    ["com.affine.settings.workspace.byok.action.save-changes"](): string;
    /**
      * `Add model`
      */
    ["com.affine.settings.workspace.byok.action.add-model"](): string;
    /**
      * `Add {{count}} models`
      */
    ["com.affine.settings.workspace.byok.action.add-selected-models"](options: {
        readonly count: string;
    }): string;
    /**
      * `Save model`
      */
    ["com.affine.settings.workspace.byok.action.save-model"](): string;
    /**
      * `Enable {{model}}`
      */
    ["com.affine.settings.workspace.byok.action.enable-model"](options: {
        readonly model: string;
    }): string;
    /**
      * `Disable {{model}}`
      */
    ["com.affine.settings.workspace.byok.action.disable-model"](options: {
        readonly model: string;
    }): string;
    /**
      * `Options for {{model}}`
      */
    ["com.affine.settings.workspace.byok.action.model-options"](options: {
        readonly model: string;
    }): string;
    /**
      * `Move up`
      */
    ["com.affine.settings.workspace.byok.action.move-up"](): string;
    /**
      * `Move down`
      */
    ["com.affine.settings.workspace.byok.action.move-down"](): string;
    /**
      * `Remove`
      */
    ["com.affine.settings.workspace.byok.action.remove"](): string;
    /**
      * `Clear all BYOK keys`
      */
    ["com.affine.settings.workspace.byok.action.clear-all"](): string;
    /**
      * `Reorder`
      */
    ["com.affine.settings.workspace.byok.action.reorder"](): string;
    /**
      * `Edit`
      */
    ["com.affine.settings.workspace.byok.action.edit"](): string;
    /**
      * `Delete`
      */
    ["com.affine.settings.workspace.byok.action.delete"](): string;
    /**
      * `Key test failed`
      */
    ["com.affine.settings.workspace.byok.notify.test-failed.title"](): string;
    /**
      * `Local key not saved`
      */
    ["com.affine.settings.workspace.byok.notify.local-save-failed.title"](): string;
    /**
      * `Secure device storage is unavailable.`
      */
    ["com.affine.settings.workspace.byok.notify.local-save-failed.message"](): string;
    /**
      * `BYOK settings not loaded`
      */
    ["com.affine.settings.workspace.byok.notify.load-failed.title"](): string;
    /**
      * `BYOK key not saved`
      */
    ["com.affine.settings.workspace.byok.notify.save-failed.title"](): string;
    /**
      * `BYOK key not deleted`
      */
    ["com.affine.settings.workspace.byok.notify.delete-failed.title"](): string;
    /**
      * `BYOK keys not reordered`
      */
    ["com.affine.settings.workspace.byok.notify.reorder-failed.title"](): string;
    /**
      * `BYOK keys not cleared`
      */
    ["com.affine.settings.workspace.byok.notify.clear-failed.title"](): string;
    /**
      * `BYOK settings changed`
      */
    ["com.affine.settings.workspace.byok.notify.reload-required.title"](): string;
    /**
      * `Reload the settings and try again.`
      */
    ["com.affine.settings.workspace.byok.notify.reload-required.message"](): string;
    /**
      * `Please try again.`
      */
    ["com.affine.settings.workspace.byok.notify.operation-failed.message"](): string;
    /**
      * `Cannot reorder across storage`
      */
    ["com.affine.settings.workspace.byok.notify.cross-storage-reorder.title"](): string;
    /**
      * `Local keys and server keys keep separate fallback order.`
      */
    ["com.affine.settings.workspace.byok.notify.cross-storage-reorder.message"](): string;
    /**
      * `Experimental features`
      */
    ["com.affine.settings.workspace.experimental-features"](): string;
    /**
      * `Get started`
      */
    ["com.affine.settings.workspace.experimental-features.get-started"](): string;
    /**
      * `Experimental features`
      */
    ["com.affine.settings.workspace.experimental-features.header.plugins"](): string;
    /**
      * `Some features available for early access`
      */
    ["com.affine.settings.workspace.experimental-features.header.subtitle"](): string;
    /**
      * `I am aware of the risks, and I am willing to continue to use it.`
      */
    ["com.affine.settings.workspace.experimental-features.prompt-disclaimer"](): string;
    /**
      * `Do you want to use the plugin system that is in an experimental stage?`
      */
    ["com.affine.settings.workspace.experimental-features.prompt-header"](): string;
    /**
      * `You are about to enable an experimental feature. This feature is still in development and may contain errors or behave unpredictably. Please proceed with caution and at your own risk.`
      */
    ["com.affine.settings.workspace.experimental-features.prompt-warning"](): string;
    /**
      * `WARNING MESSAGE`
      */
    ["com.affine.settings.workspace.experimental-features.prompt-warning-title"](): string;
    /**
      * `Enable AI`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai.name"](): string;
    /**
      * `Enable or disable ALL AI features.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai.description"](): string;
    /**
      * `Enable AI Network Search`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-network-search.name"](): string;
    /**
      * `Enable or disable AI Network Search feature.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-network-search.description"](): string;
    /**
      * `Enable AI Model Switch`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-model-switch.name"](): string;
    /**
      * `Enable or disable AI model switch feature.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-model-switch.description"](): string;
    /**
      * `Enable AI Playground`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-playground.name"](): string;
    /**
      * `Enable or disable AI playground feature.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-playground.description"](): string;
    /**
      * `Database Full Width`
      */
    ["com.affine.settings.workspace.experimental-features.enable-database-full-width.name"](): string;
    /**
      * `The database will be displayed in full-width mode.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-database-full-width.description"](): string;
    /**
      * `Database Attachment Note`
      */
    ["com.affine.settings.workspace.experimental-features.enable-database-attachment-note.name"](): string;
    /**
      * `Allows adding notes to database attachments.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-database-attachment-note.description"](): string;
    /**
      * `Todo Block Query`
      */
    ["com.affine.settings.workspace.experimental-features.enable-block-query.name"](): string;
    /**
      * `Enables querying of todo blocks.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-block-query.description"](): string;
    /**
      * `Synced Doc Block`
      */
    ["com.affine.settings.workspace.experimental-features.enable-synced-doc-block.name"](): string;
    /**
      * `Enables syncing of doc blocks.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-synced-doc-block.description"](): string;
    /**
      * `Edgeless Text`
      */
    ["com.affine.settings.workspace.experimental-features.enable-edgeless-text.name"](): string;
    /**
      * `Enables edgeless text blocks.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-edgeless-text.description"](): string;
    /**
      * `Color Picker`
      */
    ["com.affine.settings.workspace.experimental-features.enable-color-picker.name"](): string;
    /**
      * `Enables color picker blocks.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-color-picker.description"](): string;
    /**
      * `AI Chat Block`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-chat-block.name"](): string;
    /**
      * `Enables AI chat blocks.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-chat-block.description"](): string;
    /**
      * `AI Onboarding`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-onboarding.name"](): string;
    /**
      * `Enables AI onboarding.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-onboarding.description"](): string;
    /**
      * `Mind Map Import`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mind-map-import.name"](): string;
    /**
      * `Enables mind map import.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mind-map-import.description"](): string;
    /**
      * `Block Meta`
      */
    ["com.affine.settings.workspace.experimental-features.enable-block-meta.name"](): string;
    /**
      * `Once enabled, all blocks will have created time, updated time, created by and updated by.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-block-meta.description"](): string;
    /**
      * `Callout`
      */
    ["com.affine.settings.workspace.experimental-features.enable-callout.name"](): string;
    /**
      * `Let your words stand out. This also include the callout in the transcription block.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-callout.description"](): string;
    /**
      * `Embed Iframe Block`
      */
    ["com.affine.settings.workspace.experimental-features.enable-embed-iframe-block.name"](): string;
    /**
      * `Enables Embed Iframe Block.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-embed-iframe-block.description"](): string;
    /**
      * `Emoji Folder Icon`
      */
    ["com.affine.settings.workspace.experimental-features.enable-emoji-folder-icon.name"](): string;
    /**
      * `Once enabled, you can use an emoji as the folder icon. When the first character of the folder name is an emoji, it will be extracted and used as its icon.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-emoji-folder-icon.description"](): string;
    /**
      * `Emoji Doc Icon`
      */
    ["com.affine.settings.workspace.experimental-features.enable-emoji-doc-icon.name"](): string;
    /**
      * `Once enabled, you can use an emoji as the doc icon. When the first character of the doc name is an emoji, it will be extracted and used as its icon.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-emoji-doc-icon.description"](): string;
    /**
      * `Editor Settings`
      */
    ["com.affine.settings.workspace.experimental-features.enable-editor-settings.name"](): string;
    /**
      * `Enables editor settings.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-editor-settings.description"](): string;
    /**
      * `Theme Editor`
      */
    ["com.affine.settings.workspace.experimental-features.enable-theme-editor.name"](): string;
    /**
      * `Enables theme editor.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-theme-editor.description"](): string;
    /**
      * `Allow create local workspace`
      */
    ["com.affine.settings.workspace.experimental-features.enable-local-workspace.name"](): string;
    /**
      * `Allow create local workspace`
      */
    ["com.affine.settings.workspace.experimental-features.enable-local-workspace.description"](): string;
    /**
      * `Advanced block visibility control`
      */
    ["com.affine.settings.workspace.experimental-features.enable-advanced-block-visibility.name"](): string;
    /**
      * `To provide detailed control over which edgeless blocks are visible in page mode.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-advanced-block-visibility.description"](): string;
    /**
      * `Mobile Keyboard Toolbar`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-keyboard-toolbar.name"](): string;
    /**
      * `Enables the mobile keyboard toolbar.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-keyboard-toolbar.description"](): string;
    /**
      * `Mobile Linked Doc Widget`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-linked-doc-menu.name"](): string;
    /**
      * `Enables the mobile linked doc menu.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-linked-doc-menu.description"](): string;
    /**
      * `Enable Snapshot Import Export`
      */
    ["com.affine.settings.workspace.experimental-features.enable-snapshot-import-export.name"](): string;
    /**
      * `Once enabled, users can import and export blocksuite snapshots.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-snapshot-import-export.description"](): string;
    /**
      * `Enable Edgeless Editing`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-edgeless-editing.name"](): string;
    /**
      * `Once enabled, users can edit edgeless canvas.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-mobile-edgeless-editing.description"](): string;
    /**
      * `PDF embed preview`
      */
    ["com.affine.settings.workspace.experimental-features.enable-pdf-embed-preview.name"](): string;
    /**
      * `Once enabled, you can preview PDF in embed view.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-pdf-embed-preview.description"](): string;
    /**
      * `Audio block`
      */
    ["com.affine.settings.workspace.experimental-features.enable-audio-block.name"](): string;
    /**
      * `Audio block allows you to play audio files globally and add notes to them.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-audio-block.description"](): string;
    /**
      * `Meetings`
      */
    ["com.affine.settings.workspace.experimental-features.enable-meetings.name"](): string;
    /**
      * `Meetings allows you to record and transcribe meetings. Don't forget to enable it in AFFiNE settings.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-meetings.description"](): string;
    /**
      * `Editor RTL`
      */
    ["com.affine.settings.workspace.experimental-features.enable-editor-rtl.name"](): string;
    /**
      * `Once enabled, the editor will be displayed in RTL mode.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-editor-rtl.description"](): string;
    /**
      * `Edgeless scribbled style`
      */
    ["com.affine.settings.workspace.experimental-features.enable-edgeless-scribbled-style.name"](): string;
    /**
      * `Once enabled, you can use scribbled style in edgeless mode.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-edgeless-scribbled-style.description"](): string;
    /**
      * `Database block table view virtual scroll`
      */
    ["com.affine.settings.workspace.experimental-features.enable-table-virtual-scroll.name"](): string;
    /**
      * `Once enabled, switch table view to virtual scroll mode in Database Block.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-table-virtual-scroll.description"](): string;
    /**
      * `Code block HTML preview`
      */
    ["com.affine.settings.workspace.experimental-features.enable-code-block-html-preview.name"](): string;
    /**
      * `Once enabled, you can preview HTML in code block.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-code-block-html-preview.description"](): string;
    /**
      * `Adapter Panel`
      */
    ["com.affine.settings.workspace.experimental-features.enable-adapter-panel.name"](): string;
    /**
      * `Once enabled, you can preview adapter export content in the right side bar.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-adapter-panel.description"](): string;
    /**
      * `Send detailed object information to AI`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-send-detailed-object.name"](): string;
    /**
      * `When toggled off, every time you choose "Continue with AI", AI only got a screenshot.`
      */
    ["com.affine.settings.workspace.experimental-features.enable-ai-send-detailed-object.description"](): string;
    /**
      * `Couldn’t save this change. Check workspace access and try again.`
      */
    ["com.affine.settings.workspace.profile-unavailable"](): string;
    /**
      * `The workspace name changed to “{{name}}”. Choose the name to keep.`
      */
    ["com.affine.settings.workspace.profile-conflict"](options: {
        readonly name: string;
    }): string;
    /**
      * `Use new name`
      */
    ["com.affine.settings.workspace.profile-reload"](): string;
    /**
      * `Keep my draft`
      */
    ["com.affine.settings.workspace.profile-keep"](): string;
    /**
      * `Only an owner can edit the workspace avatar and name. Changes will be shown for everyone.`
      */
    ["com.affine.settings.workspace.not-owner"](): string;
    /**
      * `Preference`
      */
    ["com.affine.settings.workspace.preferences"](): string;
    /**
      * `Team's Billing`
      */
    ["com.affine.settings.workspace.billing"](): string;
    /**
      * `Team Workspace`
      */
    ["com.affine.settings.workspace.billing.team-workspace"](): string;
    /**
      * `Your workspace is in a free trail period.`
      */
    ["com.affine.settings.workspace.billing.team-workspace.description.free-trail"](): string;
    /**
      * `Your workspace is billed annually.`
      */
    ["com.affine.settings.workspace.billing.team-workspace.description.billed.annually"](): string;
    /**
      * `Your workspace is billed monthly.`
      */
    ["com.affine.settings.workspace.billing.team-workspace.description.billed.monthly"](): string;
    /**
      * `Your subscription will end on {{date}}`
      */
    ["com.affine.settings.workspace.billing.team-workspace.not-renewed"](options: {
        readonly date: string;
    }): string;
    /**
      * `Next billing date: {{date}}`
      */
    ["com.affine.settings.workspace.billing.team-workspace.next-billing-date"](options: {
        readonly date: string;
    }): string;
    /**
      * `Cancel Plan`
      */
    ["com.affine.settings.workspace.billing.team-workspace.cancel-plan"](): string;
    /**
      * `License`
      */
    ["com.affine.settings.workspace.license"](): string;
    /**
      * `Manage license information and invoices for the self host team workspace.`
      */
    ["com.affine.settings.workspace.license.description"](): string;
    /**
      * `Get teams plan for your self hosted workspace.`
      */
    ["com.affine.settings.workspace.license.benefit.team.title"](): string;
    /**
      * `Need more seats? Best for scalable teams.`
      */
    ["com.affine.settings.workspace.license.benefit.team.subtitle"](): string;
    /**
      * `Everything in Self Hosted FOSS`
      */
    ["com.affine.settings.workspace.license.benefit.team.g1"](): string;
    /**
      * `{{initialQuota}} initial storage + {{quotaPerSeat}} per seat`
      */
    ["com.affine.settings.workspace.license.benefit.team.g2"](options: Readonly<{
        initialQuota: string;
        quotaPerSeat: string;
    }>): string;
    /**
      * `{{quota}} of maximum file size`
      */
    ["com.affine.settings.workspace.license.benefit.team.g3"](options: {
        readonly quota: string;
    }): string;
    /**
      * `Unlimited team members (10+ seats)`
      */
    ["com.affine.settings.workspace.license.benefit.team.g4"](): string;
    /**
      * `Multiple admin roles`
      */
    ["com.affine.settings.workspace.license.benefit.team.g5"](): string;
    /**
      * `Priority customer support`
      */
    ["com.affine.settings.workspace.license.benefit.team.g6"](): string;
    /**
      * `Learn more`
      */
    ["com.affine.settings.workspace.license.learn-more"](): string;
    /**
      * `Selfhosted workspace`
      */
    ["com.affine.settings.workspace.license.self-host"](): string;
    /**
      * `Self-host Team Workspace`
      */
    ["com.affine.settings.workspace.license.self-host-team"](): string;
    /**
      * `This license will expire on {{expirationDate}}, with {{leftDays}} days remaining.`
      */
    ["com.affine.settings.workspace.license.self-host-team.team.description"](options: Readonly<{
        expirationDate: string;
        leftDays: string;
    }>): string;
    /**
      * `Basic version: {{memberCount}} seats. For more, purchase or use activation key.`
      */
    ["com.affine.settings.workspace.license.self-host-team.free.description"](options: {
        readonly memberCount: string;
    }): string;
    /**
      * `Seats`
      */
    ["com.affine.settings.workspace.license.self-host-team.seats"](): string;
    /**
      * `Use purchased key`
      */
    ["com.affine.settings.workspace.license.self-host-team.use-purchased-key"](): string;
    /**
      * `Upload license file`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file"](): string;
    /**
      * `Upload license file locally and verify the license information.`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.description"](): string;
    /**
      * `To purchase a license:`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.tips.title"](): string;
    /**
      * `Workspace id`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.tips.workspace-id"](): string;
    /**
      * `Click to upload`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.click-to-upload"](): string;
    /**
      * `Activation failed`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.failed"](): string;
    /**
      * `Activation Success`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.success.title"](): string;
    /**
      * `License has been successfully applied`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.success.description"](): string;
    /**
      * `If you encounter any issues, contact support@toeverything.info.`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.help"](): string;
    /**
      * `Deactivate`
      */
    ["com.affine.settings.workspace.license.self-host-team.deactivate-license"](): string;
    /**
      * `Replace your license file`
      */
    ["com.affine.settings.workspace.license.self-host-team.replace-license.title"](): string;
    /**
      * `Replace the existing license file with a new, updated version.`
      */
    ["com.affine.settings.workspace.license.self-host-team.replace-license.description"](): string;
    /**
      * `Upload license file`
      */
    ["com.affine.settings.workspace.license.self-host-team.replace-license.upload"](): string;
    /**
      * `Buy more seat`
      */
    ["com.affine.settings.workspace.license.buy-more-seat"](): string;
    /**
      * `Activate License`
      */
    ["com.affine.settings.workspace.license.activate-modal.title"](): string;
    /**
      * `Enter license key to activate this self host workspace.`
      */
    ["com.affine.settings.workspace.license.activate-modal.description"](): string;
    /**
      * `License activated successfully.`
      */
    ["com.affine.settings.workspace.license.activate-success"](): string;
    /**
      * `Confirm deactivation?`
      */
    ["com.affine.settings.workspace.license.deactivate-modal.title"](): string;
    /**
      * `After deactivation, you will need to upload a new license to continue using team feature`
      */
    ["com.affine.settings.workspace.license.deactivate-modal.description-license"](): string;
    /**
      * `Manage Payment`
      */
    ["com.affine.settings.workspace.license.deactivate-modal.manage-payment"](): string;
    /**
      * `License deactivated successfully.`
      */
    ["com.affine.settings.workspace.license.deactivate-success"](): string;
    /**
      * `Local`
      */
    ["com.affine.settings.workspace.state.local"](): string;
    /**
      * `Sync with AFFiNE Cloud`
      */
    ["com.affine.settings.workspace.state.sync-affine-cloud"](): string;
    /**
      * `Self-Hosted Server`
      */
    ["com.affine.settings.workspace.state.self-hosted"](): string;
    /**
      * `Joined Workspace`
      */
    ["com.affine.settings.workspace.state.joined"](): string;
    /**
      * `Available Offline`
      */
    ["com.affine.settings.workspace.state.available-offline"](): string;
    /**
      * `Published to Web`
      */
    ["com.affine.settings.workspace.state.published"](): string;
    /**
      * `Team Workspace`
      */
    ["com.affine.settings.workspace.state.team"](): string;
    /**
      * `Properties`
      */
    ["com.affine.settings.workspace.properties"](): string;
    /**
      * `Add property`
      */
    ["com.affine.settings.workspace.properties.add_property"](): string;
    /**
      * `All`
      */
    ["com.affine.settings.workspace.properties.all"](): string;
    /**
      * `Delete property`
      */
    ["com.affine.settings.workspace.properties.delete-property"](): string;
    /**
      * `Edit property`
      */
    ["com.affine.settings.workspace.properties.edit-property"](): string;
    /**
      * `General properties`
      */
    ["com.affine.settings.workspace.properties.general-properties"](): string;
    /**
      * `Properties`
      */
    ["com.affine.settings.workspace.properties.header.title"](): string;
    /**
      * `In use`
      */
    ["com.affine.settings.workspace.properties.in-use"](): string;
    /**
      * `Readonly properties`
      */
    ["com.affine.settings.workspace.properties.readonly-properties"](): string;
    /**
      * `Required properties`
      */
    ["com.affine.settings.workspace.properties.required-properties"](): string;
    /**
      * `Set as required property`
      */
    ["com.affine.settings.workspace.properties.set-as-required"](): string;
    /**
      * `Unused`
      */
    ["com.affine.settings.workspace.properties.unused"](): string;
    /**
      * `You can view current workspace's storage and files here.`
      */
    ["com.affine.settings.workspace.storage.subtitle"](): string;
    /**
      * `Enable AFFiNE Sync to publish this workspace`
      */
    ["com.affine.settings.workspace.publish-tooltip"](): string;
    /**
      * `Sharing`
      */
    ["com.affine.settings.workspace.sharing.title"](): string;
    /**
      * `Allow URL unfurling by Slack & other social apps, even if a doc is only accessible by workspace members.`
      */
    ["com.affine.settings.workspace.sharing.url-preview.description"](): string;
    /**
      * `Always enable url preview`
      */
    ["com.affine.settings.workspace.sharing.url-preview.title"](): string;
    /**
      * `Control whether pages in this workspace can be shared publicly. Turn off to block new shares and external access for existing shares.`
      */
    ["com.affine.settings.workspace.sharing.workspace-sharing.description"](): string;
    /**
      * `Allow workspace page sharing`
      */
    ["com.affine.settings.workspace.sharing.workspace-sharing.title"](): string;
    /**
      * `AFFiNE AI`
      */
    ["com.affine.settings.workspace.affine-ai.title"](): string;
    /**
      * `Allow AFFiNE AI Assistant`
      */
    ["com.affine.settings.workspace.affine-ai.label"](): string;
    /**
      * `Allow workspace members to use AFFiNE AI features. This setting doesn't affect billing. Workspace members use AFFiNE AI through their personal accounts.`
      */
    ["com.affine.settings.workspace.affine-ai.description"](): string;
    /**
      * `Archived workspaces`
      */
    ["com.affine.settings.workspace.backup"](): string;
    /**
      * `Manage archived local workspace files`
      */
    ["com.affine.settings.workspace.backup.subtitle"](): string;
    /**
      * `No archived workspace files found`
      */
    ["com.affine.settings.workspace.backup.empty"](): string;
    /**
      * `Delete archived workspace`
      */
    ["com.affine.settings.workspace.backup.delete"](): string;
    /**
      * `Are you sure you want to delete this workspace. This action cannot be undone. Make sure you no longer need them before proceeding.`
      */
    ["com.affine.settings.workspace.backup.delete.warning"](): string;
    /**
      * `Workspace backup deleted successfully`
      */
    ["com.affine.settings.workspace.backup.delete.success"](): string;
    /**
      * `Workspace enabled successfully`
      */
    ["com.affine.settings.workspace.backup.import.success"](): string;
    /**
      * `Enable local workspace`
      */
    ["com.affine.settings.workspace.backup.import"](): string;
    /**
      * `Open`
      */
    ["com.affine.settings.workspace.backup.import.success.action"](): string;
    /**
      * `Deleted on {{date}} at {{time}}`
      */
    ["com.affine.settings.workspace.backup.delete-at"](options: Readonly<{
        date: string;
        time: string;
    }>): string;
    /**
      * `Indexer & Embedding`
      */
    ["com.affine.settings.workspace.indexer-embedding.title"](): string;
    /**
      * `Manage AFFiNE indexing and AFFiNE AI Embedding for local content processing`
      */
    ["com.affine.settings.workspace.indexer-embedding.description"](): string;
    /**
      * `Embedding`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.title"](): string;
    /**
      * `Embedding allows AI to retrieve your content. If the indexer uses local settings, it may affect some of the results of the Embedding.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.description"](): string;
    /**
      * `Only the workspace owner can enable Workspace Embedding.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.disabled-tooltip"](): string;
    /**
      * `Select doc`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.select-doc"](): string;
    /**
      * `Upload file`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.upload-file"](): string;
    /**
      * `Workspace Embedding`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.switch.title"](): string;
    /**
      * `AI can call files embedded in the workspace.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.switch.description"](): string;
    /**
      * `Failed to update workspace doc embedding enabled`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.switch.error"](): string;
    /**
      * `Failed to remove attachment from embedding`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.remove-attachment.error"](): string;
    /**
      * `Failed to update ignored docs`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.update-ignored-docs.error"](): string;
    /**
      * `Embedding progress`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.progress.title"](): string;
    /**
      * `Syncing`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.progress.syncing"](): string;
    /**
      * `Synced`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.progress.synced"](): string;
    /**
      * `Loading sync status...`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.progress.loading-sync-status"](): string;
    /**
      * `Ignore Docs`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.ignore-docs.title"](): string;
    /**
      * `The Ignored docs will not be embedded into the current workspace.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.ignore-docs.description"](): string;
    /**
      * `Additional attachments`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.additional-attachments.title"](): string;
    /**
      * `The uploaded file will be embedded in the current workspace.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.additional-attachments.description"](): string;
    /**
      * `Remove the attachment from embedding?`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.additional-attachments.remove-attachment.title"](): string;
    /**
      * `Attachment will be removed. AI will not continue to extract content from this attachment.`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.additional-attachments.remove-attachment.description"](): string;
    /**
      * `Delete File`
      */
    ["com.affine.settings.workspace.indexer-embedding.embedding.additional-attachments.remove-attachment.tooltip"](): string;
    /**
      * `Sharing docs requires AFFiNE Sync.`
      */
    ["com.affine.share-menu.EnableCloudDescription"](): string;
    /**
      * `Share mode`
      */
    ["com.affine.share-menu.ShareMode"](): string;
    /**
      * `Share doc`
      */
    ["com.affine.share-menu.SharePage"](): string;
    /**
      * `General access`
      */
    ["com.affine.share-menu.generalAccess"](): string;
    /**
      * `Share via export`
      */
    ["com.affine.share-menu.ShareViaExport"](): string;
    /**
      * `Download a static copy of your doc to share with others`
      */
    ["com.affine.share-menu.ShareViaExportDescription"](): string;
    /**
      * `Print a paper copy`
      */
    ["com.affine.share-menu.ShareViaPrintDescription"](): string;
    /**
      * `Share with link`
      */
    ["com.affine.share-menu.ShareWithLink"](): string;
    /**
      * `Create a link you can easily share with anyone. The visitors will open your doc in the form od a document`
      */
    ["com.affine.share-menu.ShareWithLinkDescription"](): string;
    /**
      * `Shared doc`
      */
    ["com.affine.share-menu.SharedPage"](): string;
    /**
      * `Copy Link`
      */
    ["com.affine.share-menu.copy"](): string;
    /**
      * `Copy private link`
      */
    ["com.affine.share-menu.copy-private-link"](): string;
    /**
      * `Copy Link to Selected Block`
      */
    ["com.affine.share-menu.copy.block"](): string;
    /**
      * `Copy Link to Edgeless Mode`
      */
    ["com.affine.share-menu.copy.edgeless"](): string;
    /**
      * `Copy Link to Selected Frame`
      */
    ["com.affine.share-menu.copy.frame"](): string;
    /**
      * `Copy Link to Page Mode`
      */
    ["com.affine.share-menu.copy.page"](): string;
    /**
      * `You can share this document with link.`
      */
    ["com.affine.share-menu.create-public-link.notification.success.message"](): string;
    /**
      * `Public link created`
      */
    ["com.affine.share-menu.create-public-link.notification.success.title"](): string;
    /**
      * `Please try again later.`
      */
    ["com.affine.share-menu.disable-publish-link.notification.fail.message"](): string;
    /**
      * `Failed to disable public link`
      */
    ["com.affine.share-menu.disable-publish-link.notification.fail.title"](): string;
    /**
      * `This doc is no longer shared publicly.`
      */
    ["com.affine.share-menu.disable-publish-link.notification.success.message"](): string;
    /**
      * `Public link disabled`
      */
    ["com.affine.share-menu.disable-publish-link.notification.success.title"](): string;
    /**
      * `Manage workspace members`
      */
    ["com.affine.share-menu.navigate.workspace"](): string;
    /**
      * `Anyone with the link`
      */
    ["com.affine.share-menu.option.link.label"](): string;
    /**
      * `No access`
      */
    ["com.affine.share-menu.option.link.no-access"](): string;
    /**
      * `Only workspace members can access this link`
      */
    ["com.affine.share-menu.option.link.no-access.description"](): string;
    /**
      * `Read only`
      */
    ["com.affine.share-menu.option.link.readonly"](): string;
    /**
      * `Anyone can access this link`
      */
    ["com.affine.share-menu.option.link.readonly.description"](): string;
    /**
      * `Sharing for this workspace is turned off. Please contact an admin to enable it.`
      */
    ["com.affine.share-menu.workspace-sharing.disabled.tooltip"](): string;
    /**
      * `Can manage`
      */
    ["com.affine.share-menu.option.permission.can-manage"](): string;
    /**
      * `Can edit`
      */
    ["com.affine.share-menu.option.permission.can-edit"](): string;
    /**
      * `Can read`
      */
    ["com.affine.share-menu.option.permission.can-read"](): string;
    /**
      * `No access`
      */
    ["com.affine.share-menu.option.permission.no-access"](): string;
    /**
      * `Members in workspace`
      */
    ["com.affine.share-menu.option.permission.label"](): string;
    /**
      * `Workspace admins and owner automatically have Can manage permissions.`
      */
    ["com.affine.share-menu.option.permission.tips"](): string;
    /**
      * `Publish to web`
      */
    ["com.affine.share-menu.publish-to-web"](): string;
    /**
      * `Share privately`
      */
    ["com.affine.share-menu.share-privately"](): string;
    /**
      * `Share`
      */
    ["com.affine.share-menu.shareButton"](): string;
    /**
      * `Shared`
      */
    ["com.affine.share-menu.sharedButton"](): string;
    /**
      * `{{member1}} and {{member2}} are in this doc`
      */
    ["com.affine.share-menu.member-management.member-count-2"](options: Readonly<{
        member1: string;
        member2: string;
    }>): string;
    /**
      * `{{member1}}, {{member2}} and {{member3}} are in this doc`
      */
    ["com.affine.share-menu.member-management.member-count-3"](options: Readonly<{
        member1: string;
        member2: string;
        member3: string;
    }>): string;
    /**
      * `{{member1}}, {{member2}} and {{memberCount}} others`
      */
    ["com.affine.share-menu.member-management.member-count-more"](options: Readonly<{
        member1: string;
        member2: string;
        memberCount: string;
    }>): string;
    /**
      * `Remove`
      */
    ["com.affine.share-menu.member-management.remove"](): string;
    /**
      * `Set as owner`
      */
    ["com.affine.share-menu.member-management.set-as-owner"](): string;
    /**
      * `Make this person the owner?`
      */
    ["com.affine.share-menu.member-management.set-as-owner.confirm.title"](): string;
    /**
      * `The new owner will be effective immediately, and you might lose access to this doc if other users remove you, please confirm.`
      */
    ["com.affine.share-menu.member-management.set-as-owner.confirm.description"](): string;
    /**
      * `Permission updated`
      */
    ["com.affine.share-menu.member-management.update-success"](): string;
    /**
      * `Failed to update permission`
      */
    ["com.affine.share-menu.member-management.update-fail"](): string;
    /**
      * `{{memberCount}} collaborators in the doc`
      */
    ["com.affine.share-menu.member-management.header"](options: {
        readonly memberCount: string;
    }): string;
    /**
      * `Add collaborators`
      */
    ["com.affine.share-menu.member-management.add-collaborators"](): string;
    /**
      * `Send invite`
      */
    ["com.affine.share-menu.invite-editor.header"](): string;
    /**
      * `Manage members`
      */
    ["com.affine.share-menu.invite-editor.manage-members"](): string;
    /**
      * `Invite`
      */
    ["com.affine.share-menu.invite-editor.invite"](): string;
    /**
      * `No results found`
      */
    ["com.affine.share-menu.invite-editor.no-found"](): string;
    /**
      * `Invite other members`
      */
    ["com.affine.share-menu.invite-editor.placeholder"](): string;
    /**
      * `Notify via Email`
      */
    ["com.affine.share-menu.invite-editor.sent-email"](): string;
    /**
      * `Permission not available in Free plan`
      */
    ["com.affine.share-menu.paywall.owner.title"](): string;
    /**
      * `Upgrade to Pro or higher to unlock permission settings for this doc.`
      */
    ["com.affine.share-menu.paywall.owner.description"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.share-menu.paywall.owner.confirm"](): string;
    /**
      * `Permission requires a workspace upgrade`
      */
    ["com.affine.share-menu.paywall.member.title"](): string;
    /**
      * `Ask your workspace owner to upgrade to Pro or higher to enable permissions.`
      */
    ["com.affine.share-menu.paywall.member.description"](): string;
    /**
      * `Got it`
      */
    ["com.affine.share-menu.paywall.member.confirm"](): string;
    /**
      * `Built with`
      */
    ["com.affine.share-page.footer.built-with"](): string;
    /**
      * `Create with`
      */
    ["com.affine.share-page.footer.create-with"](): string;
    /**
      * `Empower your sharing with AFFiNE Cloud: One-click doc sharing`
      */
    ["com.affine.share-page.footer.description"](): string;
    /**
      * `Get started for free`
      */
    ["com.affine.share-page.footer.get-started"](): string;
    /**
      * `Use This Template`
      */
    ["com.affine.share-page.header.import-template"](): string;
    /**
      * `Login or Sign Up`
      */
    ["com.affine.share-page.header.login"](): string;
    /**
      * `Present`
      */
    ["com.affine.share-page.header.present"](): string;
    /**
      * `Edgeless`
      */
    ["com.affine.shortcutsTitle.edgeless"](): string;
    /**
      * `General`
      */
    ["com.affine.shortcutsTitle.general"](): string;
    /**
      * `Markdown syntax`
      */
    ["com.affine.shortcutsTitle.markdownSyntax"](): string;
    /**
      * `Page`
      */
    ["com.affine.shortcutsTitle.page"](): string;
    /**
      * `Collapse sidebar`
      */
    ["com.affine.sidebarSwitch.collapse"](): string;
    /**
      * `Expand sidebar`
      */
    ["com.affine.sidebarSwitch.expand"](): string;
    /**
      * `Snapshot Imp. & Exp.`
      */
    ["com.affine.snapshot.import-export.enable"](): string;
    /**
      * `Once enabled you can find the Snapshot Export Import option in the document's More menu.`
      */
    ["com.affine.snapshot.import-export.enable.desc"](): string;
    /**
      * `Maybe later`
      */
    ["com.affine.star-affine.cancel"](): string;
    /**
      * `Star on GitHub`
      */
    ["com.affine.star-affine.confirm"](): string;
    /**
      * `Are you finding our app useful and enjoyable? We'd love your support to keep improving! A great way to help us out is by giving us a star on GitHub. This simple action can make a big difference and helps us continue to deliver the best experience for you.`
      */
    ["com.affine.star-affine.description"](): string;
    /**
      * `Star us on GitHub`
      */
    ["com.affine.star-affine.title"](): string;
    /**
      * `Change plan`
      */
    ["com.affine.storage.change-plan"](): string;
    /**
      * `You have reached the maximum capacity limit for your current account`
      */
    ["com.affine.storage.maximum-tips"](): string;
    /**
      * `Pro users will have unlimited storage capacity during the alpha test period of the team version`
      */
    ["com.affine.storage.maximum-tips.pro"](): string;
    /**
      * `Plan`
      */
    ["com.affine.storage.plan"](): string;
    /**
      * `AFFiNE Sync storage`
      */
    ["com.affine.storage.title"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.storage.upgrade"](): string;
    /**
      * `Space used`
      */
    ["com.affine.storage.used.hint"](): string;
    /**
      * `Syncing`
      */
    ["com.affine.syncing"](): string;
    /**
      * `{{count}} doc`
    
      * - com.affine.tags.count_one: `{{count}} doc`
    
      * - com.affine.tags.count_other: `{{count}} docs`
    
      * - com.affine.tags.count_zero: `{{count}} doc`
      */
    ["com.affine.tags.count"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `{{count}} doc`
      */
    ["com.affine.tags.count_one"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `{{count}} docs`
      */
    ["com.affine.tags.count_other"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `{{count}} doc`
      */
    ["com.affine.tags.count_zero"](options: {
        readonly count: string | number | bigint;
    }): string;
    /**
      * `Type tag name here...`
      */
    ["com.affine.tags.create-tag.placeholder"](): string;
    /**
      * `Tag already exists`
      */
    ["com.affine.tags.create-tag.toast.exist"](): string;
    /**
      * `Tag created`
      */
    ["com.affine.tags.create-tag.toast.success"](): string;
    /**
      * `Tag deleted`
      */
    ["com.affine.tags.delete-tags.toast"](): string;
    /**
      * `Tag updated`
      */
    ["com.affine.tags.edit-tag.toast.success"](): string;
    /**
      * `New tag`
      */
    ["com.affine.tags.empty.new-tag-button"](): string;
    /**
      * `Enable telemetry`
      */
    ["com.affine.telemetry.enable"](): string;
    /**
      * `Telemetry is a feature that allows us to collect data on how you use the app. This data helps us improve the app and provide better features.`
      */
    ["com.affine.telemetry.enable.desc"](): string;
    /**
      * `Dark`
      */
    ["com.affine.themeSettings.dark"](): string;
    /**
      * `Light`
      */
    ["com.affine.themeSettings.light"](): string;
    /**
      * `System`
      */
    ["com.affine.themeSettings.system"](): string;
    /**
      * `Auto`
      */
    ["com.affine.themeSettings.auto"](): string;
    /**
      * `now`
      */
    ["com.affine.time.now"](): string;
    /**
      * `this month`
      */
    ["com.affine.time.this-mouth"](): string;
    /**
      * `this week`
      */
    ["com.affine.time.this-week"](): string;
    /**
      * `this year`
      */
    ["com.affine.time.this-year"](): string;
    /**
      * `today`
      */
    ["com.affine.time.today"](): string;
    /**
      * `Successfully added linked doc`
      */
    ["com.affine.toastMessage.addLinkedPage"](): string;
    /**
      * `Added to favorites`
      */
    ["com.affine.toastMessage.addedFavorites"](): string;
    /**
      * `Edgeless mode`
      */
    ["com.affine.toastMessage.edgelessMode"](): string;
    /**
      * `Moved to trash`
      */
    ["com.affine.toastMessage.movedTrash"](): string;
    /**
      * `Page Mode`
      */
    ["com.affine.toastMessage.pageMode"](): string;
    /**
      * `Default mode has changed`
      */
    ["com.affine.toastMessage.defaultMode.page.title"](): string;
    /**
      * `The default mode for this document has been changed to Page mode`
      */
    ["com.affine.toastMessage.defaultMode.page.message"](): string;
    /**
      * `Default mode has changed`
      */
    ["com.affine.toastMessage.defaultMode.edgeless.title"](): string;
    /**
      * `The default mode for this document has been changed to Edgeless mode`
      */
    ["com.affine.toastMessage.defaultMode.edgeless.message"](): string;
    /**
      * `Permanently deleted`
      */
    ["com.affine.toastMessage.permanentlyDeleted"](): string;
    /**
      * `Removed from favourites`
      */
    ["com.affine.toastMessage.removedFavorites"](): string;
    /**
      * `Successfully renamed`
      */
    ["com.affine.toastMessage.rename"](): string;
    /**
      * `{{title}} restored`
      */
    ["com.affine.toastMessage.restored"](options: {
        readonly title: string;
    }): string;
    /**
      * `Successfully deleted`
      */
    ["com.affine.toastMessage.successfullyDeleted"](): string;
    /**
      * `Today`
      */
    ["com.affine.today"](): string;
    /**
      * `Tomorrow`
      */
    ["com.affine.tomorrow"](): string;
    /**
      * `Last {{weekday}}`
      */
    ["com.affine.last-week"](options: {
        readonly weekday: string;
    }): string;
    /**
      * `Next {{weekday}}`
      */
    ["com.affine.next-week"](options: {
        readonly weekday: string;
    }): string;
    /**
      * `Limited to view-only on mobile.`
      */
    ["com.affine.top-tip.mobile"](): string;
    /**
      * `Delete`
      */
    ["com.affine.trashOperation.delete"](): string;
    /**
      * `Once deleted, you can't undo this action. Do you confirm?`
      */
    ["com.affine.trashOperation.delete.description"](): string;
    /**
      * `Permanently delete`
      */
    ["com.affine.trashOperation.delete.title"](): string;
    /**
      * `Once deleted, you can't undo this action. Do you confirm?`
      */
    ["com.affine.trashOperation.deleteDescription"](): string;
    /**
      * `Delete permanently`
      */
    ["com.affine.trashOperation.deletePermanently"](): string;
    /**
      * `Restore it`
      */
    ["com.affine.trashOperation.restoreIt"](): string;
    /**
      * `Refresh current page`
      */
    ["com.affine.upgrade.button-text.done"](): string;
    /**
      * `Data upgrade error`
      */
    ["com.affine.upgrade.button-text.error"](): string;
    /**
      * `Upgrade workspace data`
      */
    ["com.affine.upgrade.button-text.pending"](): string;
    /**
      * `Upgrading`
      */
    ["com.affine.upgrade.button-text.upgrading"](): string;
    /**
      * `After upgrading the workspace data, please refresh the page to see the changes.`
      */
    ["com.affine.upgrade.tips.done"](): string;
    /**
      * `We encountered some errors while upgrading the workspace data.`
      */
    ["com.affine.upgrade.tips.error"](): string;
    /**
      * `To ensure compatibility with the updated AFFiNE client, please upgrade your data by clicking the "Upgrade workspace data" button below.`
      */
    ["com.affine.upgrade.tips.normal"](): string;
    /**
      * `AI usage`
      */
    ["com.affine.user-info.usage.ai"](): string;
    /**
      * `Sync storage`
      */
    ["com.affine.user-info.usage.cloud"](): string;
    /**
      * `Close`
      */
    ["com.affine.workbench.split-view-menu.close"](): string;
    /**
      * `Full screen`
      */
    ["com.affine.workbench.split-view-menu.full-screen"](): string;
    /**
      * `Solo view`
      */
    ["com.affine.workbench.split-view-menu.keep-this-one"](): string;
    /**
      * `Move left`
      */
    ["com.affine.workbench.split-view-menu.move-left"](): string;
    /**
      * `Move right`
      */
    ["com.affine.workbench.split-view-menu.move-right"](): string;
    /**
      * `Open in split view`
      */
    ["com.affine.workbench.split-view.page-menu-open"](): string;
    /**
      * `Open in new tab`
      */
    ["com.affine.workbench.tab.page-menu-open"](): string;
    /**
      * `You cannot delete the last workspace`
      */
    ["com.affine.workspace.cannot-delete"](): string;
    /**
      * `Synced workspaces`
      */
    ["com.affine.workspace.cloud"](): string;
    /**
      * `Sign out`
      */
    ["com.affine.workspace.cloud.account.logout"](): string;
    /**
      * `Account settings`
      */
    ["com.affine.workspace.cloud.account.settings"](): string;
    /**
      * `Admin panel`
      */
    ["com.affine.workspace.cloud.account.admin"](): string;
    /**
      * `Team owner`
      */
    ["com.affine.workspace.cloud.account.team.owner"](): string;
    /**
      * `Team member`
      */
    ["com.affine.workspace.cloud.account.team.member"](): string;
    /**
      * `Multiple teams`
      */
    ["com.affine.workspace.cloud.account.team.multi"](): string;
    /**
      * `Click to open workspace`
      */
    ["com.affine.workspace.cloud.account.team.tips-1"](): string;
    /**
      * `Click to open workspace list`
      */
    ["com.affine.workspace.cloud.account.team.tips-2"](): string;
    /**
      * `Sign in / Sign up to AFFiNE`
      */
    ["com.affine.workspace.cloud.auth"](): string;
    /**
      * `Sync with AFFiNE`
      */
    ["com.affine.workspace.cloud.description"](): string;
    /**
      * `Join workspace`
      */
    ["com.affine.workspace.cloud.join"](): string;
    /**
      * `AFFiNE Sync`
      */
    ["com.affine.workspace.cloud.sync"](): string;
    /**
      * `Failed to turn on AFFiNE Sync. Please try again.`
      */
    ["com.affine.workspace.enable-cloud.failed"](): string;
    /**
      * `Local workspaces`
      */
    ["com.affine.workspace.local"](): string;
    /**
      * `Import workspace`
      */
    ["com.affine.workspace.local.import"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.workspaceDelete.button.cancel"](): string;
    /**
      * `Delete`
      */
    ["com.affine.workspaceDelete.button.delete"](): string;
    /**
      * `Please type workspace name to confirm`
      */
    ["com.affine.workspaceDelete.placeholder"](): string;
    /**
      * `Delete workspace`
      */
    ["com.affine.workspaceDelete.title"](): string;
    /**
      * `Create workspace`
      */
    ["com.affine.workspaceList.addWorkspace.create"](): string;
    /**
      * `Create synced workspace`
      */
    ["com.affine.workspaceList.addWorkspace.create-cloud"](): string;
    /**
      * `Cloud sync`
      */
    ["com.affine.workspaceList.workspaceListType.cloud"](): string;
    /**
      * `Local storage`
      */
    ["com.affine.workspaceList.workspaceListType.local"](): string;
    /**
      * `Add Server`
      */
    ["com.affine.workspaceList.addServer"](): string;
    /**
      * `All docs`
      */
    ["com.affine.workspaceSubPath.all"](): string;
    /**
      * `Intelligence`
      */
    ["com.affine.workspaceSubPath.chat"](): string;
    /**
      * `Trash`
      */
    ["com.affine.workspaceSubPath.trash"](): string;
    /**
      * `Deleted docs will appear here.`
      */
    ["com.affine.workspaceSubPath.trash.empty-description"](): string;
    /**
      * `Write with a blank page`
      */
    ["com.affine.write_with_a_blank_page"](): string;
    /**
      * `Yesterday`
      */
    ["com.affine.yesterday"](): string;
    /**
      * `Inactive`
      */
    ["com.affine.inactive"](): string;
    /**
      * `Inactive member`
      */
    ["com.affine.inactive-member"](): string;
    /**
      * `Inactive workspace`
      */
    ["com.affine.inactive-workspace"](): string;
    /**
      * `Display Properties`
      */
    ["com.affine.all-docs.display.properties"](): string;
    /**
      * `List view options`
      */
    ["com.affine.all-docs.display.list-view"](): string;
    /**
      * `Icon`
      */
    ["com.affine.all-docs.display.list-view.icon"](): string;
    /**
      * `Body`
      */
    ["com.affine.all-docs.display.list-view.body"](): string;
    /**
      * `Quick actions`
      */
    ["com.affine.all-docs.quick-actions"](): string;
    /**
      * `Favorite`
      */
    ["com.affine.all-docs.quick-action.favorite"](): string;
    /**
      * `Move to trash`
      */
    ["com.affine.all-docs.quick-action.trash"](): string;
    /**
      * `Open in split view`
      */
    ["com.affine.all-docs.quick-action.split"](): string;
    /**
      * `Open in new tab`
      */
    ["com.affine.all-docs.quick-action.tab"](): string;
    /**
      * `Select checkbox`
      */
    ["com.affine.all-docs.quick-action.select"](): string;
    /**
      * `Delete permanently`
      */
    ["com.affine.all-docs.quick-action.delete-permanently"](): string;
    /**
      * `Restore`
      */
    ["com.affine.all-docs.quick-action.restore"](): string;
    /**
      * `All`
      */
    ["com.affine.all-docs.pinned-collection.all"](): string;
    /**
      * `Edit collection rules`
      */
    ["com.affine.all-docs.pinned-collection.edit"](): string;
    /**
      * `Template`
      */
    ["com.affine.all-docs.group.is-template"](): string;
    /**
      * `Not Template`
      */
    ["com.affine.all-docs.group.is-not-template"](): string;
    /**
      * `Journal`
      */
    ["com.affine.all-docs.group.is-journal"](): string;
    /**
      * `Not Journal`
      */
    ["com.affine.all-docs.group.is-not-journal"](): string;
    /**
      * `Checked`
      */
    ["com.affine.all-docs.group.is-checked"](): string;
    /**
      * `Unchecked`
      */
    ["com.affine.all-docs.group.is-not-checked"](): string;
    /**
      * `Never updated`
      */
    ["com.affine.all-docs.group.updated-at.never-updated"](): string;
    /**
      * `core`
      */
    core(): string;
    /**
      * `Dark`
      */
    dark(): string;
    /**
      * `invited you to join`
      */
    ["invited you to join"](): string;
    /**
      * `Light`
      */
    light(): string;
    /**
      * `Others`
      */
    others(): string;
    /**
      * `System`
      */
    system(): string;
    /**
      * `unnamed`
      */
    unnamed(): string;
    /**
      * `Please upgrade to the latest version of Chrome for the best experience.`
      */
    upgradeBrowser(): string;
    /**
      * `Workspace properties`
      */
    ["com.affine.workspace.properties"](): string;
    /**
      * `Rename to "{{name}}"`
      */
    ["com.affine.m.rename-to"](options: {
        readonly name: string;
    }): string;
    /**
      * `Rename`
      */
    ["com.affine.m.explorer.folder.rename"](): string;
    /**
      * `Create Folder`
      */
    ["com.affine.m.explorer.folder.new-dialog-title"](): string;
    /**
      * `Organize`
      */
    ["com.affine.m.explorer.folder.root"](): string;
    /**
      * `Create a folder in the {{parent}}.`
      */
    ["com.affine.m.explorer.folder.new-tip-empty"](options: {
        readonly parent: string;
    }): string;
    /**
      * `Create "{{value}}" in the {{parent}}.`
      */
    ["com.affine.m.explorer.folder.new-tip-not-empty"](options: Readonly<{
        value: string;
        parent: string;
    }>): string;
    /**
      * `Done`
      */
    ["com.affine.m.explorer.folder.rename-confirm"](): string;
    /**
      * `Rename`
      */
    ["com.affine.m.explorer.tag.rename"](): string;
    /**
      * `Rename Tag`
      */
    ["com.affine.m.explorer.tag.rename-menu-title"](): string;
    /**
      * `Create Tag`
      */
    ["com.affine.m.explorer.tag.new-dialog-title"](): string;
    /**
      * `Done`
      */
    ["com.affine.m.explorer.tag.rename-confirm"](): string;
    /**
      * `Create a tag in this workspace.`
      */
    ["com.affine.m.explorer.tag.new-tip-empty"](): string;
    /**
      * `Create "{{value}}" tag in this workspace.`
      */
    ["com.affine.m.explorer.tag.new-tip-not-empty"](options: {
        readonly value: string;
    }): string;
    /**
      * `Manage Doc(s)`
      */
    ["com.affine.m.explorer.tag.manage-docs"](): string;
    /**
      * `Rename`
      */
    ["com.affine.m.explorer.collection.rename"](): string;
    /**
      * `Rename Collection`
      */
    ["com.affine.m.explorer.collection.rename-menu-title"](): string;
    /**
      * `Create Collection`
      */
    ["com.affine.m.explorer.collection.new-dialog-title"](): string;
    /**
      * `No documents yet`
      */
    ["com.affine.m.explorer.empty.docs.title"](): string;
    /**
      * `Create your first document to start capturing ideas and organizing knowledge.`
      */
    ["com.affine.m.explorer.empty.docs.description"](): string;
    /**
      * `New Document`
      */
    ["com.affine.m.explorer.empty.docs.action"](): string;
    /**
      * `No collections yet`
      */
    ["com.affine.m.explorer.empty.collections.title"](): string;
    /**
      * `Create a collection to organize related content in one place.`
      */
    ["com.affine.m.explorer.empty.collections.description"](): string;
    /**
      * `New Collection`
      */
    ["com.affine.m.explorer.empty.collections.action"](): string;
    /**
      * `No tags yet`
      */
    ["com.affine.m.explorer.empty.tags.title"](): string;
    /**
      * `Add tags to your documents for easier organization and discovery.`
      */
    ["com.affine.m.explorer.empty.tags.description"](): string;
    /**
      * `New Tag`
      */
    ["com.affine.m.explorer.empty.tags.action"](): string;
    /**
      * `Rename`
      */
    ["com.affine.m.explorer.doc.rename"](): string;
    /**
      * `Doc`
      */
    ["com.affine.m.selector.type-doc"](): string;
    /**
      * `Tag`
      */
    ["com.affine.m.selector.type-tag"](): string;
    /**
      * `Collection`
      */
    ["com.affine.m.selector.type-collection"](): string;
    /**
      * `Folder`
      */
    ["com.affine.m.selector.where-folder"](): string;
    /**
      * `Tag`
      */
    ["com.affine.m.selector.where-tag"](): string;
    /**
      * `Collection`
      */
    ["com.affine.m.selector.where-collection"](): string;
    /**
      * `Apply`
      */
    ["com.affine.m.selector.confirm-default"](): string;
    /**
      * `Manage {{type}}(s)`
      */
    ["com.affine.m.selector.title"](options: {
        readonly type: string;
    }): string;
    /**
      * `{{total}} item(s)`
      */
    ["com.affine.m.selector.info-total"](options: {
        readonly total: string;
    }): string;
    /**
      * `Add {{count}} {{type}}(s)`
      */
    ["com.affine.m.selector.info-added"](options: Readonly<{
        count: string;
        type: string;
    }>): string;
    /**
      * `Remove {{count}} {{type}}(s)`
      */
    ["com.affine.m.selector.info-removed"](options: Readonly<{
        count: string;
        type: string;
    }>): string;
    /**
      * `Remove items`
      */
    ["com.affine.m.selector.remove-warning.title"](): string;
    /**
      * `You unchecked {{type}} that already exist in the current {{where}}, which means you will remove them from this {{where}}. The item will not be deleted.`
      */
    ["com.affine.m.selector.remove-warning.message"](options: Readonly<{
        type: string;
        where: string;
    }>): string;
    /**
      * `Do not ask again`
      */
    ["com.affine.m.selector.remove-warning.confirm"](): string;
    /**
      * `Cancel`
      */
    ["com.affine.m.selector.remove-warning.cancel"](): string;
    /**
      * `tag`
      */
    ["com.affine.m.selector.remove-warning.where-tag"](): string;
    /**
      * `folder`
      */
    ["com.affine.m.selector.remove-warning.where-folder"](): string;
    /**
      * `Today's activity`
      */
    ["com.affine.m.selector.journal-menu.today-activity"](): string;
    /**
      * `Duplicate Entries in Today's Journal`
      */
    ["com.affine.m.selector.journal-menu.conflicts"](): string;
    /**
      * `Unable to preview this file`
      */
    ["com.affine.attachment.preview.error.title"](): string;
    /**
      * `file type not supported.`
      */
    ["com.affine.attachment.preview.error.subtitle"](): string;
    /**
      * `Failed to render page.`
      */
    ["com.affine.pdf.page.render.error"](): string;
    /**
      * `Duplicate Entries in Today's Journal`
      */
    ["com.affine.editor.journal-conflict.title"](): string;
    /**
      * `Search for "{{query}}"`
      */
    ["com.affine.editor.at-menu.link-to-doc"](options: {
        readonly query: string;
    }): string;
    /**
      * `Recent`
      */
    ["com.affine.editor.at-menu.recent-docs"](): string;
    /**
      * `Tags`
      */
    ["com.affine.editor.at-menu.tags"](): string;
    /**
      * `Collections`
      */
    ["com.affine.editor.at-menu.collections"](): string;
    /**
      * `Loading...`
      */
    ["com.affine.editor.at-menu.loading"](): string;
    /**
      * `New`
      */
    ["com.affine.editor.at-menu.new-doc"](): string;
    /**
      * `New "{{name}}" page`
      */
    ["com.affine.editor.at-menu.create-page"](options: {
        readonly name: string;
    }): string;
    /**
      * `New "{{name}}" edgeless`
      */
    ["com.affine.editor.at-menu.create-edgeless"](options: {
        readonly name: string;
    }): string;
    /**
      * `Import`
      */
    ["com.affine.editor.at-menu.import"](): string;
    /**
      * `{{count}} more docs`
      */
    ["com.affine.editor.at-menu.more-docs-hint"](options: {
        readonly count: string;
    }): string;
    /**
      * `{{count}} more members`
      */
    ["com.affine.editor.at-menu.more-members-hint"](options: {
        readonly count: string;
    }): string;
    /**
      * `Journal`
      */
    ["com.affine.editor.at-menu.journal"](): string;
    /**
      * `Select a specific date`
      */
    ["com.affine.editor.at-menu.date-picker"](): string;
    /**
      * `Mention Members`
      */
    ["com.affine.editor.at-menu.mention-members"](): string;
    /**
      * `Member not notified`
      */
    ["com.affine.editor.at-menu.member-not-notified"](): string;
    /**
      * `This member does not have access to this doc, they are not notified.`
      */
    ["com.affine.editor.at-menu.member-not-notified-message"](): string;
    /**
      * `Invited and notified`
      */
    ["com.affine.editor.at-menu.invited-and-notified"](): string;
    /**
      * `Access needed`
      */
    ["com.affine.editor.at-menu.access-needed"](): string;
    /**
      * `{{username}} does not have access to this doc, do you want to invite and notify them?`
      */
    ["com.affine.editor.at-menu.access-needed-message"](options: {
        readonly username: string;
    }): string;
    /**
      * `Show`
      */
    ["com.affine.editor.bi-directional-link-panel.show"](): string;
    /**
      * `Hide`
      */
    ["com.affine.editor.bi-directional-link-panel.hide"](): string;
    /**
      * `Fold page block`
      */
    ["com.affine.editor.edgeless-note-header.fold-page-block"](): string;
    /**
      * `Open in Page`
      */
    ["com.affine.editor.edgeless-note-header.open-in-page"](): string;
    /**
      * `Fold`
      */
    ["com.affine.editor.edgeless-embed-synced-doc-header.fold"](): string;
    /**
      * `Unfold`
      */
    ["com.affine.editor.edgeless-embed-synced-doc-header.unfold"](): string;
    /**
      * `Open`
      */
    ["com.affine.editor.edgeless-embed-synced-doc-header.open"](): string;
    /**
      * `Empower Your Team with Seamless Collaboration`
      */
    ["com.affine.upgrade-to-team-page.title"](): string;
    /**
      * `Select an existing workspace or create a new one`
      */
    ["com.affine.upgrade-to-team-page.workspace-selector.placeholder"](): string;
    /**
      * `Create Workspace`
      */
    ["com.affine.upgrade-to-team-page.workspace-selector.create-workspace"](): string;
    /**
      * `Upgrade to Team Workspace`
      */
    ["com.affine.upgrade-to-team-page.upgrade-button"](): string;
    /**
      * `Team Workspace gives you everything you need for seamless team collaboration:`
      */
    ["com.affine.upgrade-to-team-page.benefit.title"](): string;
    /**
      * `Invite unlimited members to your workspace`
      */
    ["com.affine.upgrade-to-team-page.benefit.g1"](): string;
    /**
      * `Set custom roles and permissions for better control`
      */
    ["com.affine.upgrade-to-team-page.benefit.g2"](): string;
    /**
      * `Access advanced team management features`
      */
    ["com.affine.upgrade-to-team-page.benefit.g3"](): string;
    /**
      * `Get priority customer support`
      */
    ["com.affine.upgrade-to-team-page.benefit.g4"](): string;
    /**
      * `Perfect for growing teams and organizations that need professional collaboration tools.`
      */
    ["com.affine.upgrade-to-team-page.benefit.description"](): string;
    /**
      * `Upgrade to Team Workspace`
      */
    ["com.affine.upgrade-to-team-page.upgrade-confirm.title"](): string;
    /**
      * `Name Your Workspace`
      */
    ["com.affine.upgrade-to-team-page.create-and-upgrade-confirm.title"](): string;
    /**
      * `A workspace is your virtual space to capture, create and plan as just one person or together as a team.`
      */
    ["com.affine.upgrade-to-team-page.create-and-upgrade-confirm.description"](): string;
    /**
      * `Set a workspace name`
      */
    ["com.affine.upgrade-to-team-page.create-and-upgrade-confirm.placeholder"](): string;
    /**
      * `Continue to Pricing`
      */
    ["com.affine.upgrade-to-team-page.create-and-upgrade-confirm.confirm"](): string;
    /**
      * `No workspace available`
      */
    ["com.affine.upgrade-to-team-page.no-workspace-available"](): string;
    /**
      * `Workspace storage`
      */
    ["com.affine.workspace.storage"](): string;
    /**
      * `Journal`
      */
    ["com.affine.cmdk.affine.category.affine.journal"](): string;
    /**
      * `Select a specific date`
      */
    ["com.affine.cmdk.affine.category.affine.date-picker"](): string;
    /**
      * `Workspace sync paused`
      */
    ["com.affine.payment.sync-paused.title"](): string;
    /**
      * `Your workspace has exceeded both storage and member limits, causing synchronization to pause. To resume syncing, please either:`
      */
    ["com.affine.payment.sync-paused.owner.both.description"](): string;
    /**
      * `Reduce storage usage and remove some team members`
      */
    ["com.affine.payment.sync-paused.owner.both.tips-1"](): string;
    /**
      * `Upgrade your plan for increased capacity`
      */
    ["com.affine.payment.sync-paused.owner.both.tips-2"](): string;
    /**
      * `Your workspace has exceeded its storage limit and synchronization has been paused. To resume syncing, please either:`
      */
    ["com.affine.payment.sync-paused.owner.storage.description"](): string;
    /**
      * `Remove unnecessary files or content to reduce storage usage`
      */
    ["com.affine.payment.sync-paused.owner.storage.tips-1"](): string;
    /**
      * `Upgrade your plan for increased storage capacity`
      */
    ["com.affine.payment.sync-paused.owner.storage.tips-2"](): string;
    /**
      * `Your workspace has reached its maximum member capacity and synchronization has been paused. To resume syncing, you can either`
      */
    ["com.affine.payment.sync-paused.owner.member.description"](): string;
    /**
      * `Remove some team members from the workspace`
      */
    ["com.affine.payment.sync-paused.owner.member.tips-1"](): string;
    /**
      * `Upgrade your plan to accommodate more members`
      */
    ["com.affine.payment.sync-paused.owner.member.tips-2"](): string;
    /**
      * `This workspace has exceeded both storage and member limits, causing synchronization to pause. Please contact your workspace owner to address these limits and resume syncing.`
      */
    ["com.affine.payment.sync-paused.member.both.description"](): string;
    /**
      * `This workspace has exceeded its storage limit and synchronization has been paused. Please contact your workspace owner to either reduce storage usage or upgrade the plan to resume syncing.`
      */
    ["com.affine.payment.sync-paused.member.storage.description"](): string;
    /**
      * `This workspace has reached its maximum member capacity and synchronization has been paused. Please contact your workspace owner to either adjust team membership or upgrade the plan to resume syncing.`
      */
    ["com.affine.payment.sync-paused.member.member.description"](): string;
    /**
      * `Got It`
      */
    ["com.affine.payment.sync-paused.member.member.confirm"](): string;
    /**
      * `Delete Server`
      */
    ["com.affine.server.delete"](): string;
    /**
      * `Start`
      */
    ["com.affine.page-starter-bar.start"](): string;
    /**
      * `Template`
      */
    ["com.affine.page-starter-bar.template"](): string;
    /**
      * `With AI`
      */
    ["com.affine.page-starter-bar.ai"](): string;
    /**
      * `Edgeless`
      */
    ["com.affine.page-starter-bar.edgeless"](): string;
    /**
      * `Unsupported message`
      */
    ["com.affine.notification.unsupported"](): string;
    /**
      * `What are your thoughts?`
      */
    ["com.affine.notification.comment-prompt"](): string;
    /**
      * `No new notifications`
      */
    ["com.affine.notification.empty"](): string;
    /**
      * `Loading more...`
      */
    ["com.affine.notification.loading-more"](): string;
    /**
      * `You'll be notified here for @mentions and workspace invites.`
      */
    ["com.affine.notification.empty.description"](): string;
    /**
      * `Open workspace`
      */
    ["com.affine.notification.invitation-review-approved.open-workspace"](): string;
    /**
      * `Accept & Join`
      */
    ["com.affine.notification.invitation.accept"](): string;
    /**
      * `Delete all notifications`
      */
    ["com.affine.notification.delete-all"](): string;
    /**
      * `Tips`
      */
    tips(): string;
    /**
      * `Template`
      */
    Template(): string;
    /**
      * `Delete Template`
      */
    ["com.affine.template-list.delete"](): string;
    /**
      * `No template`
      */
    ["com.affine.template-list.empty"](): string;
    /**
      * `Create new template`
      */
    ["com.affine.template-list.create-new"](): string;
    /**
      * `Set a Template for the Journal`
      */
    ["com.affine.template-journal-onboarding.title"](): string;
    /**
      * `Select`
      */
    ["com.affine.template-journal-onboarding.select"](): string;
    /**
      * `My Templates`
      */
    ["com.affine.settings.workspace.template.title"](): string;
    /**
      * `Template for journal`
      */
    ["com.affine.settings.workspace.template.journal"](): string;
    /**
      * `Select a template for your journal`
      */
    ["com.affine.settings.workspace.template.journal-desc"](): string;
    /**
      * `Keep empty`
      */
    ["com.affine.settings.workspace.template.keep-empty"](): string;
    /**
      * `New doc with template`
      */
    ["com.affine.settings.workspace.template.page"](): string;
    /**
      * `New docs will use the specified template, ignoring default settings.`
      */
    ["com.affine.settings.workspace.template.page-desc"](): string;
    /**
      * `Template for new doc`
      */
    ["com.affine.settings.workspace.template.page-select"](): string;
    /**
      * `Remove template`
      */
    ["com.affine.settings.workspace.template.remove"](): string;
    /**
      * `You don't have permission to do this`
      */
    ["com.affine.no-permission"](): string;
    /**
      * `Unused blobs`
      */
    ["com.affine.settings.workspace.storage.unused-blobs"](): string;
    /**
      * `No unused blobs`
      */
    ["com.affine.settings.workspace.storage.unused-blobs.empty"](): string;
    /**
      * `Selected`
      */
    ["com.affine.settings.workspace.storage.unused-blobs.selected"](): string;
    /**
      * `Delete blob files`
      */
    ["com.affine.settings.workspace.storage.unused-blobs.delete.title"](): string;
    /**
      * `Are you sure you want to delete these blob files? This action cannot be undone. Make sure you no longer need them before proceeding.`
      */
    ["com.affine.settings.workspace.storage.unused-blobs.delete.warning"](): string;
    /**
      * `Some blob files could not be deleted. Failed items remain selected.`
      */
    ["com.affine.settings.workspace.storage.unused-blobs.delete.failed"](): string;
    /**
      * `Join Failed`
      */
    ["com.affine.fail-to-join-workspace.title"](): string;
    /**
      * `This invitation is for another account`
      */
    ["com.affine.invitation.account-mismatch.title"](): string;
    /**
      * `You're signed in with an account that wasn't invited. Sign in with the account that received this invitation to continue.`
      */
    ["com.affine.invitation.account-mismatch.description"](): string;
    /**
      * `Sign in with another account`
      */
    ["com.affine.invitation.account-mismatch.switch-account"](): string;
    /**
      * `Back to AFFiNE`
      */
    ["com.affine.invitation.account-mismatch.back-to-affine"](): string;
    /**
      * `Please contact your workspace owner to add more seats.`
      */
    ["com.affine.fail-to-join-workspace.description-2"](): string;
    /**
      * `Request to join`
      */
    ["com.affine.request-to-join-workspace.button"](): string;
    /**
      * `Request Sent successfully`
      */
    ["com.affine.sent-request-to-join-workspace.title"](): string;
    /**
      * `Request failed to send`
      */
    ["com.affine.failed-to-send-request.title"](): string;
    /**
      * `Readwise`
      */
    ["com.affine.integration.name.readwise"](): string;
    /**
      * `Integrations`
      */
    ["com.affine.integration.integrations"](): string;
    /**
      * `Web Clipper`
      */
    ["com.affine.integration.web-clipper.name"](): string;
    /**
      * `Import web pages to AFFiNE`
      */
    ["com.affine.integration.web-clipper.desc"](): string;
    /**
      * `Elevate your AFFiNE experience with diverse add-ons and seamless integrations.`
      */
    ["com.affine.integration.setting.description"](): string;
    /**
      * `Learn how to develop a integration for AFFiNE`
      */
    ["com.affine.integration.setting.learn"](): string;
    /**
      * `Readwise`
      */
    ["com.affine.integration.readwise.name"](): string;
    /**
      * `Manually import your content to AFFiNE from Readwise`
      */
    ["com.affine.integration.readwise.desc"](): string;
    /**
      * `Connect`
      */
    ["com.affine.integration.readwise.connect"](): string;
    /**
      * `Connect to Readwise`
      */
    ["com.affine.integration.readwise.connect.title"](): string;
    /**
      * `Paste your access token here`
      */
    ["com.affine.integration.readwise.connect.placeholder"](): string;
    /**
      * `Please enter a valid access token.`
      */
    ["com.affine.integration.readwise.connect.input-error"](): string;
    /**
      * `Access Token failed validation`
      */
    ["com.affine.integration.readwise.connect.error-notify-title"](): string;
    /**
      * `The token could not access Readwise. Please verify access and try again.`
      */
    ["com.affine.integration.readwise.connect.error-notify-desc"](): string;
    /**
      * `Import`
      */
    ["com.affine.integration.readwise.import"](): string;
    /**
      * `Disconnect`
      */
    ["com.affine.integration.readwise.disconnect"](): string;
    /**
      * `Disconnect Readwise?`
      */
    ["com.affine.integration.readwise.disconnect.title"](): string;
    /**
      * `Once disconnected, content will no longer be imported. Do you want to keep your existing highlights in AFFiNE?`
      */
    ["com.affine.integration.readwise.disconnect.desc"](): string;
    /**
      * `Keep`
      */
    ["com.affine.integration.readwise.disconnect.keep"](): string;
    /**
      * `Delete`
      */
    ["com.affine.integration.readwise.disconnect.delete"](): string;
    /**
      * `Updates since {{lastImportedAt}}`
      */
    ["com.affine.integration.readwise.import.review-from-last"](options: {
        readonly lastImportedAt: string;
    }): string;
    /**
      * `Highlights to be imported this time`
      */
    ["com.affine.integration.readwise.import.title"](): string;
    /**
      * `Importing everything from the start`
      */
    ["com.affine.integration.readwise.import.desc-from-start"](): string;
    /**
      * `Content`
      */
    ["com.affine.integration.readwise.import.cell-h-content"](): string;
    /**
      * `Todo`
      */
    ["com.affine.integration.readwise.import.cell-h-todo"](): string;
    /**
      * `Last update on Readwise`
      */
    ["com.affine.integration.readwise.import.cell-h-time"](): string;
    /**
      * `New`
      */
    ["com.affine.integration.readwise.import.todo-new"](): string;
    /**
      * `Skip`
      */
    ["com.affine.integration.readwise.import.todo-skip"](): string;
    /**
      * `Updated`
      */
    ["com.affine.integration.readwise.import.todo-update"](): string;
    /**
      * `No highlights needs to be imported`
      */
    ["com.affine.integration.readwise.import.empty"](): string;
    /**
      * `Importing...`
      */
    ["com.affine.integration.readwise.import.importing"](): string;
    /**
      * `Please keep this app active until it's finished`
      */
    ["com.affine.integration.readwise.import.importing-desc"](): string;
    /**
      * `Stop Importing`
      */
    ["com.affine.integration.readwise.import.importing-stop"](): string;
    /**
      * `Importing aborted`
      */
    ["com.affine.integration.readwise.import.abort-notify-title"](): string;
    /**
      * `Import aborted, with {{finished}} highlights processed`
      */
    ["com.affine.integration.readwise.import.abort-notify-desc"](options: {
        readonly finished: string;
    }): string;
    /**
      * `Configuration`
      */
    ["com.affine.integration.readwise.setting.caption"](): string;
    /**
      * `New Readwise highlights will be imported to AFFiNE `
      */
    ["com.affine.integration.readwise.setting.sync-new-name"](): string;
    /**
      * `New highlights in Readwise will be synced to AFFiNE `
      */
    ["com.affine.integration.readwise.setting.sync-new-desc"](): string;
    /**
      * `Updates to Readwise highlights will be imported`
      */
    ["com.affine.integration.readwise.setting.update-name"](): string;
    /**
      * `Enable this, so that we will process updates of existing highlights from Readwise `
      */
    ["com.affine.integration.readwise.setting.update-desc"](): string;
    /**
      * `How do we handle updates`
      */
    ["com.affine.integration.readwise.setting.update-strategy"](): string;
    /**
      * `Append new version to the end`
      */
    ["com.affine.integration.readwise.setting.update-append-name"](): string;
    /**
      * `Cited or modified highlights will have future versions added to the end of them`
      */
    ["com.affine.integration.readwise.setting.update-append-desc"](): string;
    /**
      * `Overwrite with new version`
      */
    ["com.affine.integration.readwise.setting.update-override-name"](): string;
    /**
      * `Cited or modified highlights will be overwritten if there are future updates`
      */
    ["com.affine.integration.readwise.setting.update-override-desc"](): string;
    /**
      * `Start Importing`
      */
    ["com.affine.integration.readwise.setting.start-import-name"](): string;
    /**
      * `Using the settings above`
      */
    ["com.affine.integration.readwise.setting.start-import-desc"](): string;
    /**
      * `Import`
      */
    ["com.affine.integration.readwise.setting.start-import-button"](): string;
    /**
      * `Apply tags to highlight imports`
      */
    ["com.affine.integration.readwise.setting.tags-label"](): string;
    /**
      * `Click to add tags`
      */
    ["com.affine.integration.readwise.setting.tags-placeholder"](): string;
    /**
      * `Author`
      */
    ["com.affine.integration.readwise-prop.author"](): string;
    /**
      * `Source`
      */
    ["com.affine.integration.readwise-prop.source"](): string;
    /**
      * `Created`
      */
    ["com.affine.integration.readwise-prop.created"](): string;
    /**
      * `Updated`
      */
    ["com.affine.integration.readwise-prop.updated"](): string;
    /**
      * `Integration properties`
      */
    ["com.affine.integration.properties"](): string;
    /**
      * `Calendar`
      */
    ["com.affine.integration.calendar.name"](): string;
    /**
      * `New events will be scheduled in AFFiNE’s journal`
      */
    ["com.affine.integration.calendar.desc"](): string;
    /**
      * `Subscribe`
      */
    ["com.affine.integration.calendar.new-subscription"](): string;
    /**
      * `Unsubscribe`
      */
    ["com.affine.integration.calendar.unsubscribe"](): string;
    /**
      * `Add a calendar by URL`
      */
    ["com.affine.integration.calendar.new-title"](): string;
    /**
      * `Calendar URL`
      */
    ["com.affine.integration.calendar.new-url-label"](): string;
    /**
      * `An error occurred while saving the calendar settings`
      */
    ["com.affine.integration.calendar.save-error"](): string;
    /**
      * `All day`
      */
    ["com.affine.integration.calendar.all-day"](): string;
    /**
      * `Failed to load calendar accounts`
      */
    ["com.affine.integration.calendar.account.load-error"](): string;
    /**
      * `Failed to load calendar providers`
      */
    ["com.affine.integration.calendar.provider.load-error"](): string;
    /**
      * `Failed to start calendar authorization`
      */
    ["com.affine.integration.calendar.auth.start-error"](): string;
    /**
      * `Failed to unlink calendar account`
      */
    ["com.affine.integration.calendar.account.unlink-error"](): string;
    /**
      * `Unlink`
      */
    ["com.affine.integration.calendar.account.unlink"](): string;
    /**
      * `Link`
      */
    ["com.affine.integration.calendar.account.link"](): string;
    /**
      * `No calendar accounts linked yet.`
      */
    ["com.affine.integration.calendar.account.linked-empty"](): string;
    /**
      * `Authorization failed: {{error}}`
      */
    ["com.affine.integration.calendar.account.status.failed"](options: {
        readonly error: string;
    }): string;
    /**
      * `Authorization failed. Please reconnect your account.`
      */
    ["com.affine.integration.calendar.account.status.failed-reconnect"](): string;
    /**
      * `{{count}} calendar`
      */
    ["com.affine.integration.calendar.account.count"](options: {
        readonly count: string;
    }): string;
    /**
      * `Link CalDAV account`
      */
    ["com.affine.integration.calendar.caldav.link.title"](): string;
    /**
      * `Failed to link CalDAV account`
      */
    ["com.affine.integration.calendar.caldav.link.failed"](): string;
    /**
      * `Provider`
      */
    ["com.affine.integration.calendar.caldav.field.provider"](): string;
    /**
      * `Select provider`
      */
    ["com.affine.integration.calendar.caldav.field.provider.placeholder"](): string;
    /**
      * `Please select a provider.`
      */
    ["com.affine.integration.calendar.caldav.field.provider.error"](): string;
    /**
      * `Username`
      */
    ["com.affine.integration.calendar.caldav.field.username"](): string;
    /**
      * `email@example.com`
      */
    ["com.affine.integration.calendar.caldav.field.username.placeholder"](): string;
    /**
      * `Username is required.`
      */
    ["com.affine.integration.calendar.caldav.field.username.error"](): string;
    /**
      * `Password`
      */
    ["com.affine.integration.calendar.caldav.field.password"](): string;
    /**
      * `Password or app-specific password`
      */
    ["com.affine.integration.calendar.caldav.field.password.placeholder"](): string;
    /**
      * `Password is required.`
      */
    ["com.affine.integration.calendar.caldav.field.password.error"](): string;
    /**
      * `Display name (optional)`
      */
    ["com.affine.integration.calendar.caldav.field.displayName"](): string;
    /**
      * `My CalDAV`
      */
    ["com.affine.integration.calendar.caldav.field.displayName.placeholder"](): string;
    /**
      * `App-specific password required.`
      */
    ["com.affine.integration.calendar.caldav.hint.app-password"](): string;
    /**
      * `Learn more`
      */
    ["com.affine.integration.calendar.caldav.hint.learn-more"](): string;
    /**
      * `Provider setup guide`
      */
    ["com.affine.integration.calendar.caldav.hint.guide"](): string;
    /**
      * `New doc`
      */
    ["com.affine.integration.calendar.new-doc"](): string;
    /**
      * `Show calendar events`
      */
    ["com.affine.integration.calendar.show-events"](): string;
    /**
      * `Enabling this setting allows you to connect your calendar events to your Journal in AFFiNE`
      */
    ["com.affine.integration.calendar.show-events-desc"](): string;
    /**
      * `Show all day event`
      */
    ["com.affine.integration.calendar.show-all-day-events"](): string;
    /**
      * `Are you sure you want to unsubscribe "{{name}}"? Unsubscribing this account will remove its data from Journal.`
      */
    ["com.affine.integration.calendar.unsubscribe-content"](options: {
        readonly name: string;
    }): string;
    /**
      * `No journal page found for {{date}}. Please create a journal page first.`
      */
    ["com.affine.integration.calendar.no-journal"](options: {
        readonly date: string;
    }): string;
    /**
      * `No subscribed calendars yet.`
      */
    ["com.affine.integration.calendar.no-calendar"](): string;
    /**
      * `MCP Server`
      */
    ["com.affine.integration.mcp-server.name"](): string;
    /**
      * `Enable other MCP Client to search and read the doc of AFFiNE.`
      */
    ["com.affine.integration.mcp-server.desc"](): string;
    /**
      * `The MCP token is shown only once. Delete and recreate it to copy the JSON configuration.`
      */
    ["com.affine.integration.mcp-server.copy-json.disabled-hint"](): string;
    /**
      * `Credentials`
      */
    ["com.affine.integration.mcp-server.credentials.title"](): string;
    /**
      * `Use a separate credential for each MCP client so it can be revoked independently.`
      */
    ["com.affine.integration.mcp-server.credentials.description"](): string;
    /**
      * `Create credential`
      */
    ["com.affine.integration.mcp-server.action.create"](): string;
    /**
      * `Rotate`
      */
    ["com.affine.integration.mcp-server.action.rotate"](): string;
    /**
      * `Revoke credential`
      */
    ["com.affine.integration.mcp-server.action.revoke"](): string;
    /**
      * `Copy token`
      */
    ["com.affine.integration.mcp-server.action.copy-token"](): string;
    /**
      * `Copy JSON`
      */
    ["com.affine.integration.mcp-server.action.copy-json"](): string;
    /**
      * `Done`
      */
    ["com.affine.integration.mcp-server.action.done"](): string;
    /**
      * `Failed to load MCP credentials.`
      */
    ["com.affine.integration.mcp-server.load-error"](): string;
    /**
      * `No MCP credentials`
      */
    ["com.affine.integration.mcp-server.empty.title"](): string;
    /**
      * `Create a workspace-bound credential to connect an MCP client.`
      */
    ["com.affine.integration.mcp-server.empty.description"](): string;
    /**
      * `Read only`
      */
    ["com.affine.integration.mcp-server.access.read-only"](): string;
    /**
      * `Can read and search documents in this workspace using your current permissions.`
      */
    ["com.affine.integration.mcp-server.access.read-only-desc"](): string;
    /**
      * `Read and write`
      */
    ["com.affine.integration.mcp-server.access.read-write"](): string;
    /**
      * `Expires {{date}}`
      */
    ["com.affine.integration.mcp-server.meta.expires"](options: {
        readonly date: string;
    }): string;
    /**
      * `Created {{date}}`
      */
    ["com.affine.integration.mcp-server.meta.created"](options: {
        readonly date: string;
    }): string;
    /**
      * `Last used {{date}}`
      */
    ["com.affine.integration.mcp-server.meta.last-used"](options: {
        readonly date: string;
    }): string;
    /**
      * `Never used`
      */
    ["com.affine.integration.mcp-server.meta.never-used"](): string;
    /**
      * `Old token valid until {{date}}`
      */
    ["com.affine.integration.mcp-server.meta.grace-until"](options: {
        readonly date: string;
    }): string;
    /**
      * `Active`
      */
    ["com.affine.integration.mcp-server.status.active"](): string;
    /**
      * `Rotating`
      */
    ["com.affine.integration.mcp-server.status.rotating"](): string;
    /**
      * `Expiring`
      */
    ["com.affine.integration.mcp-server.status.expiring"](): string;
    /**
      * `Expired`
      */
    ["com.affine.integration.mcp-server.status.expired"](): string;
    /**
      * `Revoked`
      */
    ["com.affine.integration.mcp-server.status.revoked"](): string;
    /**
      * `Create MCP credential`
      */
    ["com.affine.integration.mcp-server.create.title"](): string;
    /**
      * `This credential will only work with this workspace's MCP endpoint.`
      */
    ["com.affine.integration.mcp-server.create.description"](): string;
    /**
      * `Label`
      */
    ["com.affine.integration.mcp-server.field.label"](): string;
    /**
      * `Access`
      */
    ["com.affine.integration.mcp-server.field.access"](): string;
    /**
      * `Expires in`
      */
    ["com.affine.integration.mcp-server.field.expiry"](): string;
    /**
      * `{{days}} days`
      */
    ["com.affine.integration.mcp-server.expiry.days"](options: {
        readonly days: string;
    }): string;
    /**
      * `MCP credential created`
      */
    ["com.affine.integration.mcp-server.reveal.title"](): string;
    /**
      * `Copy this credential now. You won’t be able to see it again.`
      */
    ["com.affine.integration.mcp-server.reveal.warning"](): string;
    /**
      * `The old token remains valid until {{date}}.`
      */
    ["com.affine.integration.mcp-server.reveal.old-valid-until"](options: {
        readonly date: string;
    }): string;
    /**
      * `Credential`
      */
    ["com.affine.integration.mcp-server.reveal.token"](): string;
    /**
      * `MCP configuration`
      */
    ["com.affine.integration.mcp-server.reveal.config"](): string;
    /**
      * `Rotate this credential?`
      */
    ["com.affine.integration.mcp-server.rotate.title"](): string;
    /**
      * `A new token will be created immediately. The old token remains valid for up to 24 hours so you can update the MCP client.`
      */
    ["com.affine.integration.mcp-server.rotate.description"](): string;
    /**
      * `Revoke “{{name}}”?`
      */
    ["com.affine.integration.mcp-server.revoke.title"](options: {
        readonly name: string;
    }): string;
    /**
      * `All generations of this credential will stop working immediately. This cannot be undone.`
      */
    ["com.affine.integration.mcp-server.revoke.description"](): string;
    /**
      * `Supported capabilities`
      */
    ["com.affine.integration.mcp-server.capabilities.title"](): string;
    /**
      * `Read documents`
      */
    ["com.affine.integration.mcp-server.capabilities.read"](): string;
    /**
      * `Keyword search`
      */
    ["com.affine.integration.mcp-server.capabilities.keyword-search"](): string;
    /**
      * `Semantic search`
      */
    ["com.affine.integration.mcp-server.capabilities.semantic-search"](): string;
    /**
      * `Create and update documents`
      */
    ["com.affine.integration.mcp-server.capabilities.write"](): string;
    /**
      * `Notes`
      */
    ["com.affine.audio.notes"](): string;
    /**
      * `Transcribing`
      */
    ["com.affine.audio.transcribing"](): string;
    /**
      * `Transcription failed`
      */
    ["com.affine.audio.transcription-failed"](): string;
    /**
      * `Unable to retrieve AI results for others`
      */
    ["com.affine.audio.transcribe.non-owner.confirm.title"](): string;
    /**
      * `Audio activity`
      */
    ["com.affine.recording.new"](): string;
    /**
      * `Importing...`
      */
    ["com.affine.recording.importing.prompt"](): string;
    /**
      * `Finished`
      */
    ["com.affine.recording.success.prompt"](): string;
    /**
      * `Open app`
      */
    ["com.affine.recording.success.button"](): string;
    /**
      * `Failed to save`
      */
    ["com.affine.recording.failed.prompt"](): string;
    /**
      * `Open file`
      */
    ["com.affine.recording.failed.button"](): string;
    /**
      * `{{appName}}'s audio`
      */
    ["com.affine.recording.recording"](options: {
        readonly appName: string;
    }): string;
    /**
      * `Audio recording`
      */
    ["com.affine.recording.recording.unnamed"](): string;
    /**
      * `Start`
      */
    ["com.affine.recording.start"](): string;
    /**
      * `Dismiss`
      */
    ["com.affine.recording.dismiss"](): string;
    /**
      * `Stop`
      */
    ["com.affine.recording.stop"](): string;
    /**
      * `Migrate Data to Enhance User Experience`
      */
    ["com.affine.migration-all-docs-notification.header"](): string;
    /**
      * `We are updating the local data to facilitate the recording and filtering of created by and Last edited by information. Please click the “Migrate Data” button and ensure a stable network connection during the process.`
      */
    ["com.affine.migration-all-docs-notification.desc"](): string;
    /**
      * `Migration failed: {{errorMessage}}`
      */
    ["com.affine.migration-all-docs-notification.error"](options: {
        readonly errorMessage: string;
    }): string;
    /**
      * `Migrate data`
      */
    ["com.affine.migration-all-docs-notification.button"](): string;
    /**
      * `Comments`
      */
    ["com.affine.comment.comments"](): string;
    /**
      * `No comments yet, select content to add comment to`
      */
    ["com.affine.comment.no-comments"](): string;
    /**
      * `Delete the thread?`
      */
    ["com.affine.comment.delete.confirm.title"](): string;
    /**
      * `All comments will also be deleted, and this action cannot be undone.`
      */
    ["com.affine.comment.delete.confirm.description"](): string;
    /**
      * `Delete this reply?`
      */
    ["com.affine.comment.reply.delete.confirm.title"](): string;
    /**
      * `Delete this reply? This action cannot be undone.`
      */
    ["com.affine.comment.reply.delete.confirm.description"](): string;
    /**
      * `Show {{count}} more replies`
      */
    ["com.affine.comment.reply.show-more"](options: {
        readonly count: string;
    }): string;
    /**
      * `Show resolved comments`
      */
    ["com.affine.comment.filter.show-resolved"](): string;
    /**
      * `Only my replies and mentions`
      */
    ["com.affine.comment.filter.only-my-replies"](): string;
    /**
      * `Only current mode`
      */
    ["com.affine.comment.filter.only-current-mode"](): string;
    /**
      * `Unlock more features`
      */
    ["com.affine.payment.subscription.title"](): string;
    /**
      * `The universal editor that lets you work, play, present or create just about anything.`
      */
    ["com.affine.payment.subscription.description"](): string;
    /**
      * `Upgrade`
      */
    ["com.affine.payment.subscription.button"](): string;
    /**
      * `Reply`
      */
    ["com.affine.comment.reply"](): string;
    /**
      * `Copy link`
      */
    ["com.affine.comment.copy-link"](): string;
    /**
      * `Copy`
      */
    ["com.affine.context-menu.copy"](): string;
    /**
      * `Paste`
      */
    ["com.affine.context-menu.paste"](): string;
    /**
      * `Cut`
      */
    ["com.affine.context-menu.cut"](): string;
    /**
      * `Add icon`
      */
    ["com.affine.docIconPicker.placeholder"](): string;
    /**
      * `Devices`
      */
    ["com.affine.settings.devices.title"](): string;
    /**
      * `Devices with an active sign-in session`
      */
    ["com.affine.settings.devices.description"](): string;
    /**
      * `current`
      */
    ["com.affine.settings.devices.current"](): string;
    /**
      * `Last used {{time}}`
      */
    ["com.affine.settings.devices.last-used"](options: {
        readonly time: string;
    }): string;
    /**
      * `Loading…`
      */
    ["com.affine.settings.devices.loading"](): string;
    /**
      * `Sign out`
      */
    ["com.affine.settings.devices.sign-out"](): string;
    /**
      * `Sign out all devices`
      */
    ["com.affine.settings.devices.sign-out-all"](): string;
    /**
      * `Sign out {{device}}?`
      */
    ["com.affine.settings.devices.confirm"](options: {
        readonly device: string;
    }): string;
    /**
      * `Sign out every device?`
      */
    ["com.affine.settings.devices.confirm-all"](): string;
    /**
      * `Failed to load devices`
      */
    ["com.affine.settings.devices.load-failed"](): string;
    /**
      * `Failed to sign out device`
      */
    ["com.affine.settings.devices.sign-out-failed"](): string;
    /**
      * `Failed to sign out devices`
      */
    ["com.affine.settings.devices.sign-out-all-failed"](): string;
    /**
      * `Real-time connection failed`
      */
    ["com.affine.realtime.connection-error.title"](): string;
    /**
      * `The real-time connection could not authenticate your session. Sign in again if the problem continues.`
      */
    ["com.affine.realtime.connection-error.authentication"](): string;
    /**
      * `The server cannot be reached. Check your network connection and server proxy.`
      */
    ["com.affine.realtime.connection-error.network"](): string;
    /**
      * `The server rejected the real-time request. Try again later.`
      */
    ["com.affine.realtime.connection-error.server"](): string;
    /**
      * `The server did not respond in time. AFFiNE will keep trying to reconnect.`
      */
    ["com.affine.realtime.connection-error.timeout"](): string;
    /**
      * `An internal error occurred.`
      */
    ["error.INTERNAL_SERVER_ERROR"](): string;
    /**
      * `Network error.`
      */
    ["error.NETWORK_ERROR"](): string;
    /**
      * `Too many requests.`
      */
    ["error.TOO_MANY_REQUEST"](): string;
    /**
      * `Resource not found.`
      */
    ["error.NOT_FOUND"](): string;
    /**
      * `Bad request.`
      */
    ["error.BAD_REQUEST"](): string;
    /**
      * `GraphQL bad request, code: {{code}}, {{message}}`
      */
    ["error.GRAPHQL_BAD_REQUEST"](options: Readonly<{
        code: string;
        message: string;
    }>): string;
    /**
      * `HTTP request error, message: {{message}}`
      */
    ["error.HTTP_REQUEST_ERROR"](options: {
        readonly message: string;
    }): string;
    /**
      * `URL blocked by SSRF protection: {{reason}}`
      */
    ["error.SSRF_BLOCKED_ERROR"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Response too large ({{receivedBytes}} bytes), limit is {{limitBytes}} bytes`
      */
    ["error.RESPONSE_TOO_LARGE_ERROR"](options: Readonly<{
        receivedBytes: string;
        limitBytes: string;
    }>): string;
    /**
      * `Email service is not configured.`
      */
    ["error.EMAIL_SERVICE_NOT_CONFIGURED"](): string;
    /**
      * `Image format not supported: {{format}}`
      */
    ["error.IMAGE_FORMAT_NOT_SUPPORTED"](options: {
        readonly format: string;
    }): string;
    /**
      * `Query is too long, max length is {{max}}.`
      */
    ["error.QUERY_TOO_LONG"](options: {
        readonly max: string;
    }): string;
    /**
      * `Validation error, errors: {{errors}}`
      */
    ["error.VALIDATION_ERROR"](options: {
        readonly errors: string;
    }): string;
    /**
      * `User not found.`
      */
    ["error.USER_NOT_FOUND"](): string;
    /**
      * `User avatar not found.`
      */
    ["error.USER_AVATAR_NOT_FOUND"](): string;
    /**
      * `This email has already been registered.`
      */
    ["error.EMAIL_ALREADY_USED"](): string;
    /**
      * `You are trying to update your account email to the same as the old one.`
      */
    ["error.SAME_EMAIL_PROVIDED"](): string;
    /**
      * `Wrong user email or password: {{email}}`
      */
    ["error.WRONG_SIGN_IN_CREDENTIALS"](options: {
        readonly email: string;
    }): string;
    /**
      * `Unknown authentication provider {{name}}.`
      */
    ["error.UNKNOWN_OAUTH_PROVIDER"](options: {
        readonly name: string;
    }): string;
    /**
      * `OAuth state expired, please try again.`
      */
    ["error.OAUTH_STATE_EXPIRED"](): string;
    /**
      * `Invalid callback state parameter.`
      */
    ["error.INVALID_OAUTH_CALLBACK_STATE"](): string;
    /**
      * `Invalid callback code parameter, provider response status: {{status}} and body: {{body}}.`
      */
    ["error.INVALID_OAUTH_CALLBACK_CODE"](options: Readonly<{
        status: string;
        body: string;
    }>): string;
    /**
      * `Invalid auth state. You might start the auth progress from another device.`
      */
    ["error.INVALID_AUTH_STATE"](): string;
    /**
      * `Missing query parameter `{{name}}`.`
      */
    ["error.MISSING_OAUTH_QUERY_PARAMETER"](options: {
        readonly name: string;
    }): string;
    /**
      * `The third-party account has already been connected to another user.`
      */
    ["error.OAUTH_ACCOUNT_ALREADY_CONNECTED"](): string;
    /**
      * `Invalid OAuth response: {{reason}}.`
      */
    ["error.INVALID_OAUTH_RESPONSE"](options: {
        readonly reason: string;
    }): string;
    /**
      * `An invalid email provided: {{email}}`
      */
    ["error.INVALID_EMAIL"](options: {
        readonly email: string;
    }): string;
    /**
      * `Password must be between {{min}} and {{max}} characters`
      */
    ["error.INVALID_PASSWORD_LENGTH"](options: Readonly<{
        min: string;
        max: string;
    }>): string;
    /**
      * `Password is required.`
      */
    ["error.PASSWORD_REQUIRED"](): string;
    /**
      * `You are trying to sign in by a different method than you signed up with.`
      */
    ["error.WRONG_SIGN_IN_METHOD"](): string;
    /**
      * `You are not allowed to sign up.`
      */
    ["error.SIGN_UP_FORBIDDEN"](): string;
    /**
      * `The email token provided is not found.`
      */
    ["error.EMAIL_TOKEN_NOT_FOUND"](): string;
    /**
      * `An invalid email token provided.`
      */
    ["error.INVALID_EMAIL_TOKEN"](): string;
    /**
      * `The link has expired.`
      */
    ["error.LINK_EXPIRED"](): string;
    /**
      * `You must sign in first to access this resource.`
      */
    ["error.AUTHENTICATION_REQUIRED"](): string;
    /**
      * `The access token has expired.`
      */
    ["error.ACCESS_TOKEN_EXPIRED"](): string;
    /**
      * `The access token is invalid.`
      */
    ["error.ACCESS_TOKEN_INVALID"](): string;
    /**
      * `The auth session has expired.`
      */
    ["error.AUTH_SESSION_EXPIRED"](): string;
    /**
      * `The auth session has been revoked.`
      */
    ["error.AUTH_SESSION_REVOKED"](): string;
    /**
      * `The refresh token is invalid.`
      */
    ["error.REFRESH_TOKEN_INVALID"](): string;
    /**
      * `The refresh token has already been used.`
      */
    ["error.REFRESH_TOKEN_REUSED"](): string;
    /**
      * `Auth session service is temporarily unavailable.`
      */
    ["error.AUTH_SESSION_TEMPORARILY_UNAVAILABLE"](): string;
    /**
      * `You are not allowed to perform this action.`
      */
    ["error.ACTION_FORBIDDEN"](): string;
    /**
      * `You do not have permission to access this resource.`
      */
    ["error.ACCESS_DENIED"](): string;
    /**
      * `You must verify your email before accessing this resource.`
      */
    ["error.EMAIL_VERIFICATION_REQUIRED"](): string;
    /**
      * `Space {{spaceId}} permission not found.`
      */
    ["error.WORKSPACE_PERMISSION_NOT_FOUND"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Space {{spaceId}} not found.`
      */
    ["error.SPACE_NOT_FOUND"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Member not found in Space {{spaceId}}.`
      */
    ["error.MEMBER_NOT_FOUND_IN_SPACE"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `You should join in Space {{spaceId}} before broadcasting messages.`
      */
    ["error.NOT_IN_SPACE"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `You have already joined in Space {{spaceId}}.`
      */
    ["error.ALREADY_IN_SPACE"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `You do not have permission to access Space {{spaceId}}.`
      */
    ["error.SPACE_ACCESS_DENIED"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Permissions for Space {{spaceId}} changed during synchronization.`
      */
    ["error.SYNC_PERMISSION_GENERATION_CHANGED"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Owner of Space {{spaceId}} not found.`
      */
    ["error.SPACE_OWNER_NOT_FOUND"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Space should have only one owner.`
      */
    ["error.SPACE_SHOULD_HAVE_ONLY_ONE_OWNER"](): string;
    /**
      * `Owner can not leave the workspace.`
      */
    ["error.OWNER_CAN_NOT_LEAVE_WORKSPACE"](): string;
    /**
      * `You can not revoke your own permission.`
      */
    ["error.CAN_NOT_REVOKE_YOURSELF"](): string;
    /**
      * `Doc {{docId}} under Space {{spaceId}} not found.`
      */
    ["error.DOC_NOT_FOUND"](options: Readonly<{
        docId: string;
        spaceId: string;
    }>): string;
    /**
      * `You do not have permission to perform {{action}} action on doc {{docId}}.`
      */
    ["error.DOC_ACTION_DENIED"](options: Readonly<{
        action: string;
        docId: string;
    }>): string;
    /**
      * `The document update is invalid.`
      */
    ["error.DOC_UPDATE_INVALID"](): string;
    /**
      * `The document update exceeds the size limit.`
      */
    ["error.DOC_UPDATE_TOO_LARGE"](): string;
    /**
      * `Workspace synchronization is temporarily unavailable.`
      */
    ["error.WORKSPACE_SYNC_UNAVAILABLE"](): string;
    /**
      * `Document validation is temporarily unavailable.`
      */
    ["error.DOC_VALIDATION_UNAVAILABLE"](): string;
    /**
      * `Doc {{docId}} under Space {{spaceId}} is blocked from updating.`
      */
    ["error.DOC_UPDATE_BLOCKED"](options: Readonly<{
        docId: string;
        spaceId: string;
    }>): string;
    /**
      * `Your client with version {{version}} is rejected by remote sync server. Please upgrade to {{serverVersion}}.`
      */
    ["error.VERSION_REJECTED"](options: Readonly<{
        version: string;
        serverVersion: string;
    }>): string;
    /**
      * `Invalid doc history timestamp provided.`
      */
    ["error.INVALID_HISTORY_TIMESTAMP"](): string;
    /**
      * `History of {{docId}} at {{timestamp}} under Space {{spaceId}}.`
      */
    ["error.DOC_HISTORY_NOT_FOUND"](options: Readonly<{
        docId: string;
        timestamp: string;
        spaceId: string;
    }>): string;
    /**
      * `Blob {{blobId}} not found in Space {{spaceId}}.`
      */
    ["error.BLOB_NOT_FOUND"](options: Readonly<{
        blobId: string;
        spaceId: string;
    }>): string;
    /**
      * `Blob is invalid.`
      */
    ["error.BLOB_INVALID"](): string;
    /**
      * `Expected to publish a doc, not a Space.`
      */
    ["error.EXPECT_TO_PUBLISH_DOC"](): string;
    /**
      * `Expected to revoke a public doc, not a Space.`
      */
    ["error.EXPECT_TO_REVOKE_PUBLIC_DOC"](): string;
    /**
      * `Expect grant roles on doc {{docId}} under Space {{spaceId}}, not a Space.`
      */
    ["error.EXPECT_TO_GRANT_DOC_USER_ROLES"](options: Readonly<{
        docId: string;
        spaceId: string;
    }>): string;
    /**
      * `Expect revoke roles on doc {{docId}} under Space {{spaceId}}, not a Space.`
      */
    ["error.EXPECT_TO_REVOKE_DOC_USER_ROLES"](options: Readonly<{
        docId: string;
        spaceId: string;
    }>): string;
    /**
      * `Expect update roles on doc {{docId}} under Space {{spaceId}}, not a Space.`
      */
    ["error.EXPECT_TO_UPDATE_DOC_USER_ROLE"](options: Readonly<{
        docId: string;
        spaceId: string;
    }>): string;
    /**
      * `Doc is not public.`
      */
    ["error.DOC_IS_NOT_PUBLIC"](): string;
    /**
      * `Failed to store doc updates.`
      */
    ["error.FAILED_TO_SAVE_UPDATES"](): string;
    /**
      * `Failed to store doc snapshot.`
      */
    ["error.FAILED_TO_UPSERT_SNAPSHOT"](): string;
    /**
      * `A Team workspace is required to perform this action.`
      */
    ["error.ACTION_FORBIDDEN_ON_NON_TEAM_WORKSPACE"](): string;
    /**
      * `Doc default role can not be owner.`
      */
    ["error.DOC_DEFAULT_ROLE_CAN_NOT_BE_OWNER"](): string;
    /**
      * `Can not batch grant doc owner permissions.`
      */
    ["error.CAN_NOT_BATCH_GRANT_DOC_OWNER_PERMISSIONS"](): string;
    /**
      * `Can not set a non-active member as owner.`
      */
    ["error.NEW_OWNER_IS_NOT_ACTIVE_MEMBER"](): string;
    /**
      * `Invalid invitation provided.`
      */
    ["error.INVALID_INVITATION"](): string;
    /**
      * `This invitation belongs to another account.`
      */
    ["error.INVITATION_ACCOUNT_MISMATCH"](): string;
    /**
      * `No more seat available in the Space {{spaceId}}.`
      */
    ["error.NO_MORE_SEAT"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Unsupported subscription plan: {{plan}}.`
      */
    ["error.UNSUPPORTED_SUBSCRIPTION_PLAN"](options: {
        readonly plan: string;
    }): string;
    /**
      * `Failed to create checkout session.`
      */
    ["error.FAILED_TO_CHECKOUT"](): string;
    /**
      * `A purchase for this plan is still in progress.`
      */
    ["error.PURCHASE_IN_PROGRESS"](): string;
    /**
      * `This plan has a purchase that needs verification. Review your subscriptions before trying again.`
      */
    ["error.PURCHASE_NEEDS_VERIFICATION"](): string;
    /**
      * `Invalid checkout parameters provided.`
      */
    ["error.INVALID_CHECKOUT_PARAMETERS"](): string;
    /**
      * `You have already subscribed to the {{plan}} plan.`
      */
    ["error.SUBSCRIPTION_ALREADY_EXISTS"](options: {
        readonly plan: string;
    }): string;
    /**
      * `Invalid subscription parameters provided.`
      */
    ["error.INVALID_SUBSCRIPTION_PARAMETERS"](): string;
    /**
      * `You didn't subscribe to the {{plan}} plan.`
      */
    ["error.SUBSCRIPTION_NOT_EXISTS"](options: {
        readonly plan: string;
    }): string;
    /**
      * `Your subscription has already been canceled.`
      */
    ["error.SUBSCRIPTION_HAS_BEEN_CANCELED"](): string;
    /**
      * `Your subscription has not been canceled.`
      */
    ["error.SUBSCRIPTION_HAS_NOT_BEEN_CANCELED"](): string;
    /**
      * `Your subscription has expired.`
      */
    ["error.SUBSCRIPTION_EXPIRED"](): string;
    /**
      * `Your subscription has already been in {{recurring}} recurring state.`
      */
    ["error.SAME_SUBSCRIPTION_RECURRING"](options: {
        readonly recurring: string;
    }): string;
    /**
      * `Failed to create customer portal session.`
      */
    ["error.CUSTOMER_PORTAL_CREATE_FAILED"](): string;
    /**
      * `You are trying to access a unknown subscription plan.`
      */
    ["error.SUBSCRIPTION_PLAN_NOT_FOUND"](): string;
    /**
      * `You cannot update an onetime payment subscription.`
      */
    ["error.CANT_UPDATE_ONETIME_PAYMENT_SUBSCRIPTION"](): string;
    /**
      * `A workspace is required to checkout for team subscription.`
      */
    ["error.WORKSPACE_ID_REQUIRED_FOR_TEAM_SUBSCRIPTION"](): string;
    /**
      * `Workspace id is required to update team subscription.`
      */
    ["error.WORKSPACE_ID_REQUIRED_TO_UPDATE_TEAM_SUBSCRIPTION"](): string;
    /**
      * `This subscription is managed by App Store or Google Play. Please manage it in the corresponding store.`
      */
    ["error.MANAGED_BY_APP_STORE_OR_PLAY"](): string;
    /**
      * `Calendar provider request error, status: {{status}}, message: {{message}}`
      */
    ["error.CALENDAR_PROVIDER_REQUEST_ERROR"](options: Readonly<{
        status: string;
        message: string;
    }>): string;
    /**
      * `Copilot session not found.`
      */
    ["error.COPILOT_SESSION_NOT_FOUND"](): string;
    /**
      * `Copilot session input is invalid.`
      */
    ["error.COPILOT_SESSION_INVALID_INPUT"](): string;
    /**
      * `Copilot session has been deleted.`
      */
    ["error.COPILOT_SESSION_DELETED"](): string;
    /**
      * `No copilot provider available: {{modelId}}`
      */
    ["error.NO_COPILOT_PROVIDER_AVAILABLE"](options: {
        readonly modelId: string;
    }): string;
    /**
      * `Failed to generate text.`
      */
    ["error.COPILOT_FAILED_TO_GENERATE_TEXT"](): string;
    /**
      * `Failed to generate embedding with {{provider}}: {{message}}`
      */
    ["error.COPILOT_FAILED_TO_GENERATE_EMBEDDING"](options: Readonly<{
        provider: string;
        message: string;
    }>): string;
    /**
      * `Failed to create chat message.`
      */
    ["error.COPILOT_FAILED_TO_CREATE_MESSAGE"](): string;
    /**
      * `Unsplash is not configured.`
      */
    ["error.UNSPLASH_IS_NOT_CONFIGURED"](): string;
    /**
      * `Action has been taken, no more messages allowed.`
      */
    ["error.COPILOT_ACTION_TAKEN"](): string;
    /**
      * `Doc {{docId}} not found.`
      */
    ["error.COPILOT_DOC_NOT_FOUND"](options: {
        readonly docId: string;
    }): string;
    /**
      * `Some docs not found.`
      */
    ["error.COPILOT_DOCS_NOT_FOUND"](): string;
    /**
      * `Copilot message {{messageId}} not found.`
      */
    ["error.COPILOT_MESSAGE_NOT_FOUND"](options: {
        readonly messageId: string;
    }): string;
    /**
      * `Copilot prompt {{name}} not found.`
      */
    ["error.COPILOT_PROMPT_NOT_FOUND"](options: {
        readonly name: string;
    }): string;
    /**
      * `Copilot prompt is invalid.`
      */
    ["error.COPILOT_PROMPT_INVALID"](): string;
    /**
      * `Copilot provider {{provider}} does not support output type {{kind}}`
      */
    ["error.COPILOT_PROVIDER_NOT_SUPPORTED"](options: Readonly<{
        provider: string;
        kind: string;
    }>): string;
    /**
      * `Provider {{provider}} failed with {{kind}} error: {{message}}`
      */
    ["error.COPILOT_PROVIDER_SIDE_ERROR"](options: Readonly<{
        provider: string;
        kind: string;
        message: string;
    }>): string;
    /**
      * `Embedding feature is disabled, please contact the administrator to enable it in the workspace settings.`
      */
    ["error.COPILOT_EMBEDDING_DISABLED"](): string;
    /**
      * `Embedding feature not available, you may need to install pgvector extension to your database`
      */
    ["error.COPILOT_EMBEDDING_UNAVAILABLE"](): string;
    /**
      * `Selected sources are still processing. Try again shortly.`
      */
    ["error.COPILOT_SELECTED_SOURCES_PROCESSING"](): string;
    /**
      * `Selected sources could not be processed. Remove the failed source or try again.`
      */
    ["error.COPILOT_SELECTED_SOURCES_FAILED"](): string;
    /**
      * `Selected sources are not available for AI retrieval.`
      */
    ["error.COPILOT_SELECTED_SOURCES_UNAVAILABLE"](): string;
    /**
      * `Too many or too much content was selected. Select fewer sources and try again.`
      */
    ["error.COPILOT_SELECTED_SOURCES_LIMIT_EXCEEDED"](): string;
    /**
      * `Failed to add workspace artifact: {{message}}`
      */
    ["error.COPILOT_FAILED_TO_ADD_WORKSPACE_ARTIFACT"](options: {
        readonly message: string;
    }): string;
    /**
      * `Transcription job already exists`
      */
    ["error.COPILOT_TRANSCRIPTION_JOB_EXISTS"](): string;
    /**
      * `Transcription job not found.`
      */
    ["error.COPILOT_TRANSCRIPTION_JOB_NOT_FOUND"](): string;
    /**
      * `Audio not provided.`
      */
    ["error.COPILOT_TRANSCRIPTION_AUDIO_NOT_PROVIDED"](): string;
    /**
      * `You have exceeded your blob size quota.`
      */
    ["error.BLOB_QUOTA_EXCEEDED"](): string;
    /**
      * `You have exceeded your storage quota.`
      */
    ["error.STORAGE_QUOTA_EXCEEDED"](): string;
    /**
      * `You have exceeded your workspace member quota.`
      */
    ["error.MEMBER_QUOTA_EXCEEDED"](): string;
    /**
      * `You have reached the limit of actions in this workspace, please upgrade your plan.`
      */
    ["error.COPILOT_QUOTA_EXCEEDED"](): string;
    /**
      * `Runtime config {{key}} not found.`
      */
    ["error.RUNTIME_CONFIG_NOT_FOUND"](options: {
        readonly key: string;
    }): string;
    /**
      * `Invalid runtime config type  for '{{key}}', want '{{want}}', but get {{get}}.`
      */
    ["error.INVALID_RUNTIME_CONFIG_TYPE"](options: Readonly<{
        key: string;
        want: string;
        get: string;
    }>): string;
    /**
      * `Mailer service is not configured.`
      */
    ["error.MAILER_SERVICE_IS_NOT_CONFIGURED"](): string;
    /**
      * `Cannot delete all admin accounts.`
      */
    ["error.CANNOT_DELETE_ALL_ADMIN_ACCOUNT"](): string;
    /**
      * `Cannot delete own account.`
      */
    ["error.CANNOT_DELETE_OWN_ACCOUNT"](): string;
    /**
      * `Cannot delete account. You are the owner of one or more team workspaces. Please transfer ownership or delete them first.`
      */
    ["error.CANNOT_DELETE_ACCOUNT_WITH_OWNED_TEAM_WORKSPACE"](): string;
    /**
      * `Captcha verification failed.`
      */
    ["error.CAPTCHA_VERIFICATION_FAILED"](): string;
    /**
      * `Invalid session id to generate license key.`
      */
    ["error.INVALID_LICENSE_SESSION_ID"](): string;
    /**
      * `License key has been revealed. Please check your mail box of the one provided during checkout.`
      */
    ["error.LICENSE_REVEALED"](): string;
    /**
      * `Workspace already has a license applied.`
      */
    ["error.WORKSPACE_LICENSE_ALREADY_EXISTS"](): string;
    /**
      * `License not found.`
      */
    ["error.LICENSE_NOT_FOUND"](): string;
    /**
      * `Invalid license to activate. {{reason}}`
      */
    ["error.INVALID_LICENSE_TO_ACTIVATE"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Invalid license update params. {{reason}}`
      */
    ["error.INVALID_LICENSE_UPDATE_PARAMS"](options: {
        readonly reason: string;
    }): string;
    /**
      * `License has expired.`
      */
    ["error.LICENSE_EXPIRED"](): string;
    /**
      * `Unsupported client with version [{{clientVersion}}], required version is [{{requiredVersion}}].`
      */
    ["error.UNSUPPORTED_CLIENT_VERSION"](options: Readonly<{
        clientVersion: string;
        requiredVersion: string;
    }>): string;
    /**
      * `This AFFiNE server is too old for this client. Please upgrade the server to {{requiredVersion}}.`
      */
    ["error.UNSUPPORTED_SERVER_VERSION"](options: {
        readonly requiredVersion: string;
    }): string;
    /**
      * `Notification not found.`
      */
    ["error.NOTIFICATION_NOT_FOUND"](): string;
    /**
      * `Mentioned user can not access doc {{docId}}.`
      */
    ["error.MENTION_USER_DOC_ACCESS_DENIED"](options: {
        readonly docId: string;
    }): string;
    /**
      * `You can not mention yourself.`
      */
    ["error.MENTION_USER_ONESELF_DENIED"](): string;
    /**
      * `Invalid app config for module `{{module}}` with key `{{key}}`. {{hint}}.`
      */
    ["error.INVALID_APP_CONFIG"](options: Readonly<{
        module: string;
        key: string;
        hint: string;
    }>): string;
    /**
      * `Invalid app config input: {{message}}`
      */
    ["error.INVALID_APP_CONFIG_INPUT"](options: {
        readonly message: string;
    }): string;
    /**
      * `Search index for Space {{spaceId}} is not ready yet.`
      */
    ["error.SEARCH_INDEX_NOT_READY"](options: {
        readonly spaceId: string;
    }): string;
    /**
      * `Search permissions are still syncing. Please try again shortly.`
      */
    ["error.SEARCH_PERMISSION_SYNCING"](): string;
    /**
      * `Search provider is temporarily unavailable.`
      */
    ["error.SEARCH_PROVIDER_UNAVAILABLE"](): string;
    /**
      * `Search index is temporarily unavailable.`
      */
    ["error.SEARCH_INDEX_FAILED"](): string;
    /**
      * `Search provider not found.`
      */
    ["error.SEARCH_PROVIDER_NOT_FOUND"](): string;
    /**
      * `Invalid request argument to search provider: {{reason}}`
      */
    ["error.INVALID_SEARCH_PROVIDER_REQUEST"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Invalid indexer input: {{reason}}`
      */
    ["error.INVALID_INDEXER_INPUT"](options: {
        readonly reason: string;
    }): string;
    /**
      * `Comment not found.`
      */
    ["error.COMMENT_NOT_FOUND"](): string;
    /**
      * `Reply not found.`
      */
    ["error.REPLY_NOT_FOUND"](): string;
    /**
      * `Comment attachment not found.`
      */
    ["error.COMMENT_ATTACHMENT_NOT_FOUND"](): string;
    /**
      * `You have exceeded the comment attachment size quota.`
      */
    ["error.COMMENT_ATTACHMENT_QUOTA_EXCEEDED"](): string;
} { const { t } = useTranslation(); return useMemo(() => createProxy((key) => t.bind(null, key)), [t]); }
function createComponent(i18nKey: string) {
    return (props) => createElement(Trans, { i18nKey, shouldUnescape: true, ...props });
}
export const TypedTrans: {
    /**
      * `Go to <a>{{link}}</a> for learn more details about AFFiNE AI.`
      */
    ["com.affine.ai-onboarding.general.5.description"]: ComponentType<TypedTransProps<{
        readonly link: string;
    }, {
        a: JSX.Element;
    }>>;
    /**
      * `By continuing, you are agreeing to our <a>AI Terms</a>.`
      */
    ["com.affine.ai-onboarding.general.privacy"]: ComponentType<TypedTransProps<Readonly<{}>, {
        a: JSX.Element;
    }>>;
    /**
      * `Opening <1>AFFiNE</1> app now`
      */
    ["com.affine.auth.open.affine.prompt"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `This doc is now opened in <1>AFFiNE</1> app`
      */
    ["com.affine.auth.open.affine.open-doc-prompt"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `To continue signing in, please enter the code that was sent to <a>{{email}}</a>.`
      */
    ["com.affine.auth.sign.auth.code.hint"]: ComponentType<TypedTransProps<{
        readonly email: string;
    }, {
        a: JSX.Element;
    }>>;
    /**
      * `Or <1>sign in with password</1> instead.`
      */
    ["com.affine.auth.sign.auth.code.message.password"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `This is an AFFiNE server hosted by you or your team. After signing in, workspace data is saved to the AFFiNE server you enter, not to AFFiNE Cloud. <1>Learn more about self-hosting.</1>`
      */
    ["com.affine.auth.sign.add-selfhosted.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `By clicking “Continue with Google/Email” above, you acknowledge that you agree to AFFiNE's <1>Terms of Conditions</1> and <3>Privacy Policy</3>.`
      */
    ["com.affine.auth.sign.message"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
        ["3"]: JSX.Element;
    }>>;
    /**
      * `This demo is limited. <1>Download the AFFiNE Client</1> for the latest features and Performance.`
      */
    ["com.affine.banner.content"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> selected`
    
      * - com.affine.collection.toolbar.selected_one: `<0>{{count}}</0> collection selected`
    
      * - com.affine.collection.toolbar.selected_other: `<0>{{count}}</0> collection(s) selected`
      */
    ["com.affine.collection.toolbar.selected"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> collection selected`
      */
    ["com.affine.collection.toolbar.selected_one"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> collection(s) selected`
      */
    ["com.affine.collection.toolbar.selected_other"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> collection(s) selected`
      */
    ["com.affine.collection.toolbar.selected_others"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `Deleting <1>{{tag}}</1> cannot be undone, please proceed with caution.`
      */
    ["com.affine.delete-tags.confirm.description"]: ComponentType<TypedTransProps<{
        readonly tag: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Selected <1>{{selectedCount}}</1>, filtered <3>{{filteredCount}}</3>`
      */
    ["com.affine.editCollection.rules.countTips"]: ComponentType<TypedTransProps<Readonly<{
        selectedCount: string;
        filteredCount: string;
    }>, {
        ["1"]: JSX.Element;
        ["3"]: JSX.Element;
    }>>;
    /**
      * `Showing <1>{{count}}</1> docs.`
      */
    ["com.affine.editCollection.rules.countTips.more"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Showing <1>{{count}}</1> doc.`
      */
    ["com.affine.editCollection.rules.countTips.one"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Showing <1>{{count}}</1> docs.`
      */
    ["com.affine.editCollection.rules.countTips.zero"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Please <1>add rules</1> to save this collection or switch to <3>Docs</3>, use manual selection mode`
      */
    ["com.affine.editCollection.rules.empty.noRules.tips"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
        ["3"]: JSX.Element;
    }>>;
    /**
      * `Docs that meet the rules will be added to the current collection <2>{{highlight}}</2>`
      */
    ["com.affine.editCollection.rules.tips"]: ComponentType<TypedTransProps<{
        readonly highlight: string;
    }, {
        ["2"]: JSX.Element;
    }>>;
    /**
      * `If you are still experiencing this issue, please <1>contact us through the community</1>.`
      */
    ["com.affine.error.contact-us"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `With the workspace creator's free account, every member can access up to <1>7 days</1> of version history.`
      */
    ["com.affine.history.confirm-restore-modal.free-plan-prompt.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `With the workspace creator's Pro account, every member enjoys the privilege of accessing up to <1>30 days</1> of version history.`
      */
    ["com.affine.history.confirm-restore-modal.pro-plan-prompt.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> selected`
    
      * - com.affine.page.toolbar.selected_one: `<0>{{count}}</0> doc selected`
    
      * - com.affine.page.toolbar.selected_other: `<0>{{count}}</0> doc(s) selected`
      */
    ["com.affine.page.toolbar.selected"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> doc selected`
      */
    ["com.affine.page.toolbar.selected_one"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> doc(s) selected`
      */
    ["com.affine.page.toolbar.selected_other"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> doc(s) selected`
      */
    ["com.affine.page.toolbar.selected_others"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `You are currently on the <a>free plan</a>.`
      */
    ["com.affine.payment.billing-setting.ai.free-desc"]: ComponentType<TypedTransProps<Readonly<{}>, {
        a: JSX.Element;
    }>>;
    /**
      * `You have purchased <a>Believer plan</a>. Enjoy with your benefits!`
      */
    ["com.affine.payment.billing-setting.believer.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        a: JSX.Element;
    }>>;
    /**
      * `You are currently on the <1>{{planName}} plan</1>.`
      */
    ["com.affine.payment.billing-setting.current-plan.description"]: ComponentType<TypedTransProps<{
        readonly planName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `You are currently on the believer <1>{{planName}} plan</1>.`
      */
    ["com.affine.payment.billing-setting.current-plan.description.lifetime"]: ComponentType<TypedTransProps<{
        readonly planName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `You are currently on the monthly <1>{{planName}} plan</1>.`
      */
    ["com.affine.payment.billing-setting.current-plan.description.monthly"]: ComponentType<TypedTransProps<{
        readonly planName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `You are currently on the annually <1>{{planName}} plan</1>.`
      */
    ["com.affine.payment.billing-setting.current-plan.description.yearly"]: ComponentType<TypedTransProps<{
        readonly planName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `One-time Purchase. Personal use rights for up to 150 years. <a>Fair Usage Policies</a> may apply.`
      */
    ["com.affine.payment.lifetime.caption-2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        a: JSX.Element;
    }>>;
    /**
      * `You are currently on the {{currentPlan}} plan. If you have any questions, please contact our <3>customer support</3>.`
      */
    ["com.affine.payment.subtitle-active"]: ComponentType<TypedTransProps<{
        readonly currentPlan: string;
    }, {
        ["3"]: JSX.Element;
    }>>;
    /**
      * `If you have any questions, please contact our <1> customer support</1>.`
      */
    ["com.affine.payment.upgrade-success-page.support"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `If you have any questions, please contact our <1>customer support</1>.`
      */
    ["com.affine.payment.upgrade-success-page.team.text-2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `If you have any questions, please contact our <1>customer support</1>.`
      */
    ["com.affine.payment.license-success.text-2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `This action deletes the old Favorites section. <b>Your documents are safe</b>, ensure you've moved your frequently accessed documents to the new personal Favorites section.`
      */
    ["com.affine.rootAppSidebar.migration-data.clean-all.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        b: JSX.Element;
    }>>;
    /**
      * `<b>Your documents are safe</b>, but you'll need to re-pin your most-used ones. "Favorites" are now personal. Move items from the old shared section to your new personal section or remove the old one by clicking "Empty the old favorites" now.`
      */
    ["com.affine.rootAppSidebar.migration-data.help.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        b: JSX.Element;
    }>>;
    /**
      * `No doc titles contain <1>{{search}}</1>`
      */
    ["com.affine.selectPage.empty.tips"]: ComponentType<TypedTransProps<{
        readonly search: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Are you sure you want to delete your account from <1>{{server}}</1>?`
      */
    ["com.affine.setting.account.delete.confirm-delete-description-1"]: ComponentType<TypedTransProps<{
        readonly server: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Your account will be inaccessible, and your personal space on the server will be permanently deleted. You can remove local data by uninstalling the app or clearing your browser storage. <1>This action is irreversible.</1>`
      */
    ["com.affine.setting.account.delete.confirm-delete-description-2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Type <1>{{email}}</1> to confirm account deletion.`
      */
    ["com.affine.setting.account.delete.email-confirm-description"]: ComponentType<TypedTransProps<{
        readonly email: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Don't have the app? <1>Click to download</1>.`
      */
    ["com.affine.open-in-app.card.subtitle"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Settings changed; please restart the app. <1>Restart</1>`
      */
    ["com.affine.settings.editorSettings.general.spell-check.restart-hint"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Love our app? <1>Star us on GitHub</1> and <2>create issues</2> for your valuable feedback!`
      */
    ["com.affine.settings.suggestion-2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `Meeting Features Available <strong>Free</strong> in Beta Phase`
      */
    ["com.affine.settings.meetings.setting.prompt.2"]: ComponentType<TypedTransProps<Readonly<{}>, {
        strong: JSX.Element;
    }>>;
    /**
      * `<strong>Where AI meets your meetings - affine your collaboration.</strong>
    <ul><li>Extract Action Items & Key Insights Instantly</li><li>Smart Auto-Capture Starts With Your Meeting</li><li>Seamless Integration Across All Meeting Platforms</li><li>One Unified Space for All Your Meeting's Context</li><li>Your AI Assistant with Every Meeting Context Preserved</li></ul>`
      */
    ["com.affine.settings.meetings.setting.welcome.hints"]: ComponentType<TypedTransProps<Readonly<{}>, {
        strong: JSX.Element;
        ul: JSX.Element;
        li: JSX.Element;
    }>>;
    /**
      * `Utilize the meeting notes and AI summarization features provided by AFFiNE. <1>Discuss more in the community</1>.`
      */
    ["com.affine.settings.meetings.enable.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Activate using the local key from <1>Toeverything.Inc</1>`
      */
    ["com.affine.settings.workspace.license.self-host-team.team.license"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Copy your workspace id and <1>reach out to us</1>.`
      */
    ["com.affine.settings.workspace.license.self-host-team.upload-license-file.tips.content"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `If you encounter any issues, contact support@toeverything.info. No license yet? <1>Click to purchase</1>.`
      */
    ["com.affine.settings.workspace.license.activate-modal.tips"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `This will make the workspace read-only. Your key remains usable elsewhere. Deactivation doesn't cancel your Team plan. To cancel, go to <1>Manage Payment</1>.`
      */
    ["com.affine.settings.workspace.license.deactivate-modal.description"]: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `The "<1>{{ name }}</1>" property will be removed. This action cannot be undone.`
      */
    ["com.affine.settings.workspace.properties.delete-property-desc"]: ComponentType<TypedTransProps<{
        readonly name: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> doc`
      */
    ["com.affine.settings.workspace.properties.doc"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> docs`
      */
    ["com.affine.settings.workspace.properties.doc_others"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `Manage workspace <1>{{name}}</1> properties`
      */
    ["com.affine.settings.workspace.properties.header.subtitle"]: ComponentType<TypedTransProps<{
        readonly name: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> selected`
    
      * - com.affine.tag.toolbar.selected_one: `<0>{{count}}</0> tag selected`
    
      * - com.affine.tag.toolbar.selected_other: `<0>{{count}}</0> tag(s) selected`
      */
    ["com.affine.tag.toolbar.selected"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> tag selected`
      */
    ["com.affine.tag.toolbar.selected_one"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> tag(s) selected`
      */
    ["com.affine.tag.toolbar.selected_other"]: ComponentType<TypedTransProps<{
        readonly count: string | number | bigint;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `<0>{{count}}</0> tag(s) selected`
      */
    ["com.affine.tag.toolbar.selected_others"]: ComponentType<TypedTransProps<{
        readonly count: string;
    }, {
        ["0"]: JSX.Element;
    }>>;
    /**
      * `Deleting <1>{{workspace}}</1> cannot be undone, please proceed with caution. All contents will be lost.`
      */
    ["com.affine.workspaceDelete.description"]: ComponentType<TypedTransProps<{
        readonly workspace: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Deleting <1>{{workspace}}</1> will delete both local data and synced server data. This cannot be undone, so please proceed with caution.`
      */
    ["com.affine.workspaceDelete.description2"]: ComponentType<TypedTransProps<{
        readonly workspace: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * ` We recommend the <1>Chrome</1> browser for optimal experience.`
      */
    recommendBrowser: ComponentType<TypedTransProps<Readonly<{}>, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `Are you sure you want to upgrade <1>{{workspaceName}}</1> to a Team Workspace? This will allow unlimited members to collaborate in this workspace.`
      */
    ["com.affine.upgrade-to-team-page.upgrade-confirm.description"]: ComponentType<TypedTransProps<{
        readonly workspaceName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> mentioned you in <2>{{docTitle}}</2>`
      */
    ["com.affine.notification.mention"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        docTitle: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> commented in <2>{{docTitle}}</2>`
      */
    ["com.affine.notification.comment"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        docTitle: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> mentioned you in a comment in <2>{{docTitle}}</2>`
      */
    ["com.affine.notification.comment-mention"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        docTitle: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> has accepted your invitation`
      */
    ["com.affine.notification.invitation-accepted"]: ComponentType<TypedTransProps<{
        readonly username: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> has requested to join <2>{{workspaceName}}</2>`
      */
    ["com.affine.notification.invitation-review-request"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        workspaceName: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> has declined your request to join <2>{{workspaceName}}</2>`
      */
    ["com.affine.notification.invitation-review-declined"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        workspaceName: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> has approved your request to join <2>{{workspaceName}}</2>`
      */
    ["com.affine.notification.invitation-review-approved"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        workspaceName: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `There is an issue regarding your invitation to <1>{{workspaceName}}</1> `
      */
    ["com.affine.notification.invitation-blocked"]: ComponentType<TypedTransProps<{
        readonly workspaceName: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
    /**
      * `<1>{{username}}</1> invited you to join <2>{{workspaceName}}</2>`
      */
    ["com.affine.notification.invitation"]: ComponentType<TypedTransProps<Readonly<{
        username: string;
        workspaceName: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `Unable to join <1/> <2>{{workspaceName}}</2> due to insufficient seats available.`
      */
    ["com.affine.fail-to-join-workspace.description-1"]: ComponentType<TypedTransProps<{
        readonly workspaceName: string;
    }, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
    }>>;
    /**
      * `You requested to join <1/> <2>{{workspaceName}}</2> with <3>{{userEmail}}</3>, the workspace owner and team admins will review your request.`
      */
    ["com.affine.sent-request-to-join-workspace.description"]: ComponentType<TypedTransProps<Readonly<{
        workspaceName: string;
        userEmail: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
        ["3"]: JSX.Element;
    }>>;
    /**
      * `Unable to process your request to join <1/> <2>{{workspaceName}}</2> with <3>{{userEmail}}</3>, the workspace has reached its member limit. Please contact the workspace owner for available seats.`
      */
    ["com.affine.failed-to-send-request.description"]: ComponentType<TypedTransProps<Readonly<{
        workspaceName: string;
        userEmail: string;
    }>, {
        ["1"]: JSX.Element;
        ["2"]: JSX.Element;
        ["3"]: JSX.Element;
    }>>;
    /**
      * `Import your Readwise highlights to AFFiNE. Please visit Readwise, <br />click <a>"Get Access Token"</a>, and paste the token below.`
      */
    ["com.affine.integration.readwise.connect.desc"]: ComponentType<TypedTransProps<Readonly<{}>, {
        br: JSX.Element;
        a: JSX.Element;
    }>>;
    /**
      * `Updates to be imported since last successful import on {{lastImportedAt}} <a>Import everything instead</a>`
      */
    ["com.affine.integration.readwise.import.desc-from-last"]: ComponentType<TypedTransProps<{
        readonly lastImportedAt: string;
    }, {
        a: JSX.Element;
    }>>;
    /**
      * `Please contact <1>{{user}}</1> to upgrade AI rights or resend the attachment.`
      */
    ["com.affine.audio.transcribe.non-owner.confirm.message"]: ComponentType<TypedTransProps<{
        readonly user: string;
    }, {
        ["1"]: JSX.Element;
    }>>;
} = /*#__PURE__*/ createProxy(createComponent);
