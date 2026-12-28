/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * Orion on Discord Phoenix, as a Sunbird plugin. The engine and the /orion command are the ones
 * the Vencord plugin ships; host.ts stands in for the parts of Discord they talk to.
 */

import "./globals";

import plugin from "../index";
import { FluxDispatcher, refreshQuests, replies } from "./host";

declare const phoenix: any;

const [orion] = plugin.commands as any[];

phoenix.commands.register({
    name: orion.name,
    description: orion.description,
    options: orion.options.map(({ name, description, type, required, choices }: any) => ({
        name, description, type, required, ...(choices && { choices: choices.map(({ name, value }: any) => ({ name, value })) }),
    })),
    async execute(_text: string, ctx: any) {
        const channel = { id: ctx.channelId ?? "" };
        replies.set(channel.id, ctx.reply);
        const args = Object.entries(ctx.options ?? {}).map(([name, value]) => ({ name, value }));
        // Nothing here pushes new quests to the engine, so a start reads the list again.
        if (ctx.options?.action === "start") await refreshQuests().catch(e => phoenix.log.warn(`Could not read the quest list: ${e?.message}`));
        await orion.execute(args, { channel });
    },
});

for (const [event, handler] of Object.entries(plugin.flux ?? {})) FluxDispatcher.subscribe(event, handler as (event: any) => void);

let loaded = true;
phoenix.onUnload(() => { loaded = false; plugin.stop!(); });
plugin.start!();

// phoenix.discord rejects until the app has made a request of its own, which can be after this loads.
// An answer from Discord, even a refusal, ends the wait: /orion start asks again.
void (async () => {
    while (loaded) {
        try { return await refreshQuests(); } catch (e: any) { if (e?.status) return; }
        await phoenix.sleep(5000);
    }
})();
