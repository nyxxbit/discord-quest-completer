/*
 * OrionQuests, a Discord quest utility
 * Copyright (c) 2026 Gabriel Bertolassi
 * SPDX-License-Identifier: MIT
 */

import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

// Orion is an external MIT-licensed userplugin, not Vencord's GPL source.
// Retain the entire upstream lint configuration, including its header rule,
// changing only that rule's accepted license template for this scoped lint run.
const config = readFileSync(".oxlintrc.json", "utf8");
const original = '"files": ["scripts/header-new.txt", "scripts/header-old.txt"]';
if (config.split(original).length !== 2) {
    throw new Error("Vencord header configuration changed; review Orion lint compatibility");
}
const template = relative(process.cwd(), fileURLToPath(new URL("./header-mit.txt", import.meta.url))).replaceAll("\\", "/");
const adjusted = config.replace(original, '"files": [' + JSON.stringify(template) + "]");
writeFileSync(".orion-oxlintrc.json", adjusted);
