/**
 * Last build step: copies the static files of the overview page (src/site/*) into build/, next to the Antora sites
 * (build/site-fintenfisch, build/site-parrykeet). The whole directory build/ is published as GitHub Pages.
 */
import fs from "node:fs";
import path from "node:path";
import {copyFileKeepingKind} from "./text-files";

const SOURCE_DIR = path.join("src", "site");
const TARGET_DIR = "build";

function copyDirectory(source: string, target: string): number {
    let copied = 0;
    for (const entry of fs.readdirSync(source, {withFileTypes: true})) {
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (entry.isDirectory()) {
            copied += copyDirectory(from, to);
        } else if (entry.isFile()) {
            console.log(`  ${from} -> ${to}`);
            copyFileKeepingKind(from, to);
            copied++;
        }
    }
    return copied;
}

console.log(`Copying the overview page: ${SOURCE_DIR} -> ${TARGET_DIR}`);
if (!fs.existsSync(SOURCE_DIR)) throw new Error(`${SOURCE_DIR} not found. Run this script from the repository root.`);
const count = copyDirectory(SOURCE_DIR, TARGET_DIR);
console.log(`OK: ${count} file(s) copied.`);
