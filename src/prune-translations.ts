/**
 * Finds translated files whose German source file does not exist any more (deleted or renamed) and deletes them.
 *
 * Usage:
 *   npm run translate:prune            lists the orphans only
 *   npm run translate:prune -- --delete  deletes them (and directories that become empty)
 *
 * Source: repository/fintenfisch-de/modules/ROOT, translation: repository/parrykeet-org/modules/ROOT.
 * Generated files are never touched, they have no source file: partials/gen (bibliography, licenses) and
 * pages/practices (exercise pages and index), see create-practice-pages.ts.
 */
import fs from "node:fs";
import path from "node:path";
import {ENGLISH, GERMAN, rootModule} from "./book-layout";
import {listFiles} from "./text-files";

const SOURCE_DIR = rootModule(GERMAN);
const TARGET_DIR = rootModule(ENGLISH);
const GENERATED_DIRECTORIES = ["partials/gen/", "pages/practices/"];
/** Unfinished translations of translate-book.ts. */
const PART_SUFFIX = ".part";

function isGenerated(relativeFile: string): boolean {
    const normalized = relativeFile.split(path.sep).join("/");
    return GENERATED_DIRECTORIES.some((directory) => normalized.startsWith(directory));
}

/** Removes the directory and its parents up to (not including) the root while they are empty. */
function removeEmptyDirectories(directory: string, root: string): number {
    let removed = 0;
    let current = directory;
    while (path.resolve(current) !== path.resolve(root) && fs.existsSync(current) && fs.readdirSync(current).length === 0) {
        fs.rmdirSync(current);
        console.log(`  removed empty directory ${current}`);
        removed++;
        current = path.dirname(current);
    }
    return removed;
}

function main(): void {
    // "npm run translate:prune -- --delete" may hand the separator "--" to the script, ignore it
    const args = process.argv.slice(2).filter((arg) => arg !== "--");
    const doDelete = args.includes("--delete");
    const unknown = args.filter((arg) => arg !== "--delete");
    if (unknown.length > 0) throw new Error(`Unknown argument ${unknown.join(" ")}\nUsage: npm run translate:prune [-- --delete]`);
    if (!fs.existsSync(SOURCE_DIR)) throw new Error(`Source directory ${SOURCE_DIR} not found. Run this script from the repository root.`);
    if (!fs.existsSync(TARGET_DIR)) {
        console.log(`Nothing to do: ${TARGET_DIR} does not exist.`);
        return;
    }

    console.log(`Source:      ${SOURCE_DIR}`);
    console.log(`Translation: ${TARGET_DIR}`);
    console.log(`Looking for translated files without a source file (generated files in ${GENERATED_DIRECTORIES.join(", ")} are ignored) ...`);

    const orphans = listFiles(TARGET_DIR).filter((file) => {
        if (isGenerated(file)) return false;
        const sourceFile = file.endsWith(PART_SUFFIX) ? file.slice(0, -PART_SUFFIX.length) : file;
        return !fs.existsSync(path.join(SOURCE_DIR, sourceFile));
    });

    if (orphans.length === 0) {
        console.log("No orphans, every translated file has a source file.");
        return;
    }
    console.log(`${orphans.length} orphan(s):`);
    for (const file of orphans) console.log(`  ${path.join(TARGET_DIR, file)}`);

    if (!doDelete) {
        console.log("\nNothing was deleted. Run 'npm run translate:prune -- --delete' to delete these files.");
        return;
    }

    console.log("\nDeleting ...");
    let emptyDirectories = 0;
    for (const file of orphans) {
        const target = path.join(TARGET_DIR, file);
        fs.rmSync(target);
        console.log(`  deleted ${target}`);
        emptyDirectories += removeEmptyDirectories(path.dirname(target), TARGET_DIR);
    }
    console.log(`Done: ${orphans.length} file(s) and ${emptyDirectories} empty director${emptyDirectories === 1 ? "y" : "ies"} deleted.`);
}

try {
    main();
} catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
