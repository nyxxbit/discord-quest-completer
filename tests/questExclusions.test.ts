/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

import assert from "node:assert/strict";
import test from "node:test";

import { TaskControlRegistry } from "../taskControl";

test("complete replacement validates all input before changing policy", () => {
    const r = new TaskControlRegistry();
    assert.equal(r.replaceExcluded(["q1", "q1"]), "changed");
    assert.equal(r.replaceExcluded(["q1"]), "unchanged");
    assert.equal(r.replaceExcluded(["q2", ""]), null);
    assert.equal(r.replaceExcluded(null as unknown as string[]), null);
    assert.equal(r.isExcluded("q1"), true);
    assert.equal(r.isExcluded("q2"), false);
    assert.throws(() => r.create("q1"), /excluded/);
    assert.equal(r.replaceExcluded([]), "changed");
    assert.equal(r.isExcluded("q1"), false);
    assert.ok(r.create("q1"));
});

test("excluded queued work retires immediately; started work owns its generation until settlement", async () => {
    const r = new TaskControlRegistry();
    const queued = r.create("queued");
    const running = r.create("running");
    const unaffected = r.create("other");
    r.markStarted("running", running.generation);
    let cleanups = 0;
    r.addCleanup("running", running.generation, () => {
        assert.equal(r.isExcluded("queued"), true);
        cleanups++;
    });
    assert.equal(r.replaceExcluded(["running", "queued"]), "changed");
    await running.cancelled;
    assert.equal(running.controller.signal.aborted, true);
    assert.equal(queued.controller.signal.aborted, true);
    assert.equal(r.get("queued"), undefined);
    assert.equal(r.get("running"), running);
    assert.equal(r.isActive("other", unaffected.generation), true);
    assert.equal(r.replaceExcluded(["queued", "running"]), "unchanged");
    assert.equal(cleanups, 1);
    r.replaceExcluded([]);
    assert.throws(() => r.create("running"), /unsettled/);
    r.release("running", running.generation);
    assert.notEqual(r.create("running").generation, running.generation);
    assert.equal(cleanups, 1);
});

test("manual pause remains independent, including bulk resume and engine stop", () => {
    const r = new TaskControlRegistry();
    r.pause("manual");
    r.pause("other");
    r.replaceExcluded(["manual", "policy-only"]);
    assert.equal(r.resume("manual"), false);
    assert.equal(r.resumeAll(), 1);
    assert.equal(r.isPaused("manual"), true);
    assert.equal(r.isPaused("policy-only"), false);
    r.cancelAll();
    assert.equal(r.isExcluded("manual"), true);
    r.replaceExcluded([]);
    assert.equal(r.isPaused("manual"), true);
    assert.equal(r.resume("manual"), true);
    r.replaceExcluded(["policy-only"]);
    r.clearExcluded();
    assert.equal(r.isExcluded("policy-only"), false);
});

test("caller ownership is rechecked after reading replacement input", () => {
    const r = new TaskControlRegistry();
    r.replaceExcluded(["prior"]);
    let current = true;
    const ids = ["new"];
    Object.defineProperty(ids, 0, { get() { current = false; return "new"; } });
    assert.equal(r.replaceExcluded(ids, undefined, () => current), null);
    assert.equal(r.isExcluded("prior"), true);
    assert.equal(r.isExcluded("new"), false);
});

test("a lifecycle reset during cancellation stops the old replacement", () => {
    const r = new TaskControlRegistry();
    const a = r.create("a"), b = r.create("b");
    r.markStarted("a", a.generation);
    r.markStarted("b", b.generation);
    r.addCleanup("a", a.generation, () => r.clearExcluded());
    assert.equal(r.replaceExcluded(["a", "b"]), null);
    assert.equal(r.isExcluded("a"), false);
    assert.equal(r.isExcluded("b"), false);
    assert.equal(a.active, false);
    assert.equal(b.active, true);
    r.cancelAll();
});

test("malformed caller-owned iterators do not leave partial policy", () => {
    const r = new TaskControlRegistry();
    r.replaceExcluded(["prior"]);
    const ids = ["new", "bad"];
    Object.defineProperty(ids, 1, { get() { throw Error("invalid input"); } });
    assert.equal(r.replaceExcluded(ids), null);
    assert.equal(r.isExcluded("prior"), true);
    assert.equal(r.isExcluded("new"), false);
});
