# Changelog

## 0.1.0

- First release.
- Opening a file checks its SHA-256 against the server. Files the server has a newer version of open read-only, with Sync, Compare, and Edit-anyway options.
- Uploads on save only after checking that the server hasn't changed since your last sync. Asks before overwriting.
- "Check All Files" compares the whole project in one pass and offers safe bulk download and upload.
- Update check against GitHub Releases, with one-click install.
