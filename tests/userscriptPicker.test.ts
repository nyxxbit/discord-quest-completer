/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const src = readFileSync(new URL("../index.js", import.meta.url), "utf8");
function extract(startMarker: string, endMarker: string) {
    const start = src.indexOf(startMarker);
    const end = src.indexOf(endMarker, start);
    assert.ok(start >= 0 && end > start, "userscript picker markers changed");
    return src.slice(start, end);
}

function fixture(quests: any[], isDesktop = true) {
    const warnings: string[] = [];
    const classList = { add() {}, remove() {} };
    const body = { innerHTML: "", classList };
    const logs = { style: { display: "" } };
    const close = { onclick: () => {} };
    const node = { style: {}, addEventListener() {}, querySelectorAll: () => [] };
    const elements: Record<string, any> = {
        "orion-body": body,
        "orion-logs": logs,
        "orion-picker-close": close,
    };
    let balanceReads = 0;
    const env = {
        document: { getElementById: (id: string) => elements[id] ?? node },
        selectTaskConfig: (config: any) => config.taskConfigV2,
        Tasks: { detectType: (config: any) => config.tasks.PLAY_ON_DESKTOP ? { type: "GAME" } : null },
        SYS: { IS_DESKTOP: isDesktop },
        canUseMoreQuestOrbs: () => false,
        orbReward: () => null,
        orbPayout: () => 0,
        fmtOrbs: () => "",
        RUNTIME: { cleanups: new Set<() => void>() },
        ICONS: { BOLT: "" },
        readOrbBalance: async () => { balanceReads++; return 0; },
        esc: (value: unknown) => String(value).replace(/[&<>"]/g, c =>
            ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c),
    };
    const make = new Function("env", "warnings", [
        "const {" + Object.keys(env).join(",") + "} = env;",
        extract("    const CONSOLE_ONLY_KEYS = ", "\n"),
        extract("    const taskKeys = ", "\n"),
        extract("    const UNAUTOMATABLE_KEYS = ", "\n    ]);") + "\n    ]);",
        extract("    const questBlocker = ", "\n    };") + "\n    };",
        "const Logger = { log(message) { warnings.push(message); },",
        extract("        showQuestPicker(quests) {", "\n    };"),
        "}; return Logger.showQuestPicker;",
    ].join("\n")) as (env: object, warnings: string[]) => (quests: any[]) => Promise<any>;
    const result = make(env, warnings)(quests);
    return { body, close, warnings, result, balanceReads: () => balanceReads };
}
const quest = (id: string, name: string, tasks?: object) => ({
    id, config: { messages: { questName: name }, taskConfigV2: tasks ? { tasks } : undefined }
});

test("picker explains console-only and unknown tasks without making them selectable", async () => {
    const h = fixture([
        quest("console", "<Console>", { PLAY_ON_XBOX: {}, PLAY_ON_PLAYSTATION: {} }),
        quest("unknown", "Unknown", { NEW_TASK: {} }),
        quest("missing", "Missing"),
    ]);
    assert.match(h.body.innerHTML, /No supported quests available/);
    assert.match(h.body.innerHTML, /3 unsupported quest\(s\) hidden/);
    assert.match(h.body.innerHTML, /&lt;Console&gt;/);
    assert.match(h.body.innerHTML, /PLAY_ON_XBOX, PLAY_ON_PLAYSTATION/);
    assert.doesNotMatch(h.body.innerHTML, /name="quests"/);
    assert.ok(h.warnings.some(w => w.includes("console-only")));
    assert.ok(h.warnings.some(w => w.includes("unsupported task type")));
    assert.ok(h.warnings.some(w => w.includes("no usable task config")));
    assert.equal(h.balanceReads(), 0);
    h.close.onclick();
    assert.equal((await h.result).selectedQuests.size, 0);
});

test("picker keeps supported cards and explains excluded quests in a mixed list", () => {
    const h = fixture([
        quest("console", "Console", { PLAY_ON_XBOX: {} }),
        quest("desktop", "Desktop", { PLAY_ON_DESKTOP: {} }),
    ]);
    assert.match(h.body.innerHTML, /1 unsupported quest\(s\) hidden/);
    assert.match(h.body.innerHTML, /value="desktop"/);
    assert.doesNotMatch(h.body.innerHTML, /value="console"/);
    assert.ok(h.warnings.some(w => w.includes("console-only")));
});

test("picker retains the existing desktop-only notice when no desktop task is available", async () => {
    const h = fixture([quest("desktop", "Desktop", { PLAY_ON_DESKTOP: {} })], false);
    assert.match(h.body.innerHTML, /No supported quests available/);
    assert.match(h.body.innerHTML, /need the official Discord desktop app/);
    h.close.onclick();
    assert.equal((await h.result).selectedQuests.size, 0);
});
