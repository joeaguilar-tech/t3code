type ExtraCopy =
  | string
  | {
      text: string;
      matchCount: number;
      occurrences: readonly number[];
      precededBy?: string;
    };

export const EXTRA_COPY: Readonly<Record<string, readonly ExtraCopy[]>> = {
  "apps/web/src/components/chat/TimelineAssistantRows.tsx": [
    { text: "T3 Code", matchCount: 2, occurrences: [0, 1] },
  ],
  "apps/web/src/components/sidebar/UpdateEverythingDialog.tsx": [
    { text: "T3 Code", matchCount: 2, occurrences: [0, 1] },
  ],
  "apps/web/src/lib/bootError.ts": [
    {
      text: "T3 Code failed to start",
      matchCount: 2,
      occurrences: [0],
      precededBy: 'element("h1", { textContent: ',
    },
    "Run this on the computer that runs T3 Code. Your agent can check the local logs and help you file a bug report.",
  ],
  "apps/desktop/src/app/DesktopAppActivation.ts": [
    "T3 Code could not process the desktop app request.",
  ],
  "apps/desktop/src/app/DesktopAppActivationBroker.ts": [
    { text: "T3 Code is shutting down.", matchCount: 2, occurrences: [0, 1] },
    "The T3 Code window closed before it opened the project.",
    "The command closed before T3 Code was ready.",
  ],
  "apps/desktop/src/app/DesktopCliCommand.ts": [
    "T3 Code cannot put",
    "T3 Code cannot add t3 to this shell's PATH.",
    "runs first; T3 Code leaves it in place.",
  ],
  "apps/desktop/src/app/DesktopCliShim.ts": [
    "T3 Code has moved or been removed. Open the app once to update this command.",
  ],
  "apps/desktop/src/electron/WindowsForeground.ts": [
    "Windows refused to activate the T3 Code window.",
  ],
  "apps/desktop/src/permissions/MacPermissionHelper.ts": ["The packaged T3 Code icon is missing."],
  "apps/desktop/src/permissions/macPermissionHelper.html": ['draggable="false" />T3 Code'],
  "apps/desktop/src/snapShot/DesktopSnapShot.ts": [
    "Allow Screen Recording in System Settings, then restart T3 Code.",
    "Allow Accessibility in System Settings, then restart T3 Code.",
    "Allow Accessibility and Screen Recording in System Settings, then restart T3 Code.",
    "The compositor could not activate T3 Code after the snapshot",
    "Configure the capture shortcut in your Niri config, not in T3 Code.",
    "The Niri capture endpoint disconnected. Restart T3 Code.",
    "Could not start the Niri capture endpoint. Another T3 Code instance may be using it.",
  ],
  "apps/desktop/src/snapShot/GnomeCaptureSetup.ts": [
    "A newer extension is installed. Update T3 Code instead of replacing it.",
    "Installed. Save your work, sign out of GNOME and sign back in, then return here to enable the extension. Restarting T3 Code alone is not enough.",
    "GNOME has disabled user extensions. Turn on Extensions in the GNOME Extensions app, then check again. T3 Code will not enable your other extensions for you.",
  ],
  "apps/desktop/src/snapShot/HyprlandSnapShot.ts": [
    "The Hyprland capture helper is missing from this build. Update or reinstall T3 Code.",
  ],
  "apps/desktop/src/snapShot/KdeSnapShot.ts": [
    {
      text: "The capture helper is missing from this build. Update or reinstall T3 Code.",
      matchCount: 2,
      occurrences: [0, 1],
    },
  ],
  "apps/desktop/src/snapShot/LinuxSnapShot.ts": [
    "Another T3 Code instance is capturing a window. Try again.",
  ],
  "apps/desktop/src/snapShot/NiriCaptureShortcut.ts": [
    "Another T3 Code instance already owns the capture shortcut.",
  ],
  "apps/desktop/src/snapShot/NiriSnapShot.ts": [
    "More than one T3 Code window matches the capture destination.",
  ],
  "apps/desktop/src/snapShot/PortalCaptureShortcut.ts": [
    "Open your desktop's shortcut settings and allow T3 Code's capture shortcut.",
    "Couldn't connect to Hyprland shortcuts. Make sure xdg-desktop-portal-hyprland is running, then restart T3 Code.",
    "Shortcut permission wasn't granted. Allow T3 Code in your desktop's shortcut settings.",
    "Hyprland did not register the capture action. Check that xdg-desktop-portal-hyprland is running, then restart T3 Code.",
  ],
  "apps/desktop/src/snapShot/SnapShotTransition.ts": ["T3 Code Snapshot Animation"],
  "apps/desktop/src/ssh/DesktopSshEnvironment.ts": [
    "T3 Code window is not available for SSH authentication.",
  ],
  "apps/desktop/src/ssh/DesktopSshPasswordPrompts.ts": ["T3 Code window is unavailable during"],
  "apps/desktop/src/updates/DesktopUpdatePolicy.ts": [
    "Updates are off because T3 Code cannot use the managed policy at",
  ],
  "apps/desktop/src/updates/DesktopUpdates.ts": ["Your administrator manages T3 Code updates."],
  "apps/desktop/src/wsl/DesktopWslEnvironment.ts": [
    "WSL support is missing from this T3 Code build: the packaged Linux node-pty binary was not included. Install a build that includes WSL support.",
  ],
};
