/**
 * Reading and writing of text files for all scripts: the files are always UTF-8 (without BOM) and have LF line
 * endings (see .editorconfig), no matter what the platform or the source file uses.
 */
import fs from "node:fs";
import path from "node:path";

/** Files with these extensions are text; all other files (images, PDF, ...) are copied byte by byte. */
const TEXT_EXTENSIONS = new Set([".adoc", ".bib", ".txt", ".md", ".gnuplot", ".svg", ".html", ".css"]);

/** Removes a BOM and converts CRLF line endings to LF. */
export function toLf(text: string): string {
    return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
}

export function readTextFile(file: string): string {
    return toLf(fs.readFileSync(file, "utf8"));
}

/** Writes UTF-8 with LF line endings and creates missing directories. */
export function writeTextFile(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.resolve(file)), {recursive: true});
    fs.writeFileSync(file, toLf(content), "utf8");
}

export function copyTextFile(source: string, target: string): void {
    writeTextFile(target, readTextFile(source));
}

/** All files below a directory (relative paths), sorted. */
export function listFiles(root: string, relative = ""): string[] {
    const entries = fs.readdirSync(path.join(root, relative), {withFileTypes: true});
    const files: string[] = [];
    for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
        const entryPath = path.join(relative, entry.name);
        if (entry.isDirectory()) files.push(...listFiles(root, entryPath));
        else if (entry.isFile()) files.push(entryPath);
    }
    return files;
}

export function isTextFile(file: string): boolean {
    return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

/** Copies text files as UTF-8 with LF, everything else unchanged. */
export function copyFileKeepingKind(source: string, target: string): void {
    if (isTextFile(source)) {
        copyTextFile(source, target);
    } else {
        fs.mkdirSync(path.dirname(path.resolve(target)), {recursive: true});
        fs.copyFileSync(source, target);
    }
}
