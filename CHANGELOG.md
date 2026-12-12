# Changelog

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
