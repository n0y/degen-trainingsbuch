/**
 * Creates one page per exercise (a partial with the keyword "uebung"; translated partials are exercises if their
 * German original is, see isExercisePartial) and an index page, for every
 * component on its own: the partials of a component become pages of the same component. The German component
 * (fintenfisch-de) and the translated components (parrykeet-org, pariruha-ua, created by translate-components.ts) must never write into each
 * other's pages.
 */
import fs from "node:fs";
import path from "node:path";
import Asciidoctor from "@asciidoctor/core";
import {type BookComponent, COMPONENTS, GERMAN, rootModule} from "./book-layout";
import {writeTextFile} from "./text-files";

const {resolve, relative} = path;
const {readdir} = fs.promises;
const asciidoctor = Asciidoctor();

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

/**
 * Decides whether a partial is an exercise. The keywords of a translated partial are translated as well ("uebung" would
 * become "exercise" or something Ukrainian), so for translated components the German original at the same path decides.
 * Only a partial without German original is checked by its own keywords.
 */
function isExercisePartial(doc: AsciidoctorDocument, component: BookComponent, relativePath: string): boolean {
    if (component !== GERMAN) {
        const original = path.join(rootModule(GERMAN), "partials", relativePath);
        if (fs.existsSync(original)) return isExercise(asciidoctor.loadFile(original), GERMAN.exerciseKeywords);
    }
    return isExercise(doc, component.exerciseKeywords);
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

/** Creates the exercise pages and the index of one component. Returns the number of exercises. */
async function processComponent(component: BookComponent): Promise<number> {
    const module = rootModule(component);
    const startDirectory = path.join(module, "partials");
    const destDirectory = path.join(module, "pages", "practices");
    if (!fs.existsSync(startDirectory)) {
        console.warn(`WARN: component ${component.name}: ${startDirectory} does not exist, skipped.`);
        return 0;
    }

    console.log(`\nComponent ${component.name}: searching ${startDirectory} for exercises (keyword ${component.exerciseKeywords.map((k) => `"${k}"`).join(" or ")}) ...`);
    const filters = allFilters([(file) => file.toLowerCase().endsWith(".adoc")]);
    const groups = new Map<string, Practice[]>();
    let checked = 0;
    for await (const f of getFiles(startDirectory, filters)) {
        checked++;
        const doc = asciidoctor.loadFile(f);
        const src = relative(startDirectory, f);
        if (!isExercisePartial(doc, component, src)) continue;

        const group = String(doc.getAttribute("uebung-group") || "");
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
    console.log(`Component ${component.name}: checked ${checked} files, ${exercises} exercises in ${groups.size} groups -> ${destDirectory}`);
    console.log(`Component ${component.name}: writing the index ${destDirectory}/gen-practices.adoc ...`);
    writeIndex(destDirectory, groups);
    return exercises;
}

async function processComponents(): Promise<void> {
    for (const component of COMPONENTS) {
        await processComponent(component);
    }
    console.log("\nOK");
}

processComponents().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
