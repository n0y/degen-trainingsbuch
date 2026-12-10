/**
 * Creates a translated copy of the book: repository/fintenfisch-de/modules/ROOT -> repository/parrykeet-org/modules/ROOT.
 *
 * Usage:
 *   npm run translate:book -- [--force] [--model FAST|MEDIUM|LARGE|FULL] [--glossary <file>] [--retries <n>]
 *
 * - The directory structure is kept.
 * - Files that are not .adoc are copied.
 * - .adoc files containing the line ":translate-hint: never" (e.g. the bibliography) are copied.
 * - All other .adoc files are translated with TranslateServer.
 * - A target file is only written if it does not exist yet or is older than its source file. --force always writes.
 * - Translations are written to "<target>.part" first and renamed when done. A file that is incomplete (interrupted,
 *   or paragraphs that could not be translated) is given an old timestamp, so the next run picks it up again
 *   (the whole file is translated again).
 * - The model is only loaded when at least one file really has to be translated.
 */
import fs from "node:fs";
import path from "node:path";
import {DEFAULT_GLOSSARY, DEFAULT_MODEL, parseTranslationModel, TEMPERATURES, TranslateServer, TranslationModel} from "./translate.server";
import {ENGLISH, GERMAN, rootModule} from "./book-layout";
import {copyFileKeepingKind, readTextFile} from "./text-files";

const SOURCE_DIR = rootModule(GERMAN);
const TARGET_DIR = rootModule(ENGLISH);
const NEVER_TRANSLATE = /^:translate-hint:[ \t]*never[ \t]*$/m;
const PART_SUFFIX = ".part";

interface Options {
    force: boolean;
    model: TranslationModel;
    glossary: string;
    retries: number;
}

function parseArgs(argv: string[]): Options {
    const opts: Options = {force: false, model: DEFAULT_MODEL, glossary: DEFAULT_GLOSSARY, retries: TEMPERATURES.length};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            const value = argv[++i];
            if (value === undefined) throw new Error(`Missing value for ${arg}`);
            return value;
        };
        if (arg === "--force") opts.force = true;
        else if (arg === "--model") opts.model = parseTranslationModel(next());
        else if (arg === "--glossary") opts.glossary = next();
        else if (arg === "--retries") opts.retries = Math.max(1, Number(next()));
        else throw new Error(`Unknown argument ${arg}\nUsage: npm run translate:book -- [--force] [--model FAST|MEDIUM|LARGE|FULL] [--glossary <file>] [--retries <n>]`);
    }
    return opts;
}

/** All files below a directory (relative paths), sorted. */
function listFiles(root: string, relative = ""): string[] {
    const entries = fs.readdirSync(path.join(root, relative), {withFileTypes: true});
    const files: string[] = [];
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
        const entryPath = path.join(relative, entry.name);
        if (entry.isDirectory()) files.push(...listFiles(root, entryPath));
        else if (entry.isFile()) files.push(entryPath);
    }
    return files;
}

/** True if the target has to be (re)written. */
function isOutdated(source: string, target: string, force: boolean): boolean {
    if (force || !fs.existsSync(target)) return true;
    return fs.statSync(target).mtimeMs < fs.statSync(source).mtimeMs;
}

/** Text files (.adoc, .bib, ...) are copied as UTF-8 with LF line endings, everything else unchanged. */
function copyFile(source: string, target: string): void {
    copyFileKeepingKind(source, target);
}

/** Makes sure the next run treats the file as outdated. */
function markStale(target: string): void {
    const epoch = new Date(0);
    fs.utimesSync(target, epoch, epoch);
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(SOURCE_DIR)) throw new Error(`Source directory ${SOURCE_DIR} not found. Run this script from the repository root.`);

    const server = new TranslateServer({model: options.model, glossary: options.glossary, retries: options.retries});
    let interrupted = false;
    process.on("SIGINT", () => {
        if (interrupted) process.exit(130);
        interrupted = true;
        console.log("\nInterrupted: finishing the current paragraph, then saving. Press Ctrl+C again to quit immediately.");
        server.interrupt();
    });

    const counts = {copied: 0, translated: 0, incomplete: 0, skipped: 0};

    // What is going to happen: decide for every file first.
    type Action = "skip" | "copy" | "translate";
    const plan = listFiles(SOURCE_DIR).map((file): {file: string; action: Action} => {
        const source = path.join(SOURCE_DIR, file);
        if (!isOutdated(source, path.join(TARGET_DIR, file), options.force)) return {file, action: "skip"};
        const isAdoc = path.extname(file).toLowerCase() === ".adoc";
        if (!isAdoc || NEVER_TRANSLATE.test(readTextFile(source))) return {file, action: "copy"};
        return {file, action: "translate"};
    });
    const toTranslate = plan.filter((p) => p.action === "translate").length;
    console.log(`Source:   ${SOURCE_DIR}`);
    console.log(`Target:   ${TARGET_DIR}`);
    console.log(
        `Plan:     ${toTranslate} to translate, ${plan.filter((p) => p.action === "copy").length} to copy, ` +
        `${plan.filter((p) => p.action === "skip").length} up to date${options.force ? " (--force)" : ""}`,
    );
    if (toTranslate === 0) console.log("          No file needs a translation, the model is not loaded.");

    let translateIndex = 0;
    try {
        for (const {file, action} of plan) {
            if (interrupted) break;
            const source = path.join(SOURCE_DIR, file);
            const target = path.join(TARGET_DIR, file);

            if (action === "skip") {
                counts.skipped++;
                continue;
            }
            if (action === "copy") {
                console.log(`Copy:      ${file}`);
                copyFile(source, target);
                counts.copied++;
                continue;
            }

            translateIndex++;
            console.log(`\n=== Translate file ${translateIndex}/${toTranslate}: ${file}`);
            const partial = target + PART_SUFFIX;
            fs.mkdirSync(path.dirname(target), {recursive: true});
            const result = await server.translateFile(source, partial);
            fs.renameSync(partial, target);
            if (result.interrupted || result.failed > 0 || result.remaining > 0) {
                markStale(target);
                counts.incomplete++;
            } else {
                counts.translated++;
            }
        }
    } finally {
        await server.dispose();
    }

    console.log(
        `\n${interrupted ? "Stopped" : "Done"}: ${counts.translated} translated, ${counts.copied} copied, ${counts.skipped} up to date` +
        `${counts.incomplete > 0 ? `, ${counts.incomplete} incomplete (will be retried on the next run)` : ""}.`,
    );
    if (interrupted) process.exitCode = 130;
    else if (counts.incomplete > 0) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
