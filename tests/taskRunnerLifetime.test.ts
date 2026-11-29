/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * TaskRunner resource-lifetime regression tests. The real handler runs against
 * local fake stores; no network or actual Discord client is used.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

import { TaskControlRegistry } from "../taskControl";
import type { OrionRuntime, Quest, TaskInfo } from "../types";
import { flush } from "./helpers/orionHarness";

const SUCCESS = "QUESTS_SEND_HEARTBEAT_SUCCESS";
const FAILURE = "QUESTS_SEND_HEARTBEAT_FAILURE";

function loadTaskRunner() {
    const req = createRequire(import.meta.url);
    const mod = req("node:module") as { _load: (name: string, parent: { filename?: string; } | null, main: boolean) => any; };
    const original = mod._load;
    const path = req.resolve("../tasks.ts");
    delete req.cache[path];
    const noOp = () => {};
    const globals = globalThis as any;
    const previous = globals.VencordNative;
    try {
        globals.VencordNative = { pluginHelpers: { OrionQuests: {} } };
        mod._load = function(name, parent, main) {
            if (parent?.filename === path) {
                if (name === "@utils/Logger") return { Logger: class { info = noOp; warn = noOp; debug = noOp; error = noOp; } };
                if (name === "./settings") return { settings: { store: { playSessionTail: 0 } } };
                if (name === "./util") return { debug: noOp, rnd: (min: number) => min, sanitize: (s: string) => s, sleep: async () => {}, trafficMetadataSealed: () => null };
            }
            return original.call(this, name, parent, main);
        };
        return (req(path) as typeof import("../tasks")).TaskRunner;
    } finally {
        mod._load = original;
        if (previous === undefined) delete globals.VencordNative;
        else globals.VencordNative = previous;
    }
}

function fixture(options: { onSubscribe?: (event: string, cancel: () => void) => void; onComplete?: () => Promise<void>; } = {}) {
    const TaskRunner = loadTaskRunner();
    const registry = new TaskControlRegistry();
    const q: Quest = { id: "q", config: { application: { id: "app" }, messages: { questName: "q" } }, userStatus: { enrolledAt: "2026-01-01" } };
    const control = registry.create(q.id);
    registry.markStarted(q.id, control.generation);
    const t: TaskInfo & { generation: number; } = { id: q.id, name: "q", type: "GAME", keyName: "PLAY_ON_DESKTOP", appId: "app", target: 10, generation: control.generation };
    const cancel = () => { registry.replaceExcluded([q.id]); };
    const listeners = new Map<string, Set<(event: any) => void>>();
    const attempts: string[] = [];
    const progress: string[] = [];
    let adds = 0, removes = 0, completeCalls = 0;
    const runtime: OrionRuntime = { running: true, cleanups: new Set(), skipped: new Set(), outcomes: new Map() };
    const stores = {
        API: { get: async () => ({ body: [{ name: "fixture", executables: [] }] }) },
        QuestStore: {},
        Dispatcher: {
            subscribe(event: string, fn: (event: any) => void) {
                attempts.push(event);
                const handlers = listeners.get(event) ?? new Set();
                handlers.add(fn);
                listeners.set(event, handlers);
                options.onSubscribe?.(event, cancel);
            },
            unsubscribe(event: string, fn: (event: any) => void) { listeners.get(event)?.delete(fn); },
        },
    };
    const patcher = { add() { adds++; }, remove() { removes++; } };
    const runner = new TaskRunner(stores as any, {} as any, patcher as any, runtime, {
        onProgress: (_id, info) => progress.push(info.status),
        onComplete: async () => { completeCalls++; await options.onComplete?.(); },
    }, {
        isActive: registry.isActive.bind(registry),
        signalFor: registry.signalFor.bind(registry),
        addCleanup: registry.addCleanup.bind(registry),
        removeCleanup: registry.removeCleanup.bind(registry),
        waitForDelay: registry.waitForDelay.bind(registry),
    });
    let settled = false;
    const work = runner.GAME(q, t).finally(() => {
        settled = true;
        registry.release(q.id, control.generation);
    });
    return {
        registry, control, cancel, work, attempts, progress,
        listenerCount: () => [...listeners.values()].reduce((sum, v) => sum + v.size, 0),
        counts: () => ({ adds, removes, completeCalls, settled }),
        heartbeat: () => { for (const fn of [...(listeners.get(SUCCESS) ?? [])]) fn({ questId: q.id, userStatus: { progress: { PLAY_ON_DESKTOP: { value: t.target } } } }); },
    };
}

test("partial heartbeat subscription failure detaches every acquired listener", async () => {
    const h = fixture({ onSubscribe: event => { if (event === FAILURE) throw Error("partial subscription failure"); } });
    await h.work;
    assert.deepEqual(h.attempts, [SUCCESS, FAILURE]);
    assert.equal(h.listenerCount(), 0);
    assert.deepEqual(h.counts(), { adds: 1, removes: 1, completeCalls: 0, settled: true });
    assert.ok(h.progress.includes("FAILED"));
});

test("cancellation during the first heartbeat subscription cannot leak or subscribe again", async () => {
    const h = fixture({ onSubscribe: (event, cancel) => { if (event === SUCCESS) cancel(); } });
    await h.work;
    assert.deepEqual(h.attempts, [SUCCESS]);
    assert.equal(h.listenerCount(), 0);
    assert.deepEqual(h.counts(), { adds: 1, removes: 1, completeCalls: 0, settled: true });
});

test("cancel during completion callback releases resources but not the in-flight generation", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const h = fixture({ onComplete: () => pending });
    try {
        await flush();
        assert.equal(h.listenerCount(), 2);
        h.heartbeat();
        await flush();
        assert.equal(h.counts().completeCalls, 1);
        h.cancel();
        await flush();
        assert.equal(h.listenerCount(), 0);
        assert.equal(h.counts().removes, 1);
        assert.equal(h.counts().settled, false);
        assert.equal(h.registry.get("q"), h.control);
        h.registry.replaceExcluded([]);
        assert.throws(() => h.registry.create("q"), /unsettled/);
    } finally { finish(); await h.work; }
    assert.equal(h.registry.get("q"), undefined);
    assert.equal(h.counts().removes, 1);
});

test("completion rejection belongs to the worker and releases its reservation", async () => {
    const h = fixture({ onComplete: async () => { throw Error("completion rejected"); } });
    const rejected = assert.rejects(h.work, /completion rejected/);
    await flush();
    h.heartbeat();
    await rejected;
    assert.equal(h.listenerCount(), 0);
    assert.equal(h.registry.get("q"), undefined);
    assert.deepEqual(h.counts(), { adds: 1, removes: 1, completeCalls: 1, settled: true });
});
