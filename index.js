/**
 * Host half: withdraw one Session for the Client's existing Session menu, then
 * let the Session catalog drop the row.
 *
 * The Client owns the menu row, the confirmation dialog, and the notice; this
 * half owns the bytes and the bookkeeping. It walks the same path the shipped
 * Archive already uses, so a deleted Session leaves nothing behind: transcript
 * through `sessionPersistence.locate`, projection cache through
 * `sessionProjectionCache`, spill directory, workspace membership, archive
 * marker, plus the registry's in-memory index.
 * @module dsh-session-menu-plus
 */

import { createHash } from 'node:crypto'
import { readdir, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { registerFsRoutes } from './fs-ops.js'

/** Route the Client's confirmation calls. */
const DELETE_ROUTE = '/session-menu-plus/delete'

/** Route the Client's workspace picker calls. */
const MOVE_ROUTE = '/session-menu-plus/move'

/** A workspace identity from the registry; anything else never reaches it. */
const WORKSPACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A stored Session identity; anything else never reaches the host services. */
const SESSION_ID = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The JSONL backend's transcript names; nothing else in a Session directory is ours to remove. */
const SESSION_ARTIFACT = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/u

/** What a Session directory may still hold after its transcript goes: the backend's writer lock. */
const SESSION_OWNED = /^(?:session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?|session\.lock)$/u

/** Host services this plugin needs to serve its route. */
export const inject = ['webServer', 'connection']

/**
 * Write one JSON reply.
 * @param response - the browser response to complete.
 * @param status - HTTP status code.
 * @param value - JSON-serializable body.
 */
function respond(response, status, value) {
  if (response.headersSent === true) {
    response.end()
    return
  }
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

/**
 * Read a small request body as UTF-8 text.
 * @param request - the incoming browser request.
 * @returns the decoded body.
 */
async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Borrow one optional Host service.
 * @param ctx - Host context.
 * @param name - service name.
 * @returns the service, or undefined when this Host does not publish it.
 */
function service(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * Read one Session's header, cheapest source first: the live instance, then a
 * direct read, then the backend listing.
 * @param ctx - Host context.
 * @param sessionId - Session to read.
 * @returns the header, or undefined when no backend knows this Session.
 */
async function readHeader(ctx, sessionId) {
  const live = service(ctx, 'sessions')?.get?.(sessionId)
  if (live?.header !== undefined) return live.header
  const query = service(ctx, 'sessionQuery')
  if (typeof query?.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      if (snapshot?.session !== undefined) return snapshot.session
    } catch {
      // Fall through to the backend listing.
    }
  }
  const persistence = service(ctx, 'sessionPersistence')
  if (typeof persistence?.list === 'function') {
    try {
      const listed = await persistence.list()
      return listed.find((item) => item.header?.id === sessionId)?.header
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Drop one Session from every workspace that still lists it.
 * @param registry - the workspace registry.
 * @param sessionId - Session to detach.
 */
async function detachFromWorkspaces(registry, sessionId) {
  for (const workspace of registry?.list?.() ?? []) {
    if (workspace.sessionIds?.includes(sessionId) !== true) continue
    try {
      await workspace.detachSession(sessionId)
    } catch {
      // One workspace refusing does not stop the deletion.
    }
  }
}

/**
 * Remove a Session's transcript and, when nothing else lives there, its
 * directory: only the backend's own files and writer lock may be inside.
 * @param locationPath - the transcript path the backend reported.
 */
async function removeTranscript(locationPath) {
  const name = basename(locationPath)
  if (SESSION_ARTIFACT.test(name) === false) {
    throw new Error(`refusing to delete unexpected Session artifact "${locationPath}"`)
  }
  const directory = dirname(locationPath)
  const entries = await readdir(directory).catch(() => [])
  const onlyOwned = entries.every((entry) => SESSION_OWNED.test(entry))
  await rm(onlyOwned ? directory : locationPath, { recursive: true, force: true })
}

/**
 * Remove the spill directory that belongs to one Session.
 * @param ctx - Host context.
 * @param sessionId - Session whose spilled tool output goes away.
 */
async function removeSpill(ctx, sessionId) {
  const root = service(ctx, 'spillStore')?.root
  if (typeof root !== 'string') return
  const directory = join(root, `session-${createHash('sha256').update(sessionId).digest('hex').slice(0, 12)}`)
  await rm(directory, { recursive: true, force: true }).catch(() => {})
}

/**
 * Forget one Session in the registry's in-memory index, so a later listing
 * cannot resurrect the row.
 * @param registry - the workspace registry.
 * @param sessionId - Session to forget.
 */
function forgetIndexed(registry, sessionId) {
  for (const key of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
    try {
      registry?.[key]?.delete?.(sessionId)
    } catch {
      // A read-only index is fine: the transcript is already gone.
    }
  }
}

/**
 * Read one Session's committed events through the persistence backend.
 * @param ctx - Host context.
 * @param sessionId - Session to read.
 * @returns the header and its events, or undefined when no backend has this Session.
 */
async function readLog(ctx, sessionId) {
  const persistence = service(ctx, 'sessionPersistence')
  if (typeof persistence?.open !== 'function') return undefined
  let reader
  try {
    reader = await persistence.open(sessionId, 'read')
  } catch {
    return undefined
  }
  try {
    const { events } = await reader.read(0, undefined)
    return { header: reader.header, events }
  } finally {
    await reader.close?.()
  }
}

/**
 * Re-file one Session under another workspace.
 *
 * The registry is the only writer of workspace membership, so the move is its
 * own `detachSession` + `attachSession` pair, refused before any write when
 * either side does not hold, and refused outright for a Session with running
 * work — the catalog would otherwise re-index a Session whose cwd disagrees
 * with the workspace it just joined.
 *
 * Membership is what the sidebar groups by; a Session keeps its stored `cwd`,
 * so its files and tools still work in the directory it was started in.
 * @param ctx - Host context.
 * @param sessionId - stored Session identity.
 * @param targetId - the workspace the picker chose.
 * @returns the outcome the Client turns into a notice.
 */
async function moveSession(ctx, sessionId, targetId) {
  if (typeof targetId !== 'string' || WORKSPACE_ID.test(targetId) === false) return { ok: false, code: 'invalid' }
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined) return { ok: false, code: 'unsupported' }

  if (service(ctx, 'agents')?.get?.(sessionId)?.status === 'running') return { ok: false, code: 'running' }

  let workspaces
  try {
    workspaces = registry.list()
  } catch {
    return { ok: false, code: 'failed' }
  }
  const source = workspaces.find((workspace) => workspace.sessionIds?.includes(sessionId) === true)
  const target = workspaces.find((workspace) => workspace.id === targetId)
  if (target === undefined) return { ok: false, code: 'missing' }
  if (source === undefined) return { ok: false, code: 'unattached' }
  if (source.id === target.id) return { ok: false, code: 'same' }
  if (target.status !== undefined) {
    let state
    try {
      state = await target.status()
    } catch {
      state = undefined
    }
    if (state === 'missing-dir') return { ok: false, code: 'target-missing' }
  }

  try {
    await source.detachSession(sessionId)
    await target.attachSession(sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`session-menu-plus: cannot move "${sessionId}": ${String(error)}`)
    // Put the row back where the reader left it when the attach side failed.
    try {
      // The registry's in-memory list is not the authority here: a detach that
      // threw leaves it stale either way, so the restore always runs.
      await source.attachSession(sessionId)
    } catch {
      // A refused restore still leaves the registry consistent: the row is detached, not duplicated.
    }
    return { ok: false, code: 'failed' }
  }

  const title = typeof target.title === 'string' && target.title.length > 0 ? target.title : target.path
  return { ok: true, title }
}

/**
 * Delete one Session and everything the Host keeps about it.
 * @param ctx - Host context.
 * @param sessionId - stored Session identity.
 * @returns the outcome the Client turns into a notice.
 */
async function deleteSession(ctx, sessionId) {
  if (service(ctx, 'agents')?.get?.(sessionId)?.status === 'running') return { ok: false, code: 'running' }

  const header = await readHeader(ctx, sessionId)
  if (header === undefined) return { ok: false, code: 'missing' }

  const sessions = service(ctx, 'sessions')
  const live = sessions?.get?.(sessionId)
  if (live !== undefined) {
    try {
      await sessions.flush?.(live)
    } catch {
      // A failed flush still leaves the on-disk transcript as the thing to delete.
    }
    try {
      const entry = sessions.liveEntryFor?.(live)
      if (entry !== undefined) sessions.detachEntered?.(entry)
    } catch {
      // Detaching is best effort; leaving files behind would be worse.
    }
  }

  try {
    await service(ctx, 'sessionProjectionCache')?.delete?.(sessionId)
  } catch {
    // Older Hosts have no cache deletion; the row is withdrawn either way.
  }

  const registry = service(ctx, 'workspaceRegistry')
  try {
    await registry?.unarchiveSession?.(sessionId)
  } catch {
    // Not archived, or the set is read-only.
  }
  await detachFromWorkspaces(registry, sessionId)

  const persistence = service(ctx, 'sessionPersistence')
  if (typeof persistence?.locate !== 'function') return { ok: false, code: 'unsupported' }
  const location = await persistence.locate(header)
  if (typeof location?.path !== 'string') return { ok: false, code: 'missing' }
  try {
    await removeTranscript(location.path)
  } catch (error) {
    ctx.logger?.warn?.(`session-menu-plus: cannot remove "${location.path}": ${String(error)}`)
    return { ok: false, code: 'failed' }
  }

  await removeSpill(ctx, sessionId)
  forgetIndexed(registry, sessionId)
  // The Session catalog's declared withdrawal relay: the Client drops this row
  // without waiting for another catalog pull.
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch {
    // The row still disappears on the next catalog pull.
  }
  return { ok: true }
}

/**
 * Serve Session deletion over the Host's own browser carrier; the Client's
 * confirmation dialog is the only caller.
 * @param ctx - Host context providing the route carrier and its trust fence.
 */
export function apply(ctx) {
  /**
   * Mount one POST route with the Host's browser-trust fence and Session identity check.
   * @param hostCtx - Host context carrying the web server and its fence.
   * @param path - exact route path.
   * @param handle - answers one validated Session identity.
   */
  function mount(hostCtx, path, handle) {
    hostCtx.effect(() => hostCtx.webServer.register({
      kind: 'exact',
      path,
      handler: async (request, response) => {
        if (hostCtx.connection.requestRejection(request) !== undefined) {
          respond(response, 403, { ok: false, code: 'forbidden' })
          return
        }
        if (request.method !== 'POST') {
          respond(response, 405, { ok: false, code: 'method' })
          return
        }
        try {
          const body = JSON.parse(await readBody(request))
          const sessionId = body?.sessionId
          if (typeof sessionId !== 'string' || SESSION_ID.test(sessionId) === false) {
            respond(response, 400, { ok: false, code: 'invalid' })
            return
          }
          respond(response, 200, await handle(hostCtx, sessionId, body))
        } catch (error) {
          hostCtx.logger?.warn?.(`session-menu-plus: ${path} failed: ${String(error)}`)
          respond(response, 500, { ok: false, code: 'failed' })
        }
      },
    }), `dsh-session-menu-plus: ${path}`)
  }

  ctx.inject(['webServer', 'connection'], (hostCtx) => {
    mount(hostCtx, DELETE_ROUTE, (host, sessionId) => deleteSession(host, sessionId))
    mount(hostCtx, MOVE_ROUTE, (host, sessionId, body) => moveSession(host, sessionId, body?.workspaceId))
    registerFsRoutes(hostCtx, { readHeader, readLog })
  })
}
