/**
 * Finds translated files whose German source file does not exist any more (deleted or renamed) and deletes them.
 *
 * Usage:
 *   npm run translate:prune                         lists the orphans of all languages only
 *   npm run translate:prune -- --delete             deletes them (and directories that become empty)
 *   npm run translate:prune -- --dry-run            says what would be deleted (orphans and directories that would become
 *                                                   empty); deletes nothing, even together with --delete
 *   npm run translate:prune -- --lang ua --delete   only one language (en, ua or all, default all)
 *
 * Source: repository/fintenfisch-de/modules/ROOT, translations: the modules ROOT of TRANSLATIONS (book-layout.ts).
 * Generated files are never touched, they have no source file: partials/gen (bibliography, licenses) and
 * pages/practices (exercise pages and index), see create-practice-pages.ts.
 */
import fs from "node:fs";
import path from "node:path";
import {GERMAN, rootModule, selectTranslations, type TranslationComponent} from "./book-layout";
import {listFiles} from "./text-files";

const SOURCE_DIR = rootModule(GERMAN);
const GENERATED_DIRECTORIES = ["partials/gen/", "pages/practices/"];
/** Unfinished translations of translate-components.ts. */
const PART_SUFFIX = ".part";
const USAGE = "Usage: npm run translate:prune [-- [--lang en|ua|all] [--delete] [--dry-run]]";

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

/** The directories that become empty (and are removed) when the orphan files are deleted, deepest first. */
function directoriesEmptiedBy(targetDir: string, orphans: string[]): string[] {
    const removedFiles = new Set(orphans.map((file) => path.join(targetDir, file)));
    const candidates = new Set<string>();
    for (const file of removedFiles) {
        let directory = path.dirname(file);
        while (path.resolve(directory) !== path.resolve(targetDir)) {
            candidates.add(directory);
            directory = path.dirname(directory);
        }
    }
    const removedDirectories = new Set<string>();
    for (const directory of [...candidates].toSorted((a, b) => b.length - a.length)) {
        const entries = fs.readdirSync(directory).map((name) => path.join(directory, name));
        if (entries.every((entry) => removedFiles.has(entry) || removedDirectories.has(entry))) removedDirectories.add(directory);
    }
    return [...removedDirectories];
}

/**
 * Prunes one language. Returns the number of orphan files and empty directories that were deleted (0 without --delete).
 * With dryRun nothing is deleted; the files and directories that would be deleted are listed.
 */
function pruneLanguage(language: TranslationComponent, doDelete: boolean, dryRun: boolean): {orphans: number; deleted: number; emptyDirectories: number} {
    const targetDir = rootModule(language);
    console.log(`\n##### ${language.languageName} (${language.code})`);
    if (!fs.existsSync(targetDir)) {
        console.log(`Nothing to do: ${targetDir} does not exist.`);
        return {orphans: 0, deleted: 0, emptyDirectories: 0};
    }

    console.log(`Source:      ${SOURCE_DIR}`);
    console.log(`Translation: ${targetDir}`);
    console.log(`Looking for translated files without a source file (generated files in ${GENERATED_DIRECTORIES.join(", ")} are ignored) ...`);

    const orphans = listFiles(targetDir).filter((file) => {
        if (isGenerated(file)) return false;
        const sourceFile = file.endsWith(PART_SUFFIX) ? file.slice(0, -PART_SUFFIX.length) : file;
        return !fs.existsSync(path.join(SOURCE_DIR, sourceFile));
    });

    if (orphans.length === 0) {
        console.log("No orphans, every translated file has a source file.");
        return {orphans: 0, deleted: 0, emptyDirectories: 0};
    }
    console.log(`${orphans.length} orphan(s):`);
    for (const file of orphans) console.log(`  ${dryRun ? "would delete " : ""}${path.join(targetDir, file)}`);
    if (dryRun) {
        const emptied = directoriesEmptiedBy(targetDir, orphans);
        for (const directory of emptied) console.log(`  would remove empty directory ${directory}`);
        return {orphans: orphans.length, deleted: 0, emptyDirectories: 0};
    }
    if (!doDelete) return {orphans: orphans.length, deleted: 0, emptyDirectories: 0};

    console.log("Deleting ...");
    let emptyDirectories = 0;
    for (const file of orphans) {
        const target = path.join(targetDir, file);
        fs.rmSync(target);
        console.log(`  deleted ${target}`);
        emptyDirectories += removeEmptyDirectories(path.dirname(target), targetDir);
    }
    return {orphans: orphans.length, deleted: orphans.length, emptyDirectories};
}

function main(): void {
    // "npm run translate:prune -- --delete" may hand the separator "--" to the script, ignore it
    const args = process.argv.slice(2).filter((arg) => arg !== "--");
    let doDelete = false;
    let dryRun = false;
    let lang = "all";
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--delete") doDelete = true;
        else if (arg === "--dry-run") dryRun = true;
        else if (arg === "--lang") {
            const value = args[++i];
            if (value === undefined) throw new Error(`Missing value for --lang\n${USAGE}`);
            lang = value;
        } else throw new Error(`Unknown argument ${arg}\n${USAGE}`);
    }
    if (!fs.existsSync(SOURCE_DIR)) throw new Error(`Source directory ${SOURCE_DIR} not found. Run this script from the repository root.`);

    const totals = {orphans: 0, deleted: 0, emptyDirectories: 0};
    for (const language of selectTranslations(lang)) {
        const result = pruneLanguage(language, doDelete, dryRun);
        totals.orphans += result.orphans;
        totals.deleted += result.deleted;
        totals.emptyDirectories += result.emptyDirectories;
    }

    if (totals.orphans === 0) return;
    if (dryRun) {
        console.log(`\nDry run: nothing was deleted. 'npm run translate:prune -- --delete' would delete these ${totals.orphans} file(s).`);
        return;
    }
    if (!doDelete) {
        console.log(`\nNothing was deleted. Run 'npm run translate:prune -- --delete' to delete these ${totals.orphans} file(s).`);
        return;
    }
    console.log(`\nDone: ${totals.deleted} file(s) and ${totals.emptyDirectories} empty director${totals.emptyDirectories === 1 ? "y" : "ies"} deleted.`);
}

try {
    main();
} catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
}
