# SFTP Sync Guard

Stops you and your teammate from overwriting each other's work on the server.
It works next to the **SFTP** extension and reads the same `.vscode/sftp.json`, so there is nothing new to configure.

## What it does

- **Checks on open.** When you open or switch to a file, it asks the server for that file's SHA-256 hash over SSH. The hash is computed on the server, so nothing is downloaded. It takes a few milliseconds.
- **Blocks stale files.** If the server has a newer version, the editor turns **read-only** and you get a prompt:
  - **Sync from server**: download the server version.
  - **Compare**: open a side-by-side diff of server and local.
  - **Edit anyway (overwrite on save)**: the bypass. You can edit, and your next save replaces the server copy.
- **Guards every save.** Before uploading, it re-checks the server. If someone uploaded in the meantime, you get **Overwrite server / Compare / Don't upload**. Your save stays on disk either way.
- **Re-checks open files** every 20 seconds and when VS Code regains focus, so you notice your teammate's upload while you have the file open.
- **Checks the whole project** on both sides when VS Code opens it and every 10 minutes after that, using the fast check described below.
- **SFTP Guard panel** in the Activity Bar (the shield icon, next to Source Control). It has three sections:
  - **Sync Status**: one summary line ("4 files need attention" or "All 240 files in sync"), then the files that differ, grouped into **Both changed**, **Teammate changed**, **Different** (no record of which is newer), and **Your changes**.
    - Click a file to compare it with the server.
    - Each file has inline **Compare / Download / Upload** buttons.
    - **Teammate changed** has a **Download all** button, and **Your changes** has an **Upload all** button. Both only move files that are safe to move.
    - A badge on the icon counts files that need attention, and ⟳ re-checks everything.
  - **Team Changes**: who uploaded what and when, with +/− line counts, shared by both of you. **Show Changelog** opens the full history grouped by day.
  - **Backups**: recent saved versions. Click one to compare it with the current file, or restore it.
- **Explorer marks**, like Git's. A folder that contains an out-of-sync file gets a dot.

  | Mark | Meaning |
  |---|---|
  | **↓** orange | server has a newer version; sync before editing |
  | **!** red | conflict; changed on both sides |
  | **?** red | differs, and there's no record of which is newer |
  | **↑** green | your change, not uploaded yet |
  | **+** green | new file, not on the server yet |
- **Status bar** shows the active file's state. Click it for actions.
- **You find out when your teammate uploads.** The shared changelog is read every 20 seconds. When they upload:
  - a popup says who uploaded which files
  - a yellow status bar alert ("🔔 Ahmed uploaded about.php") stays until you click it
  - the files get **↓** in your Explorer
  - any of them you have open locks right away
  - if you have unsaved edits in one of them, the popup is a warning with a **Compare** button

## Fast check

Re-reading every file on every check gets slow once a site has a big gallery. So SFTP Guard only reads files that changed:

1. **Listing.** One command on the server lists every file's size, modified time and change time. Locally it does the same. No file contents are read, so this takes milliseconds even for tens of thousands of files.
2. **Reuse.** For each file, the hash from the previous check is reused if its size and both times are unchanged. The *change time* is set by the server's file system on every write and can't be faked by upload tools, so an edited file always shows up as changed.
3. **Hash only what changed.** New and changed files are hashed in one batch command.

With nothing changed, a full check reads zero files. Measured on ~3,000 files plus 91 MB of images per side:

| | Time |
|---|---|
| Old method (read everything every time) | 28.9 s |
| First fast check (reads everything once) | 1.2 s |
| Fast check, nothing changed | 0.22 s |
| Fast check, 3 files changed | 0.30 s |

These numbers come from a test server on Windows, which makes the old method look extra slow. On a Linux VPS the old method is quicker, but the fast check still never re-reads unchanged files.

As a safety net, everything is re-hashed once a day (`sftpGuard.deepCheckHours`) and whenever you run **SFTP Guard: Deep Check**. Folders you ignore are skipped on the server before any work happens. The fast check needs GNU `find` and `sha256sum`, which every normal Linux VPS has. On other servers SFTP Guard falls back to the old method on its own.

## Ignoring files and folders

**Ignore** means SFTP Guard skips the file or folder completely:

- it isn't checked: no hashes, marks, locks or prompts
- it isn't uploaded: saves stay on your computer

Use it for folders like `logs/` and `gallery/`, and for files like `config.php` or `.env` that must not overwrite the live site. The list starts empty: only what you add is ignored.

- **Add:** right-click files or folders in the normal Explorer and choose **SFTP Guard: Ignore**. You can select several first.
- **Whole file types:** right-click a file such as `schema.sql` and choose **SFTP Guard: Ignore This File Type** to ignore every `.sql` file in the project. You can also use **Manage Ignored Files** → **Add a file type…** and type `.sql .md`.
- **Review or remove:** in the panel, open **…** and choose **Manage Ignored Files**. Untick entries to remove them, or add paths by hand.
- **By hand:** the setting `sftpGuard.ignore` takes paths relative to the project, e.g. `logs/`, `config.php` or `*.log`.
- **Visible:** ignored files and folders show a ⊘ in the Explorer.
- **.gitignore:** files listed in `.gitignore` are ignored the same way, including `.gitignore` files in subfolders, which only apply inside their own folder as with Git. Turn this off with `sftpGuard.respectGitignore`.
- **Upload deliberately:** to push an ignored file anyway, use **SFTP Guard: Upload Once**. It warns you, backs up the server's copy, and the file stays ignored afterwards.
- **SFTP extension:** these rules apply to SFTP Guard. If you use the SFTP extension's own upload commands (Upload Folder, Sync), add the same paths to the `ignore` list in `sftp.json` too.

## Live sync

For two people working on the same project at the same time, e.g. an Android app. Turn it on per project with **SFTP Guard: Turn Live Sync On/Off**.

- Files that change on your PC upload by themselves, also when another program changed them (Android Studio, git, a build). Each still gets the usual check first.
- **Your PC follows what's live on the server.** A live connection watches the server folder, and every file that changes there comes down within about 2 seconds, whoever changed it: your teammate, Claude or git running on the server, or any other tool.
- Your teammate's uploads are shown for your information (Team Changes, the log), without popups. The files themselves arrive the same way as any other server change.
- A file changed on both sides, or with unsaved edits, is never overwritten: it is left for you in the panel with **Compare**.
- An empty file is never uploaded over a server copy with content.
- **Who is editing what.** When you (or Claude, Android Studio, …) start changing a file, your teammate sees `✎` on it in the Explorer and "*name* editing *file*" in the status bar, for about a minute. If you both change the same file, both of you get a warning. These signals go through a small file next to the changelog on the server.
- Uploads wait until a file has been unchanged for `sftpGuard.liveSyncDelay` ms (default 1500). `300` suits AI agents that write whole files at once: an edit then reaches the other PC in about 1.2 s.
- Skipped: ignored files, `.gitignore`d files (so `build/` and `.gradle/` in a normal Android project), and the folder names in `sftpGuard.scanPrune`. Deletes are not synced.
- Both of you need SSH access to the same server, and the team changelog on (the default). Watching the server needs a shell account with GNU `find` (any normal Linux server). Without it, server changes are picked up by the regular checks.

## Team changelog

Every upload made through SFTP Guard adds one line to a shared log on the server: who, which file, when, and how many lines were added or removed.

- The log lives in the SSH user's home folder (`~/.sftp-guard/`), never inside the website, so it can't be opened from the web.
- If you both log in with the **same** SSH user, it's shared automatically.
- If you use **different** SSH users, set `sftpGuard.changelog.remoteFile` on both machines to the same file that both users can write to, for example `/srv/shared/sftp-guard-changelog.jsonl`.
- Your name comes from `sftpGuard.yourName`. If that's empty, your Git `user.name` is used, then your Windows user name. Set it if you both have the same Windows user name.
- Only uploads made through SFTP Guard are logged. Uploads made through the SFTP extension's own commands, or another tool, are still caught by the hash checks, but they don't appear in the changelog.

## Backups

A copy of every version is kept on **your** computer, never on the server:

- the server's old version, just before an upload replaces it
- your old local version, plus any unsaved edits, just before a download or restore replaces it
- every version you upload or download

So if anyone overwrites anything, including with "Edit anyway", the old copy can be recovered from **Backups** in the panel, or with **SFTP Guard: Search All Backups**.

- **Where:** `Documents\SFTP Guard Backups\<project>` (setting `sftpGuard.backup.folder`). Inside are `log.jsonl` (one readable line per saved version: time, action, file, user, machine) and `objects/` (compressed contents).
- **Limits:** up to **5 GB** and **30 days** by default, whichever comes first. The oldest versions are removed first.
- **Space:** identical content is stored once and compressed, so 5 GB holds a lot of code.
- **Restore** puts the old version in your local file and backs up what was there first. Nothing is uploaded until you save, and that save goes through the normal server check.

| Status | Meaning | Editing |
|---|---|---|
| ✓ Synced | local = server | allowed |
| ⬆ Not uploaded | you changed it, server unchanged since your last sync | allowed |
| ⬇ Server newer | someone uploaded, you didn't change it | **blocked** |
| ⛔ Conflict | both sides changed since your last sync | **blocked** |
| ? Differs | different, and this machine has no sync record yet | **blocked** |

### How it tells "my edit" from "my friend's upload"

For each file it remembers the server hash from the last time **this machine** downloaded or uploaded it (the *base*). If the server still matches the base, the difference is yours and uploading is safe. If the server no longer matches the base, someone else changed it.

The first time you open a file that already matches the server, that becomes its base automatically. Running **Check All Files** once records a base for every file in one go.

## Setup (both of you)

1. Install the `.vsix`: **Extensions** panel → `…` menu → **Install from VSIX…**, or from a terminal:

   ```powershell
   code --install-extension sftp-sync-guard-0.1.0.vsix
   ```

2. Open the project. If `sftp.json` has `"uploadOnSave": true`, you'll be asked to switch it off. Choose **Turn it off in sftp.json**. After that, SFTP Guard does the upload-on-save and checks the server first.

   > **Why:** VS Code doesn't let one extension cancel another extension's save upload. While the SFTP extension uploads on save, SFTP Guard can only *warn* you that it overwrote something. It can't stop the upload.

3. Run **SFTP Guard: Check All Files Against Server** once, from the command palette (Ctrl+Shift+P).

Everything else in the SFTP extension (download, upload folder, remote explorer, sync commands) keeps working as before. Those commands don't go through the guard, though.

## Settings

Open them with the ⚙ button at the top of the SFTP Guard panel, or with Ctrl+, and a search for `sftpGuard`. **SFTP Guard: Set Your Name** changes the name your teammate sees. If sftp.json has profiles, click the server line in the panel to switch which one is watched.

| Setting | Default | |
|---|---|---|
| `sftpGuard.enabled` | `true` | Turn the guard on or off |
| `sftpGuard.uploadOnSave` | `true` | SFTP Guard uploads after a successful check. Keep `uploadOnSave: false` in sftp.json. |
| `sftpGuard.pollInterval` | `20` | Seconds between re-checks of open files. `0` turns this off. |
| `sftpGuard.ignoreLineEndings` | `false` | Treat CRLF and LF as equal. Only needed if one side converts line endings. |
| `sftpGuard.scanOnStartup` | `true` | Check all files when the project opens |
| `sftpGuard.scanInterval` | `10` | Minutes between automatic full checks. `0` turns this off. |
| `sftpGuard.progressPage` | `true` | Show the animated progress page for Download all, Upload all, Check All and Deep Check |
| `sftpGuard.progressAutoCloseSeconds` | `3` | Close the progress page this many seconds after it finishes. `0` keeps it open. |
| `sftpGuard.explorerBadges` | `true` | Show ↓ ! ? ↑ + marks in the Explorer and on tabs |
| `sftpGuard.scanPrune` | `[".git","node_modules"]` | Folder names skipped by *Check All Files*, at any depth (e.g. add `vendor`) |
| `sftpGuard.parallelConnections` | `4` | Connections used at once by Download all and Upload all (1–8) |
| `sftpGuard.liveSync` | `false` | Live sync for this project (see above) |
| `sftpGuard.liveSyncDelay` | `1500` | Live sync: ms a changed file must stay unchanged before it uploads (min 100) |
| `sftpGuard.batchDownloads` | `true` | Download all sends small files in compressed batches (one stream for up to 500 files). Turn off to download files one by one. |
| `sftpGuard.yourName` | `""` | Your name in the team changelog. Empty means your Git name, then your Windows user. |
| `sftpGuard.changelog.enabled` | `true` | Record uploads in the shared changelog on the server |
| `sftpGuard.changelog.remoteFile` | `""` | Changelog path on the server. Empty means `~/.sftp-guard/changelog-<project>.jsonl`. |
| `sftpGuard.changelog.notify` | `true` | Show a popup when a teammate uploads |
| `sftpGuard.backup.enabled` | `true` | Keep local backups of every version |
| `sftpGuard.backup.folder` | `""` | Backup location. Empty means `Documents\SFTP Guard Backups`. |
| `sftpGuard.backup.maxSizeGB` | `5` | Size limit per project. `0` means no size limit. |
| `sftpGuard.backup.maxAgeDays` | `30` | Age limit. `0` means keep until the size limit is reached. |
| `sftpGuard.profile` | `""` | Which `profiles` entry to use. Empty means `defaultProfile`. |

The guard also follows the `ignore` and `ignoreFile` settings in sftp.json.

## Supported sftp.json

- `host`, `port`, `username`, `password`, `privateKeyPath`, `passphrase` (string or `true` to prompt), `agent`, `remotePath`, `context`, `ignore`, `ignoreFile`, `profiles` + `defaultProfile`, `connectTimeout`, and multiple configs in an array.
- If there is no password and no key, it asks for the password once per session.
- **Not supported:** `protocol: "ftp"`, `hop` (jump hosts), `sshConfigPath` host aliases, `interactiveAuth`.

## Server requirements

Any Linux server with `sha256sum` (coreutils) or `shasum`. An account that can only do SFTP (no shell) still works: the extension downloads the file and hashes it locally, which is slower.

Batched downloads use GNU `tar` and `gzip` on the server (standard on Linux). The server streams the packed files straight back over SSH: nothing is written on the server's disk. Without GNU tar, files are downloaded one by one.

## Commands

All of these are in the command palette under **SFTP Guard:**:

- Check This File
- Check All Files
- Sync This File From Server
- Compare This File With Server
- Upload This File (Overwrite Server)
- Edit Anyway
- Actions for This File
- Reconnect / Reload sftp.json

The log is in **Output → SFTP Guard**.

## Updates

The extension checks this repo's latest GitHub Release every time VS Code starts, then every 6 hours while it stays open. When there's a newer version, a page opens in the editor with what's new and **Install update / Later / Skip this version / Open on GitHub**. Install downloads the `.vsix`, installs it with progress on the same page, then offers **Reload now**.

- Check right away: **SFTP Guard: Check for Updates**.
- **Private repo:** each person runs **SFTP Guard: Set GitHub Token** once and pastes a fine-grained token with *Contents: read* on this repo. The token is kept in VS Code's secret storage and is only sent to `api.github.com`.
- Turn off automatic checks with `sftpGuard.checkForUpdates: false`.

## Releasing a new version

1. Add a `## x.y.z` section to `CHANGELOG.md` and commit.
2. Bump the version, commit, tag, and push:

   ```powershell
   npm run release
   ```

   That bumps the patch number (0.1.0 → 0.1.1). Use `npm run release:minor` for 0.1.x → 0.2.0.

3. GitHub Actions runs the tests, builds the `.vsix`, and publishes a Release. The release notes come from the changelog section. Everyone's VS Code offers the update within a day, or right away with *Check for Updates*.

## Development

```powershell
npm install
npm run compile
node test/run.js
npm run package
```

`node test/run.js` starts a local test SSH server and runs the end-to-end checks.
