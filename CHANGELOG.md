# Changelog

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
