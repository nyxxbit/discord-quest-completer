/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 nyxxbit
 * SPDX-License-Identifier: MIT
 */

/*
 * Bundles the plugin for Discord Phoenix into the single file Sunbird installs.
 *
 *   node tools/build-phoenix.mjs [outfile]      default: tools/orion-phoenix.js
 */

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const outfile = process.argv[2] ?? `${root}tools/orion-phoenix.js`;
const version = readFileSync(`${root}index.tsx`, "utf8").match(/PLUGIN_VERSION = "v([\d.]+)"/)[1];

const vencord = ["@api/Commands", "@api/DataStore", "@api/Settings", "@api/UserSettings", "@utils/Logger", "@utils/types", "@webpack", "@webpack/common"];
const defines = { IS_DISCORD_DESKTOP: true, IS_VESKTOP: false, "VencordNative.pluginHelpers.OrionQuests": "undefined" };

const bundle = execSync([
    "npx --yes esbuild@0.28.2 phoenix/index.ts --bundle --format=iife --target=es2020 --log-level=warning",
    ...vencord.map(name => `--alias:${name}=./phoenix/host.ts`),
    "--inject:./phoenix/globals.ts",
    ...Object.entries(defines).map(([name, value]) => `--define:${name}=${value}`),
].join(" "), { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });

writeFileSync(outfile, `// @description Completes Discord Quests for you
// @version ${version}
// @author syntt_
// @platform desktop
// @permissions discord messages
${bundle}`);
console.log(`${outfile} v${version}, ${(bundle.length / 1024).toFixed(0)} KB`);
