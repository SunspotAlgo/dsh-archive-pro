/**
 * HTTP routes bridging the archive-pro settings page to the host.
 */
import { existsSync, readFileSync, readdirSync, lstatSync, statSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { releaseArchivedSession } from './session-lifecycle.js';
import { collectTaskSessions } from './scheduled-sessions.js';
import { homedir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';

const SESSION_ID_RE = /^session-[0-9a-fA-F-]+$/;
const deletionCache = new Map();
const reconciliationState = new WeakMap();
let selfMutationDepth = 0;

function dshHome(host) {
    const root = host?.sessionPersistence?.root;
    if (typeof root === 'string' && /[\\/]sessions[\\/]?$/.test(root)) return dirname(resolve(root));
    const configured = process.env.DSH_HOME;
    if (configured !== undefined && configured.trim().length > 0) {
        return resolve(configured === '~' ? homedir() : /^~[\\/]/.test(configured) ? join(homedir(), configured.slice(2)) : configured);
    }
    return join(homedir(), '.dsh');
}

function readJson(path) {
    return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, data) {
    writeFileSync(path, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export function isSelfMutationActive() {
    return selfMutationDepth > 0;
}

export async function withSelfMutation(fn) {
    selfMutationDepth++;
    try {
        return await fn();
    }
    finally {
        selfMutationDepth--;
    }
}

const deletingSessionIds = new Set();
export function isSessionDeletionBlocked(host, id) {
    return deletingSessionIds.has(id) || deletedSessionIdSet(dshHome(host)).has(id);
}

function deletedSessionIds(home) {
    const path = join(home, 'storages', 'archive-manager-deleted.json');
    let stat;
    try {
        stat = statSync(path);
    }
    catch {
        deletionCache.delete(home);
        return [];
    }
    const cached = deletionCache.get(home);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.list;
    const ids = readJson(path).sessionIds;
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !SESSION_ID_RE.test(id))) {
        throw new Error('Invalid archive-pro deletion receipts');
    }
    const list = [...new Set(ids)];
    deletionCache.set(home, { mtimeMs: stat.mtimeMs, size: stat.size, list, set: new Set(list) });
    return list;
}

function deletedSessionIdSet(home) {
    deletedSessionIds(home);
    return deletionCache.get(home)?.set ?? new Set();
}

function updateDeletionCache(home, ids) {
    const path = join(home, 'storages', 'archive-manager-deleted.json');
    const stat = statSync(path);
    const list = [...ids];
    deletionCache.set(home, { mtimeMs: stat.mtimeMs, size: stat.size, list, set: new Set(list) });
}

function rememberDeletions(home, sessionIds) {
    const additions = [...new Set(sessionIds.filter(id => typeof id === 'string' && SESSION_ID_RE.test(id)))];
    if (additions.length === 0) return;
    const path = join(home, 'storages', 'archive-manager-deleted.json');
    const ids = [...new Set([...deletedSessionIds(home), ...additions])];
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, sessionIds: ids }) + '\n', 'utf8');
    renameSync(temporary, path);
    updateDeletionCache(home, ids);
}

function rememberDeletion(home, sessionId) {
    rememberDeletions(home, [sessionId]);
}

function addDirtyIds(dirtyIds, ids, deletedSet) {
    for (const id of ids) {
        if (typeof id === 'string' && deletedSet.has(id)) dirtyIds.add(id);
    }
}

function collectStoreKeys(source) {
    if (typeof source?.keys !== 'function') return [];
    try {
        return [...source.keys()];
    }
    catch {
        return [];
    }
}

function collectProjectionKeys(host, home, deletedSet, dirtyIds) {
    const table = host?.storageDomain?.get?.('session_projcache')?.table('sessions');
    if (table && typeof table.keys === 'function') {
        addDirtyIds(dirtyIds, collectStoreKeys(table), deletedSet);
        return table;
    }
    if (table && typeof table.entries === 'function') {
        try {
            for (const [id] of table.entries()) {
                if (deletedSet.has(id)) dirtyIds.add(id);
            }
        }
        catch {}
        return table;
    }
    return table;
}

function addDirtyIndexKeys(index, deletedSet, dirtyIds) {
    if (!index || typeof index.forEach !== 'function') return;
    try {
        index.forEach((_value, key) => {
            if (deletedSet.has(key)) dirtyIds.add(key);
        });
    }
    catch {}
}

function scanDeletedDisk(home, deletedSet, dirtyIds) {
    const perSessionDir = join(home, 'storages', 'session_projcache', 'sessions');
    if (existsSync(perSessionDir)) {
        for (const entry of readdirSync(perSessionDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            const id = entry.name.slice(0, -'.json'.length);
            if (deletedSet.has(id)) dirtyIds.add(id);
        }
    }
    const legacyPath = join(home, 'storages', 'session_projcache.json');
    if (!existsSync(legacyPath)) return;
    try {
        const cache = readJson(legacyPath);
        const sessions = cache.tables?.sessions;
        if (!sessions) return;
        let changed = false;
        for (const id of Object.keys(sessions)) {
            if (!deletedSet.has(id)) continue;
            dirtyIds.add(id);
            delete sessions[id];
            changed = true;
        }
        if (changed) writeJson(legacyPath, cache);
    }
    catch {}
}

async function runReconciliation(host, home, options) {
    const registry = host?.workspaceRegistry;
    const deletedSet = deletedSessionIdSet(home);
    if (!deletedSet.size || !registry) return;
    const dirtyIds = new Set();
    const dirtyWorkspaces = new Map();
    for (const workspace of registry.list()) {
        for (const id of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
            if (!deletedSet.has(id)) continue;
            dirtyIds.add(id);
            if (!dirtyWorkspaces.has(workspace)) dirtyWorkspaces.set(workspace, new Set());
            dirtyWorkspaces.get(workspace).add(id);
        }
    }
    const registryState = registry.requireState();
    addDirtyIds(dirtyIds, registryState.archivedSessionIds, deletedSet);
    addDirtyIds(dirtyIds, registryState.pinnedSessionIds, deletedSet);
    addDirtyIds(dirtyIds, collectStoreKeys(host?.agents?.store), deletedSet);
    addDirtyIds(dirtyIds, collectStoreKeys(host?.sessions?.store), deletedSet);
    addDirtyIds(dirtyIds, collectStoreKeys(host?.sessionPersistence?.tracker?.writers), deletedSet);
    for (const key of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
        addDirtyIndexKeys(registry[key], deletedSet, dirtyIds);
    }
    const projectionTable = collectProjectionKeys(host, home, deletedSet, dirtyIds);
    if (options.scanDisk === true) scanDeletedDisk(home, deletedSet, dirtyIds);
    const archived = registryState.archivedSessionIds.filter(id => !deletedSet.has(id));
    const pinned = (registryState.pinnedSessionIds ?? []).filter(id => !deletedSet.has(id));
    const stateChanged = archived.length !== registryState.archivedSessionIds.length
        || pinned.length !== (registryState.pinnedSessionIds ?? []).length;
    if (dirtyIds.size === 0 && !stateChanged) return;

    const dirIndex = options.scanDisk === true && dirtyIds.size > 0
        ? buildSessionDirIndex(home, host)
        : null;
    await registry.enqueueOperation(async () => {
        await withSelfMutation(async () => {
            for (const [workspace, ids] of dirtyWorkspaces) {
                for (const id of ids) await workspace.detachSession(id);
            }
            if (stateChanged) {
                const latestState = registry.requireState();
                const latestArchived = latestState.archivedSessionIds.filter(id => !deletedSet.has(id));
                const latestPinned = (latestState.pinnedSessionIds ?? []).filter(id => !deletedSet.has(id));
                if (latestArchived.length !== latestState.archivedSessionIds.length
                    || latestPinned.length !== (latestState.pinnedSessionIds ?? []).length) {
                    await registry.setState({ ...latestState, archivedSessionIds: latestArchived, pinnedSessionIds: latestPinned });
                }
            }
            for (const id of dirtyIds) {
                try {
                    await releaseArchivedSession(host, id);
                }
                catch (error) {
                    console.warn('archive-pro: failed to release deleted session:', error.message);
                }
                if (projectionTable) await projectionTable.delete(id);
                const recordPath = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`);
                rmSync(recordPath, { force: true });
                if (dirIndex) {
                    try {
                        const dir = sessionDirFromIndex(dirIndex, id);
                        if (dir !== null) rmSync(dir, { recursive: true, force: true });
                    }
                    catch (error) {
                        console.warn('archive-pro: skipped removing session dir during reconcile:', error.message);
                    }
                }
                forgetSessionIndex(registry, id);
            }
        });
    });
}

export function reconcileDeletedSessions(host, options = {}) {
    const home = dshHome(host);
    let state = reconciliationState.get(host);
    if (!state) {
        state = { running: null, rerun: false, rerunScanDisk: false };
        reconciliationState.set(host, state);
    }
    if (state.running) {
        state.rerun = true;
        state.rerunScanDisk = state.rerunScanDisk || options.scanDisk === true;
        return state.running;
    }
    const pending = withSelfMutation(async () => {
        try {
            await runReconciliation(host, home, options);
        }
        finally {
            state.running = null;
            if (state.rerun) {
                const rerunOptions = { scanDisk: state.rerunScanDisk };
                state.rerun = false;
                state.rerunScanDisk = false;
                void Promise.resolve().then(() => reconcileDeletedSessions(host, rerunOptions));
            }
        }
    });
    state.running = pending;
    return pending;
}

function legacyProjectionCachePath(home) {
    return join(home, 'storages', 'session_projcache.json');
}

function clearLegacyProjectionCacheBatch(home, sessionIds) {
    const path = legacyProjectionCachePath(home);
    if (!existsSync(path)) return;
    try {
        const cache = readJson(path);
        const sessions = cache.tables?.sessions;
        if (!sessions) return;
        let changed = false;
        for (const id of sessionIds) {
            if (id in sessions) {
                delete sessions[id];
                changed = true;
            }
        }
        if (changed) writeJson(path, cache);
    }
    catch {}
}

function buildSessionDirIndex(home, host) {
    const index = new Map();
    const linked = new Set();
    const sessionsRoot = host?.sessionPersistence?.root ?? join(home, 'sessions');
    if (!existsSync(sessionsRoot)) return Object.assign(index, { linked });
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const workspaceDir = join(sessionsRoot, entry.name);
        let records = [];
        try {
            records = readdirSync(workspaceDir, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const record of records) {
            if (!record.isFile() && !record.isDirectory() && !record.isSymbolicLink()) continue;
            const dir = join(workspaceDir, record.name);
            let info;
            try {
                info = lstatSync(dir);
            }
            catch {
                continue;
            }
            if (info.isSymbolicLink()) {
                linked.add(record.name);
                continue;
            }
            if (!info.isDirectory()) continue;
            index.set(record.name, dir);
        }
    }
    return Object.assign(index, { linked });
}

async function clearProjectionCache(host, home, sessionId) {
    const domain = host?.storageDomain?.get?.('session_projcache');
    if (domain) await domain.table('sessions').delete(sessionId);
    const recordPath = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
    rmSync(recordPath, { force: true });
    clearLegacyProjectionCacheBatch(home, [sessionId]);
}

function sessionDirFromIndex(index, sessionId) {
    const dir = index.get(sessionId) ?? null;
    if (dir !== null) return dir;
    if (index.linked?.has(sessionId)) throw httpError(409, 'Refusing a linked session directory');
    return null;
}

export async function deleteArchivedSession(host, sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        throw httpError(400, `invalid session id: ${sessionId}`);
    }
    const home = dshHome(host);
    const registry = host?.workspaceRegistry;
    if (typeof registry?.enqueueOperation !== 'function') {
        throw httpError(503, 'workspace registry is unavailable');
    }
    let deleted = false;
    await withSelfMutation(async () => {
        await registry.enqueueOperation(async () => {
            const state = registry.requireState();
            if (!state.archivedSessionIds.includes(sessionId)) {
                throw httpError(400, `session is not archived: ${sessionId}`);
            }
            const dir = sessionDirFromIndex(buildSessionDirIndex(home, host), sessionId);
            deletingSessionIds.add(sessionId);
            try {
                await releaseArchivedSession(host, sessionId);
                await clearProjectionCache(host, home, sessionId);
                for (const workspace of registry.list()) {
                    if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
                        await workspace.detachSession(sessionId);
                    }
                }
                if (dir !== null) rmSync(dir, { recursive: true, force: true });
                const latestState = registry.requireState();
                await registry.setState({
                    ...latestState,
                    archivedSessionIds: latestState.archivedSessionIds.filter((id) => id !== sessionId),
                    pinnedSessionIds: (latestState.pinnedSessionIds ?? []).filter((id) => id !== sessionId),
                });
                rememberDeletion(home, sessionId);
                forgetSessionIndex(registry, sessionId);
                deleted = true;
            } finally { deletingSessionIds.delete(sessionId); }
        });
    });
    if (deleted) {
        try { host.emit?.('api-session/removed', sessionId); }
        catch (error) { console.warn('archive-pro: sidebar notification failed:', error.message); }
    }
    return { deleted: true };
}

async function emitRemovedSessions(host, sessionIds) {
    for (let i = 0; i < sessionIds.length; i++) {
        try { host.emit?.('api-session/removed', sessionIds[i]); }
        catch (error) { console.warn('archive-pro: sidebar notification failed:', error.message); }
        if ((i + 1) % 20 === 0 && i + 1 < sessionIds.length) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }
}

export async function batchDeleteArchivedSessions(host, sessionIds) {
    if (!Array.isArray(sessionIds)) throw httpError(400, 'sessionIds must be an array');
    const unique = [...new Set(sessionIds.filter(id => typeof id === 'string' && SESSION_ID_RE.test(id)))];
    if (unique.length === 0) return { deleted: 0, failed: 0, total: 0, errors: [] };
    const registry = host?.workspaceRegistry;
    if (typeof registry?.enqueueOperation !== 'function') {
        throw httpError(503, 'workspace registry is unavailable');
    }
    const home = dshHome(host);
    const errors = [];
    const succeededIds = [];
    await withSelfMutation(async () => {
        await registry.enqueueOperation(async () => {
            const dirIndex = buildSessionDirIndex(home, host);
            const initialState = registry.requireState();
            const archivedSet = new Set(initialState.archivedSessionIds);
            const heldIds = [];
            try {
                for (const id of unique) {
                    if (!archivedSet.has(id)) {
                        errors.push({ sessionId: id, error: `session is not archived: ${id}` });
                        continue;
                    }
                    deletingSessionIds.add(id);
                    try {
                        const dir = sessionDirFromIndex(dirIndex, id);
                        await releaseArchivedSession(host, id);
                        const domain = host?.storageDomain?.get?.('session_projcache');
                        if (domain) await domain.table('sessions').delete(id);
                        rmSync(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), { force: true });
                        for (const workspace of registry.list()) {
                            if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(id)) {
                                await workspace.detachSession(id);
                            }
                        }
                        if (dir !== null) rmSync(dir, { recursive: true, force: true });
                        heldIds.push(id);
                        succeededIds.push(id);
                    }
                    catch (error) {
                        deletingSessionIds.delete(id);
                        errors.push({ sessionId: id, error: error instanceof Error ? error.message : String(error) });
                    }
                }
                if (succeededIds.length > 0) {
                    clearLegacyProjectionCacheBatch(home, succeededIds);
                    const succeededSet = new Set(succeededIds);
                    const latestState = registry.requireState();
                    await registry.setState({
                        ...latestState,
                        archivedSessionIds: latestState.archivedSessionIds.filter(id => !succeededSet.has(id)),
                        pinnedSessionIds: (latestState.pinnedSessionIds ?? []).filter(id => !succeededSet.has(id)),
                    });
                    rememberDeletions(home, succeededIds);
                    for (const id of succeededIds) {
                        forgetSessionIndex(registry, id);
                    }
                }
            }
            finally {
                for (const id of heldIds) deletingSessionIds.delete(id);
            }
        });
    });
    if (succeededIds.length > 0) {
        await emitRemovedSessions(host, succeededIds);
    }
    return { deleted: succeededIds.length, failed: errors.length, total: unique.length, errors };
}

export async function archiveSessions(host, sessionIds) {
    if (!Array.isArray(sessionIds)) throw httpError(400, 'sessionIds must be an array');
    const registry = host?.workspaceRegistry;
    if (typeof registry?.archiveSession !== 'function') {
        throw httpError(503, '当前宿主不支持归档会话。');
    }
    const unique = [...new Set(sessionIds.filter(id => typeof id === 'string' && SESSION_ID_RE.test(id)))];
    let archived = 0;
    const errors = [];
    await withSelfMutation(async () => {
        for (const id of unique) {
            try {
                await registry.archiveSession(id, { stopActivity: true });
                archived++;
            }
            catch (error) {
                errors.push({ sessionId: id, error: error instanceof Error ? error.message : String(error) });
            }
        }
    });
    return { archived, failed: errors.length, total: unique.length, errors };
}

function forgetSessionIndex(registry, id) {
    for (const key of ['headers', 'sessionPaths', 'missingSessionPaths', 'invalidSessionPaths']) {
        registry[key]?.delete?.(id);
    }
}

function httpError(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function sendJson(response, status, body) {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(payload),
    });
    response.end(payload);
}

function isSameOrigin(request) {
    const origin = request.headers['origin'];
    if (origin === undefined) return true;
    try {
        return new URL(origin).host === request.headers['host'];
    }
    catch {
        return false;
    }
}

function readJsonBody(request, maxBytes = 262144) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let done = false;
        request.on('data', (chunk) => {
            if (done) return;
            size += chunk.length;
            if (size > maxBytes) {
                done = true;
                reject(new Error('request body too large'));
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => {
            if (done) return;
            done = true;
            const text = Buffer.concat(chunks).toString('utf8');
            if (text.trim() === '') {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(text));
            }
            catch (error) {
                reject(new Error(`invalid json body: ${error.message}`));
            }
        });
        request.on('error', reject);
    });
}

function dirSizeBytes(dirPath) {
    let total = 0;
    try {
        for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
            const full = join(dirPath, entry.name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) total += dirSizeBytes(full);
            else if (entry.isFile()) {
                try { total += statSync(full).size; } catch {}
            }
        }
    } catch {}
    return total;
}

function buildWorkspaceLookup(host, workspaceJson) {
    const sessionToWs = new Map();
    const workspaces = [];
    if (host?.workspaceRegistry && typeof host.workspaceRegistry.list === 'function') {
        for (const ws of host.workspaceRegistry.list()) {
            const id = ws.id;
            const title = ws.title || (ws.path ? basename(ws.path) : id);
            const path = ws.path || '';
            workspaces.push({ id, title, path });
            const sids = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
            for (const sid of sids) sessionToWs.set(sid, { id, title, path });
        }
    }
    if (workspaceJson?.tables?.workspaces) {
        const seenWs = new Set(workspaces.map(w => w.id));
        for (const [id, ws] of Object.entries(workspaceJson.tables.workspaces)) {
            const title = ws.title || (ws.path ? basename(ws.path) : id);
            const path = ws.path || '';
            if (!seenWs.has(id)) { workspaces.push({ id, title, path }); seenWs.add(id); }
            for (const sid of (ws.sessionIds ?? [])) {
                if (!sessionToWs.has(sid)) sessionToWs.set(sid, { id, title, path });
            }
        }
    }
    return { sessionToWs, workspaces };
}

function extractCacheSummary(record) {
    const title = record?.rows?.title?.val;
    const createdAt = record?.identity?.createdAt;
    const lastActiveAt = [
        record?.rows?.sessionListMetadata?.val?.lastPromptAt,
        record?.rows?.timeContext?.val?.lastMessageTime,
        createdAt,
    ].find(v => typeof v === 'number' && Number.isFinite(v));
    const summary = {};
    if (typeof title === 'string' && title.trim().length > 0) summary.title = title;
    if (typeof createdAt === 'number') summary.createdAt = createdAt;
    if (typeof lastActiveAt === 'number') summary.lastActiveAt = lastActiveAt;
    if (record?.rows?.turnBoundary?.val?.openTurnStartSeq != null) summary.isTurnOpen = true;
    return summary;
}

function readPerSessionCache(home) {
    const dir = join(home, 'storages', 'session_projcache', 'sessions');
    if (!existsSync(dir)) return {};
    const out = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -'.json'.length);
        try {
            const record = readJson(join(dir, entry.name))?.record;
            const summary = extractCacheSummary(record);
            if (Object.keys(summary).length > 0) out[id] = summary;
        }
        catch {}
    }
    return out;
}

function readLegacyTitleCache(home) {
    const path = join(home, 'storages', 'session_projcache.json');
    if (!existsSync(path)) return {};
    try {
        const cache = readJson(path);
        const out = {};
        for (const [id, record] of Object.entries(cache.tables?.sessions ?? {})) {
            out[id] = extractCacheSummary(record);
        }
        return out;
    }
    catch {
        return {};
    }
}

function readTitleCache(home) {
    const out = readLegacyTitleCache(home);
    for (const [id, summary] of Object.entries(readPerSessionCache(home))) {
        out[id] = { ...out[id], ...summary };
    }
    return out;
}

function overlayMemoryTitles(titles, host, sessionIds) {
    const table = host?.storageDomain?.get?.('session_projcache')?.table('sessions');
    if (!table || typeof table.get !== 'function') return titles;
    for (const id of sessionIds) {
        const record = table.get(id);
        if (!record) continue;
        const summary = extractCacheSummary(record);
        if (Object.keys(summary).length > 0) {
            titles[id] = { ...titles[id], ...summary };
        }
    }
    return titles;
}

export function listArchivedSessions(host) {
    const home = dshHome(host);
    const workspacePath = join(home, 'storages', 'workspace.json');
    const workspace = existsSync(workspacePath) ? readJson(workspacePath) : null;
    const archived = host?.workspaceRegistry?.archivedSessionIds ?? workspace?.global?.archivedSessionIds ?? [];
    const pinnedSet = new Set(host?.workspaceRegistry?.requireState?.()?.pinnedSessionIds ?? workspace?.global?.pinnedSessionIds ?? []);
    const titles = overlayMemoryTitles(readTitleCache(home), host, archived);
    const dirIndex = buildSessionDirIndex(home, host);
    const { sessionToWs, workspaces } = buildWorkspaceLookup(host, workspace);
    const deleted = deletedSessionIdSet(home);
    const sessions = archived.filter(id => !deleted.has(id)).map((sessionId) => {
        const dir = sessionDirFromIndex(dirIndex, sessionId);
        const ws = sessionToWs.get(sessionId) ?? null;
        return {
            sessionId,
            title: titles[sessionId]?.title ?? null,
            createdAt: titles[sessionId]?.createdAt ?? null,
            onDisk: dir !== null,
            sizeBytes: dir !== null ? dirSizeBytes(dir) : 0,
            workspaceId: ws ? ws.id : null,
            workspaceTitle: ws ? ws.title : null,
            isPinned: pinnedSet.has(sessionId),
        };
    });
    return { sessions, workspaces };
}

export async function deleteSessionFromMenu(host, sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        throw httpError(400, 'invalid session id');
    }
    if (deletedSessionIdSet(dshHome(host)).has(sessionId)) return { deleted: true };
    if (typeof host.workspaceRegistry?.archiveSession !== 'function') {
        throw httpError(503, '当前宿主不支持归档会话。');
    }
    return withSelfMutation(async () => {
        await host.workspaceRegistry.archiveSession(sessionId, { stopActivity: true });
        return deleteArchivedSession(host, sessionId);
    });
}

export async function restoreArchivedSession(host, sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
        throw httpError(400, `invalid session id: ${sessionId}`);
    }
    const registry = host?.workspaceRegistry;
    if (!registry || typeof registry.enqueueOperation !== 'function') {
        throw new Error('workspace registry is unavailable');
    }
    if (typeof registry.unarchiveSession === 'function') {
        const restored = registry.archivedSessionIds.includes(sessionId);
        await registry.unarchiveSession(sessionId);
        return { restored };
    }
    let restored = false;
    await registry.enqueueOperation(async () => {
        const state = registry.requireState();
        const archived = state?.archivedSessionIds;
        if (!Array.isArray(archived) || !archived.includes(sessionId)) return;
        await registry.setState({
            ...state,
            archivedSessionIds: archived.filter((id) => id !== sessionId),
        });
        restored = true;
    });
    return { restored };
}

export async function batchRestoreArchivedSessions(host, sessionIds) {
    if (!Array.isArray(sessionIds)) throw httpError(400, 'sessionIds must be an array');
    const unique = [...new Set(sessionIds.filter(id => typeof id === 'string' && SESSION_ID_RE.test(id)))];
    let restored = 0;
    const errors = [];
    for (const id of unique) {
        try {
            const res = await restoreArchivedSession(host, id);
            if (res.restored) restored++;
        } catch (error) {
            errors.push({ sessionId: id, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return { restored, failed: errors.length, total: unique.length, errors };
}

/**
 * List the Sessions that scheduled tasks created and that are not archived yet.
 *
 * The schedule service is optional: without it the page reports that the
 * feature is unavailable instead of failing.
 * @param host - the Host context.
 * @returns the archivable task Sessions, plus scan statistics.
 */
/**
 * Collect the Sessions that still exist.
 *
 * A scheduled task's delivery history keeps naming every session it ever
 * created, so the history alone cannot tell a live session from one the user
 * deleted. A session counts as alive when the registry still lists it or its
 * log directory is still on disk.
 * @param host - the Host context.
 * @param home - the DSH home directory.
 * @param workspace - the parsed workspace.json, or null.
 * @param sessionToWs - the session-to-workspace lookup.
 * @returns the set of live session identities.
 */
function liveSessionIds(host, home, workspace, sessionToWs) {
    const alive = new Set();
    // The registry knows the sessions the workspace still holds.
    for (const sessionId of sessionToWs.keys()) alive.add(sessionId);
    // A session whose directory is still on disk is alive even when the
    // registry has not caught up with it yet.
    const sessionsRoot = host?.sessionPersistence?.root ?? join(home, 'sessions');
    if (!existsSync(sessionsRoot)) return alive;
    let workspaceDirs = [];
    try {
        workspaceDirs = readdirSync(sessionsRoot, { withFileTypes: true });
    }
    catch {
        return alive;
    }
    for (const workspaceDir of workspaceDirs) {
        if (!workspaceDir.isDirectory()) continue;
        let entries = [];
        try {
            entries = readdirSync(join(sessionsRoot, workspaceDir.name), { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            // Directories are named either \`session-<id>\` or a bare uuid.
            alive.add(entry.name);
            if (!entry.name.startsWith('session-')) alive.add(`session-${entry.name}`);
        }
    }
    return alive;
}

function isSessionRunning(host, sessionId, summary) {
    if (summary?.isTurnOpen === true) return true;
    const agent = host?.agents?.get?.(sessionId);
    if (!agent) return false;
    if (agent.running === true || agent.busy === true) return true;
    if (agent.isIdle === false) return true;
    return false;
}

function sessionLastActiveMs(summary, dir) {
    if (typeof summary?.lastActiveAt === 'number' && Number.isFinite(summary.lastActiveAt)) return summary.lastActiveAt;
    if (typeof summary?.createdAt === 'number' && Number.isFinite(summary.createdAt)) return summary.createdAt;
    if (dir !== null) {
        try { return statSync(dir).mtimeMs; } catch {}
    }
    return null;
}

export async function listScheduledSessions(host, options = {}) {
    const home = dshHome(host);
    const minAgeMs = Number.isFinite(options.minAgeMs) && options.minAgeMs > 0 ? options.minAgeMs : 0;
    const includeAll = options.includeAll === true;
    const scan = await collectTaskSessions(host, { minAgeMs });
    if (!scan.available && !includeAll) {
        return {
            available: false,
            sessions: [],
            discovered: 0,
            archivable: 0,
            tasks: 0,
            pruned: false,
            skippedRecent: 0,
            skippedRunning: 0,
            skippedGone: 0,
            skippedArchived: 0,
            total: 0,
            minAgeMs,
            includeAll: false,
        };
    }

    const archived = new Set(host?.workspaceRegistry?.archivedSessionIds ?? []);
    const deleted = deletedSessionIdSet(home);
    const pinnedSet = new Set(host?.workspaceRegistry?.requireState?.()?.pinnedSessionIds ?? []);
    const dirIndex = buildSessionDirIndex(home, host);
    const workspacePath = join(home, 'storages', 'workspace.json');
    const workspace = existsSync(workspacePath) ? readJson(workspacePath) : null;
    const { sessionToWs } = buildWorkspaceLookup(host, workspace);
    const fullTaskIds = includeAll && scan.available && minAgeMs > 0
        ? new Set((await collectTaskSessions(host, { minAgeMs: 0 })).sessions.keys())
        : new Set(scan.sessions.keys());

    const manualCandidateIds = new Set();
    if (includeAll) {
        for (const id of sessionToWs.keys()) {
            if (SESSION_ID_RE.test(id) && !fullTaskIds.has(id)) manualCandidateIds.add(id);
        }
        for (const id of dirIndex.keys()) {
            if (SESSION_ID_RE.test(id) && !fullTaskIds.has(id)) manualCandidateIds.add(id);
        }
    }

    const titleTargets = includeAll
        ? [...new Set([...scan.sessions.keys(), ...manualCandidateIds])]
        : [...scan.sessions.keys()];
    const titles = overlayMemoryTitles(readTitleCache(home), host, titleTargets);

    // The delivery history names every session a task ever created, including
    // the ones the user deleted long ago. Only the sessions that still exist
    // can be archived, so the count must not be the raw history size.
    const alive = liveSessionIds(host, home, workspace, sessionToWs);

    const sessions = [];
    let skippedGone = 0;
    let skippedArchived = 0;
    let skippedRecent = scan.skippedRecent;
    let skippedRunning = scan.skippedRunning;
    let manualTotal = 0;
    const cutoff = minAgeMs > 0 ? Date.now() - minAgeMs : null;

    for (const entry of scan.sessions.values()) {
        const sessionId = entry.sessionId;
        // The history outlives the session it names. A session that is in
        // neither the registry nor on disk is gone: the user deleted it, or
        // it was cleaned up. It cannot be archived, and it must not inflate
        // the count of sessions that are still there.
        if (!alive.has(sessionId)) {
            skippedGone += 1;
            continue;
        }
        // Already archived: it is in the archive the other tab manages.
        if (archived.has(sessionId)) {
            skippedArchived += 1;
            continue;
        }
        if (deleted.has(sessionId)) continue;
        const dir = sessionDirFromIndex(dirIndex, sessionId);
        const ws = sessionToWs.get(sessionId) ?? null;
        sessions.push({
            sessionId,
            title: titles[sessionId]?.title ?? null,
            createdAt: titles[sessionId]?.createdAt ?? null,
            lastActiveAt: sessionLastActiveMs(titles[sessionId], dir),
            onDisk: dir !== null,
            sizeBytes: dir !== null ? dirSizeBytes(dir) : 0,
            workspaceId: ws ? ws.id : null,
            workspaceTitle: ws ? ws.title : null,
            isPinned: pinnedSet.has(sessionId),
            taskTitle: entry.taskTitle,
            taskId: entry.taskId,
            taskStatus: entry.taskStatus,
            deliveredAt: entry.deliveredAt,
            isScheduled: true,
        });
    }

    if (includeAll) {
        for (const sessionId of manualCandidateIds) {
            if (deleted.has(sessionId)) continue;
            manualTotal += 1;
            if (archived.has(sessionId)) {
                skippedArchived += 1;
                continue;
            }
            const summary = titles[sessionId];
            if (isSessionRunning(host, sessionId, summary)) {
                skippedRunning += 1;
                continue;
            }
            const dir = sessionDirFromIndex(dirIndex, sessionId);
            const lastActiveAt = sessionLastActiveMs(summary, dir);
            if (cutoff !== null && (lastActiveAt === null || lastActiveAt > cutoff)) {
                skippedRecent += 1;
                continue;
            }
            const ws = sessionToWs.get(sessionId) ?? null;
            sessions.push({
                sessionId,
                title: summary?.title ?? null,
                createdAt: summary?.createdAt ?? null,
                lastActiveAt,
                onDisk: dir !== null,
                sizeBytes: dir !== null ? dirSizeBytes(dir) : 0,
                workspaceId: ws ? ws.id : null,
                workspaceTitle: ws ? ws.title : null,
                isPinned: pinnedSet.has(sessionId),
                taskTitle: null,
                taskId: null,
                taskStatus: null,
                deliveredAt: null,
                isScheduled: false,
            });
        }
    }

    sessions.sort((a, b) => (b.lastActiveAt ?? b.createdAt ?? 0) - (a.lastActiveAt ?? a.createdAt ?? 0));
    return {
        available: true,
        sessions,
        // The number of sessions that really exist and are ready to archive.
        discovered: sessions.length,
        archivable: sessions.length,
        // How many sessions the delivery history (plus manual history when includeAll) mentions in total.
        total: scan.total + manualTotal,
        tasks: scan.tasks,
        pruned: scan.pruned,
        skippedRecent,
        skippedRunning,
        skippedGone,
        skippedArchived,
        minAgeMs,
        includeAll,
    };
}

export function mountArchiveRoutes(host) {
    const disposers = [
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/list',
            handler: async (request, response) => {
                if (request.method !== 'GET') {
                    response.writeHead(405, { allow: 'GET' });
                    response.end();
                    return;
                }
                try {
                    await reconcileDeletedSessions(host);
                    const data = listArchivedSessions(host);
                    sendJson(response, 200, { ok: true, ...data });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/restore',
            handler: async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405, { allow: 'POST' });
                    response.end();
                    return;
                }
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'untrusted origin' });
                    return;
                }
                try {
                    const body = await readJsonBody(request);
                    const sessionId = body?.sessionId;
                    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
                        sendJson(response, 400, { error: 'invalid session id' });
                        return;
                    }
                    sendJson(response, 200, { ok: true, ...(await restoreArchivedSession(host, sessionId)) });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/delete',
            handler: async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405, { allow: 'POST' });
                    response.end();
                    return;
                }
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'untrusted origin' });
                    return;
                }
                try {
                    const body = await readJsonBody(request);
                    const sessionId = body?.sessionId;
                    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
                        sendJson(response, 400, { error: 'invalid session id' });
                        return;
                    }
                    sendJson(response, 200, { ok: true, ...(await (body.archiveFirst === true ? deleteSessionFromMenu(host, sessionId) : deleteArchivedSession(host, sessionId))) });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/batch-delete',
            handler: async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405, { allow: 'POST' });
                    response.end();
                    return;
                }
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'untrusted origin' });
                    return;
                }
                try {
                    const body = await readJsonBody(request);
                    const result = await batchDeleteArchivedSessions(host, body?.sessionIds);
                    sendJson(response, 200, { ok: true, ...result });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/batch-restore',
            handler: async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405, { allow: 'POST' });
                    response.end();
                    return;
                }
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'untrusted origin' });
                    return;
                }
                try {
                    const body = await readJsonBody(request);
                    const result = await batchRestoreArchivedSessions(host, body?.sessionIds);
                    sendJson(response, 200, { ok: true, ...result });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/scheduled-sessions',
            handler: async (request, response) => {
                if (request.method !== 'GET') {
                    response.writeHead(405, { allow: 'GET' });
                    response.end();
                    return;
                }
                try {
                    // The page chooses how old a delivery must be before the
                    // session may be archived; the filter lives here so the counts
                    // on the page describe exactly what would be archived.
                    const params = new URL(request.url ?? '/', 'http://localhost').searchParams;
                    const minutes = Number(params.get('minAgeMinutes'));
                    const minAgeMs = Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
                    const includeAllParam = params.get('includeAll');
                    const includeAll = includeAllParam === '1' || includeAllParam === 'true';
                    sendJson(response, 200, { ok: true, ...(await listScheduledSessions(host, { minAgeMs, includeAll })) });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
        host.webServer.register({
            kind: 'exact',
            path: '/dsh-archive-pro/archive',
            handler: async (request, response) => {
                if (request.method !== 'POST') {
                    response.writeHead(405, { allow: 'POST' });
                    response.end();
                    return;
                }
                if (!isSameOrigin(request)) {
                    sendJson(response, 403, { error: 'untrusted origin' });
                    return;
                }
                try {
                    const body = await readJsonBody(request);
                    const result = await archiveSessions(host, body?.sessionIds);
                    sendJson(response, 200, { ok: true, ...result });
                }
                catch (error) {
                    const status = typeof error.status === 'number' ? error.status : 500;
                    sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
                }
            },
        }),
    ];
    return () => {
        for (const dispose of disposers) dispose();
    };
}
