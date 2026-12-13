# Changelog

Format: `app version` — date — data schema version. Newest first.

## 1.0.0 — 2026-12-13 — schema v1
First release.
- Popup: save the current tab or all tabs in the window, with nested category, read-by date, tags and notes
- Records the date each page was opened, the date it was saved and the date it was finished
- Manager: multi-level category tree with counts; smart views (due today, overdue, next 7 days, no date, done); search, sort and group; drag-and-drop to move; bulk actions; rename, move and delete categories
- A separate shelf per Chrome profile, each in its own sub-folder
- Readable and editable JSON files in a folder you choose; detects hand edits and conflicts
- Automatic and manual backups with one-click restore; JSON export/import (merge or replace); Markdown export
- Version numbers on the app and the data schema, with a migration framework
- Badge for overdue and due-today items; keyboard shortcuts Alt+Shift+S and Alt+Shift+M
