# Changelog

## 0.9.0

- **Live sync now follows the server itself.** A live connection watches the server folder, and any file that changes there comes down to your PC within about 2 seconds: an edit by your teammate, by Claude or git running on the server, or by any other tool. Before, only uploads made through SFTP Guard came down.
- Your teammate's uploads are now shown for your information only (Team Changes and the log), with no popups. Files arrive as "Updated from server", so there is one source of truth: what is live on the server.
- Files you changed too, or have unsaved edits in, are still never overwritten.

## 0.8.0

- **See who is editing what.** With Live sync on, a file your teammate is changing shows `✎` in the Explorer, and the status bar says e.g. "Friend editing Main.java". It also works when the change comes from another program, like Claude or Android Studio. If you both change the same file, both of you get a warning with **Compare**, before anything clashes. The marks go away about a minute after the edits stop.
- **Faster Live sync, adjustable.** New setting `sftpGuard.liveSyncDelay`: how long a changed file must stay unchanged before it uploads (default 1500 ms). At 300 ms, a new file reached the other PC in about 1.2 s in a test (it was about 3 s).

## 0.7.0

- **Live sync**, for two people working on the same project at the same time. Turn it on per project with **SFTP Guard: Turn Live Sync On/Off** (or click **Live sync** in the status bar to turn it off). Every file that changes on your PC uploads by itself after the usual check, also when another program changed it (Android Studio, git, a code generator). Your teammate's changes download to you by themselves. In a test, an edit reached the other PC in under 3 seconds.
- Teammate changes arrive through a live connection to the server that reports each upload the moment it happens, instead of the 20-second check. It reconnects by itself.
- Live sync never asks and never overwrites: a file changed on both sides, or with unsaved edits, is left for you and shown in the panel with **Compare**. Deleted files are not synced. Ignored folders and `sftpGuard.scanPrune` folders (`node_modules`, `.git`, …) are skipped.
- **Empty files are not uploaded over a server copy that has content.** That is usually a tool's bug, not an edit. Live sync and Upload all refuse it. Saving an empty file yourself asks first.
- Fixed: the very first teammate upload in a new project was not announced.

## 0.6.0

- **Download all is many times faster with many small files.** Small files (up to 10 MB each) now come down in batches: the server packs up to 500 of them into one compressed stream, and each file is saved as soon as it arrives. Before, every file waited for the server several times. In a test with 60 ms between this PC and the server, 600 small files took 0.9 s instead of 40 s, and 10,000 files took about 9 s. Batches spread over all connections. Big files still go one by one.
- Nothing is written on the server for this: the packed files stream straight back over SSH. Servers without GNU tar, or accounts without a shell, download files one by one as before. Turn batching off with `sftpGuard.batchDownloads`.
- Stop works in the middle of a batch: files that already arrived are kept whole, and the rest is not written.
- Large downloads no longer slow down as they go. The panel and Explorer marks now redraw a few times a second instead of after every file, and sync records are saved together instead of one at a time. That one-at-a-time saving was the biggest cost on projects with tens of thousands of files.

## 0.5.10

- **Stop ends a download right away.** Before, Stop waited for the files already downloading to finish. On a slow connection, or when a transfer hung, the page stayed on "Stopping…" for minutes or forever. Files that were still downloading are dropped and nothing of them is written, because a file is only saved once it has fully arrived.
- Stopping an upload still lets the files in progress finish, so no server file is left half-written. The page now says which files it is waiting for.
- The SFTP Guard output notes when Stop was pressed and how far the download or upload got.

## 0.5.9

- **Ignore from the SFTP Guard panel.** Right-click a file in Your changes, Different, Teammate changed or Both changed → **SFTP Guard: Ignore** or **Ignore This File Type**. Select several files to ignore them all at once. The panel re-checks right away instead of going empty until the next check.
- **Backups are grouped by day.** Today, Yesterday, then dates, each showing how many files it has. Open a day to see its files with the time, what happened (uploaded, downloaded, …) and the folder. Click a file to compare it, as before. The view now keeps more than the last 50 versions.

## 0.5.8

- **sftp.json can never be uploaded.** Files in `.vscode` (where sftp.json keeps the server password), `.git`, and anything on sftp.json's own ignore list never leave this PC, whatever the command. Before, **Upload Once** from the Command Palette could still send them after one question. Every upload now does a last check right before writing to the server.

## 0.5.7

- **Server files Windows can't store are skipped.** Linux allows names like `2a09:bac1::61.txt` (with `:`), but Windows can't create them, so they used to fail on every Download all and show up after every check. Checks now leave them out, and the check page and the SFTP Guard output say how many were skipped and why.
- The progress page no longer says "Stopped." when you didn't stop anything. It now says "Some files failed." when some transfers failed, and "Failed." when a check fails.

## 0.5.6

- **Check progress counts the listing too.** Both sides are listed at the same time, measured against the file counts from the previous check, so the ring moves during the part that takes most of the time on big projects. The first check ever shows a live "N found" count. The page now shows how many files were compared instead of "0 files".
- **Stop button** on the progress page for checks, downloads and uploads, plus the command **SFTP Guard: Stop Check / Download / Upload**. Transfers stop between files, so nothing is left half-written. A stopped check changes nothing.
- **Parallel transfers.** Download all / Upload all move several files at once, each over its own connection with the same login (`sftpGuard.parallelConnections`, default 4). During a full check the server hashes several batches at once. One failed file no longer stops the rest.
- **Time left** is based on the speed over the last few seconds and shows hours (e.g. "1 h 05 min") instead of "647 min".

## 0.5.5

- **Checking all files shows real progress.** It first lists both sides (quick, no contents read), works out exactly which files need hashing and how big they are, then hashes the server side and this PC at the same time in batches. The ring moves by size up to 100%, and the page shows files done of the total and MB checked of the total. Before, it sat at 0% until done.
- The progress page also opens for the first check after VS Code starts, not only when you click Check All. Clicking Check All while a background check is running puts the page on that check instead of hiding it. Checks every few minutes in the background still never open it.
- **Download size.** "Teammate changed", "Different" and "Both changed" show how much Download all would bring down (e.g. `60 · 300 MB`). The confirmation and the progress page show it too (35 MB of 300 MB). If the drive doesn't have room, the download is stopped before it starts, with a clear message.

## 0.5.4

- **Update checks survive network hiccups.** A check that can't reach GitHub now retries, and if api.github.com keeps failing it uses github.com instead (latest release, release notes and the .vsix download). Before, one dropped connection gave "update check failed: timeout".
- **Check for Updates** brings back the update page if it is already open.
- A failed manual check now says what happened and offers **Try again** and **Open releases page**.

## 0.5.3

- **Syncs can no longer run twice or clash.** Only one Download all / Upload all runs at a time. Clicking again, even after closing its progress tab, brings back the running one's page instead of starting a second copy.
- Every transfer of the same file waits its turn: a save-upload, Sync, Upload, Restore or Upload Once of a file that is being downloaded or uploaded runs after it, never at the same time. Different files still transfer in parallel.
- Check All waits until a running sync finishes, so it never compares half-written files. Open files that are being transferred are skipped by the 20-second re-check.
- Only one update install runs at a time.

## 0.5.2

- **Updates open as a page in the editor.** It shows what's new, then Install update, Later, Skip this version and Open on GitHub. After you click Install, the same page shows the download and install progress, then a checkmark and **Reload now**. If something fails, the error stays on the page with **Try again**.
- Checks for updates every time VS Code starts, not only when 6 hours have passed since the last check. While VS Code stays open it still re-checks every 6 hours.

## 0.5.1

- **Download all / Upload all on "Different" and "Both changed".** These groups had no group buttons, so files with no sync record (common the first time) had to be synced one by one. Both buttons now appear there, with one confirmation for the whole group. Every replaced copy is backed up first.
- Removed a stray upload icon that showed on group and summary rows and did nothing there.
- Progress page: the glow around the ring is no longer cut off, the auto-close countdown is a bar draining across the Close button instead of text, and tiny transfers show bytes (27 B) instead of 0.0 KB.

## 0.5.0

- **Animated progress page.** Download all, Upload all, Check All and Deep Check now open a progress page in the editor. It shows files moving between the server and this PC, a progress ring, file count, MB transferred, speed and time left. It turns into a green checkmark when done and closes after 3 seconds; move the mouse over it to keep it open. Settings: `sftpGuard.progressPage` (on/off) and `sftpGuard.progressAutoCloseSeconds` (0 keeps it open).
- **Ignore whole file types.** Right-click a file → **SFTP Guard: Ignore This File Type** ignores every file with that extension, such as all `.sql` or `.md` files, in every folder. Or use **Manage Ignored Files** → **Add a file type…**. Like other ignored files, they are not checked and not uploaded.

## 0.4.1

- **Ignore now skips checking and uploading.** Right-click → **SFTP Guard: Ignore** works for folders like logs and gallery and for files like config.php. Ignored files and folders show ⊘. The separate "Never Upload" option is merged into it, and anything already on that list is treated as ignored. **Upload Once** pushes an ignored file deliberately.

## 0.4.0

- **Much faster full check.** The server sends one listing of file sizes and timestamps, so no file contents are read. Only new or changed files are hashed, and everything else reuses the last hash. If nothing changed, nothing is read. On ~3,000 files plus 91 MB of images, a check went from 28.9 s to 0.22 s. A deep re-hash runs once a day, or on demand with **Deep Check**.
- **Ignore** (right-click → **SFTP Guard: Ignore**): folders you choose, like logs or gallery, are no longer checked and are skipped on the server too. Saving files in them still uploads, just without the check.
- **Never Upload** (right-click → **SFTP Guard: Never Upload**): for files like config.php or .env. They're not checked and never uploaded, and the Explorer shows ⊘. **Upload Once** pushes one deliberately, with a warning and a backup of the server's copy.
- **.gitignore** is respected and treated like Never Upload, including .gitignore files in subfolders. Turn it off with `sftpGuard.respectGitignore`.
- Update checks now run at startup and every 6 hours while VS Code is open, instead of once a day.
- Clearer upload-on-save question: "Who should upload your files when you save?", with **Use SFTP Guard (recommended)** or **Keep the SFTP extension**. Choosing SFTP Guard changes only that one line in sftp.json.

## 0.3.0

- **Team Changes**: every upload is recorded in a shared changelog on the server, kept in the SSH home folder and never in the website. The panel shows who changed which file and when, with +/− lines. **Show Changelog** opens the full history grouped by day.
- **You find out when your teammate uploads.** The changelog is checked every 20 seconds. You get a popup and a status bar alert that stays until you look. The affected files are marked ↓ in the Explorer and lock right away if open. If you have unsaved edits in one, you get a warning with Compare.
- **Backups**: every replaced or uploaded version is kept on your computer, compressed and stored once per unique content. The limits are 5 GB and 30 days, and the oldest versions go first. Compare or restore any version from the panel.
- ⚙ **Settings** button in the panel opens only SFTP Guard's settings. **Set Your Name** sets the name shown to your teammate, and you're asked once if you'd otherwise appear as a generic Windows user name.
- If sftp.json has **profiles**, the server line shows the active one. Click it to switch which server SFTP Guard watches.
- Calmer, easier-to-read Sync Status: one summary line, plain groups (Both changed, Teammate changed, Different, Your changes), and no stray colours from other extensions.

## 0.2.0

- New **SFTP Guard panel** in the Activity Bar. It shows the server connection, open files, and every out-of-sync file grouped into Conflicts, Changed on Server, and Not Uploaded. Each file has inline Compare, Download, and Upload buttons, and each group has Download all and Upload all. A badge on the icon counts the files that need attention.
- **Explorer marks** like Git's: ↓ server newer, ! conflict, ? differs, ↑ not uploaded, + new file. Folders that contain out-of-sync files get a dot.
- The whole project is checked when it opens and every 10 minutes after that, so a teammate's uploads appear on their own.

## 0.1.0

- First release.
- Opening a file checks its SHA-256 against the server. Files the server has a newer version of open read-only, with Sync, Compare, and Edit-anyway options.
- Uploads on save only after checking that the server hasn't changed since your last sync. Asks before overwriting.
- "Check All Files" compares the whole project in one pass and offers safe bulk download and upload.
- Update check against GitHub Releases, with one-click install.
