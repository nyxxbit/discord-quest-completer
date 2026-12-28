/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * Runs the built Phoenix plugin, the file a user installs, in a bare realm like Sunbird's QuickJS:
 * no timers, no console, no AbortController, and every built-in frozen, globalThis included. It gets
 * `phoenix` as an argument, backed by a small quest server on a virtual clock.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const dir = mkdtempSync(join(tmpdir(), "orion-phoenix-"));
let bundle = "";
before(() => {
    execFileSync(process.execPath, [fileURLToPath(new URL("../tools/build-phoenix.mjs", import.meta.url)), dir]);
    bundle = readFileSync(join(dir, "orion-phoenix.js"), "utf8");
});
after(() => rmSync(dir, { recursive: true, force: true }));

const VIDEO = "1001", GAME = "1002";

/** A plugin that writes to globalThis loses the write without an error, so the realm has to refuse it too. */
const FREEZE = `(function freeze(value) {
    if (Object(value) !== value || Object.isFrozen(value)) return;
    Object.freeze(value);
    freeze(Object.getPrototypeOf(value));
    for (const { value: v, get, set } of Object.values(Object.getOwnPropertyDescriptors(value))) [v, get, set].forEach(freeze);
})(globalThis)`;

function apiQuest(id: string, key: string, target: number, name: string, app = `90${id}`) {
    return {
        id, traffic_metadata_sealed: "sealed", user_status: null as any,
        config: {
            expires_at: "2099-01-01T00:00:00Z", messages: { quest_name: name },
            task_config_v2: { tasks: { [key]: { target, applications: [{ id: app }] } } },
            rewards_config: { rewards: [{ type: 4, orb_quantity: 700 }] },
        },
    };
}

function phoenixHost(quests: ReturnType<typeof apiQuest>[], options: { blockedUntil?: string; heartbeat?: { status: number; body: unknown; }; list?(now: number): number; enrollDelay?: number; retryAfter?: number; } = {}) {
    let now = 0, userId = "42", lists = 0;
    const sleepers: { at: number; wake(): void; }[] = [];
    const sent: { path: string; body: any; at: number; }[] = [];
    const logs: string[] = [];
    const messages: string[] = [];
    let schema: Record<string, any> = {};
    let command: any, unload = () => { }, switched = (_id: string) => { };
    const lastBeat = new Map<string, number>();

    const reply = (status: number, body: unknown) => ({ status, ok: status < 300, json: () => structuredClone(body) });
    const log = (level: string) => (...args: any[]) => { logs.push(`${level} ${args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ")}`); };

    const phoenix: any = {
        platform: "windows",
        log: { debug: log("debug"), info: log("info"), warn: log("warn"), error: log("error") },
        sleep: (ms: number) => new Promise<void>(wake => sleepers.push({ at: now + Math.min(ms, 3_600_000), wake })), // Sunbird's own ceiling
        here: () => ({ userId, channelId: "7", guildId: null }),
        onAccountSwitch(fn: (id: string) => void) { switched = fn; }, onUnload(fn: () => void) { unload = fn; },
        storage: { get: () => undefined, set() { }, delete() { } },
        settings: { define(s: Record<string, any>) { schema = s; return Object.fromEntries(Object.entries(s).map(([key, { default: value }]) => [key, value])); } },
        commands: { register: (c: any) => { command = c; } },
        messages: { addLocal(channelId: string, content: string) { assert.equal(channelId, "7"); messages.push(content); } },
        discord: {
            onResponse() { },
            async get(path: string) {
                if (path === "/quests/@me") {
                    lists++;
                    const status = options.list?.(now) ?? 200;
                    return reply(status, status < 300 ? { quests, quest_enrollment_blocked_until: options.blockedUntil ?? null } : { message: "no" });
                }
                if (path === "/users/@me/channels") return reply(200, [{ id: "555" }]);
                if (path.startsWith("/games?game_ids=")) return reply(200, [{ name: "A Game", executables: [{ os: "win32", name: "win64/listed.exe" }] }]);
                return reply(200, []);
            },
            async post(path: string, body: any) {
                sent.push({ path, body: structuredClone(body), at: now });
                const [, id, action] = path.match(/^\/quests\/(\d+)\/(.+)$/)!;
                const quest = quests.find(q => q.id === id)!;
                const [key, task] = Object.entries<any>(quest.config.task_config_v2.tasks)[0];
                if (action === "enroll" && options.enrollDelay) await phoenix.sleep(options.enrollDelay);
                if (action === "enroll" && options.retryAfter && sent.length === 1) return reply(429, { retry_after: options.retryAfter });
                if (action === "enroll") quest.user_status = { user_id: "42", quest_id: id, enrolled_at: "2026-12-27T00:00:00Z", completed_at: null, progress: {} };
                else if (action === "heartbeat" && options.heartbeat) return reply(options.heartbeat.status, options.heartbeat.body);
                else {
                    const value = action === "video-progress" ? body.timestamp : (quest.user_status.progress[key]?.value ?? 0) + (now - (lastBeat.get(id) ?? now)) / 1000;
                    lastBeat.set(id, now);
                    quest.user_status.progress = { [key]: { value: Math.min(task.target, value) } };
                    if (value >= task.target) quest.user_status.completed_at = "2026-12-27T01:00:00Z";
                }
                return reply(200, quest.user_status);
            },
        },
    };

    // Sunbird leaves out what the header does not declare.
    const granted = bundle.match(/^\/\/ @permissions (.+)$/m)![1].split(" ");
    for (const name of ["discord", "messages"]) if (!granted.includes(name)) delete phoenix[name];

    const realm = vm.createContext(vm.constants.DONT_CONTEXTIFY as any);
    // V8 gives every realm the first two and QuickJS has neither. QuickJS has the third and V8 leaves it to Node.
    delete realm.console; delete realm.Intl; realm.queueMicrotask = queueMicrotask;
    vm.runInContext(FREEZE, realm);
    vm.runInContext("Function", realm)("phoenix", bundle)(phoenix);
    const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });
    async function run(ms: number) {
        const until = now + ms;
        for (let n = 0; n < 4; n++) await settle();
        for (;;) {
            const next = sleepers.sort((a, b) => a.at - b.at)[0];
            if (!next || next.at > until) break;
            sleepers.shift();
            now = next.at;
            next.wake();
            await settle();
        }
        now = until;
    }
    async function orion(action: string) {
        const done = command.execute(action, { channelId: "7", options: { action } });
        await run(2000);
        await done;
        return messages.at(-1) ?? "";
    }
    const switchTo = (id: string) => { userId = id; switched(id); };
    return { run, orion, sent, logs, schema, command, switchTo, unload: () => unload(), lists: () => lists };
}

test("a video and a game quest complete through the unchanged engine", async () => {
    const host = phoenixHost([apiQuest(VIDEO, "WATCH_VIDEO", 30, "A video"), apiQuest(GAME, "PLAY_ON_DESKTOP", 120, "A game")]);
    await host.run(1000);
    assert.match(await host.orion("start"), /start/i);
    await host.run(10 * 60_000);

    const to = (id: string, action: string) => host.sent.filter(r => r.path === `/quests/${id}/${action}`);
    assert.deepEqual(to(GAME, "enroll").map(r => r.body), [{ location: 11, is_targeted: false, metadata_sealed: null, traffic_metadata_sealed: "sealed" }]);
    assert.equal(to(VIDEO, "enroll").length, 1);
    assert.equal(to(VIDEO, "video-progress").at(-1)!.body.timestamp, 30);

    const beats = to(GAME, "heartbeat");
    assert.deepEqual(beats.map(b => b.body.terminal), [false, false, false, true], "beats until the target, then one terminal beat");
    assert.equal(beats[1].at - beats[0].at, 60_000);
    assert.equal(beats[0].body.application_id, `90${GAME}`);
    assert.equal(beats[0].body.executable_path, "win64/listed.exe");
    assert.ok(host.logs.some(l => l.includes("All available quests are completed!")), host.logs.join("\n"));
    assert.deepEqual(host.logs.filter(l => l.startsWith("error")), []);
});

test("a quest accepted while its game is up is played by the same process", async () => {
    const first = apiQuest(GAME, "PLAY_ON_DESKTOP", 180, "A game"), second = apiQuest("1003", "PLAY_ON_DESKTOP", 180, "Same game", `90${GAME}`);
    first.user_status = { user_id: "42", quest_id: GAME, enrolled_at: "2026-12-27T00:00:00Z", completed_at: null, progress: {} };
    const host = phoenixHost([first, second], { enrollDelay: 10_000 });
    await host.run(1000);
    await host.orion("start");
    await host.run(10 * 60_000);

    const beats = (id: string) => host.sent.filter(r => r.path === `/quests/${id}/heartbeat`);
    const accepted = host.sent.find(r => r.path === "/quests/1003/enroll")!.at + 10_000;
    assert.ok(beats(GAME)[0].at < accepted, "the game was already up");
    assert.ok(beats("1003")[0].at - accepted < 5000, "and the new quest did not wait for another one");
    assert.deepEqual([...new Set([...beats(GAME), ...beats("1003")].map(b => b.body.executable_path))].length, 1);
    assert.ok(host.logs.some(l => l.includes("All available quests are completed!")), host.logs.join("\n"));
});

test("stopping takes the game down at once, and a restart within the minute keeps its own beats", async () => {
    const host = phoenixHost([apiQuest(GAME, "PLAY_ON_DESKTOP", 900, "A game")]);
    await host.run(1000);
    await host.orion("start");
    await host.run(3 * 60_000 + 10_000);
    assert.match(await host.orion("status"), /A game/);
    await host.orion("stop");
    assert.equal(host.sent.at(-1)!.body.terminal, true);

    const stopped = host.sent.length;
    await host.orion("start");
    await host.run(2 * 60_000);
    assert.deepEqual(host.sent.slice(stopped).map(r => r.body.terminal), [false, false, false]);
    await host.orion("stop");
    const count = host.sent.length;
    await host.run(10 * 60_000);
    assert.equal(host.sent.length, count);
});

test("switching accounts ends the run without a request as the new account", async () => {
    const host = phoenixHost([apiQuest(GAME, "PLAY_ON_DESKTOP", 900, "A game")]);
    await host.run(1000);
    await host.orion("start");
    await host.run(60_000);
    const count = host.sent.length;
    assert.equal(host.sent.at(-1)!.body.terminal, false, "the game is running");
    host.switchTo("43");
    await host.run(10 * 60_000);
    assert.equal(host.sent.length, count);
});

test("the quest list is asked for until the client is ready, and an answer ends the wait", async () => {
    const early = phoenixHost([apiQuest(VIDEO, "WATCH_VIDEO", 30, "A video")], { list(now) { if (now < 12_000) throw new Error("no request yet"); return 200; } });
    await early.run(60_000);
    assert.equal(early.lists(), 4);
    assert.match(await early.orion("start"), /start/i);

    const refused = phoenixHost([], { list: () => 403 });
    await refused.run(60_000);
    assert.equal(refused.lists(), 1);
});

test("a refused heartbeat gives up with Discord's reason", async () => {
    const host = phoenixHost([apiQuest(GAME, "PLAY_ON_DESKTOP", 900, "A game")], { heartbeat: { status: 401, body: { message: "Unauthorized", code: 40001 } } });
    await host.run(1000);
    await host.orion("start");
    await host.run(10 * 60_000);
    assert.ok(host.logs.some(l => l.includes("HTTP 401, code 40001, Unauthorized")), host.logs.join("\n"));
    assert.ok(host.logs.some(l => l.includes("Nothing left to run. 1 failed.")), host.logs.join("\n"));
});

test("a retry waits as long as Discord asked, past the hour one Sunbird sleep lasts", async () => {
    const host = phoenixHost([apiQuest(VIDEO, "WATCH_VIDEO", 30, "A video")], { retryAfter: 2.5 * 3600 });
    await host.run(1000);
    await host.orion("start");
    await host.run(3 * 3_600_000);
    const [first, second] = host.sent.filter(r => r.path === `/quests/${VIDEO}/enroll`);
    assert.ok(second.at - first.at >= 2.5 * 3_600_000, `retried after ${(second.at - first.at) / 3_600_000} h`);
});

test("nothing is accepted while Discord blocks new quests", async () => {
    const host = phoenixHost([apiQuest(VIDEO, "WATCH_VIDEO", 30, "A video")], { blockedUntil: "2099-01-01T00:00:00Z" });
    await host.run(1000);
    assert.match(await host.orion("start"), /1 quest\(s\) wait until/);
    await host.run(5 * 60_000);
    assert.deepEqual(host.sent, []);
});

test("the index points Sunbird at the file beside it", () => {
    const [entry] = JSON.parse(readFileSync(join(dir, "external.json"), "utf8"));
    const file = readFileSync(join(dir, `${entry.name}.js`));
    assert.match(entry.name, /^[\w-]{1,64}$/);
    assert.equal(entry.sha256, createHash("sha256").update(file).digest("hex"));
    assert.ok(file.includes(`// @version ${entry.version}\n`));
});

test("the command declares only what Sunbird accepts, and unloading stops the engine", async () => {
    const host = phoenixHost([apiQuest(GAME, "PLAY_ON_DESKTOP", 900, "A game")]);
    assert.deepEqual(Array.from(host.command.options, (o: any) => [o.name, o.type, !!o.required]), [["action", "text", true], ["quest", "text", false]]);
    await host.run(1000);
    await host.orion("start");
    await host.run(60_000);
    host.unload();
    const count = host.sent.length;
    assert.equal(host.sent.at(-1)!.body.terminal, true, "the game was running and came down");
    await host.run(10 * 60_000);
    assert.equal(host.sent.length, count);
});

test("an Error reaches Sunbird's log as text", async () => {
    const lines: unknown[][] = [];
    (globalThis as any).phoenix = { log: { error: (...args: unknown[]) => lines.push(args) } };
    const { console } = await import("../phoenix/globals");
    console.error("Fatal:", new Error("boom"));
    assert.equal(lines[0][0], "Fatal:");
    assert.match(String(lines[0][1]), /^Error: boom/);
});

test("the settings page is safe to open, and its lists still size the lanes", async () => {
    const other = `${VIDEO}1`;
    const host = phoenixHost([apiQuest(VIDEO, "WATCH_VIDEO", 60, "A video"), apiQuest(other, "WATCH_VIDEO", 60, "Another video")]);
    assert.deepEqual(new Set(Object.values(host.schema).map(s => s.type)), new Set(["switch", "select"]));
    await host.run(1000);
    await host.orion("start");
    await host.run(5 * 60_000);
    const beats = (id: string) => host.sent.flatMap((s, i) => s.path === `/quests/${id}/video-progress` ? [i] : []);
    const [a, b] = [beats(VIDEO), beats(other)];
    assert.ok(a.length && b.length, "both videos ran");
    assert.ok(a[0] < b.at(-1)! && b[0] < a.at(-1)!, "the default of two videos at a time was lost");
});
