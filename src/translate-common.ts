/**
 * Shared parts of the translation servers (translate-hymt3.server.ts, translate-deepseek.server.ts):
 * AsciiDoc segmentation into paragraphs ("units"), protection and restoration of markup (§1§ markers),
 * glossary handling, context helpers and file output.
 */
import fs from "node:fs";
import path from "node:path";
import type {TranslationComponent} from "./book-layout";
import {readTextFile, toLf} from "./text-files";

export const SAVE_INTERVAL_MS = 3000;

/** The part of a translated component that the server needs: code, language name for the prompt and glossary file. */
export type TranslationTarget = Pick<TranslationComponent, "code" | "languageName" | "glossary">;
/** Used when a file has no ":translate-background-<code>:" attribute. */
export const DEFAULT_BACKGROUND =
    "Optimistic, Athlete Centric, Coach-Sceptic, exact on science, Hands-On, General Sports terms, " +
    "Epee Fencing terms, sports training terms, Ecological Dynamics, DST, CLA, Differential Learning, RLD, Nonlinear Pedagogy, " +
    "Embodied Cognition, Direct Learning";
/** Attributes of the old form without language suffix, they are ignored (with a warning). */
export const LEGACY_ATTRIBUTE = /^:translate-(?:glossary|background):/m;

/** Regex for the per-language attribute `:translate-<name>-<code>: value` (group 1 = value). */
export function languageAttribute(name: "glossary" | "background", code: string, flags: string): RegExp {
    return new RegExp(`^:translate-${name}-${code}:[ \\t]*(.*?)[ \\t]*$`, flags);
}
export const MAX_CONTEXT_CHARS = 600; // limit for the previous paragraph that is given as context

/** The first attempt uses the recommended temperature 0.7 for all models; retries get more conservative. */
export const TEMPERATURES = [0.7, 0.3, 0];

export type TokenKind = "inline" | "block" | "br";

export interface Token {
    id: number;
    raw: string;
    kind: TokenKind;
}

export interface RawChunk {
    type: "raw";
    text: string;
}

export interface Unit {
    type: "unit";
    line: number; // 1-based line of the first source line
    prefix: string; // heading marker, list marker, attribute name, indentation, ...
    text: string; // text with markers, this is what is sent to the model
    suffix: string; // trailing " +" (hard break at the end of a unit)
    tokens: Token[];
    sourceText: string; // the unit exactly as it appears in the source file (all lines)
}

export type Chunk = RawChunk | Unit;

export interface GlossaryEntry {
    source: string; // German term, used to replace untouched terms in the translation
    label: string; // German text as written in the glossary (may contain a hint in parentheses), used in the prompt
    target: string;
}

export interface TranslateFileOptions {
    /** Target language with its glossary. */
    target: TranslationTarget;
    /** Overrides the glossary file of the target. */
    glossary?: string;
    /** Translate at most this many paragraphs. */
    limit?: number;
}

export interface TranslateResult {
    translated: number;
    failed: number;
    remaining: number;
    interrupted: boolean;
}

// ---------------------------------------------------------------------------------------------------------------------
// Glossary
// ---------------------------------------------------------------------------------------------------------------------

/** Parses `German -> English` (a leading list marker `*` or `-` is optional). */
export function parseGlossaryLine(line: string): GlossaryEntry | undefined {
    const m = line.match(/^\s*(?:[*-]\s*)?(.+?)\s*(?:->|→|:)\s*(.+?)\s*$/);
    if (!m) return undefined;
    const label = m[1];
    const source = label.replace(/\s*\(.*\)\s*$/, ""); // "Treffer (Kontext Fechtaktion)" -> "Treffer"
    return {source, label, target: m[2]};
}

export function loadGlossary(file: string): GlossaryEntry[] {
    if (!fs.existsSync(file)) {
        console.warn(`WARN: glossary ${file} not found, continuing without glossary.`);
        return [];
    }
    const entries: GlossaryEntry[] = [];
    for (const line of readTextFile(file).split("\n")) {
        if (!/^\s*[*-]\s/.test(line)) continue; // only list items
        const entry = parseGlossaryLine(line);
        if (entry) entries.push(entry);
    }
    return entries;
}

/** Glossary entries of a single file: all `:translate-glossary-<code>: German -> Target` attributes. */
export function fileGlossary(text: string, code: string): GlossaryEntry[] {
    const entries: GlossaryEntry[] = [];
    for (const m of text.matchAll(languageAttribute("glossary", code, "gm"))) {
        const entry = parseGlossaryLine(m[1]);
        if (entry) entries.push(entry);
        else console.warn(`WARN: ignoring malformed :translate-glossary-${code}: "${m[1]}" (expected "German -> Target").`);
    }
    return entries;
}

/** The entries of the file take precedence over global entries for the same German term. */
export function mergeGlossary(global: GlossaryEntry[], local: GlossaryEntry[]): GlossaryEntry[] {
    const overridden = new Set(local.map((entry) => entry.source.toLowerCase()));
    return [...global.filter((entry) => !overridden.has(entry.source.toLowerCase())), ...local];
}

/** Replaces German glossary terms that the model left untouched (e.g. a product name). */
export function enforceGlossary(text: string, glossary: GlossaryEntry[]): string {
    let result = text;
    for (const entry of glossary) {
        const escaped = entry.source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        result = result.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu"), entry.target);
    }
    return result;
}

// ---------------------------------------------------------------------------------------------------------------------
// AsciiDoc segmentation
// ---------------------------------------------------------------------------------------------------------------------

export const VERBATIM_DELIMITER = /^(-{4,}|\.{4,}|\+{4,}|\/{4,}|`{3,})\s*$/;
export const COMMENT = /^\/\//;
export const HEADING = /^(=+\s+)(.*)$/;
// Attributes whose value is translated: description, keywords, uebung-group and every attribute whose name starts with "translatable-".
export const TRANSLATABLE_ATTRIBUTE = /^(:(?:description|keywords|uebung-group|translatable-[\w-]+):\s*)(.*)$/;
// Lines that are copied unchanged and always end a paragraph: attributes, block attributes, images, table and block
// delimiters (|===, ____ quote, ==== example, **** sidebar, -- open block) and a lone "+" (list continuation).
export const ATTRIBUTE_OR_BLOCK_LINE = /^(:[^:\s]+:.*|\[[^\]]*\]\s*|image::.*|\|={3,}\s*|_{4,}\s*|={4,}\s*|\*{4,}\s*|--\s*|\+\s*)$/;
export const LIST_ITEM = /^(\s*(?:->|=>|\*+|-|\.+|\d+\.|[a-z]\.)\s+)(.*)$/;
export const ADMONITION = /^((?:TIP|NOTE|CAUTION|WARNING|IMPORTANT):\s+)(.*)$/;
export const INCLUDE = /^include::.*$/;
/** Block title: ".Title" (no space after the dot, otherwise it is an ordered list item). */
export const BLOCK_TITLE = /^(\.)(?=[^\s.])(.*)$/;
/** Start of a table cell line: "|cell", "a|cell", "2+|cell". The table delimiter "|===" is not a cell. */
export const TABLE_CELL = /^((?:\d+(?:\.\d+)?[+*]|\.\d+\+)?[adehlmsv]?\|)(?!==)(.*)$/;

export class TokenBuilder {
    readonly tokens: Token[] = [];

    add(raw: string, kind: TokenKind): string {
        const id = this.tokens.length + 1;
        this.tokens.push({id, raw, kind});
        return `§${id}§`;
    }
}

/** Protects inline markup that must survive the translation unchanged. */
export function protectInline(text: string, tokens: TokenBuilder): string {
    let result = text;
    // xref:target[label]: target stays, label is translated. Empty label -> whole macro is protected.
    result = result.replace(/(xref:[^\s[]+\[)([^\]]*)(\])/g, (_m, open: string, label: string, close: string) => {
        if (label.trim() === "") return tokens.add(open + label + close, "inline");
        return `${tokens.add(open, "inline")}${label}${tokens.add(close, "inline")}`;
    });
    result = result.replace(/https?:\/\/[^\s[\]]+(\[[^\]]*\])?/g, (m) => tokens.add(m, "inline"));
    result = result.replace(/\{[A-Za-z0-9_-]+}/g, (m) => tokens.add(m, "inline"));
    return result;
}

/** Like protectInline, and the cell separators "|" of a table line are protected as well (so the cells stay in their line). */
export function protectCells(text: string, tokens: TokenBuilder): string {
    let result = "";
    text.split(/(?<!\\)\|/).forEach((part, index) => {
        if (index > 0) result += tokens.add("|", "inline");
        result += protectInline(part, tokens);
    });
    return result;
}

export function isParagraphBreak(line: string): boolean {
    return (
        line.trim() === "" ||
        VERBATIM_DELIMITER.test(line) ||
        COMMENT.test(line) ||
        HEADING.test(line) ||
        ATTRIBUTE_OR_BLOCK_LINE.test(line) ||
        BLOCK_TITLE.test(line) ||
        TABLE_CELL.test(line) ||
        LIST_ITEM.test(line)
    );
}

export function segment(source: string): Chunk[] {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const chunks: Chunk[] = [];
    const raw = (text: string) => chunks.push({type: "raw", text});

    let i = 0;
    while (i < lines.length) {
        const line = lines[i];

        // verbatim blocks (source code, literal, passthrough, comment blocks) are copied untouched
        const delimiter = line.match(VERBATIM_DELIMITER);
        if (delimiter) {
            raw(line);
            i++;
            while (i < lines.length && lines[i].trim() !== delimiter[1]) raw(lines[i++]);
            if (i < lines.length) raw(lines[i++]);
            continue;
        }
        if (line.trim() === "" || COMMENT.test(line) || INCLUDE.test(line)) {
            raw(line);
            i++;
            continue;
        }

        const tokens = new TokenBuilder();
        let prefix = "";
        let first = "";
        const startLine = i + 1;

        const attribute = line.match(TRANSLATABLE_ATTRIBUTE);
        const heading = line.match(HEADING);
        if (attribute) {
            // single line, never continues
            chunks.push(makeUnit(startLine, attribute[1], protectInline(attribute[2], tokens), "", tokens, line));
            i++;
            continue;
        }
        if (heading) {
            chunks.push(makeUnit(startLine, heading[1], protectInline(heading[2], tokens), "", tokens, line));
            i++;
            continue;
        }
        if (ATTRIBUTE_OR_BLOCK_LINE.test(line)) {
            raw(line);
            i++;
            continue;
        }
        const blockTitle = line.match(BLOCK_TITLE);
        if (blockTitle) {
            // single line, never continues with the following paragraph
            chunks.push(makeUnit(startLine, blockTitle[1], protectInline(blockTitle[2], tokens), "", tokens, line));
            i++;
            continue;
        }

        const listItem = line.match(LIST_ITEM);
        const admonition = line.match(ADMONITION);
        const cell = line.match(TABLE_CELL);
        if (cell) {
            prefix = cell[1];
            first = cell[2];
        } else if (listItem) {
            prefix = listItem[1];
            first = listItem[2];
        } else if (admonition) {
            prefix = admonition[1];
            first = admonition[2];
        } else {
            const indent = line.match(/^\s*/)![0];
            prefix = indent;
            first = line.slice(indent.length);
        }

        // collect the paragraph / list item
        let text = "";
        let suffix = "";
        let current = first;
        let j = i + 1;
        const protect = (value: string) => (cell ? protectCells(value, tokens) : protectInline(value, tokens));
        for (;;) {
            const hardBreak = /\s\+\s*$/.test(current);
            const body = hardBreak ? current.replace(/\s*\+\s*$/, "") : current;
            text += protect(body);

            const nextLine = lines[j];
            if (hardBreak) {
                if (nextLine === undefined || nextLine.trim() === "") {
                    suffix = " +";
                    break;
                }
                // a hard break always continues with the next line (even if it starts with "->" or "*")
                const lead = nextLine.match(/^\s*(?:(?:->|=>)\s*)?/)![0];
                text += ` ${tokens.add(` +\n${lead}`, "br")} `;
                current = nextLine.slice(lead.length);
                j++;
                continue;
            }
            if (nextLine === undefined) break;
            if (INCLUDE.test(nextLine)) {
                // include directly after text belongs to the sentence (citations)
                text += ` ${tokens.add(nextLine, "block")} `;
                j++;
                const following = lines[j];
                if (following === undefined || isParagraphBreak(following) || INCLUDE.test(following)) break;
                current = following.trim();
                j++;
                continue;
            }
            if (isParagraphBreak(nextLine)) break;
            text += " ";
            current = nextLine.trim();
            j++;
        }
        chunks.push(makeUnit(startLine, prefix, text, suffix, tokens, lines.slice(i, j).join("\n")));
        i = j;
    }
    return chunks;
}

export function makeUnit(line: number, prefix: string, text: string, suffix: string, tokens: TokenBuilder, sourceText: string): Unit {
    return {type: "unit", line, prefix, text: text.replace(/[ \t]{2,}/g, " ").trim(), suffix, tokens: tokens.tokens, sourceText};
}

export function needsTranslation(unit: Unit): boolean {
    return /\p{L}{2,}/u.test(unit.text.replace(/§\d+§/g, " "));
}

// ---------------------------------------------------------------------------------------------------------------------
// Marker handling
// ---------------------------------------------------------------------------------------------------------------------

export function markerIds(text: string): number[] {
    return [...text.matchAll(/§\s*(\d+)\s*§/g)].map((m) => Number(m[1])).toSorted((a, b) => a - b);
}

export function markersMatch(unit: Unit, translated: string): boolean {
    const expected = unit.tokens.map((t) => t.id).toSorted((a, b) => a - b);
    const actual = markerIds(translated);
    return expected.length === actual.length && expected.every((id, index) => id === actual[index]);
}

export function restoreTokens(unit: Unit, translated: string): string {
    let text = translated.replace(/§\s*(\d+)\s*§/g, "§$1§");
    for (const token of unit.tokens) {
        const marker = `§${token.id}§`;
        if (token.kind === "inline") text = text.replace(marker, () => token.raw);
        else if (token.kind === "br") text = text.replace(new RegExp(`[ \\t]*${marker}[ \\t]*`), () => token.raw);
        else text = text.replace(new RegExp(`[ \\t]*${marker}[ \\t]*`), () => `\n${token.raw}\n`);
    }
    return text.replace(/\n{2,}/g, "\n").replace(/\n+$/, "");
}

export function renderUnit(unit: Unit, translated: string): string {
    return unit.prefix + restoreTokens(unit, translated) + unit.suffix;
}

/** Removes all whitespace, used to compare texts independent of the line wrapping. */
export function squashWhitespace(value: string): string {
    return value.replace(/\s+/g, "");
}

/** The German original as it was in the source (used when a translation cannot be trusted). */
export function renderOriginal(unit: Unit): string {
    return unit.sourceText;
}

/** Context that is given to the model together with a paragraph. */
export interface TranslationContext {
    /** Name of the target language. */
    languageName: string;
    /** What the book is about; can be set per file with ":translate-background-<code>:". */
    background: string;
    /** Translated heading of the current section. */
    section?: string;
    /** Translation of the previous paragraph. */
    previous?: string;
    /** Glossary: global entries plus the `:translate-glossary-<code>:` entries of the file. All of them are always given to the model. */
    glossary: GlossaryEntry[];
}

/** Removes the markers so that a translated paragraph can be shown to the model as plain context. */
export function contextText(translated: string): string {
    const plain = translated.replace(/§\s*\d+\s*§/g, " ").replace(/\s+/g, " ").trim();
    return plain.length > MAX_CONTEXT_CHARS ? `…${plain.slice(-MAX_CONTEXT_CHARS)}` : plain;
}

export function isHeading(unit: Unit): boolean {
    return /^=+\s+$/.test(unit.prefix);
}

export function cleanAnswer(answer: string): string {
    return answer.trim().replace(/\s*\n\s*/g, " ");
}

/** Shortened single-line text for progress output. */
export function preview(text: string, maxLength = 70): string {
    const plain = text.replace(/§\s*\d+\s*§/g, "").replace(/\s+/g, " ").trim();
    return plain.length > maxLength ? `${plain.slice(0, maxLength - 1)}…` : plain;
}

export function formatDuration(seconds: number): string {
    const total = Math.max(0, Math.round(seconds));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}min ${total % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
}

export function writeFileAtomic(file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.resolve(file)), {recursive: true});
    const temporary = `${file}.tmp`;
    fs.writeFileSync(temporary, toLf(content), "utf8");
    fs.renameSync(temporary, file);
}

// ---------------------------------------------------------------------------------------------------------------------
// Server interface
// ---------------------------------------------------------------------------------------------------------------------

/** What the command line tools need from a translation backend (local Hy-MT3 or remote DeepSeek). */
export interface TranslationServer {
    /** Translates one AsciiDoc file. The destination is written continuously while translating. */
    translateFile(source: string, dest: string, options: TranslateFileOptions): Promise<TranslateResult>;
    /** Checks the segmentation of a file without translating anything. Returns true if everything is fine. */
    dryRun(source: string): boolean;
    /** Asks the running translation to stop after the current paragraph / chunk. The output is saved. */
    interrupt(): void;
    /** Releases the model or prints the summary of the run. */
    dispose(): Promise<void>;
}

/**
 * Checks the segmentation of a file without a model: prints the units to translate and verifies that
 * the source can be reproduced exactly. Returns true if everything is fine.
 */
export function dryRunSource(source: string): boolean {
    const text = readTextFile(source);
    const chunks = segment(text);
    const units = chunks.filter((c): c is Unit => c.type === "unit" && needsTranslation(c));
    console.log(`Input:    ${source}`);
    console.log(`Units:    ${units.length} to translate`);

    for (const unit of units) console.log(`\n[line ${unit.line}] ${unit.prefix}${unit.text}`);
    // Round trip: putting the untranslated units back together must reproduce the source exactly.
    const roundTrip = chunks.map((c) => (c.type === "raw" ? c.text : renderOriginal(c))).join("\n");
    const identical = roundTrip === text.replace(/\r\n/g, "\n");
    console.log(`\nRound trip identical to source: ${identical}`);
    // Marker restoration: restoring the markers of every unit must give back its source text (ignoring line wrapping).
    const broken = units.filter((u) => squashWhitespace(renderUnit(u, u.text)) !== squashWhitespace(u.sourceText));
    console.log(`Units whose markers do not restore correctly: ${broken.length}`);
    for (const unit of broken.slice(0, 5)) console.log(`  line ${unit.line}: ${renderUnit(unit, unit.text)}`);
    if (!identical) {
        const debugFile = path.resolve("tmp", "translate", "roundtrip.adoc");
        writeFileAtomic(debugFile, roundTrip);
        console.log(`Round trip result written to ${debugFile}`);
    }
    return identical && broken.length === 0;
}
