# dsh-session-menu-plus

Additions to the DeepSeek Harness sidebar Session list and file tree: **a Session menu on right-click**, **moving a Session to another workspace**, **Session deletion behind a confirmation**, and the file rows 0.3 leaves out.

Built for **DSH 0.3.0-rc.4** (`engines.dsh` is declared). What the platform already ships is not repeated here: `Mark as unread`, `Copy Session as Markdown`, `Download session log`, pin, rename, fork and archive are all rows of the stock Session menu now.

## What it does

- Right-click any Session row in the sidebar and that row's own "⋯" menu opens — no more aiming for the icon.
- The menu gains `Move to another workspace…` (folder icon): a picker lists every other workspace, and choosing one re-files the Session there.
- The move goes through the workspace registry's own `detachSession` / `attachSession` pair — the same two calls the shipped import uses — and reports `Moved to “<workspace>”`. A Session with running work is refused; a refused attach puts the row back where it was.
- Membership is what the sidebar groups by. The Session keeps its stored `cwd`, so its files and tools still work in the directory it was started in; only the group it is listed under changes.
- `Delete session` (danger colour, trash icon, separator above) asks first: `Delete this session?`, the Session title, and `Cancel` / `Delete session`.
- The outcome arrives as a notice: `Session deleted` on success, or one of "still running", "no longer exists", "delete failed".
- The only reason a delete is refused is a Session with a running agent. The row you currently have open can be deleted.
- Deletion is thorough: transcript directory, projection cache, spill, workspace membership, archive flag and registry index all go, then `api-session/removed` makes the Client drop the row immediately.

## Install

```bash
dsh plugin add dsh-session-menu-plus             # from the npm registry
dsh plugin add /path/to/dsh-session-menu-plus    # or straight from a checkout
```

The Harness plugin manager can also install either one. Restart Harness afterwards — Client modules are
loaded as a bundle.

## How it is built

- **The move row (Client, order 480)**: a `MenuItemButton` that raises a `Modal` listing every workspace except the one that already owns the Session. Confirming sends `POST /session-menu-plus/move`; the row appears only when the registry lists more than one target.
- **The move route (Host)**: `moveSession` in `index.js` validates both ids, refuses a running Session (`agents.get(id).status === 'running'`), refuses a target whose directory has gone (`workspace.status() === 'missing-dir'`), then calls `detachSession` on the owner and `attachSession` on the target. A failed attach restores the original membership.
- **The delete row (Client)**: `sidebar.workspaces.session.menu.item` injects a `MenuItemButton` (danger colour, trash icon, separator). Selecting it opens a `Modal`; confirming sends `POST /session-menu-plus/delete`; both outcomes use the shared `Toast`. No bespoke dialog, no edited built-in components.
- **The unread mark (Client)**: two seats, no new widgets. The toggle is a `MenuItemButton` in the menu list; the dot is one component in `sidebar.session.row.leading` — the 16px cell DSH already gives its own row-state marks (the schedule plugin's clock mark sits there too) — and it *is* the shared `StateDot` primitive at `state="done"`, so colour and geometry are the platform's, not ours. The cell only offers itself while the row's primary state is idle, so the dot never competes with a running or pending indicator. Marks live in `localStorage` under `dsh-session-menu-plus:unread` and follow the `storage` event, so two windows agree; nothing is written to the Host.
- **Right-click**: the `contextmenu` gesture is forwarded to that row's own "⋯" trigger, so the menu, focus handling, outside dismissal and shortcuts stay the built-in ones.
- **Host — the delete sequence, entirely through Host services, never by scanning directories**:
  1. Refuse only when `agents.get(id).status === 'running'`.
  2. `readHeader`: live instance → `sessionQuery.readSession` → `sessionPersistence.list`.
  3. For a live instance, `sessions.flush()` then `detachEntered`, so nothing keeps appending to files that are about to disappear.
  4. `sessionProjectionCache.delete(id)`.
  5. `workspaceRegistry.unarchiveSession(id)` plus `detachSession(id)` on every workspace.
  6. `sessionPersistence.locate(header)` gives the transcript path; delete the whole directory when only backend files remain (transcript plus `session.lock`), otherwise just the transcript.
  7. Remove the matching `spillStore` directory.
  8. Clear the registry's in-memory index (`headers`/`sessionPaths`/`missingSessionPaths`/`invalidSessionPaths`) so a stale list cannot re-materialise the row.
  9. `emit('api-session/removed')`; the Client refreshes its Session list.
- **Host services are all taken through `ctx.get()`**; a missing one degrades to a skipped step rather than a hard dependency. `webServer` and `connection` come from `ctx.inject`.

## Known limits

- A Session with a running agent is refused; everything else, including the row you have open, is deletable.
- A moved Session keeps its `cwd`. 0.3 offers no API that rewrites a stored Session header, so the conversation stays bound to the directory it was started in; the move changes which workspace lists it, not where its tools run.
- Moving refuses a Session that is running right now. Stop it first.
- Deleting the open Session leaves the conversation pane on the empty/onboarding state — the transcript directory and projection cache are already gone.
- Deletion does not prune `sessionIds` / `archivedSessionIds` / `pinnedSessionIds` from `workspace.json`: the platform exposes no removal API for them. A leftover entry is not rendered and has no effect.

## Verification

`verification/` holds screenshots from real runs: the right-click menu, the confirmation, the success notice with the row gone, and the refusal when deleting the row that is open.
`tests/delete-route.test.js` covers the delete route's success / in-use / missing / malformed branches and the move route's success / same-workspace / missing-target / running / malformed / refused-attach branches:

```bash
node --test tests/
```
