/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * Bundles the plugin for Discord Phoenix into orion-phoenix.js, the single file Sunbird installs,
 * and writes external.json, which Sunbird reads from our latest release to install and update it.
 * It looks for <name>.js beside that index, so the two names have to agree.
 *
 *   node tools/build-phoenix.mjs [outdir]      default: tools
 */

import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outdir = process.argv[2] ?? `${root}tools`;
const name = "orion-phoenix", description = "Completes Discord Quests for you";
const version = readFileSync(`${root}index.tsx`, "utf8").match(/PLUGIN_VERSION = "v([\d.]+)"/)[1];

const vencord = ["@api/Commands", "@api/DataStore", "@api/Settings", "@api/UserSettings", "@utils/Logger", "@utils/types", "@webpack", "@webpack/common"];
const defines = { IS_DISCORD_DESKTOP: true, IS_VESKTOP: false, "VencordNative.pluginHelpers.OrionQuests": "undefined" };

const bundle = execSync([
    "npx --yes esbuild@0.28.2 phoenix/index.ts --bundle --format=iife --target=es2020 --log-level=warning",
    ...vencord.map(name => `--alias:${name}=./phoenix/host.ts`),
    "--inject:./phoenix/globals.ts",
    ...Object.entries(defines).map(([name, value]) => `--define:${name}=${value}`),
].join(" "), { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });

const plugin = `// @description ${description}
// @version ${version}
// @author syntt_
// @platform desktop
// @permissions discord messages
${bundle}`;
writeFileSync(join(outdir, `${name}.js`), plugin);
writeFileSync(join(outdir, "external.json"), JSON.stringify([{
    name, version, description, platform: "desktop",
    warning: "Automating quests is against Discord's terms and can get quests locked on your account.",
    sha256: createHash("sha256").update(plugin).digest("hex"),
}], null, 2));
console.log(`${name}.js v${version}, ${(plugin.length / 1024).toFixed(0)} KB`);
