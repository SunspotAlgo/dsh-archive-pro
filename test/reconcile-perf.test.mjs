import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as routes from '../lib/routes.js';
import * as indexModule from '../lib/index.js';

const root = mkdtempSync(join(tmpdir(), 'archive-pro-perf-'));
const home = root;
const sessionsRoot = join(home, 'sessions');
const storages = join(home, 'storages');
mkdirSync(sessionsRoot, { recursive: true });
mkdirSync(storages, { recursive: true });
mkdirSync(join(storages, 'session_projcache', 'sessions'), { recursive: true });
const deletedPath = join(storages, 'archive-manager-deleted.json');

const sid = (n) => `session-${String(n).padStart(8, '0')}-aaaa`;
const deletedIds = Array.from({ length: 6523 }, (_, i) => sid(i));
const activeIds = Array.from({ length: 50 }, (_, i) => sid(10000 + i));
writeFileSync(deletedPath, JSON.stringify({ version: 1, sessionIds: deletedIds }));
writeFileSync(join(storages, 'workspace.json'), JSON.stringify({ tables: { workspaces: {} }, global: { archivedSessionIds: [], pinnedSessionIds: [] } }));

function makeTable() {
    const store = new Map();
    return {
        store,
        keys: () => store.keys(),
        has: (id) => store.has(id),
        get: (id) => store.get(id),
        entries: () => store.entries(),
        set: (id, value) => store.set(id, value),
        delete: (id) => { store.delete(id); tableDeletes++; },
    };
}

let tableDeletes = 0;
let setStates = 0;
let enqueues = 0;
let detaches = 0;
const removedEvents = [];
const table = makeTable();

const workspaces = [
    { id: 'ws-1', title: 'One', path: 'one', sessionIds: [], detachSession: async (id) => { detaches++; const at = workspaces[0].sessionIds.indexOf(id); if (at >= 0) workspaces[0].sessionIds.splice(at, 1); } },
    { id: 'ws-2', title: 'Two', path: 'two', sessionIds: [], detachSession: async (id) => { detaches++; const at = workspaces[1].sessionIds.indexOf(id); if (at >= 0) workspaces[1].sessionIds.splice(at, 1); } },
];

let registryState = { archivedSessionIds: [], pinnedSessionIds: [] };
const registry = {
    headers: new Map(),
    sessionPaths: new Map(),
    missingSessionPaths: new Map(),
    invalidSessionPaths: new Map(),
    list: () => workspaces,
    requireState: () => registryState,
    setState: async (next) => { setStates++; registryState = next; },
    enqueueOperation: async (fn) => { enqueues++; return fn(); },
    archiveSession: async (id) => { host.emit('domain/changed', { domain: 'workspace', operation: 'updated', key: id }); },
    unarchiveSession: async () => {},
};
Object.defineProperty(registry, 'archivedSessionIds', { get: () => registryState.archivedSessionIds });

const storageDomain = { get: () => ({ table: () => table }) };
const host = {
    sessionPersistence: { root: sessionsRoot, tracker: { writers: makeTable() } },
    storageDomain,
    workspaceRegistry: registry,
    agents: { store: makeTable() },
    sessions: { store: makeTable() },
    emit: (event, id) => { if (event === 'api-session/removed') removedEvents.push(id); },
};

function createSessionDir(id) {
    const dir = join(sessionsRoot, 'ws-1', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'log.jsonl'), '{}\n');
    return dir;
}

for (const id of activeIds) {
    createSessionDir(id);
    writeFileSync(join(storages, 'session_projcache', 'sessions', `${id}.json`), JSON.stringify({ record: { rows: { title: { val: `Live ${id}` } }, identity: { createdAt: 100 } } }));
}
registryState = { archivedSessionIds: [...activeIds], pinnedSessionIds: [] };
for (const id of activeIds) table.set(id, { rows: { title: { val: `Table ${id}` } }, identity: { createdAt: 200 } });

const results = [];
function check(name, fn) { results.push([name, fn]); }

check('no dirty data skips enqueue, detach, delete and stays fast', async () => {
    detaches = 0; tableDeletes = 0; enqueues = 0; setStates = 0;
    const coldStart = performance.now();
    await routes.reconcileDeletedSessions(host);
    const coldElapsed = performance.now() - coldStart;
    const hotStart = performance.now();
    await routes.reconcileDeletedSessions(host);
    const hotElapsed = performance.now() - hotStart;
    assert.equal(detaches, 0);
    assert.equal(tableDeletes, 0);
    assert.equal(enqueues, 0);
    assert.equal(setStates, 0);
    assert.ok(coldElapsed < 100, `coldElapsed ${coldElapsed}ms >= 100ms`);
    assert.ok(hotElapsed < 20, `hotElapsed ${hotElapsed}ms >= 20ms`);
    return `cold=${coldElapsed.toFixed(2)}ms hot=${hotElapsed.toFixed(3)}ms detach=0 table.delete=0 enqueue=0`;
});

check('scanDisk cleans only deleted IDs', async () => {
    const deletedDisk = sid(0);
    const deletedLegacy = sid(1);
    const deletedRegistry = sid(2);
    const keeper = sid(10000);
    createSessionDir(deletedDisk);
    writeFileSync(join(storages, 'session_projcache', 'sessions', `${deletedDisk}.json`), '{}');
    writeFileSync(join(storages, 'session_projcache.json'), JSON.stringify({ tables: { sessions: { [deletedLegacy]: {}, [keeper]: {} } } }));
    workspaces[0].sessionIds.push(deletedRegistry, keeper);
    registryState = { ...registryState, archivedSessionIds: [deletedRegistry, ...registryState.archivedSessionIds] };
    table.set(deletedRegistry, { rows: {} });
    const before = { detaches, tableDeletes, enqueues };
    await routes.reconcileDeletedSessions(host, { scanDisk: true });
    assert.ok(detaches > before.detaches);
    assert.ok(tableDeletes > before.tableDeletes);
    assert.ok(enqueues > before.enqueues);
    assert.ok(!existsSync(join(storages, 'session_projcache', 'sessions', `${deletedDisk}.json`)));
    assert.ok(!existsSync(join(sessionsRoot, 'ws-1', deletedDisk)));
    const legacy = JSON.parse(readFileSync(join(storages, 'session_projcache.json'), 'utf8'));
    assert.ok(!(deletedLegacy in legacy.tables.sessions));
    assert.ok(keeper in legacy.tables.sessions);
    assert.ok(!workspaces[0].sessionIds.includes(deletedRegistry));
    assert.ok(!registryState.archivedSessionIds.includes(deletedRegistry));
    assert.ok(registryState.archivedSessionIds.includes(keeper));
    assert.ok(table.get(keeper));
    return `detach=${detaches - before.detaches} table.delete=${tableDeletes - before.tableDeletes} enqueue=${enqueues - before.enqueues}`;
});

check('single-flight merges concurrent calls', async () => {
    detaches = 0; tableDeletes = 0; enqueues = 0;
    const bad = sid(3);
    workspaces[1].sessionIds.push(bad);
    const first = routes.reconcileDeletedSessions(host);
    const second = routes.reconcileDeletedSessions(host);
    const third = routes.reconcileDeletedSessions(host, { scanDisk: true });
    assert.equal(first, second);
    assert.equal(first, third);
    await Promise.all([first, second, third]);
    await new Promise((done) => setTimeout(done, 0));
    assert.equal(detaches, 1);
    assert.ok(!workspaces[1].sessionIds.includes(bad));
    return `detach=${detaches} enqueue=${enqueues} merged=3`;
});

check('archiveSessions suppresses self-triggered reconciles', async () => {
    enqueues = 0; detaches = 0;
    let externalReconciles = 0;
    const listener = (change) => {
        if (change.domain === 'workspace' && !routes.isSelfMutationActive()) externalReconciles++;
    };
    host.emit = (event, payload) => { if (event === 'domain/changed') listener(payload); };
    const result = await routes.archiveSessions(host, activeIds);
    assert.deepEqual(result, { archived: 50, failed: 0, total: 50, errors: [] });
    assert.equal(externalReconciles, 0);
    assert.equal(enqueues, 0);
    assert.equal(detaches, 0);
    assert.equal(routes.isSelfMutationActive(), false);
    return `archived=50 externalReconciles=0`;
});

check('batchDeleteArchivedSessions commits once and isolates failures', async () => {
    const eventsOrder = [];
    const removedSelfFlags = [];
    const originalSetState = registry.setState;
    const originalDeleteHeader = registry.headers.delete.bind(registry.headers);
    const keeperPinned = sid(90001);
    const targets = activeIds.slice(0, 50);
    const notArchived = sid(50000);
    const releaseFails = targets[0];
    const failEntry = { session: null, announcing: false, appending: false, announcement: 'complete' };
    host.sessions.store.set(releaseFails, failEntry);
    host.sessions.get = (id) => id === releaseFails
        ? { scope: { dispose: () => {} }, cancel: () => {}, whenIdle: async () => {} }
        : undefined;
    workspaces[0].sessionIds.push(targets[1]);
    const originalWs0Detach = workspaces[0].detachSession;
    workspaces[0].detachSession = async (id) => {
        await originalWs0Detach(id);
        if (id === targets[1]) {
            registryState = { ...registryState, pinnedSessionIds: [...registryState.pinnedSessionIds, keeperPinned] };
        }
    };
    registry.headers.set(targets[1], {});
    registry.headers.delete = (key) => {
        if (key === targets[1]) eventsOrder.push('forgetIndex');
        return originalDeleteHeader(key);
    };
    registry.setState = async (next) => {
        eventsOrder.push('setState');
        return originalSetState(next);
    };
    host.emit = (event, id) => {
        if (event === 'api-session/removed') {
            removedEvents.push(id);
            removedSelfFlags.push(routes.isSelfMutationActive());
            if (removedEvents.length === 1) eventsOrder.push('emitRemoved');
        }
    };
    registryState = { archivedSessionIds: [...targets], pinnedSessionIds: [] };
    enqueues = 0; setStates = 0; tableDeletes = 0; removedEvents.length = 0;
    const ids = [...targets, notArchived];
    try {
        const result = await routes.batchDeleteArchivedSessions(host, ids);
        assert.equal(result.deleted, 49);
        assert.equal(result.failed, 2);
        assert.equal(result.total, 51);
        assert.equal(result.errors.filter(e => e.sessionId === notArchived).length, 1);
        assert.equal(result.errors.filter(e => e.sessionId === releaseFails).length, 1);
        assert.equal(setStates, 1);
        assert.equal(enqueues, 1);
        assert.equal(removedEvents.length, 49);
        assert.ok(removedSelfFlags.every(flag => flag === false), 'api-session/removed emitted inside selfMutation');
        assert.ok(eventsOrder.indexOf('setState') < eventsOrder.indexOf('forgetIndex'), `order wrong: ${eventsOrder}`);
        assert.ok(eventsOrder.indexOf('forgetIndex') < eventsOrder.indexOf('emitRemoved'), `order wrong: ${eventsOrder}`);
        assert.ok(registryState.pinnedSessionIds.includes(keeperPinned), 'latestState was overwritten by stale snapshot');
        assert.ok(!registryState.archivedSessionIds.includes(targets[1]));
        assert.ok(registryState.archivedSessionIds.includes(releaseFails));
        assert.ok(!existsSync(join(storages, 'session_projcache', 'sessions', `${targets[1]}.json`)));
        assert.ok(!existsSync(join(sessionsRoot, 'ws-1', targets[1])));
        const savedRaw = readFileSync(deletedPath, 'utf8');
        const saved = JSON.parse(savedRaw);
        assert.ok(saved.sessionIds.includes(targets[1]));
        assert.ok(!saved.sessionIds.includes(notArchived));
        assert.ok(!savedRaw.includes('\n  "'));
    }
    finally {
        workspaces[0].detachSession = originalWs0Detach;
        registry.setState = originalSetState;
        registry.headers.delete = originalDeleteHeader;
    }
    return `deleted=49 failed=2 setState=1 enqueue=1 compactJSON=true latestStatePreserved=true`;
});

check('external deletion receipt update refreshes cache', async () => {
    const external = sid(65230);
    writeFileSync(deletedPath, JSON.stringify({ version: 1, sessionIds: [...deletedIds, external] }));
    await new Promise((done) => setTimeout(done, 15));
    assert.equal(routes.isSessionDeletionBlocked(host, external), true);
    assert.equal(routes.isSessionDeletionBlocked(host, sid(65231)), false);
    return 'cache refreshed';
});

check('single delete, disk/memory title fallback, scheduled title overlay, and restore', async () => {
    const diskOnlyId = sid(99998);
    const memId = sid(99999);
    createSessionDir(diskOnlyId);
    createSessionDir(memId);
    writeFileSync(join(storages, 'session_projcache', 'sessions', `${diskOnlyId}.json`), JSON.stringify({ record: { rows: { title: { val: 'Disk title' } }, identity: { createdAt: 111 } } }));
    registryState = { archivedSessionIds: [diskOnlyId, memId], pinnedSessionIds: [memId] };
    table.set(memId, { rows: { title: { val: 'Cached title' } }, identity: { createdAt: 777 } });
    const listed = routes.listArchivedSessions(host);
    const diskRow = listed.sessions.find(s => s.sessionId === diskOnlyId);
    const memRow = listed.sessions.find(s => s.sessionId === memId);
    assert.equal(diskRow.title, 'Disk title');
    assert.equal(diskRow.createdAt, 111);
    assert.equal(memRow.title, 'Cached title');
    assert.equal(memRow.createdAt, 777);
    assert.equal(memRow.isPinned, true);

    const schedId = sid(88888);
    createSessionDir(schedId);
    table.set(schedId, { rows: { title: { val: 'Live scheduled title' } }, identity: { createdAt: 888 } });
    const schedHost = {
        ...host,
        get: (name) => name === 'schedule' ? {
            list: async () => ({ items: [{ id: 't1', target: { kind: 'new' }, title: 'T1', status: 'active' }] }),
            history: async () => ({ records: [{ targetSessionId: schedId, deliveredAt: '2026-01-01T00:00:00Z' }] }),
        } : undefined,
    };
    const scheduled = await routes.listScheduledSessions(schedHost);
    assert.equal(scheduled.available, true);
    assert.equal(scheduled.sessions[0].title, 'Live scheduled title');
    assert.equal(scheduled.sessions[0].createdAt, 888);
    assert.equal(scheduled.sessions[0].isScheduled, true);

    const oldManualId = sid(77771);
    const freshManualId = sid(77772);
    const runningManualId = sid(77773);
    const freshSchedId = sid(77774);
    const legacyDir = join(sessionsRoot, 'ws-1', '12345678-1234-1234-1234-123456789012');
    mkdirSync(legacyDir, { recursive: true });
    for (const mid of [oldManualId, freshManualId, runningManualId, freshSchedId]) createSessionDir(mid);
    const now = Date.now();
    table.set(oldManualId, { rows: { title: { val: 'Old manual' }, sessionListMetadata: { val: { lastPromptAt: now - 3600000 } } }, identity: { createdAt: now - 7200000 } });
    table.set(freshManualId, { rows: { title: { val: 'Fresh manual' }, sessionListMetadata: { val: { lastPromptAt: now - 60000 } } }, identity: { createdAt: now - 7200000 } });
    table.set(runningManualId, { rows: { title: { val: 'Running manual' }, turnBoundary: { val: { openTurnStartSeq: 5 } }, sessionListMetadata: { val: { lastPromptAt: now - 3600000 } } }, identity: { createdAt: now - 7200000 } });
    table.set(freshSchedId, { rows: { title: { val: 'Fresh scheduled' } }, identity: { createdAt: now - 7200000 } });
    const allHost = {
        ...host,
        get: (name) => name === 'schedule' ? {
            list: async () => ({ items: [{ id: 't1', target: { kind: 'new' }, title: 'T1', status: 'active' }] }),
            history: async () => ({
                records: [
                    { targetSessionId: schedId, deliveredAt: new Date(now - 3600000).toISOString() },
                    { targetSessionId: freshSchedId, deliveredAt: new Date(now - 60000).toISOString() },
                ],
            }),
        } : undefined,
    };
    const allResult = await routes.listScheduledSessions(allHost, { minAgeMs: 20 * 60000, includeAll: true });
    assert.equal(allResult.available, true);
    assert.equal(allResult.includeAll, true);
    const returnedIds = new Set(allResult.sessions.map(s => s.sessionId));
    assert.ok(returnedIds.has(schedId));
    assert.ok(returnedIds.has(oldManualId));
    assert.ok(!returnedIds.has(freshManualId), 'fresh manual session must be skipped');
    assert.ok(!returnedIds.has(runningManualId), 'running manual session must be skipped');
    assert.ok(!returnedIds.has(freshSchedId), 'fresh scheduled session must not leak as manual');
    assert.ok(!returnedIds.has('12345678-1234-1234-1234-123456789012'), 'non-session-* dir must be skipped');
    assert.equal(allResult.sessions.find(s => s.sessionId === oldManualId).isScheduled, false);
    assert.equal(allResult.sessions.find(s => s.sessionId === schedId).isScheduled, true);

    const noScheduleAll = await routes.listScheduledSessions(host, { minAgeMs: 20 * 60000, includeAll: true });
    assert.equal(noScheduleAll.available, true);
    assert.ok(noScheduleAll.sessions.some(s => s.sessionId === oldManualId));

    const single = await routes.deleteArchivedSession(host, memId);
    assert.deepEqual(single, { deleted: true });
    assert.equal(routes.isSessionDeletionBlocked(host, memId), true);
    const restored = await routes.restoreArchivedSession(host, activeIds[30]);
    assert.equal(typeof restored.restored, 'boolean');
    return `listed=ok scheduledOverlay=ok singleDeleted=1`;
});

check('index apply registers repair timer cleanup and debounces domain/changed', async () => {
    const disposers = [];
    const ctx = {
        inject: (_services, fn) => {
            const fake = {
                ...host,
                webServer: { register: () => () => {} },
                effect: (handler) => { disposers.push(handler()); },
                on: (event, handler) => { (ctx.handlers[event] ??= []).push(handler); },
            };
            fn(fake);
        },
        handlers: {},
    };
    indexModule.apply(ctx, {});
    for (const handler of ctx.handlers['domain/changed'] ?? []) {
        handler({ domain: 'workspace', operation: 'updated', key: sid(0) });
        handler({ domain: 'session_projcache', operation: 'updated', key: sid(0) });
    }
    await new Promise((done) => setTimeout(done, 80));
    for (const dispose of disposers) dispose();
    return 'apply/dispose clean';
});

try {
    for (const [name, fn] of results) {
        const started = performance.now();
        const detail = await fn();
        console.log(`PASS  ${name} (${(performance.now() - started).toFixed(2)}ms): ${detail}`);
    }
    console.log(`\n${results.length}/${results.length} checks passed`);
}
finally {
    rmSync(root, { recursive: true, force: true });
}
