# dsh-session-menu-plus

Additions to the DeepSeek Harness sidebar Session list and file tree: **a Session menu on right-click**, **moving a Session to another workspace**, **Session deletion behind a confirmation**, and the file rows 0.3 leaves out.

Built for **DSH 0.3.0-rc.4** (`engines.dsh` is declared). The rows 0.3 introduces are kept here too, and each one calls the platform's own capability instead of re-implementing it: `Mark as read / unread` runs the `session.toggleRead` command and reads `completionUnread`, `Copy as Markdown` fetches the platform's `/api/session.markdown`, `Download session log` uses its `/api/session.export`. Pin, rename, fork and archive were never ours and stay where they are.

## What it does

- Right-click any Session row in the sidebar and that row's own "⋯" menu opens — no more aiming for the icon.
- `Mark as unread` / `Mark as read` (order 240) flips the platform's own read state through `session.toggleRead`, so the row and the status chip always agree.
- `Copy as Markdown` (450) and `Download session log` (455) call the platform's `/api/session.markdown` and `/api/session.export`; nothing is re-rendered here.
- `Move to another workspace…` (480, folder icon): a picker lists every other workspace, and choosing one re-files the Session there.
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

- **The move row (Client, order 480)**: a `MenuItemButton` that raises a `Modal`. The picker comes from the **Host `workspaceRegistry`** the Client already holds — `registry.list()` gives every workspace, its `sessionIds` say which one owns this Session, and the confirm calls `detachSession` on the owner then `attachSession` on the target: the same two calls the shipped chat import uses. A running Session (`agents.get(id).status`) is refused before any write, and a refused attach restores the original membership. No plugin route, no parallel bookkeeping.
- **The three reused rows (Client)**: each reads a platform service through `ctx.get()` and disappears when that service is absent, so a Client without `commands` / `uiSession` keeps the rest of the menu.
- **The delete row (Client)**: `sidebar.workspaces.session.menu.item` injects a `MenuItemButton` (danger colour, trash icon, separator). Selecting it opens a `Modal`; confirming sends `POST /session-menu-plus/delete`; both outcomes use the shared `Toast`. No bespoke dialog, no edited built-in components.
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
`tests/file-menu.test.js` covers the Session rows (ours after the shipped ones, the read row's command and both directions, the move row's picker) and every file row; `tests/delete-route.test.js` covers the delete route's success / in-use / missing / malformed branches; `tests/fs-ops.test.js` covers the file operations:

```bash
node --test tests/
```
