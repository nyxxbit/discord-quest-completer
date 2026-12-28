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
import type { FakeGame, OrionRuntime, Quest, TaskInfo } from "../types";
import { flush } from "./helpers/orionHarness";

const SUCCESS = "QUESTS_SEND_HEARTBEAT_SUCCESS";
const FAILURE = "QUESTS_SEND_HEARTBEAT_FAILURE";

function loadTaskRunner(playSessionTail: number) {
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
                if (name === "./settings") return { settings: { store: { playSessionTail } } };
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

function fixture(options: { onSubscribe?: (event: string, cancel: () => void) => void; onComplete?: () => Promise<void>; sibling?: string; tail?: number; stream?: boolean; } = {}) {
    const TaskRunner = loadTaskRunner(options.tail ?? 0);
    const registry = new TaskControlRegistry();
    const cancel = (id = "q") => { registry.pause(id); };
    const listeners = new Map<string, Set<(event: any) => void>>();
    const attempts: string[] = [];
    const progress: string[] = [];
    let adds = 0, removes = 0, completeCalls = 0, claimed = "";
    const runtime: OrionRuntime = { running: true, cleanups: new Set(), skipped: new Set(), outcomes: new Map() };
    const stores = {
        API: { get: async ({ url }: { url: string; }) => ({ body: url === "/games?game_ids=app" ? [{ name: "fixture", executables: [{ os: "win32", name: "win64/listed.exe" }] }] : [] }) },
        QuestStore: {},
        StreamStore: { getStreamerActiveStreamMetadata: () => ({ sourceName: "real" }) },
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
    const patcher = { add(game: FakeGame) { adds++; claimed = game.exePath; }, remove() { removes++; } };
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
    const session = runner.createSession("app", "fixture", () => runtime.running);
    function play(id: string) {
        const q: Quest = { id, config: { application: { id: "app" }, messages: { questName: id } }, userStatus: { enrolledAt: "2026-01-01" } };
        const control = registry.create(id);
        registry.markStarted(id, control.generation);
        const t: TaskInfo & { generation: number; } = { id, name: id, type: options.stream ? "STREAM" : "GAME", keyName: options.stream ? "STREAM_ON_DESKTOP" : "PLAY_ON_DESKTOP", appId: "app", target: 10, generation: control.generation };
        let work!: Promise<void>;
        session.join({
            isActive: () => registry.isActive(id, control.generation),
            run: seat => work = (options.stream ? runner.STREAM(q, t) : runner.GAME(q, t, seat)).finally(() => {
                if (id === "q") settled = true;
                registry.release(id, control.generation);
            }),
        });
        return { control, done: () => work };
    }
    const { control, done } = play("q");
    if (options.sibling) play(options.sibling);
    void session.run();
    return {
        registry, control, cancel, play, work: done(), attempts, progress,
        claimed: () => claimed,
        streamed: () => stores.StreamStore.getStreamerActiveStreamMetadata().sourceName,
        listenerCount: () => [...listeners.values()].reduce((sum, v) => sum + v.size, 0),
        counts: () => ({ adds, removes, completeCalls, settled }),
        heartbeat: (questId = "q", value = 10) => { for (const fn of [...(listeners.get(SUCCESS) ?? [])]) fn({ questId, userStatus: { progress: { PLAY_ON_DESKTOP: { value } } } }); },
    };
}

test("the game claims the executable Discord lists for it", async () => {
    const h = fixture();
    await flush();
    h.cancel();
    await h.work;
    assert.equal(h.claimed(), "c:/program files/fixture/win64/listed.exe");
});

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
        h.registry.resume("q");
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

test("the play session tail runs once, after the last quest of the game", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture({ sibling: "other", tail: 1 });
    await flush();
    h.heartbeat("other");
    await flush();
    assert.deepEqual(h.counts(), { adds: 1, removes: 0, completeCalls: 1, settled: false });
    h.heartbeat();
    await flush();
    assert.deepEqual(h.counts(), { adds: 1, removes: 0, completeCalls: 2, settled: false }, "the last one holds the process");
    t.mock.timers.tick(60_000 * 0.4);
    await flush();
    assert.deepEqual(h.counts(), { adds: 1, removes: 1, completeCalls: 2, settled: true });
});

test("a quest that joins during the tail gets one of its own when it completes", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture({ tail: 1 });
    await flush();
    h.heartbeat();
    await flush();
    t.mock.timers.tick(20_000);
    h.play("late");
    await flush();
    h.heartbeat("late");
    await flush();
    t.mock.timers.tick(60_000 * 0.4 - 1);
    await flush();
    assert.equal(h.counts().removes, 0, "the tail counts from the last completion, not from the first");
    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(h.counts(), { adds: 2, removes: 1, completeCalls: 2, settled: true });
});

test("a session whose last quest is paused ends without a tail", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture({ sibling: "other", tail: 1 });
    await flush();
    h.heartbeat();
    await flush();
    assert.deepEqual(h.counts(), { adds: 1, removes: 0, completeCalls: 1, settled: true });
    h.cancel("other");
    assert.equal(h.counts().removes, 1);
});

test("the time limit counts from the last credit, since quests of one game take turns at it", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = fixture();
    await flush();
    const play = async (minutes: number, value: (minute: number) => number) => {
        for (let minute = 1; minute <= minutes; minute++) {
            t.mock.timers.tick(60_000);
            h.heartbeat("q", value(minute));
            await flush();
        }
    };
    await play(40, minute => Math.floor(minute / 5)); // credited every fifth minute, for 40 of them
    assert.equal(h.progress.includes("FAILED"), false);
    await play(24, () => 8);
    assert.equal(h.progress.includes("FAILED"), false);
    await play(1, () => 8);
    assert.equal(h.progress.at(-1), "FAILED");
    assert.deepEqual(h.counts(), { adds: 1, removes: 1, completeCalls: 0, settled: true });
});

test("a stream task fakes the stream alone, and puts the real one back", async () => {
    const h = fixture({ stream: true });
    await flush();
    const during = h.streamed();
    h.cancel();
    await h.work;
    assert.equal(during, "fixture");
    assert.equal(h.streamed(), "real");
    assert.deepEqual(h.counts(), { adds: 0, removes: 0, completeCalls: 0, settled: true });
});
