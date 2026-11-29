/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

/*
 * OrionQuests regression harness. No Discord client or network calls.
 * The real orion.ts is loaded with controlled Vencord dependencies and fake task I/O.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { TaskControlRegistry } from "../taskControl";
import { createOrionHarness, fakeQuest, flush } from "./helpers/orionHarness";

test("late duplicate account notification cannot erase the new account's accepted policy", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        assert.equal(h.engine.setExcludedQuests("A", ["old"]), true);
        h.state.account = "B";
        // A companion can observe the new identity before Orion's UserStore callback.
        assert.equal(h.engine.setExcludedQuests("B", ["q"]), true);
        assert.equal(h.engine.isQuestExcluded("q"), true);
        assert.equal(h.engine.isQuestExcluded("old"), false);
        h.engine.resetForAccountChange(); // delayed UserStore callback
        assert.equal(h.engine.isQuestExcluded("q"), true);
        await h.start();
        assert.deepEqual(h.starts, []);
        assert.deepEqual(h.requests, []);
    } finally { await h.dispose(); }
});

test("real engine ignores queued work, cancels running work, and preserves a manual pause", async () => {
    const h = createOrionHarness([fakeQuest("running"), fakeQuest("queued"), fakeQuest("manual")]);
    h.settings.videoConcurrency = 1;
    try {
        await h.start();
        assert.deepEqual(h.starts.map(w => w.id), ["running"]);
        assert.equal(h.engine.pauseQuest("manual").changed, true);
        assert.equal(h.engine.setExcludedQuests("A", ["running", "queued", "manual"]), true);
        assert.equal(h.starts[0].signal?.aborted, true);
        assert.equal(h.engine.resumeQuest("manual"), false);
        assert.equal(h.engine.resumeAllQuests(), 0);
        await h.advance();
        assert.deepEqual(h.starts.map(w => w.id), ["running"]);
        assert.equal(h.engine.setExcludedQuests("B", []), false);
        assert.equal(h.engine.setExcludedQuests("A", []), true);
        assert.equal(h.engine.isQuestPaused("manual"), true);
        h.starts[0].finish();
        await flush();
        h.engine.stopOrion();
        assert.deepEqual(h.requests, []);
    } finally { await h.dispose(); }
});

test("reentrant release cannot run a cleanup twice or free its reservation early", () => {
    const r = new TaskControlRegistry();
    const old = r.create("q");
    r.markStarted("q", old.generation);
    let calls = 0;
    let nested: ReturnType<typeof r.release> | undefined;
    let couldCreate = false;
    r.addCleanup("q", old.generation, () => {
        if (++calls !== 1) return;
        nested = r.release("q", old.generation);
        try { r.create("q"); couldCreate = true; } catch { /* still reserved */ }
    });
    assert.deepEqual(r.release("q", old.generation), { ran: 1, failed: 0 });
    assert.equal(calls, 1);
    assert.deepEqual(nested, { ran: 0, failed: 0 });
    assert.equal(couldCreate, false);
    const replacement = r.create("q");
    assert.notEqual(replacement.generation, old.generation);
    r.release("q", old.generation);
    assert.equal(r.get("q"), replacement);
});

test("ignore holds the reservation even across synchronous abort and cleanup reentry", () => {
    const r = new TaskControlRegistry();
    const old = r.create("q");
    r.markStarted("q", old.generation);
    let abortResult: ReturnType<typeof r.release> | undefined;
    let cleanupResult: ReturnType<typeof r.release> | undefined;
    let calls = 0;
    old.controller.signal.addEventListener("abort", () => {
        abortResult = r.release("q", old.generation);
    }, { once: true });
    r.addCleanup("q", old.generation, () => {
        calls++;
        cleanupResult = r.release("q", old.generation);
    });
    assert.equal(r.replaceExcluded(["q"]), "changed");
    assert.deepEqual(abortResult, { ran: 0, failed: 0 });
    assert.deepEqual(cleanupResult, { ran: 0, failed: 0 });
    assert.equal(calls, 1);
    assert.equal(r.get("q"), old);
    r.replaceExcluded([]);
    assert.throws(() => r.create("q"), /unsettled/);
    r.release("q", old.generation);
    assert.ok(r.create("q"));
});

test("an excluded account cannot mutate policy during a transient identity gap", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    try {
        assert.equal(h.engine.setExcludedQuests("A", ["q"]), true);
        h.state.account = null;
        assert.equal(h.engine.setExcludedQuests("A", []), false);
        h.state.account = "A";
        assert.equal(h.engine.isQuestExcluded("q"), true);
        assert.equal(h.engine.setExcludedQuests("A", [], () => false), false);
        assert.equal(h.engine.isQuestExcluded("q"), true);
    } finally { await h.dispose(); }
});

test("nested Stop cannot release a queued reservation in the middle of its abort", () => {
    const r = new TaskControlRegistry();
    const q = r.create("queued");
    let ownedDuringAbort = false;
    q.controller.signal.addEventListener("abort", () => {
        r.cancelAll();
        ownedDuringAbort = r.get("queued") === q;
    }, { once: true });
    assert.equal(r.replaceExcluded(["queued"]), "changed");
    assert.equal(ownedDuringAbort, true);
    assert.equal(r.get("queued"), undefined);
});

test("real public plugin API survives a delayed UserStore callback and expires at plugin disable", async () => {
    const h = createOrionHarness([fakeQuest("q")]);
    const p = h.loadPlugin();
    try {
        assert.equal(p.setExcludedQuests("A", ["q"]), false);
        p.start();
        await flush();
        const ack = p.setExcludedQuests("A", ["old"]);
        assert.equal(ack, true);
        h.state.account = "B";
        assert.equal(p.setExcludedQuests("B", ["q"]), true);
        h.notifyAccount();
        assert.equal(h.engine.isQuestExcluded("q"), true);
        assert.equal(h.engine.isQuestExcluded("old"), false);
        assert.equal(p.setExcludedQuests("A", []), false);
        p.stop();
        assert.equal(p.setExcludedQuests("B", ["q"]), false);
        assert.equal(h.engine.isQuestExcluded("q"), false);
        p.start();
        await flush();
        assert.equal(p.setExcludedQuests("B", ["q"]), true);
        await h.start();
        assert.deepEqual(h.starts, []);
        assert.deepEqual(h.requests, []);
    } finally { p.stop(); await h.dispose(); }
});

test("actual companion controls cannot resume an excluded manual pause", async () => {
    const h = createOrionHarness([fakeQuest("manual"), fakeQuest("other")]);
    const p = h.loadPlugin();
    try {
        p.start();
        await flush();
        await h.start();
        assert.equal(h.engine.pauseQuest("manual").changed, true);
        assert.equal(h.engine.pauseQuest("other").changed, true);
        assert.equal(p.setExcludedQuests("A", ["manual"]), true);
        assert.match(await p.controlQuest("manual", "resume"), /excluded/);
        assert.match(await p.controlAll("resume"), /Resumed 1 quest/);
        assert.equal(h.engine.isQuestPaused("manual"), true);
        assert.equal(h.engine.isQuestPaused("other"), false);
        assert.equal(p.setExcludedQuests("A", []), true);
        assert.match(await p.controlQuest("manual", "resume"), /Resumed/);
        assert.equal(h.engine.isQuestPaused("manual"), false);
    } finally { p.stop(); await h.dispose(); }
});
