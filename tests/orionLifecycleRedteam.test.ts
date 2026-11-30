/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests lifecycle regressions. The real orchestrator is exercised against
 * deterministic mocked client stores and worker boundaries.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createOrionHarness, fakeQuest, flush } from "./helpers/orionHarness";

test("a deferred Stop for an old run cannot stop its replacement", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    let once = true;
    const unsubscribe = h.engine.subscribeDashboard(() => {
        if (!once) return;
        once = false;
        // Dashboard observers queue Stop to avoid destructive reentry.
        h.engine.stopOrion();
    });
    try {
        const first = h.start(); // synchronously publishes the first run
        h.engine.stopOrion(); // explicitly completes its teardown before the queued callback
        const second = h.start(); // new run published before the old Stop microtask
        await Promise.all([first, second]);
        assert.equal(h.engine.isEngineRunning(), true);
        assert.deepEqual(h.starts.map(w => w.id), ["q"]);
    } finally { unsubscribe(); await h.dispose(); }
});

test("a settled worker cannot strand a RUNNING row after a transient account mismatch", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["q"]);
        h.state.account = "B";
        // A real handler can return without a terminal progress update after its
        // account liveness guard rejects the current identity.
        h.starts[0].interrupt();
        await flush();
        h.state.account = "A";
        // Avoid calling a public read during B: no account watcher notification occurred.
        assert.notEqual(h.engine.readDashboard().find(q => q.id === "q")?.status, "RUNNING");
        for (let n = 0; n < 5; n++) await h.advance();
        assert.equal(h.starts.length, 2);
        assert.notEqual(h.starts[0].generation, h.starts[1].generation);
    } finally { await h.dispose(); }
});

test("a synchronous abort listener cannot publish a new run during old run teardown", async () => {
    const h = createOrionHarness([fakeQuest("q"), fakeQuest("next")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        const old = h.starts[0];
        let attempted: Promise<void> | undefined;
        old.signal?.addEventListener("abort", () => { attempted = h.start(); }, { once: true });
        h.engine.stopOrion();
        await attempted;
        assert.equal(h.engine.isEngineRunning(), false);
        assert.equal(h.starts.length, 1);
        await h.start();
        assert.equal(h.engine.isEngineRunning(), true);
        assert.deepEqual(h.starts.map(w => w.id), ["q", "next"]);
        assert.equal(h.engine.readSchedulerSnapshot().lanes.video.running, 1);
    } finally { await h.dispose(); }
});

test("a handler that returns early before account recovery cannot strand its RUNNING row", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        await h.start();
        h.state.account = "B";
        h.starts[0].interrupt();
        h.state.account = "A"; // recovery before the settlement microtask
        await flush();
        assert.notEqual(h.engine.readDashboard().find(q => q.id === "q")?.status, "RUNNING");
        for (let n = 0; n < 5; n++) await h.advance();
        assert.equal(h.starts.length, 2);
        assert.notEqual(h.starts[0].generation, h.starts[1].generation);
    } finally { await h.dispose(); }
});

test("a newer Resume during Pause cancellation wins without a false PAUSED row", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        await h.start();
        const worker = h.starts[0];
        let resumed = false;
        worker.signal?.addEventListener("abort", () => { resumed = h.engine.resumeQuest("q"); }, { once: true });
        h.engine.pauseQuest("q");
        assert.equal(resumed, true);
        assert.equal(h.engine.isQuestPaused("q"), false);
        assert.equal(h.engine.readDashboard().find(q => q.id === "q")?.status, "QUEUE");
        worker.interrupt();
        await flush();
        for (let n = 0; n < 5; n++) await h.advance();
        assert.equal(h.starts.length, 2);
    } finally { await h.dispose(); }
});

test("Pause cannot republish an old account's row after synchronous account reset", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        await h.start();
        h.starts[0].signal?.addEventListener("abort", () => {
            h.state.account = "B";
            h.engine.readDashboard();
        }, { once: true });
        h.engine.pauseQuest("q");
        assert.equal(h.state.account, "B");
        assert.equal(h.engine.isEngineRunning(), false);
        assert.equal(h.engine.isQuestPaused("q"), false);
        assert.deepEqual(h.engine.readDashboard(), []);
    } finally { await h.dispose(); }
});

test("a duplicate account notification cannot stop the newly reconciled account's run", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        h.engine.readDashboard(); // establish A without starting the engine
        h.state.account = "B";
        h.engine.readDashboard(); // lazy reconciliation already handled the switch
        await h.start();
        assert.equal(h.engine.isEngineRunning(), true);
        h.engine.resetForAccountChange(); // delayed duplicate UserStore notification
        assert.equal(h.engine.isEngineRunning(), true);
        assert.equal(h.starts[0].signal?.aborted, false);
    } finally { await h.dispose(); }
});
