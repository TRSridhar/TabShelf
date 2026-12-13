# TabShelf — Tabs & Reading List Manager (Chrome extension)

**Version 1.0.0** · data schema v1

Save tabs into **nested categories** with a **date opened** and a **read-by date**. Each Chrome profile has its own shelf, stored as **readable, editable JSON files** in a folder you choose, with automatic **backups**, **import/export** and **version numbers** on both the app and the data.

## Install (takes about 1 minute)

1. Unzip `TabShelf-v1.0.0.zip` somewhere permanent, for example `Documents/TabShelf`. Chrome loads the extension from this folder, so don't delete it.
2. Open `chrome://extensions` and turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select the `tabshelf` folder (the one containing `manifest.json`).
4. Pin the TabShelf icon (puzzle-piece menu → pin).
5. The manager opens on first install. Click **Choose folder…** and pick where your files should go. When Chrome asks, choose **"Allow on every visit"**.
6. **Repeat steps 2–5 in each Chrome profile.** Extensions are installed per profile. You can pick the same folder each time, because every profile gets its own sub-folder.

## Using it

| Action | How |
|---|---|
| Save current tab | Click the icon or press **Alt+Shift+S** → choose a category and read-by date → **Save** (Ctrl+Enter) |
| Save every tab in the window | Popup → **Save all** (tabs already saved are skipped) |
| Save a link or page | Right-click → **Save link / Save this page to TabShelf** |
| Open the manager | Popup → **Open shelf**, or **Alt+Shift+M** |
| Nested categories | Type paths with `/`: `Learning/AI/Agents` |
| Move items | Drag rows onto a category, or select several → **Move to…** |
| Rename or move a category | Hover over it → ✎ and edit the full path (sub-categories and items move too) |
| Change the read-by date | Click the date chip on a row |
| Status | Click the pill: Unread → Reading → Done. Opening an unread item marks it Reading |
| Views | All · Due today · Overdue · Next 7 days · No date · Done |
| Search | Press `/` |

The toolbar icon badge shows how many items are **overdue or due today** (red if any are overdue).

## Where your data lives

```
<folder you chose>/
  you@gmail.com/                 ← one sub-folder per Chrome profile (the "profile label")
    tabshelf-data.json           ← all your items: readable and editable
    tabshelf-settings.json       ← your settings: readable and editable
    backups/
      tabshelf-data_2026-12-13_21-30-05_v1.0.0_auto.json
```

- The profile label defaults to the profile's Google account email. You can change it in **Settings**.
- Choose a folder inside **Google Drive / OneDrive / Dropbox** to get off-machine backups for free.
- TabShelf also keeps a copy inside Chrome, so it works even if the folder is unavailable. It writes to the folder whenever you make a change.

### Editing the file by hand

Edit `tabshelf-data.json` in any text editor and save, then switch back to the TabShelf tab. It detects the change and loads it automatically, after backing up its own copy first. You'll get a clear warning and recovery options in these cases:
- **Invalid JSON** → fix it and click *Re-check*, restore a backup, or overwrite the file with the copy kept in Chrome.
- **Both sides changed** (the file and the app) → you choose which one wins. The other is backed up.

Item format:

```json
{
  "id": "t_mabc12_x9f2kd",
  "title": "Building Effective Agents",
  "url": "https://example.com/agents",
  "category": "Learning/AI/Agents",
  "status": "unread",                 // unread | reading | done
  "openedAt": "2026-12-13T15:20:00.000Z",
  "savedAt": "2026-12-13T15:21:10.000Z",
  "targetDate": "2026-12-20",         // read-by date, or ""
  "tags": ["agents", "course"],
  "notes": "For Session 1 assignment",
  "updatedAt": "2026-12-13T15:21:10.000Z"
}
```

Missing fields are filled in, bad dates are cleared, and duplicate IDs are fixed when the file loads, so hand edits don't need to be perfect.

## Protection against corruption

- **Automatic backups** before every overwrite. By default there is at most one every 60 minutes and the last 20 are kept; both are configurable.
- Backups are also made **before** loading the file, restoring a backup, and importing.
- **Settings → Backups** lists every backup, each with a one-click **Restore**.
- File writes are atomic: Chrome writes to a temp file and swaps it in, so a crash can't leave a half-written file.
- **Export → Full backup (.json)** downloads everything (items + settings). **Import** accepts an export, a raw `tabshelf-data.json`, or any backup file, and lets you **Merge** (the newest version of each URL wins) or **Replace**.
- **Export → Reading list (.md)** is a human-readable checklist grouped by category.

## Versioning (for improving it incrementally)

There are two separate version numbers:

| | Where | When to bump |
|---|---|---|
| **App version** | `manifest.json` → `version` | Any release. Use `MAJOR.MINOR.PATCH`: 1.0.1 for a fix, 1.1.0 for a feature |
| **Data schema version** | `lib/store.js` → `SCHEMA_VERSION` | Only when the shape of the JSON changes |

Every data file, backup and export records both `appVersion` and `schemaVersion`. When you change the schema:

1. Increase `SCHEMA_VERSION` (e.g. to 2).
2. Add a step to `MIGRATIONS` in `lib/store.js`:
   ```js
   const MIGRATIONS = {
     1: (d) => { d.items.forEach(i => i.priority ??= 'normal'); d.schemaVersion = 2; return d; }
   };
   ```
3. Older files, backups and exports are upgraded automatically when loaded. If a file is *newer* than the installed app understands, TabShelf refuses to load it and asks you to update, so it never silently loses data.

To ship an update: edit the code, bump the version, record it in `CHANGELOG.md`, then click **↻ Reload** on the extension card in `chrome://extensions`. Your data is kept.

## Project structure

```
manifest.json        MV3 manifest (app version lives here)
background.js        tracks when tabs were opened, right-click menu, badge
lib/store.js         data model, validation, migrations, chrome.storage
lib/sync.js          folder sync (File System Access API), backups, import/export
lib/ui.js            DOM helpers
lib/theme.css        shared light/dark theme
popup/               quick-save popup
manager/             full-page shelf manager
icons/
```

## Permissions and why they're needed

`tabs` (read tab titles/URLs to save them) · `storage`, `unlimitedStorage` (keep the copy inside Chrome) · `contextMenus` (right-click save) · `alarms` (refresh the badge daily) · `favicon` (show site icons) · `identity`, `identity.email` (read the profile's email address to name its sub-folder; nothing is sent anywhere). TabShelf makes **no network requests**.

## Ideas for v1.1+

- Reminder notifications for items due today
- Import Chrome's built-in Reading List and bookmarks
- AI auto-categorize and summarize (fits the course theme)
- Snooze ("remind me next week") and recurring reading
- Restore a whole category as a Chrome tab group
