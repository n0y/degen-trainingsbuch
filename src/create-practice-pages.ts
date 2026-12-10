/**
 * Creates one page per exercise (a partial with the keyword "uebung" / "exercise") and an index page, for every module
 * on its own: the partials of a module become pages of the same module. The German module (ROOT) and the English module
 * (parrykeet, created by translate-book.ts from ROOT) must never write into each other's pages.
 */
import fs from "node:fs";
import path from "node:path";
import Asciidoctor from "@asciidoctor/core";
import {writeTextFile} from "./text-files";

const {resolve, relative} = path;
const {readdir} = fs.promises;
const asciidoctor = Asciidoctor();

/** The modules to process. The keywords are translated together with the partials: "uebung" in ROOT, "exercise" in parrykeet. */
const modules = [
    {name: "ROOT", keywords: ["uebung"]},
    {name: "parrykeet", keywords: ["exercise", "uebung"]},
];
const pagePrefix = "page$practices";

type FileFilter = (file: string) => boolean;

interface Practice {
    /** Path of the partial relative to the partials directory of its module. */
    src: string;
    title: string;
}

async function* getFiles(dir: string, filter: FileFilter = () => true): AsyncGenerator<string> {
    const dirents = await readdir(dir, {withFileTypes: true});
    for (const dirent of dirents) {
        const res = resolve(dir, dirent.name);
        if (dirent.isDirectory()) {
            yield* getFiles(res, filter);
        } else if (filter(res)) {
            yield res;
        }
    }
}

function allFilters(filters: FileFilter[]): FileFilter {
    return (file) => filters.every((f) => f(file));
}

type AsciidoctorDocument = ReturnType<typeof asciidoctor.loadFile>;

/** The title of the document as text (getDocumentTitle returns an object only when it is asked to partition the title). */
function documentTitle(doc: AsciidoctorDocument): string {
    const title = doc.getDocumentTitle();
    return typeof title === "string" ? title : (title?.getCombined() ?? "");
}

function isExercise(doc: AsciidoctorDocument, keywordsOfExercises: string[]): boolean {
    const keywords = doc.getAttribute("keywords");
    if (typeof keywords === "string") {
        const found = keywords.split(",").map((t) => t.trim().toLowerCase());
        return keywordsOfExercises.some((keyword) => found.includes(keyword.toLowerCase()));
    }
    return false;
}

function ensureDirExists(dirName: string): void {
    if (!fs.existsSync(dirName)) {
        fs.mkdirSync(dirName, {recursive: true});
    }
}

function writeIndex(destDirectory: string, groups: Map<string, Practice[]>): void {
    const text: string[] = [];
    for (const [group, practices] of groups) {
        text.push(`\n== ${group}\n`);
        for (const {src, title} of practices) {
            text.push(`xref:${pagePrefix}/${src.split(path.sep).join("/")}[${title}]\n`);
        }
    }
    ensureDirExists(destDirectory);
    writeTextFile(resolve(destDirectory, "gen-practices.adoc"), text.join("\n"));
}

/** Creates the exercise pages and the index of one module. Returns the number of exercises. */
async function processModule(module: {name: string; keywords: string[]}): Promise<number> {
    const startDirectory = `repository/modules/${module.name}/partials`;
    const destDirectory = `repository/modules/${module.name}/pages/practices`;
    if (!fs.existsSync(startDirectory)) {
        console.warn(`WARN: module ${module.name}: ${startDirectory} does not exist, skipped.`);
        return 0;
    }

    console.log(`\nModule ${module.name}: searching ${startDirectory} for exercises (keyword ${module.keywords.map((k) => `"${k}"`).join(" or ")}) ...`);
    const filters = allFilters([(file) => file.toLowerCase().endsWith(".adoc")]);
    const groups = new Map<string, Practice[]>();
    let checked = 0;
    for await (const f of getFiles(startDirectory, filters)) {
        checked++;
        const doc = asciidoctor.loadFile(f);
        if (!isExercise(doc, module.keywords)) continue;

        const group = String(doc.getAttribute("uebung-group") || "");
        const src = relative(startDirectory, f);
        const title = documentTitle(doc);
        console.log(`  Exercise: ${title}  (${src.split(path.sep).join("/")}, group "${group}")`);
        const dst = resolve(destDirectory, src);
        ensureDirExists(path.dirname(dst));
        writeTextFile(dst, `:ownpage:\ninclude::partial$${src.split(path.sep).join("/")}[]\n`);
        if (!groups.has(group)) {
            groups.set(group, []);
        }
        groups.get(group)!.push({src, title});
    }

    const exercises = [...groups.values()].reduce((sum, practices) => sum + practices.length, 0);
    console.log(`Module ${module.name}: checked ${checked} files, ${exercises} exercises in ${groups.size} groups -> ${destDirectory}`);
    console.log(`Module ${module.name}: writing the index ${destDirectory}/gen-practices.adoc ...`);
    writeIndex(destDirectory, groups);
    return exercises;
}

async function processModules(): Promise<void> {
    for (const module of modules) {
        await processModule(module);
    }
    console.log("\nOK");
}

processModules().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
