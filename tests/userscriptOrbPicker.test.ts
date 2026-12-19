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
    assert.ok(start >= 0 && end > start, "userscript Orb picker markers changed");
    return src.slice(start, end);
}

const arrow = (name: string) => extract("    const " + name + " = ", "\n    };") + "\n    };";

function fixture(initial = {}, amounts = [700, 700, 200, 700]) {
    const state = { moduleReady: true, userReady: true, storeReady: true, eligible: true, ...initial };
    const native = {
        canUseMoreQuestOrbs: () => state.eligible,
        canUseShopDiscounts: () => true,
    };
    const store = { getCurrentUser: () => state.userReady ? { id: "fixture" } : null };
    const Mods = {
        UserStore: state.storeReady ? store : undefined,
        FindUserStore: () => state.storeReady ? store : undefined,
        FindPremium: () => state.moduleReady ? native : undefined,
    };
    const callbacks = new Map<number, () => void>();
    const cleanups = new Set<() => void>();
    const handlers = new Map<string, (event: any) => void>();
    const cards: any[] = [];
    const warnings: string[] = [];
    const total = { textContent: "", style: {} };
    const logs = { style: {} };
    const node = { style: {}, textContent: "" };
    let html = "";
    let renders = 0;
    const body = {
        classList: { add() {}, remove() {} },
        get innerHTML() { return html; },
        set innerHTML(value: string) {
            html = value;
            renders++;
            cards.length = 0;
            for (const match of value.matchAll(/data-orbs="(\d+)"[^>]*>[\s\S]*?value="([^"]+)"[\s\S]*?<span class="picker-reward"[^>]*>(.*?)<\/span>/g)) {
                let amount = match[1];
                let hidden = false;
                const label = { textContent: match[3] };
                const card = {
                    getAttribute: () => amount,
                    setAttribute: (_name: string, value: string) => { amount = value; },
                    querySelector: () => label,
                    classList: {
                        contains: () => hidden,
                        toggle: (_name: string, value: boolean) => { hidden = value; },
                    },
                    label,
                };
                cards.push({ card, value: match[2], name: "quests", checked: true, closest: () => card });
            }
        },
    };
    const form = {
        querySelectorAll: () => cards,
        addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler),
    };
    const elements: Record<string, any> = {
        "orion-body": body,
        "orion-logs": logs,
        "orion-picker-form": form,
        "orion-orb-total": total,
    };
    let balanceReads = 0;
    let resolveBalance: (amount: number) => void = () => {};
    const env = {
        document: { getElementById: (id: string) => elements[id] ?? node },
        Mods,
        SYS: { IS_DESKTOP: true },
        RUNTIME: { cleanups },
        ICONS: { BOLT: "" },
        selectTaskConfig: (config: any) => config.taskConfigV2,
        Tasks: { detectType: () => ({ type: "WATCH_VIDEO" }) },
        esc: (value: unknown) => String(value),
        setInterval: (callback: () => void) => { callbacks.set(1, callback); return 1; },
        clearInterval: (id: number) => callbacks.delete(id),
        FormData: class { has() { return false; } },
        readOrbBalance: () => {
            balanceReads++;
            return new Promise<number>(resolve => { resolveBalance = resolve; });
        },
    };
    const make = new Function("env", "warnings", [
        "const {" + Object.keys(env).join(",") + "} = env;",
        arrow("isPremiumFeatureModule"),
        arrow("canUseMoreQuestOrbs"),
        arrow("orbReward"),
        extract("    const orbPayout = ", "\n"),
        extract("    const fmtOrbs = ", "\n"),
        "const Logger = { log(message) { warnings.push(message); },",
        extract("        showQuestPicker(quests) {", "\n    };"),
        "}; return Logger.showQuestPicker;",
    ].join("\n")) as (env: object, warnings: string[]) => (quests: any[]) => Promise<any>;
    const result = make(env, warnings)(amounts.map((amount, index) => ({
        id: String(index),
        config: {
            messages: { questName: "Fixture " + index },
            taskConfigV2: { tasks: { WATCH_VIDEO: {} } },
            rewardsConfig: {
                rewards: amount > 0
                    ? [{ orbQuantity: amount, premiumOrbQuantity: amount * 1.2 }]
                    : [{ type: 1, messages: { name: "Item" } }],
            },
        },
    })));
    const tick = () => { for (const callback of callbacks.values()) callback(); };
    const stop = () => { for (const cleanup of cleanups) cleanup(); };
    return {
        state, cards, total, result, cleanups, callbacks, warnings, handlers, tick, stop,
        renders: () => renders,
        balanceReads: () => balanceReads,
        resolveBalance: (amount: number) => resolveBalance(amount),
    };
}

test("late premium module refreshes displayed cards and selected total in place", async () => {
    const h = fixture({ moduleReady: false });
    assert.equal(h.total.textContent, "2300 Orbs selected");
    const cards = [...h.cards];
    const renders = h.renders();
    h.state.moduleReady = true;
    h.tick();
    assert.equal(h.total.textContent, "2760 Orbs selected");
    assert.deepEqual(cards.map(cb => cb.card.label.textContent), ["840 Orbs", "840 Orbs", "240 Orbs", "840 Orbs"]);
    assert.deepEqual(cards.map(cb => cb.card.getAttribute()), ["840", "840", "240", "840"]);
    assert.deepEqual(h.cards, cards);
    assert.equal(h.renders(), renders);
    assert.equal(h.balanceReads(), 1);
    h.stop();
    await h.result;
});

test("late UserStore and current user hydration refresh eligibility", async () => {
    const h = fixture({ storeReady: false, userReady: false });
    assert.equal(h.total.textContent, "2300 Orbs selected");
    h.state.storeReady = true;
    h.tick();
    assert.equal(h.total.textContent, "2300 Orbs selected");
    h.state.userReady = true;
    h.tick();
    assert.equal(h.total.textContent, "2760 Orbs selected");
    h.stop();
    await h.result;
});

test("eligibility changes preserve filtered and deselected cards", async () => {
    const h = fixture();
    const cards = [...h.cards];
    cards[0].checked = false;
    cards[1].card.classList.toggle("hidden", true);
    h.handlers.get("change")?.({ target: cards[0] });
    assert.equal(h.total.textContent, "1080 Orbs selected");
    h.state.eligible = false;
    h.tick();
    assert.equal(h.total.textContent, "900 Orbs selected");
    assert.equal(cards[0].checked, false);
    assert.equal(cards[1].card.classList.contains("hidden"), true);
    assert.deepEqual(cards.map(cb => cb.card.label.textContent), ["700 Orbs", "700 Orbs", "200 Orbs", "700 Orbs"]);
    h.handlers.get("submit")?.({ preventDefault() {} });
    assert.deepEqual([...(await h.result).selectedQuests], ["2", "3"]);
    assert.equal(h.callbacks.size, 0);
    assert.equal(h.cleanups.size, 0);
});

test("stop resolves picker, cancels refresh and ignores a pending balance result", async () => {
    const h = fixture();
    const queued = [...h.callbacks.values()][0];
    const total = h.total.textContent;
    h.stop();
    assert.equal((await h.result).selectedQuests.size, 0);
    assert.equal(h.callbacks.size, 0);
    assert.equal(h.cleanups.size, 0);
    h.state.eligible = false;
    queued();
    h.resolveBalance(999);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.total.textContent, total);
    assert.equal(h.warnings.length, 0);
});

test("non-Orb picker never starts an eligibility refresh timer", async () => {
    const h = fixture({}, [0]);
    assert.equal(h.callbacks.size, 0);
    assert.equal(h.total.textContent, "");
    h.stop();
    await h.result;
});
