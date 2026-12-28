/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests userscript orchestration regressions.
 * Executes the real main loop and lane factory with deterministic mocked client boundaries.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Script } from "node:vm";

import { isQuestExpired, questBlocker, recordOutcome, selectQuestTaskConfig, selectTaskFamily, summarizeRun, taskEntries } from "../questConfig";
import type { Quest, QuestOutcome } from "../types";
import { fakeQuest, flush } from "./helpers/orionHarness";

const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
const start = src.indexOf("    const createSchedulerLane = ");
const end = src.indexOf("\n    main().catch", start);
assert.ok(start >= 0 && end > start, "userscript orchestration markers changed");
const mainSource = src.slice(start, end);
function fixture(quests: Quest[], selected = quests.map(q => q.id), randomDelay = false, autoEnroll = false) {
    const state = { suspended: false, blocked: false, shutdowns: 0 };
    const store = { quests: new Map(quests.map(q => [q.id, q])) };
    const tasks = new Map<string, any>();
    const skipped = new Set<string>();
    const outcomes = new Map<string, QuestOutcome>();
    const sleepers: { ms: number; finish(): void; }[] = [];
    const workers: { id: string; finish(): void; }[] = [];
    const requests: string[] = [];
    const errors: string[] = [];
    const logs: { message: string; level: string; }[] = [];
    const runtime = { running: true, cleanups: new Set<() => void>(), autoEnroll: false, autoClaim: false, playSound: false, randomDelay };
    const finish = () => {
        if (!runtime.running) return;
        runtime.running = false;
        state.shutdowns++;
        for (const cleanup of runtime.cleanups) cleanup();
        runtime.cleanups.clear();
    };
    const updateTask = (id: string, value: object) => { tasks.set(id, { ...tasks.get(id), ...value }); };
    const run = async (q: Quest) => {
        updateTask(q.id, { status: "RUNNING" });
        await new Promise<void>(done => workers.push({ id: q.id, finish: done }));
    };
    const env = {
        Logger: {
            init() {}, render() {}, tasks, updateTask, shutdown: finish,
            log(message: string, level: string) {
                logs.push({ message, level });
                if (level === "err") errors.push(message);
            },
            async showQuestPicker() { return { selectedQuests: new Set(selected), autoEnroll, autoClaim: false, playSound: false, randomDelay }; },
        },
        loadModules: () => true,
        Mods: { QuestStore: store },
        RUNTIME: runtime,
        CONST: { ID: "excluded-constant" },
        Tasks: {
            skipped, outcomes,
            detectType(cfg: any, appId?: string) {
                const entries = taskEntries(cfg?.tasks);
                const family = selectTaskFamily(entries.map(([key]) => key));
                return family ? { ...family, target: entries.find(([key]) => key === family.keyName)?.[1]?.target ?? 0, appId: appId ?? null } : null;
            },
            VIDEO: run, GAME: run, STREAM: run, ACTIVITY: run, ACHIEVEMENT: run,
            failTask(q: Quest, _info: unknown, reason: string) { skipped.add(q.id); updateTask(q.id, { status: "FAILED" }); errors.push(reason); },
        },
        notExpired: (q: Quest) => !isQuestExpired(store, q),
        questAccessSuspendedUntil: () => state.suspended ? new Date(0) : null,
        enrollmentBlockedUntil: () => state.blocked ? new Date(Date.now() + 60000) : null,
        selectTaskConfig: selectQuestTaskConfig,
        taskKeys: (tasks: unknown) => taskEntries(tasks).map(([key]) => key),
        questBlocker: (q: any) => questBlocker({ ...q, detected: q.typeData }),
        SYS: { IS_DESKTOP: true },
        summarizeRun, recordOutcome,
        Sound: { play() {} },
        Traffic: { async enqueue(path: string) { requests.push(path); throw Error("Unexpected network request"); } },
        sealedFor: () => null,
        ErrorHandler: { classify: (error: unknown) => ({ message: String(error) }), isSkippableQuest: () => false },
        rnd: (min: number) => min,
        sleep: (ms: number) => new Promise<void>(done => sleepers.push({ ms, finish: done })),
    };
    const makeMain = new Function("env", "const {" + Object.keys(env).join(",") + "} = env;\n" + mainSource + "\nreturn main;") as (context: typeof env) => () => Promise<void>;
    const promise = makeMain(env)();
    async function advance(ms?: number) {
        const ready = sleepers.filter(s => ms === undefined || s.ms === ms);
        for (const sleeper of ready) {
            sleepers.splice(sleepers.indexOf(sleeper), 1);
            sleeper.finish();
        }
        await flush();
    }
    async function dispose() {
        finish();
        for (const worker of workers) worker.finish();
        for (let n = 0; n < 4; n++) await advance();
        await promise;
    }
    return { state, store, tasks, workers, requests, errors, logs, runtime, sleepers, advance, dispose };
}
test("entire standalone userscript parses, not only the extracted helpers", () => {
    assert.doesNotThrow(() => new Script(src, { filename: "index.js" }));
});
test("userscript rescans selected quests during a live batch without exceeding its lane limits", async () => {
    const qs = [fakeQuest("g1", "game"), fakeQuest("v1", "video", false), fakeQuest("v2", "video", false), fakeQuest("v3", "video", false), fakeQuest("unselected")];
    const h = fixture(qs, qs.slice(0, 4).map(q => q.id));
    try {
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["g1"]);
        for (const q of qs.slice(1, 4)) {
            q.userStatus = { enrolledAt: "2026-01-01" };
            for (let n = 0; n < 3; n++) await h.advance();
        }
        assert.deepEqual(new Set(h.workers.map(w => w.id)), new Set(["g1", "v1", "v2"]));
        assert.equal(h.workers.length, 3);
        h.workers.find(w => w.id === "v1")!.finish();
        await flush();
        for (let n = 0; n < 3; n++) await h.advance(1500);
        assert.deepEqual(h.workers.map(w => w.id), ["g1", "v1", "v2", "v3"]);
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.errors, []);
    } finally { await h.dispose(); }
});
test("userscript plays the quests of one game together in its single slot", async () => {
    const qs = [fakeQuest("a1", "game", true, "A"), fakeQuest("b1", "game", true, "B"), fakeQuest("a2", "game", false, "A"), fakeQuest("a3", "game", false, "A")];
    const h = fixture(qs);
    try {
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["a1"]);
        qs[2].userStatus = { enrolledAt: "2026-01-01" };
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.workers.map(w => w.id), ["a1", "a2"], "accepted mid-session, it must not wait for the slot");
        h.workers[0].finish();
        for (let n = 0; n < 3; n++) await h.advance(1500);
        assert.deepEqual(h.workers.map(w => w.id), ["a1", "a2"], "the slot is taken until the last quest is out");
        h.workers[1].finish();
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["a1", "a2", "b1"]);
        qs[3].userStatus = { enrolledAt: "2026-01-01" };
        for (let n = 0; n < 3; n++) await h.advance();
        assert.deepEqual(h.workers.map(w => w.id), ["a1", "a2", "b1"], "the session of A is over, so this one queues for a slot");
        h.workers[2].finish();
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["a1", "a2", "b1", "a3"]);
        assert.deepEqual(h.errors, []);
    } finally { await h.dispose(); }
});
test("userscript dispatch stops scheduling on a new suspended state", async () => {
    const h = fixture([fakeQuest("first", "game"), fakeQuest("queued", "game")]);
    try {
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["first"]);
        h.state.suspended = true;
        h.workers[0].finish();
        await flush();
        await h.advance(1500);
        assert.deepEqual(h.workers.map(w => w.id), ["first"]);
        assert.deepEqual(h.requests, []);
        await h.advance(2500);
        assert.equal(h.runtime.running, false);
        assert.equal(h.state.shutdowns, 1);
    } finally { await h.dispose(); }
});
test("userscript lets accepted quests finish through an enrollment block", async () => {
    const q = [fakeQuest("first", "game"), fakeQuest("accepted", "game"), fakeQuest("new", "game", false)];
    const h = fixture(q, undefined, false, true);
    try {
        await flush();
        assert.deepEqual(h.workers.map(w => w.id), ["first"]);
        h.state.blocked = true; // lands mid-run, with both other quests already queued
        for (const n of [0, 1]) {
            q[n].userStatus = { ...q[n].userStatus, completedAt: "2026-01-01" };
            h.workers[n].finish();
            await flush();
            await h.advance(1500);
        }
        assert.deepEqual(h.workers.map(w => w.id), ["first", "accepted"]);
        for (let n = 0; n < 6 && h.runtime.running; n++) await h.advance();
        assert.equal(h.runtime.running, false);
        assert.deepEqual(h.requests, []);
        assert.ok(h.logs.some(l => l.message.includes("1 waiting for Discord to accept new quests again")));
    } finally { await h.dispose(); }
});
test("userscript retains its opt-in batch delay without opening another worker", async () => {
    const q = [fakeQuest("first", "game"), fakeQuest("next", "video", false)];
    const h = fixture(q, undefined, true);
    try {
        await flush();
        q[1].userStatus = { enrolledAt: "2026-01-01" };
        await h.advance(1500);
        await h.advance(250);
        assert.deepEqual(h.workers.map(w => w.id), ["first"]);
        h.workers[0].finish();
        await flush();
        await h.advance(250);
        assert.ok(h.sleepers.some(s => s.ms === 60000));
        assert.deepEqual(h.workers.map(w => w.id), ["first"]);
    } finally { await h.dispose(); }
});

test("userscript idle scans do not fill the visible log", async () => {
    const first = fakeQuest("first");
    const next = fakeQuest("next", "video", false);
    const h = fixture([first, next]);
    const cycleInfo = () => h.logs.filter(log => log.level === "info" && /\[Cycle\] (Starting loop|Processing:|Loop #)/.test(log.message));
    try {
        await flush();
        const before = cycleInfo().length;
        assert.equal(before, 3);
        for (let n = 0; n < 3; n++) {
            await h.advance(2500);
            await h.advance(4000);
        }
        assert.equal(cycleInfo().length, before);
        assert.equal(h.logs.filter(log => log.level === "debug" && log.message.includes("Waiting before rescan")).length, 3);
        next.userStatus = { enrolledAt: "2026-01-01" };
        await h.advance(2500);
        await h.advance(1500);
        assert.equal(cycleInfo().length, before + 3);
        assert.deepEqual(h.workers.map(worker => worker.id), ["first", "next"]);
    } finally { await h.dispose(); }
});
